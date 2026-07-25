/**
 * 明道云数据增量同步模块
 *
 * 流程：
 * 1. 读取上次同步时间
 * 2. 从明道云读取日排产和产线生产计划数据
 * 3. 删除已失效的日排产记录
 * 4. 更新本地缓存（upsert）
 * 5. 从缓存构建已完成数量映射
 * 6. 记录本次同步时间
 */
const db = require('./db');
const hapClient = require('./hapClient');
const hapReader = require('./hapReader');

const COMPLETED_FIELD_ID = '6a11306cb511a56f3c49d0f7';

/**
 * 获取上次同步时间
 * @param {string} key - 同步类型标识
 * @returns {string|null} ISO日期字符串
 */
function getLastSyncTime(key) {
  const row = db.queryOne('SELECT value FROM sync_state WHERE key = ?', [key]);
  return row ? row.value : null;
}

/**
 * 设置同步时间
 * @param {string} key
 * @param {string} value - ISO日期字符串
 */
function setSyncTime(key, value) {
  db.run(`INSERT OR REPLACE INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)`,
    [key, value, new Date().toISOString()]);
}

/**
 * 计算同步起始日期：上次同步时间的前一天
 * @param {string|null} lastSyncTime
 * @returns {string} YYYY-MM-DD格式
 */
function calcSyncFromDate(lastSyncTime) {
  if (!lastSyncTime) return '2026-01-01'; // 首次同步，从很早开始
  const d = new Date(lastSyncTime);
  d.setDate(d.getDate() - 1); // 前一天
  return fmtDate(d);
}

function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 同步日排产数据到本地缓存
 * @returns {{ completedMap, syncInfo }}
 */
