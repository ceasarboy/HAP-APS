const express = require('express');
const hapClient = require('../engine/hapClient');
const hapReader = require('../engine/hapReader');

const router = express.Router();

// 资源日历工作表ID和字段
const WS_CALENDAR = '6a099aa71c472c302f734a08';
const CAL_FIELDS = {
  CODE: '6a099aa748138ce40544b348',           // 文本 lcc_code
  LINE: '6a099aa748138ce40544b349',           // 关联 lcc_line → 产线信息表
  PROCESS: '6a099aa748138ce40544b34b',        // 关联 lcc_process → 工序信息表
  DATE: '6a099aa748138ce40544b34d',           // 日期 lcc_date
  IS_WORKDAY: '6a099aa748138ce40544b34e',     // 选项 lcc_is_workday
  DAILY_CAPACITY: '6a099aa748138ce40544b34f', // 数值 lcc_daily_capacity
  EFFICIENCY: '6a099aa748138ce40544b350',     // 数值 lcc_efficiency
  EFFECTIVE_CAPACITY: '6a099aa748138ce40544b351', // 数值 lcc_effective_capacity
  SHIFT: '6a099aa748138ce40544b352',          // 选项 lcc_shift
  REMARK: '6a099aa748138ce40544b353',         // 文本 lcc_remark
  LPC: '6a09a6babf6da4a6790d394d'             // 关联 → 产线工艺配置表
};

// 选项key常量
const SHIFT_KEYS = {
  '正常': '83e0b044-9696-4774-b659-a4cb0ca03554',
  '两班倒': '45990c8d-e721-4392-ab44-a8fbbfe6da5d',
  '三班倒': '88ab89fe-a294-4940-b659-bc01e1a5d04b'
};
const WORKDAY_KEYS = {
  '工作日': '8f0132fe-8657-4693-a8b9-8d82415e250f',
  '节假日': '3583037c-9312-4d3c-8b4a-927f69dcbf23',
  '调休': '34b59c12-1255-44ab-9c72-2609d362d6b1',
  '设备维护': '261661ec-0cea-4f40-8fb8-433c09843302'
};

// 产线工艺配置表
const WS_LPC = '6a070f6f372061f5bb7d3b86';

/**
 * POST /api/calendar/generate - 生成资源日历
 * 从今天到指定日期（默认30天后），为所有产线+工序组合生成日历
 */
