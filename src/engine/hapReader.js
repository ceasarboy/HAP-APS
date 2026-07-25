const hap = require('./hapClient');

// 工作表ID常量
const WS = {
  MPS: '6a070f6f372061f5bb7d3b85',           // 主生产计划
  LPLAN: '6a070f6f372061f5bb7d3b91',          // 产线生产计划
  LINE: '6a070f6f372061f5bb7d3b84',           // 产线
  PROCESS: '6a070f6f372061f5bb7d3b82',        // 工艺
  PRODUCT: '6a070f6f372061f5bb7d3b87',        // 产品信息
  LINE_PROC_CFG: '6a070f6f372061f5bb7d3b86',  // 产线工艺配置
  PRODUCT_PROC: '6a070f6f372061f5bb7d3b90',   // 产品工艺
  CALENDAR: '6a099aa71c472c302f734a08',       // 资源日历
  DSCHED: '6a09a2134934ab6d6a484444'          // 日排产
};

// 辅助：取关联字段名/ID
function rN(v) {
  try {
    const a = typeof v === 'string' ? JSON.parse(v) : v;
    if (Array.isArray(a) && a.length > 0) return a[0].name || a[0].value || '';
  } catch { return ''; }
  return '';
}
function rS(v) {
  try {
    const a = typeof v === 'string' ? JSON.parse(v) : v;
    if (Array.isArray(a) && a.length > 0) return a[0].sid || a[0].id || a[0].key || a[0] || '';
  } catch { return ''; }
  return '';
}

// 基础数据缓存（避免排产和报工时重复全量读取明道云）
let baseDataCache = null;
let baseDataCacheTime = 0;
const BASE_DATA_CACHE_TTL = 5 * 60 * 1000; // 5分钟

/**
 * 一次性读取排产所需的所有基础数据
 */
