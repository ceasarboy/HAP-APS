const express = require('express');
const scheduler = require('../engine/scheduler');
const db = require('../engine/db');

const router = express.Router();

// 日排产写入表ID和字段
const WS_DSCHED = '6a09a2134934ab6d6a484444';
const FIELDS = {
  CODE: '6a09a214ba3d32f524caf4a5',
  LINE_PROC_CFG: '6a09a68f314b8166a32474e4',
  DATE: '6a09a214ba3d32f524caf4ae',
  PRODUCT: '6a09a214ba3d32f524caf4ac',
  LINE: '6a09a214ba3d32f524caf4a8',
  PROCESS: '6a09a214ba3d32f524caf4aa',
  DAILY_QTY: '6a09a214ba3d32f524caf4af',
  CALENDAR: '6a09a214ba3d32f524caf4b0',
  LINE_PLAN: '6a09a214ba3d32f524caf4a6',
  STATUS: '6a09a214ba3d32f524caf4b7'
};

// 状态选项key
const STATUS_KEYS = {
  待生产: 'df12e87a-8e6a-457b-bcf8-50b35cafa072',
  进行中: '0dfe36be-3f89-449d-b2e4-0a64fc1d1698',
  已完成: 'f18c8c5d-97bc-46e8-9e2a-ac7acf98ea9e',
  已暂停: 'a9bf20fc-f56b-4fd2-8818-53a48b491baf',
  已失效: '54499633-8500-4a02-a66d-d7161509471d'
};

// 任务状态内存缓存
const taskCache = new Map();
const TASK_CACHE_TTL = 24 * 60 * 60 * 1000; // 24小时

// 定时清理过期任务缓存
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of taskCache.entries()) {
    const created = val.created ? new Date(val.created).getTime() : 0;
    if (now - created > TASK_CACHE_TTL) {
      taskCache.delete(key);
    }
  }
}, 60 * 60 * 1000); // 每小时清理一次

/**
 * POST /api/schedule - 触发排产
 */
router.post('/', async (req, res) => {
  try {
    const { mpsIds, strategies, fromDate, toDate, async: asyncMode,
            simulate, simulateRuns, capacityVariation, trackWip, simulateSeed,
            gaOptions } = req.body;

    const scheduleOptions = {
      mpsIds, strategies, fromDate, toDate,
      simulate: simulate || false,
      simulateRuns: simulateRuns || 1,
      capacityVariation: capacityVariation || 0,
      trackWip: trackWip || false,
      simulateSeed: simulateSeed || 42,
      gaOptions: gaOptions || {}
    };

    if (asyncMode) {
      // 异步模式：返回taskId，后台执行
      const taskId = scheduler.generateTaskId();
      taskCache.set(taskId, { status: 'running', created: new Date().toISOString() });

      scheduler.scheduleAll(scheduleOptions)
        .then(result => {
          taskCache.set(taskId, { status: 'completed', result, created: taskCache.get(taskId).created });
        })
        .catch(err => {
          console.error(`[schedule] 异步任务 ${taskId} 失败:`, err);
          taskCache.set(taskId, { status: 'failed', error: err.message, created: taskCache.get(taskId).created });
        });

      return res.json({
        success: true,
        data: { taskId, status: 'running', message: '排产任务已创建，请轮询 GET /api/schedule/:id 查询结果' }
      });
    }

    // 同步模式
    const result = await scheduler.scheduleAll(scheduleOptions);

    // 缓存结果
    taskCache.set(result.taskId, { status: 'completed', result, created: new Date().toISOString() });

    res.json({ success: true, data: result });
  } catch (e) {
    console.error('排产失败:', e);
    res.status(500).json({ success: false, error: { code: 'SCHEDULE_ERROR', message: e.message } });
  }
});

/**
 * GET /api/schedule/:id - 查询任务状态和结果
 */
router.get('/:id', (req, res) => {
  try {
    const { id } = req.params;

    // 先查内存缓存
    if (taskCache.has(id)) {
      const cached = taskCache.get(id);
      return res.json({ success: true, data: { taskId: id, ...cached } });
    }

    // 再查SQLite缓存
    const cached2 = scheduler.loadFromCache(id);
    if (cached2) {
      const comparison = require('../engine/comparer').compare(cached2.plans);
      return res.json({
        success: true,
        data: { taskId: id, status: 'completed', result: { ...cached2, comparison } }
      });
    }

    res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: '任务不存在' } });
  } catch (e) {
    console.error('查询任务失败:', e);
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: e.message } });
  }
});

/**
 * POST /api/schedule/:id/confirm - 确认方案并上传明道云
 */
