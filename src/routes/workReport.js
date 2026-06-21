const express = require('express');
const scheduler = require('../engine/scheduler');
const db = require('../engine/db');

const router = express.Router();

// 流转记录表
const WS_FLOW = '6a0baef2f11bfa68f2f9e747';

/**
 * POST /api/work-report - 接收报工数据触发重排产
 */
router.post('/', async (req, res) => {
  try {
    const { flowRecordId, actualQty, defectQty, reportDate, operator, inspector } = req.body;

    if (!flowRecordId || actualQty === undefined) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: '缺少必填字段: flowRecordId, actualQty' }
      });
    }

    console.log(`[workReport] 收到报工: flowRecordId=${flowRecordId}, actualQty=${actualQty}, defectQty=${defectQty || 0}`);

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
    const hapClient = require('../engine/hapClient');
    let hapUpdated = false;
    try {
      // V2 API: editRows(worksheetId, rowIds, controls)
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
    const rescheduleTaskId = scheduler.generateTaskId();
    db.run('UPDATE flow_records SET reschedule_triggered = 1 WHERE flow_record_id = ?', [flowRecordId]);

    scheduler.scheduleAll({})
      .then(result => {
        console.log(`[workReport] 重排产完成: taskId=${rescheduleTaskId}`);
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