async function readAll(options = {}) {
  const { mpsIds, fromDate, toDate } = options;

  // 有过滤条件时不使用缓存
  const useCache = !mpsIds && !fromDate && !toDate;
  if (useCache && baseDataCache && (Date.now() - baseDataCacheTime < BASE_DATA_CACHE_TTL)) {
    console.log('[hapReader] 使用缓存数据（5分钟内）');
    return baseDataCache;
  }

  console.log('[hapReader] 开始读取排产基础数据...');

  const [
    lines,
    processes,
    products,
    lineProcConfigs,
    productProcesses,
    mpsRows,
    calendars,
    lplanRows,
    dschedRows
  ] = await Promise.all([
    hap.getAllRows(WS.LINE),
    hap.getAllRows(WS.PROCESS),
    hap.getAllRows(WS.PRODUCT),
    hap.getAllRows(WS.LINE_PROC_CFG),
    hap.getAllRows(WS.PRODUCT_PROC),
    hap.getAllRows(WS.MPS),
    hap.getAllRows(WS.CALENDAR),
    hap.getAllRows(WS.LPLAN),
    hap.getAllRows(WS.DSCHED)
  ]);

  console.log(`[hapReader] 读取完成: 产线${lines.length} 工艺${processes.length} 产品${products.length} MPS${mpsRows.length} 日历${calendars.length} 产线计划${lplanRows.length} 日排产${dschedRows.length}`);

  // 过滤MPS
  let filteredMps = mpsRows;
  if (mpsIds && mpsIds.length > 0) {
    const idSet = new Set(mpsIds);
    filteredMps = mpsRows.filter(r => idSet.has(r.rowid));
  }

  // 构建查找映射
  const lineMap = buildMap(lines, 'pl_name', r => r.rowid);
  const procMap = buildMap(processes, 'proc_code', r => r.rowid);
  const prodMap = buildMap(products, 'prod_name', r => r.rowid);

  // 产线工艺配置 → 按工序分组
  const lpcByProcess = {};
  lineProcConfigs.forEach(r => {
    const procName = rN(r.lpc_process);
    if (!procName) return;
    if (!lpcByProcess[procName]) lpcByProcess[procName] = [];
    lpcByProcess[procName].push({
      rowId: r.rowid,
      lineName: rN(r.lpc_line),
      lineId: rS(r.lpc_line),
      processId: rS(r.lpc_process),
      dailyCapacity: parseFloat(r.lpc_daily_capacity) || 0,
      efficiency: parseFloat(r.lpc_efficiency) || 1,
      isBottleneck: parseInt(r.lpc_is_bottleneck) || 0
    });
  });

  // 产品工艺路线
  const productProcessMap = {};
  productProcesses.forEach(r => {
    const prodName = rN(r.pp_product);
    if (!prodName) return;
    if (!productProcessMap[prodName]) productProcessMap[prodName] = [];
    productProcessMap[prodName].push({
      processName: rN(r.pp_process),
      processId: rS(r.pp_process),
      seq: parseInt(r.pp_seq) || 0
    });
  });
  // 排序
  Object.values(productProcessMap).forEach(arr => arr.sort((a, b) => a.seq - b.seq));

  // 资源日历映射
  const calMap = {};
  calendars.forEach(r => {
    const lineId = rS(r.lcc_line);
    const procId = rS(r.lcc_process);
    const date = r.lcc_date || '';
    const key = `${lineId}_${procId}_${date}`;
    calMap[key] = {
      rate: parseFloat(r['6a0c33d80f73d603395c8799']) || 0,
      dailyCapacity: parseFloat(r.lcc_daily_capacity) || 0,
      effectiveCapacity: parseFloat(r.lcc_effective_capacity) || 0,
      isWorkday: r.lcc_is_workday || '',
      scheduledQty: parseFloat(r['6a0c33d80f73d603395c8798']) || 0,
      calRowId: r.rowid
    };
  });

  // 产线生产计划映射：按 MPS ID + 工序ID 查找产线生产计划rowId
  // 产线生产计划表没有直接的产线字段，通过 lp_main_plan(MPS) + lp_process(工序) 定位
  const lplanMap = {};
  lplanRows.forEach(r => {
    const mpsId = rS(r.lp_main_plan);
    const processId = rS(r.lp_process);
    const key = `${mpsId}_${processId}`;
    if (!lplanMap[key]) lplanMap[key] = [];
    lplanMap[key].push(r.rowid);
  });
  // 也按 MPS ID 单独建索引（退而求其次）
  const lplanByMps = {};
  lplanRows.forEach(r => {
    const mpsId = rS(r.lp_main_plan);
    if (!lplanByMps[mpsId]) lplanByMps[mpsId] = [];
    lplanByMps[mpsId].push({ rowId: r.rowid, processId: rS(r.lp_process) });
  });

  // 产线生产计划反向映射：lplanRowId → { mpsId, processId }
  const lplanReverseMap = {};
  lplanRows.forEach(r => {
    const mpsId = rS(r.lp_main_plan);
    const processId = rS(r.lp_process);
    lplanReverseMap[r.rowid] = { mpsId, processId };
  });

  // 日排产映射（按日期+产线+工序 去重检查）
  const dschedSet = new Set();
  dschedRows.forEach(r => {
    const lineId = rS(r.lds_line);
    const procId = rS(r.lds_process);
    const date = r.lds_date || '';
    const key = `${lineId}_${procId}_${date}`;
    dschedSet.add(key);
  });

  // 已完成数量映射：按 MPS+工序 汇总日排产表中的"已完成"字段
  // 日排产表"已完成"字段 controlId: 6a11306cb511a56f3c49d0f7
  const completedMap = {}; // { [mpsId_processId]: { total: number, byDate: { [date]: number } } }
  dschedRows.forEach(r => {
    const completedQty = parseFloat(r['6a11306cb511a56f3c49d0f7']) || 0;
    if (completedQty <= 0) return;

    // 通过产线生产计划关联找到MPS ID和工序ID
    const lplanRowId = rS(r.lds_line_plan);
    const lplanInfo = lplanReverseMap[lplanRowId];
    if (!lplanInfo) return;

    const { mpsId, processId } = lplanInfo;
    const key = `${mpsId}_${processId}`;
    const date = r.lds_date || '';

    if (!completedMap[key]) {
      completedMap[key] = { total: 0, byDate: {} };
    }
    completedMap[key].total += completedQty;
    if (date) {
      completedMap[key].byDate[date] = (completedMap[key].byDate[date] || 0) + completedQty;
    }
  });

  console.log(`[hapReader] 已完成数量映射: ${Object.keys(completedMap).length} 个工序有完成记录`);

  const result = {
    lines, processes, products,
    mpsRows: filteredMps,
    lineProcConfigs, productProcesses,
    calendars, lplanRows, dschedRows,
    lineMap, procMap, prodMap,
    lpcByProcess,
    productProcessMap,
    calMap,
    dschedSet,
    lplanMap,
    lplanByMps,
    completedMap
  };

  // 存储缓存
  if (useCache) {
    baseDataCache = result;
    baseDataCacheTime = Date.now();
  }

  return result;
}

function buildMap(items, nameField, idFn) {
  const map = {};
  items.forEach(item => {
    const name = item[nameField] || '';
    if (name) map[name] = idFn(item);
  });
  return map;
}

module.exports = { readAll, WS, rN, rS };