async function syncDsched() {
  const lastSync = getLastSyncTime('dsched');
  const syncFromDate = calcSyncFromDate(lastSync);
  const today = fmtDate(new Date());

  console.log(`[sync] 日排产同步: 上次同步=${lastSync || '从未'}, 同步起始日期=${syncFromDate}, 今天=${today}`);

  // 1. 从明道云读取日排产表（全量读取，本地过滤）
  const dschedRows = await hapClient.getAllRows(hapReader.WS.DSCHED);
  console.log(`[sync] 明道云日排产共 ${dschedRows.length} 条`);

  // 2. 分类处理
  const expiredRows = [];
  const activeRows = [];

  dschedRows.forEach(r => {
    const status = r.lds_status || '';
    const date = r.lds_date || '';
    // 只处理同步起始日期之后的记录
    if (date < syncFromDate) return;

    if (status === '已失效') {
      expiredRows.push(r);
    } else {
      activeRows.push(r);
    }
  });

  console.log(`[sync] 同步范围内: 活跃=${activeRows.length}, 已失效=${expiredRows.length}`);

  // 3. 删除已失效记录（从明道云删除）
  let expiredDeleted = 0;
  if (expiredRows.length > 0) {
    const expiredIds = expiredRows.map(r => r.rowid);
    console.log(`[sync] 删除 ${expiredIds.length} 条已失效记录...`);
    try {
      await hapClient.deleteRows(hapReader.WS.DSCHED, expiredIds);
      expiredDeleted = expiredIds.length;
      console.log(`[sync] 已删除 ${expiredDeleted} 条失效记录`);
    } catch (e) {
      console.error(`[sync] 删除失效记录失败:`, e.message);
    }
  }

  // 4. 从本地缓存中删除已失效的记录
  expiredRows.forEach(r => {
    db.run('DELETE FROM dsched_cache WHERE rowid = ?', [r.rowid]);
  });

  // 5. 读取产线生产计划缓存（用于反查MPS ID和工序ID）
  const lplanCacheRows = db.queryAll('SELECT rowid, mps_id, process_id FROM lplan_cache');
  const lplanReverseMap = {};
  lplanCacheRows.forEach(r => {
    lplanReverseMap[r.rowid] = { mpsId: r.mps_id, processId: r.process_id };
  });
  console.log(`[sync] 产线生产计划缓存: ${lplanCacheRows.length} 条`);

  // 如果lplan缓存为空，从明道云读取并写入缓存
  if (lplanCacheRows.length === 0) {
    console.log('[sync] 产线生产计划缓存为空，从明道云读取并写入...');
    const lplanRows = await hapClient.getAllRows(hapReader.WS.LPLAN);
    lplanRows.forEach(r => {
      const mpsId = hapReader.rS(r.lp_main_plan);
      const processId = hapReader.rS(r.lp_process);
      lplanReverseMap[r.rowid] = { mpsId, processId };

      // 同时写入缓存
      const lineId = hapReader.rS(r.lp_line);
      const planQty = parseInt(r.lp_plan_qty) || 0;
      db.run(`INSERT OR REPLACE INTO lplan_cache
        (rowid, mps_id, process_id, line_id, plan_qty, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
        [r.rowid, mpsId, processId, lineId, planQty, new Date().toISOString()]);
    });
    db.save();
    console.log(`[sync] 产线生产计划写入缓存: ${lplanRows.length} 条`);
  }

  // 6. 更新本地缓存（upsert活跃记录）
  let upsertedCount = 0;
  activeRows.forEach(r => {
    const completedQty = parseFloat(r[COMPLETED_FIELD_ID]) || 0;
    const dailyQty = parseFloat(r.lds_daily_qty) || 0;
    const lineId = hapReader.rS(r.lds_line);
    const lineName = hapReader.rN(r.lds_line);
    const procId = hapReader.rS(r.lds_process);
    const procName = hapReader.rN(r.lds_process);
    const lplanRowId = hapReader.rS(r.lds_line_plan);
    const date = r.lds_date || '';
    const status = r.lds_status || '';

    // 反查MPS ID和工序ID
    const lplanInfo = lplanReverseMap[lplanRowId];
    const mpsId = lplanInfo ? lplanInfo.mpsId : '';
    const processId = lplanInfo ? lplanInfo.processId : procId;

    db.run(`INSERT OR REPLACE INTO dsched_cache
      (rowid, mps_id, process_id, line_id, line_name, process_name, date, daily_qty, completed_qty, status, lplan_rowid, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [r.rowid, mpsId, processId, lineId, lineName, procName, date, dailyQty, completedQty, status, lplanRowId, new Date().toISOString()]);

    upsertedCount++;
  });

  // 强制保存，确保后续读取能拿到数据
  db.save();

  console.log(`[sync] 日排产缓存更新: ${upsertedCount} 条`);

  // 7. 记录同步时间
  setSyncTime('dsched', new Date().toISOString());
  db.save();

  // 8. 从本地缓存构建已完成数量映射（全量，包含历史数据）
  return buildCompletedMap();
}

/**
 * 同步产线生产计划数据到本地缓存
 */
async function syncLplan() {
  const lastSync = getLastSyncTime('lplan');
  console.log(`[sync] 产线生产计划同步: 上次同步=${lastSync || '从未'}`);

  // 从明道云读取
  const lplanRows = await hapClient.getAllRows(hapReader.WS.LPLAN);
  console.log(`[sync] 明道云产线生产计划共 ${lplanRows.length} 条`);

  let upsertedCount = 0;
  lplanRows.forEach(r => {
    const mpsId = hapReader.rS(r.lp_main_plan);
    const processId = hapReader.rS(r.lp_process);
    const lineId = hapReader.rS(r.lp_line);
    const planQty = parseInt(r.lp_plan_qty) || 0;

    db.run(`INSERT OR REPLACE INTO lplan_cache
      (rowid, mps_id, process_id, line_id, plan_qty, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
      [r.rowid, mpsId, processId, lineId, planQty, new Date().toISOString()]);

    upsertedCount++;
  });

  // 强制保存，确保后续读取能拿到数据
  db.save();

  console.log(`[sync] 产线生产计划缓存更新: ${upsertedCount} 条`);

  // 记录同步时间
  setSyncTime('lplan', new Date().toISOString());
  db.save();
}

/**
 * 同步MPS（主生产计划）数据到本地缓存
 * 供报工接口反查产品名
 */
async function syncMps() {
  const lastSync = getLastSyncTime('mps');
  console.log(`[sync] MPS同步: 上次同步=${lastSync || '从未'}`);

  // 从明道云读取
  const mpsRows = await hapClient.getAllRows(hapReader.WS.MPS);
  console.log(`[sync] 明道云MPS共 ${mpsRows.length} 条`);

  let upsertedCount = 0;
  mpsRows.forEach(r => {
    const productId = hapReader.rS(r.pp_product);
    const productName = hapReader.rN(r.pp_product);
    const code = r.pp_code || '';
    const planQty = parseInt(r.pp_plan_qty) || 0;

    db.run(`INSERT OR REPLACE INTO mps_cache
      (rowid, code, product_id, product_name, plan_qty, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
      [r.rowid, code, productId, productName, planQty, new Date().toISOString()]);

    upsertedCount++;
  });

  db.save();
  console.log(`[sync] MPS缓存更新: ${upsertedCount} 条`);

  setSyncTime('mps', new Date().toISOString());
  db.save();
}

/**
 * 从本地缓存构建已完成数量映射
 * @returns {{ completedMap, syncInfo }}
 */
function buildCompletedMap() {
  const completedMap = {};
  const rows = db.queryAll(
    'SELECT mps_id, process_id, date, completed_qty FROM dsched_cache WHERE completed_qty > 0'
  );

  rows.forEach(r => {
    const key = `${r.mps_id}_${r.process_id}`;
    if (!completedMap[key]) {
      completedMap[key] = { total: 0, byDate: {} };
    }
    completedMap[key].total += r.completed_qty;
    if (r.date) {
      completedMap[key].byDate[r.date] = (completedMap[key].byDate[r.date] || 0) + r.completed_qty;
    }
  });

  // 同步信息
  const lastDschedSync = getLastSyncTime('dsched');
  const lastLplanSync = getLastSyncTime('lplan');
  const cacheCount = db.queryOne('SELECT COUNT(*) as cnt FROM dsched_cache');
  const completedCount = Object.keys(completedMap).length;

  const syncInfo = {
    lastDschedSync,
    lastLplanSync,
    cacheCount: cacheCount ? cacheCount.cnt : 0,
    completedProcesses: completedCount
  };

  return { completedMap, syncInfo };
}

/**
 * 执行完整同步（排产前调用）
 * @returns {{ completedMap, syncInfo }}
 */
async function syncAll() {
  console.log('[sync] ========== 开始增量同步 ==========');

  // 1. 先同步产线生产计划（日排产需要用它反查MPS和工序）
  await syncLplan();

  // 2. 同步MPS（供报工接口反查产品名）
  await syncMps();

  // 3. 同步日排产（含删除失效、更新缓存、构建completedMap）
  const { completedMap, syncInfo } = await syncDsched();

  console.log(`[sync] ========== 同步完成 ==========`);
  console.log(`[sync] 缓存${syncInfo.cacheCount}条, 已完成工序${syncInfo.completedProcesses}个`);
  console.log(`[sync] 上次日排产同步: ${syncInfo.lastDschedSync || '首次'}`);
  console.log(`[sync] 上次产线计划同步: ${syncInfo.lastLplanSync || '首次'}`);

  return { completedMap, syncInfo };
}

/**
 * 获取同步状态（供前端展示）
 */
function getSyncStatus() {
  const lastDschedSync = getLastSyncTime('dsched');
  const lastLplanSync = getLastSyncTime('lplan');
  const cacheCount = db.queryOne('SELECT COUNT(*) as cnt FROM dsched_cache');
  const lplanCacheCount = db.queryOne('SELECT COUNT(*) as cnt FROM lplan_cache');

  return {
    lastDschedSync,
    lastLplanSync,
    dschedCacheCount: cacheCount ? cacheCount.cnt : 0,
    lplanCacheCount: lplanCacheCount ? lplanCacheCount.cnt : 0
  };
}

module.exports = { syncAll, buildCompletedMap, getSyncStatus };