router.post('/generate', async (req, res) => {
  try {
    const { toDate, days } = req.body;
    const startDate = new Date();
    let endDate;

    if (toDate) {
      endDate = new Date(toDate);
    } else {
      const d = days || 30;
      endDate = new Date(startDate);
      endDate.setDate(endDate.getDate() + d);
    }

    const startDateStr = fmtDate(startDate);
    const endDateStr = fmtDate(endDate);

    console.log(`[calendar] 生成资源日历: ${startDateStr} ~ ${endDateStr}`);
    console.log(`[calendar] startDate type: ${typeof startDate}, value: ${startDate}, endDate type: ${typeof endDate}, value: ${endDate}`);

    // 1. 读取产线工艺配置
    const lpcRows = await hapClient.getAllRows(WS_LPC);
    console.log(`[calendar] 产线工艺配置: ${lpcRows.length} 条`);

    // 2. 读取现有日历（防重复）
    const existingRows = await hapClient.getAllRows(WS_CALENDAR);
    const existingSet = new Set();
    existingRows.forEach(r => {
      const lineId = hapReader.rS(r.lcc_line);
      const procId = hapReader.rS(r.lcc_process);
      const date = r.lcc_date || '';
      existingSet.add(`${lineId}_${procId}_${date}`);
    });
    console.log(`[calendar] 现有日历: ${existingRows.length} 条`);

    // 3. 生成日历条目
    const rowsToCreate = [];
    let skippedCount = 0;

    for (const lpc of lpcRows) {
      const lineId = hapReader.rS(lpc.lpc_line);
      const lineName = hapReader.rN(lpc.lpc_line);
      const processId = hapReader.rS(lpc.lpc_process);
      const processName = hapReader.rN(lpc.lpc_process);
      const dailyCapacity = parseFloat(lpc.lpc_daily_capacity) || 100;
      const efficiency = parseFloat(lpc.lpc_efficiency) || 1;
      const effectiveCapacity = Math.floor(dailyCapacity * efficiency);
      const lpcRowId = lpc.rowid; // 产线工艺配置记录ID

      if (!lineId || !processId) {
        console.log(`[calendar] 跳过: line=${lineName}(${lineId}) proc=${processName}(${processId})`);
        continue;
      }

      // 遍历每一天
      const current = new Date(startDate);
      let dayCount = 0;
      while (current <= endDate) {
        const dateStr = fmtDate(current);
        const dow = current.getDay(); // 0=周日, 6=周六

        const dedupeKey = `${lineId}_${processId}_${dateStr}`;
        if (existingSet.has(dedupeKey)) {
          skippedCount++;
          current.setDate(current.getDate() + 1);
          continue;
        }

        // 判断工作日/节假日，使用选项key
        let isWorkdayKey;
        if (dow === 0 || dow === 6) {
          isWorkdayKey = WORKDAY_KEYS['节假日'];
        } else {
          isWorkdayKey = WORKDAY_KEYS['工作日'];
        }

        const code = `CAL-${lineName}-${processName}-${dateStr.replace(/-/g, '')}`;

        const controls = [
          { controlId: CAL_FIELDS.CODE, value: code },
          { controlId: CAL_FIELDS.LINE, value: lineId },
          { controlId: CAL_FIELDS.PROCESS, value: processId },
          { controlId: CAL_FIELDS.LPC, value: lpcRowId },
          { controlId: CAL_FIELDS.DATE, value: dateStr },
          { controlId: CAL_FIELDS.IS_WORKDAY, value: isWorkdayKey },
          { controlId: CAL_FIELDS.DAILY_CAPACITY, value: dailyCapacity },
          { controlId: CAL_FIELDS.EFFICIENCY, value: efficiency },
          { controlId: CAL_FIELDS.EFFECTIVE_CAPACITY, value: effectiveCapacity },
          { controlId: CAL_FIELDS.SHIFT, value: SHIFT_KEYS['正常'] },
          { controlId: CAL_FIELDS.REMARK, value: '自动生成' }
        ];

        rowsToCreate.push(controls);
        existingSet.add(dedupeKey); // 防止本次批量内重复
        dayCount++;

        current.setDate(current.getDate() + 1);
      }
      console.log(`[calendar] ${lineName}|${processName}: ${dayCount} 天`);
    }

    console.log(`[calendar] 待新增: ${rowsToCreate.length}, 跳过(已存在): ${skippedCount}`);

    // 4. 逐条写入明道云（V2 addRow单条写入更可靠）
    let createdCount = 0;
    const errors = [];

    for (let i = 0; i < rowsToCreate.length; i++) {
      try {
        const result = await hapClient.addRow(WS_CALENDAR, rowsToCreate[i], { triggerWorkflow: false });
        if (result.success !== false && result.error_code !== 10001) {
          createdCount++;
        } else {
          errors.push({ index: i, error: JSON.stringify(result).substring(0, 200) });
          if (errors.length >= 5) {
            errors.push({ index: i, error: '前5条均失败，终止写入' });
            break;
          }
        }
      } catch (err) {
        errors.push({ index: i, error: err.message });
        if (errors.length >= 5) break;
      }
    }

    res.json({
      success: true,
      data: {
        startDate: startDateStr,
        endDate: endDateStr,
        totalCombinations: lpcRows.length,
        generated: rowsToCreate.length,
        created: createdCount,
        skipped: skippedCount,
        errors
      }
    });
  } catch (e) {
    console.error('[calendar] 生成失败:', e);
    res.status(500).json({ success: false, error: { code: 'CALENDAR_ERROR', message: e.message } });
  }
});

/**
 * GET /api/calendar/status - 查看日历覆盖情况
 */
router.get('/status', async (req, res) => {
  try {
    const [calRows, lpcRows] = await Promise.all([
      hapClient.getAllRows(WS_CALENDAR),
      hapClient.getAllRows(WS_LPC)
    ]);

    // 统计每个产线+工序的日历覆盖范围
    const coverage = {};
    calRows.forEach(r => {
      const lineName = hapReader.rN(r.lcc_line);
      const procName = hapReader.rN(r.lcc_process);
      const key = `${lineName}|${procName}`;
      if (!coverage[key]) coverage[key] = { lineName, procName, minDate: null, maxDate: null, count: 0 };
      const date = r.lcc_date || '';
      if (date) {
        if (!coverage[key].minDate || date < coverage[key].minDate) coverage[key].minDate = date;
        if (!coverage[key].maxDate || date > coverage[key].maxDate) coverage[key].maxDate = date;
        coverage[key].count++;
      }
    });

    res.json({
      success: true,
      data: {
        totalCalendarRows: calRows.length,
        totalLpcCombinations: lpcRows.length,
        coverage: Object.values(coverage)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: e.message } });
  }
});

function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

module.exports = router;
