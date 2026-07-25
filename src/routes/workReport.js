const express = require('express');
const scheduler = require('../engine/scheduler');
const db = require('../engine/db');
const hapClient = require('../engine/hapClient');
const hapReader = require('../engine/hapReader');

const router = express.Router();

// 工作表 ID
const WS_FLOW = '6a0baef2f11bfa68f2f9e747';         // 流转记录表
const WS_DSCHED = '6a09a2134934ab6d6a484444';       // 日排产表

// 日排产表字段
const FIELDS = {
  status: '6a09a214ba3d32f524caf4b7',               // 状态
  completedQty: '6a11306cb511a56f3c49d0f7',          // 已完成数量
  date: '6a09a214ba3d32f524caf4b4',                  // 排产日期
  dailyQty: '6a09a214ba3d32f524caf4b6',              // 日排产数量
  mps: '6a09a214ba3d32f524caf4b0',                   // 产线生产计划（关联）
  process: '6a09a214ba3d32f524caf4b2',               // 工序（关联）
  line: '6a09a214ba3d32f524caf4b1'                   // 产线（关联）
};

// 状态值
const STATUS = {
  completed: 'f18c8c5d-97bc-46e8-9e2a-ac7acf98ea9e'  // 已完成
};

/**
 * GET /api/work-report/dsched - 获取当天日排产记录列表
 */
router.get('/dsched', async (req, res) => {
  try {
    const { date } = req.query;
    const today = date || new Date().toISOString().split('T')[0];
    
    console.log(`[workReport] 获取日排产记录: date=${today}`);
    
    // 从缓存获取当天的记录
    const rows = db.queryAll(
      `SELECT rowid, mps_id, process_id, line_id, date, daily_qty, completed_qty, status 
       FROM dsched_cache 
       WHERE date = ? AND status != '已失效'
       ORDER BY line_id, process_id`,
      [today]
    );
    
    // 获取产品和工序名称
    const result = rows.map(r => {
      const mps = db.queryOne('SELECT product_name FROM mps_cache WHERE rowid = ?', [r.mps_id]);
      return {
        rowid: r.rowid,
        mpsId: r.mps_id,
        productName: mps?.product_name || '',
        processId: r.process_id,
        lineId: r.line_id,
        date: r.date,
        dailyQty: r.daily_qty,
        completedQty: r.completed_qty || 0,
        status: r.status
      };
    });
    
    res.json({ success: true, data: result, date: today });
  } catch (e) {
    console.error('[workReport] 获取日排产记录失败:', e);
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: e.message } });
  }
});

/**
 * POST /api/work-report - 接收报工数据
 * 方式1: flowRecordId - 流程记录 ID（旧方式）
 * 方式2: dschedRowId + completedQty - 日排产记录 ID + 完成数量（新方式）
 */