router.post('/:id/confirm', async (req, res) => {
  try {
    const { id } = req.params;
    const { strategyKey } = req.body;

    if (!strategyKey) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: '缺少 strategyKey' } });
    }

    // 从缓存加载方案
    let plans;
    const cached = taskCache.get(id);
    if (cached && cached.result) {
      plans = cached.result.plans;
    } else {
      const cached2 = scheduler.loadFromCache(id);
      if (!cached2) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: '任务不存在' } });
      }
      plans = cached2.plans;
    }

    const plan = plans[strategyKey];
    if (!plan) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `策略 ${strategyKey} 不存在` } });
    }

    console.log(`[confirm] 策略 ${strategyKey}: schedules=${plan.schedules?.length || 0}, mpsSchedules=${plan.mpsSchedules?.length || 0}`);

    const hapClient = require('../engine/hapClient');
    const hapReader = require('../engine/hapReader');

    // 读取现有日排产 — V2 API（排产前已同步过，这里再读一次确保最新）
    const existingRows = await hapClient.getAllRows(WS_DSCHED);

    // 再次清理已失效记录（排产和确认之间可能有新的失效记录）
    const expiredRowIds = [];
    const activeSet = new Set(); // 非失效记录的去重集合
    existingRows.forEach(r => {
      const status = r.lds_status || '';
      const lineId = hapReader.rS(r.lds_line);
      const procId = hapReader.rS(r.lds_process);
      const date = r.lds_date || '';
      const lplanRowId = hapReader.rS(r.lds_line_plan);
      // 去重key包含lplanRowId（关联产线生产计划），区分同天同产线同工序的不同产品
      const dedupeKey = `${lineId}_${procId}_${date}_${lplanRowId}`;

      if (status === '已失效') {
        expiredRowIds.push(r.rowid);
      } else {
        activeSet.add(dedupeKey);
      }
    });

    if (expiredRowIds.length > 0) {
      console.log(`[confirm] 发现 ${expiredRowIds.length} 条已失效记录，正在删除...`);
      try {
        await hapClient.deleteRows(WS_DSCHED, expiredRowIds);
        console.log(`[confirm] 已删除 ${expiredRowIds.length} 条失效记录`);
      } catch (delErr) {
        console.error('[confirm] 删除失效记录失败（继续）:', delErr.message);
      }
    }

    let createdCount = 0;
    let skippedCount = 0;
    const errors = [];
    const rowsToCreate = []; // V2批量新增

    for (const s of plan.schedules) {
      const dedupeKey = `${s.lineId}_${s.processId}_${s.date}_${s.lplanRowId}`;
      if (activeSet.has(dedupeKey)) {
        skippedCount++;
        continue;
      }

      // V2 API controls格式（关联字段直接传rowId字符串）
      const controls = [
        { controlId: FIELDS.CODE, value: `DS-${s.date.replace(/-/g, '')}-${s.mpsCode || ''}-${s.processName || ''}` },
        { controlId: FIELDS.DATE, value: s.date },
        { controlId: FIELDS.PRODUCT, value: s.productId },
        { controlId: FIELDS.LINE, value: s.lineId },
        { controlId: FIELDS.PROCESS, value: s.processId },
        { controlId: FIELDS.DAILY_QTY, value: s.dailyQty },
        { controlId: FIELDS.STATUS, value: STATUS_KEYS.待生产 }
      ];

      // 资源日历关联（如果有）
      if (s.calRowId) {
        controls.push({ controlId: FIELDS.CALENDAR, value: s.calRowId });
      }

      // 产线工艺配置关联（如果有）
      if (s.lpcRowId) {
        controls.push({ controlId: FIELDS.LINE_PROC_CFG, value: s.lpcRowId });
      }

      // 产线生产计划关联（如果有）— 关联产线生产计划表，不是MPS表
      if (s.lplanRowId) {
        controls.push({ controlId: FIELDS.LINE_PLAN, value: s.lplanRowId });
      }

      rowsToCreate.push(controls);
    }

    if (rowsToCreate.length > 0) {
      // 逐条写入（V2 addRow更可靠）
      for (let i = 0; i < rowsToCreate.length; i++) {
        try {
          const result = await hapClient.addRow(WS_DSCHED, rowsToCreate[i], { triggerWorkflow: true });
          if (result.success !== false && result.error_code !== 10001) {
            createdCount++;
          } else {
            errors.push({ index: i, error: JSON.stringify(result).substring(0, 200) });
          }
        } catch (err) {
          errors.push({ index: i, error: err.message });
        }
      }
    }

    // 更新任务状态
    if (cached) {
      cached.confirmed = { strategyKey, createdCount, skippedCount, errors };
      taskCache.set(id, cached);
    }

    res.json({
      success: true,
      data: {
        strategyKey,
        strategyName: plan.name,
        totalSchedules: plan.schedules.length,
        created: createdCount,
        skipped: skippedCount,
        errors
      }
    });
  } catch (e) {
    console.error('确认方案失败:', e);
    res.status(500).json({ success: false, error: { code: 'CONFIRM_ERROR', message: e.message } });
  }
});

/**
 * GET /api/schedule - 列出所有任务
 */
router.get('/', (req, res) => {
  try {
    const tasks = db.queryAll('SELECT * FROM aps_tasks ORDER BY created_at DESC LIMIT 50');
    // 为每个任务附加策略和排产数量信息
    const enriched = tasks.map(t => {
      const plans = db.queryAll('SELECT strategy_key, strategy_name, schedules_count FROM aps_plans WHERE task_id = ?', [t.task_id]);
      const strategies = plans.map(p => p.strategy_name || p.strategy_key).join(', ');
      const totalSchedules = plans.reduce((sum, p) => sum + (p.schedules_count || 0), 0);
      return { ...t, strategies, schedules_count: totalSchedules };
    });
    res.json({ success: true, data: enriched });
  } catch (e) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: e.message } });
  }
});

module.exports = router;