router.post('/', async (req, res) => {
  try {
    const { flowRecordId, actualQty, defectQty, reportDate, operator, inspector, dschedRowId, completedQty } = req.body;

    // 新方式：通过日排产记录报工
    if (dschedRowId && completedQty !== undefined) {
      console.log(`[workReport] 日排产报工: dschedRowId=${dschedRowId}, completedQty=${completedQty}`);
      
      // 更新明道云日排产表
      let hapUpdated = false;
      try {
        await hapClient.editRows(WS_DSCHED, [dschedRowId], [
          { controlId: FIELDS.completedQty, value: completedQty, type: 6 },
          { controlId: FIELDS.status, value: STATUS.completed, type: 11 }
        ]);
        hapUpdated = true;
        console.log(`[workReport] 明道云日排产表更新成功`);
      } catch (hapErr) {
        console.error('[workReport] 更新明道云日排产表失败:', hapErr.message);
      }
      
      // 更新本地缓存
      db.run(
        `UPDATE dsched_cache SET completed_qty = ?, status = '已完成', updated_at = ? WHERE rowid = ?`,
        [completedQty, new Date().toISOString(), dschedRowId]
      );
      
      // 触发重排产（异步）
      scheduler.scheduleAll({})
        .then(() => console.log(`[workReport] 重排产完成`))
        .catch(err => console.error(`[workReport] 重排产失败:`, err.message));
      
      return res.json({
        success: true,
        data: {
          dschedRowId,
          completedQty,
          hapUpdated,
          rescheduleTriggered: true,
          message: '报工成功，重排产已触发'
        }
      });
    }

    // 旧方式：通过流程记录报工
    if (!flowRecordId || actualQty === undefined) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: '缺少必填字段' }
      });
    }

    console.log(`[workReport] 流程报工: flowRecordId=${flowRecordId}, actualQty=${actualQty}, defectQty=${defectQty || 0}`);

    // 更新本地流转记录
    db.run(`CREATE TABLE IF NOT EXISTS flow_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flow_record_id TEXT UNIQUE NOT NULL,
      actual_qty INTEGER DEFAULT 0,
      defect_qty INTEGER DEFAULT 0,
      report_date TEXT DEFAULT '',
      operator TEXT DEFAULT '',
      inspector TEXT DEFAULT '',
      status TEXT DEFAULT 'reported',
      reschedule_triggered INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    const existing = db.queryOne('SELECT * FROM flow_records WHERE flow_record_id = ?', [flowRecordId]);

    if (existing) {
      db.run(`UPDATE flow_records SET actual_qty = ?, defect_qty = ?, report_date = ?, operator = ?, inspector = ?, status = 'reported', updated_at = CURRENT_TIMESTAMP WHERE flow_record_id = ?`,
        [actualQty, defectQty || 0, reportDate || '', operator || '', inspector || '', flowRecordId]);
    } else {
      db.run(`INSERT INTO flow_records (flow_record_id, actual_qty, defect_qty, report_date, operator, inspector, status)
        VALUES (?, ?, ?, ?, ?, ?, 'reported')`,
        [flowRecordId, actualQty, defectQty || 0, reportDate || '', operator || '', inspector || '']);
    }

    // 尝试同步更新明道云流转记录
    let hapUpdated = false;
    try {
      await hapClient.editRows(WS_FLOW, [flowRecordId], [
        { controlId: '6a0baef3307d57eab4b24eb2', value: actualQty, type: 6 },
        { controlId: '6a0baef3307d57eab4b24eb4', value: defectQty || 0, type: 6 },
        { controlId: '6a0baef3307d57eab4b24ead', value: '已完成', type: 2 }
      ]);
      hapUpdated = true;
    } catch (hapErr) {
      console.error('[workReport] 更新明道云流转记录失败（继续）:', hapErr.message);
    }

    // 触发重排产（异步）
    db.run('UPDATE flow_records SET reschedule_triggered = 1 WHERE flow_record_id = ?', [flowRecordId]);

    scheduler.scheduleAll({})
      .then(result => {
        console.log(`[workReport] 重排产完成`);
      })
      .catch(err => {
        console.error(`[workReport] 重排产失败:`, err.message);
      });

    res.json({
      success: true,
      data: {
        flowRecordId,
        actualQty,
        defectQty: defectQty || 0,
        hapUpdated,
        rescheduleTriggered: true,
        message: '报工已接收，重排产已触发'
      }
    });
  } catch (e) {
    console.error('报工处理失败:', e);
    res.status(500).json({ success: false, error: { code: 'WORK_REPORT_ERROR', message: e.message } });
  }
});

/**
 * GET /api/work-report - 查询报工记录
 */
router.get('/', (req, res) => {
  try {
    const { date, status, page = 1, limit = 20 } = req.query;
    let sql = 'SELECT * FROM flow_records WHERE 1=1';
    const params = [];

    if (date) { sql += ' AND report_date = ?'; params.push(date); }
    if (status) { sql += ' AND status = ?'; params.push(status); }

    sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), (parseInt(page) - 1) * parseInt(limit));

    const rows = db.queryAll(sql, params);
    res.json({ success: true, data: rows });
  } catch (e) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: e.message } });
  }
});

module.exports = router;