const hapReader = require('../engine/hapReader');
const hap = require('../engine/hapClient');
const db = require('../engine/db');

const router = require('express').Router();

// ==================== 数据读取（带缓存） ====================
let cachedData = null;
let cacheTime = 0;
const CACHE_TTL = 5 * 60 * 1000; // 5分钟

function clearCache() {
  cachedData = null;
  cacheTime = 0;
  console.log('[dashboard] 缓存已清除');
}

async function getBaseData(forceRefresh = false) {
  if (!forceRefresh && cachedData && (Date.now() - cacheTime < CACHE_TTL)) {
    return cachedData;
  }
  cachedData = await hapReader.readAll();
  cacheTime = Date.now();
  return cachedData;
}

// 从明道云日排产表读取已确认数据（排除"已失效"状态）
async function getConfirmedSchedules() {
  const data = await hapReader.readAll();
  const dschedRows = data.dschedRows || [];
  const lplanRows = data.lplanRows || [];
  const calRows = data.calendars || [];

  // 构建资源日历 rowId → dailyCapacity 映射
  const calCapMap = {};
  calRows.forEach(r => {
    const rowId = r.rowid || r._id;
    if (rowId) {
      calCapMap[rowId] = {
        dailyCapacity: parseFloat(r.lcc_daily_capacity) || 0,
        effectiveCapacity: parseFloat(r.lcc_effective_capacity) || 0,
        efficiency: parseFloat(r.lcc_efficiency) || 0
      };
    }
  });

  // 构建产线生产计划 rowId → { mpsId, processId, seq } 映射
  const lplanInfoMap = {};
  lplanRows.forEach(r => {
    const mpsId = dsR(r.lp_main_plan);
    const processId = dsR(r.lp_process);
    const seq = parseInt(r.lp_seq) || 0;
    lplanInfoMap[r.rowid] = { mpsId, processId, seq };
  });

  // 产品工艺路线：产品名 → [{ processName, processId, seq }]
  const productProcessMap = data.productProcessMap || {};

  // MPS → 产品名映射
  const mpsProductMap = {};
  (data.mpsRows || []).forEach(r => {
    const productName = dsN(r.mps_product);
    mpsProductMap[r.rowid] = productName;
  });

  // 构建每个产品的最后工序名称集合
  // 产品名 → 最后工序名称
  const productLastProcess = {};
  for (const [prodName, procList] of Object.entries(productProcessMap)) {
    if (procList.length > 0) {
      const lastProc = procList[procList.length - 1];
      productLastProcess[prodName] = lastProc.processName;
    }
  }

  // 排除"已失效"状态的记录
  const validRows = dschedRows.filter(r => {
    const status = r.lds_status || '';
    return status !== '已失效';
  });

  // 转换为统一格式
  return validRows.map(r => {
    const procName = dsN(r.lds_process);
    const lplanRowId = dsR(r.lds_line_plan);
    const lplanInfo = lplanInfoMap[lplanRowId] || {};

    // 从资源日历关联获取日产能
    const calRowId = dsR(r.lds_capacity_calendar);
    const calInfo = calCapMap[calRowId] || {};
    const dailyCapacity = calInfo.dailyCapacity || 0;

    // 获取产品名和最后工序
    const productName = mpsProductMap[lplanInfo.mpsId] || dsN(r.lds_product);
    const lastProcName = productLastProcess[productName] || '';
    const isLastProcess = procName === lastProcName;

    return {
      mps_id: lplanInfo.mpsId || '',
      mps_code: r.lds_code || '',
      product_id: dsR(r.lds_product),
      product_name: productName,
      line_id: dsR(r.lds_line),
      line_name: dsN(r.lds_line),
      process_id: lplanInfo.processId || dsR(r.lds_process),
      process_name: procName,
      process_seq: lplanInfo.seq || 0,
      is_last_process: isLastProcess,
      schedule_date: r.lds_date || '',
      daily_qty: parseInt(r.lds_daily_qty) || 0,
      daily_capacity: dailyCapacity,
      status: r.lds_status || ''
    };
  });
}

// 日排产表关联字段解析：V2 API返回JSON字符串或对象数组
function dsR(v) {
  if (!v) return '';
  if (typeof v === 'string') {
    // 尝试解析JSON字符串
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parsed[0]?.rowid || parsed[0]?.sid || '';
      if (parsed.rowid) return parsed.rowid;
      return v;
    } catch { return v; }
  }
  if (Array.isArray(v)) return v[0]?.rowid || v[0]?.sid || '';
  return String(v);
}

function dsN(v) {
  if (!v) return '';
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parsed[0]?.name || parsed[0]?.title || '';
      if (parsed.name) return parsed.name;
      return v;
    } catch { return v; }
  }
  if (Array.isArray(v)) return v[0]?.name || v[0]?.title || '';
  return String(v);
}

// ==================== 1. 项目交付看板数据 ====================
// 每个项目最后一个工序的预计完成时间，按天汇总
router.get('/delivery', async (req, res) => {
  try {
    const schedules = await getConfirmedSchedules();
    if (schedules.length === 0) {
      return res.json({ success: true, data: { dates: [], projects: [], datasets: [] } });
    }

    // 只取最后工序的排产记录
    const lastProcSchedules = schedules.filter(s => s.is_last_process);
    if (lastProcSchedules.length === 0) {
      return res.json({ success: true, data: { dates: [], projects: [], datasets: [] } });
    }

    // 按项目+日期汇总交付数量
    const deliveryByProject = {}; // { productName: { date: qty } }
    lastProcSchedules.forEach(s => {
      const k = s.product_name || s.mps_code;
      if (!deliveryByProject[k]) deliveryByProject[k] = {};
      deliveryByProject[k][s.schedule_date] = (deliveryByProject[k][s.schedule_date] || 0) + (s.daily_qty || 0);
    });

    // 收集所有日期和项目
    const allDates = new Set();
    Object.values(deliveryByProject).forEach(byDate => {
      Object.keys(byDate).forEach(d => allDates.add(d));
    });
    const dates = [...allDates].sort();
    const projectList = Object.keys(deliveryByProject);

    // 生成颜色和datasets
    const colors = generateColors(projectList.length);
    const datasets = projectList.map((proj, i) => ({
      label: proj,
      data: dates.map(d => deliveryByProject[proj][d] || 0),
      backgroundColor: colors[i],
      borderColor: darkenColor(colors[i]),
      borderWidth: 1
    }));

    res.json({ success: true, data: { dates, projects: projectList, datasets } });
  } catch (e) {
    console.error('[dashboard] delivery error:', e);
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// ==================== 2. 项目进度甘特图数据 ====================
// 每个项目每个工序的时间跨度和完成率
router.get('/gantt', async (req, res) => {
  try {
    const schedules = await getConfirmedSchedules();
    if (schedules.length === 0) {
      return res.json({ success: true, data: [] });
    }

    // 按MPS分组，再按工序汇总
    const mpsMap = {};
    schedules.forEach(s => {
      const k = s.product_name || s.mps_code;
      if (!mpsMap[k]) {
        mpsMap[k] = {
          mpsId: k,
          mpsCode: s.mps_code,
          productName: s.product_name,
          processes: {}
        };
      }
      const procKey = `${s.process_name}_${s.process_seq}`;
      if (!mpsMap[k].processes[procKey]) {
        mpsMap[k].processes[procKey] = {
          processName: s.process_name,
          processSeq: s.process_seq,
          startDate: s.schedule_date,
          endDate: s.schedule_date,
          totalQty: 0,
          dailyData: {}
        };
      }
      const proc = mpsMap[k].processes[procKey];
      proc.totalQty += s.daily_qty || 1;
      proc.startDate = s.schedule_date < proc.startDate ? s.schedule_date : proc.startDate;
      proc.endDate = s.schedule_date > proc.endDate ? s.schedule_date : proc.endDate;
      proc.dailyData[s.schedule_date] = (proc.dailyData[s.schedule_date] || 0) + (s.daily_qty || 1);
    });

    // 转换为甘特图格式
    const result = Object.values(mpsMap).map(mps => {
      const processList = Object.values(mps.processes).sort((a, b) => a.processSeq - b.processSeq);
      const allDates = new Set();
      processList.forEach(p => Object.keys(p.dailyData).forEach(d => allDates.add(d)));
      const sortedDates = [...allDates].sort();

      return {
        mpsId: mps.mpsId,
        mpsCode: mps.mpsCode,
        productName: mps.productName,
        processes: processList,
        dateRange: { start: sortedDates[0], end: sortedDates[sortedDates.length - 1] },
        allDates: sortedDates
      };
    });

    res.json({ success: true, data: result });
  } catch (e) {
    console.error('[dashboard] gantt error:', e);
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// ==================== 3. 产线日清图数据 ====================
// 按产线+日期显示各工序的项目和数量
router.get('/daily-line', async (req, res) => {
  try {
    const { lineId, date } = req.query;
    const schedules = await getConfirmedSchedules();
    if (schedules.length === 0) {
      return res.json({ success: true, data: { lines: [], days: [], schedules: [] } });
    }

    // 所有产线列表
    const lineSet = new Map();
    schedules.forEach(s => {
      if (!lineSet.has(s.line_id)) {
        lineSet.set(s.line_id, { lineId: s.line_id, lineName: s.line_name });
      }
    });
    const lines = [...lineSet.values()];

    // 所有日期
    const dateSet = new Set();
    schedules.forEach(s => dateSet.add(s.schedule_date));
    const allDays = [...dateSet].sort();

    // 按产线+日期过滤
    let filtered = schedules;
    if (lineId) {
      filtered = filtered.filter(s => s.line_id === lineId);
    }
    if (date) {
      filtered = filtered.filter(s => s.schedule_date === date);
    }

    // 按工序分组
    const processMap = {};
    filtered.forEach(s => {
      if (!processMap[s.process_name]) {
        processMap[s.process_name] = { processName: s.process_name, processSeq: s.process_seq, items: [] };
      }
      processMap[s.process_name].items.push({
        mpsCode: s.mps_code,
        productName: s.product_name,
        dailyQty: s.daily_qty,
        date: s.schedule_date
      });
    });

    const processList = Object.values(processMap).sort((a, b) => a.processSeq - b.processSeq);

    res.json({
      success: true,
      data: {
        lines,
        days: allDays,
        targetLineId: lineId || (lines[0]?.lineId || ''),
        targetDate: date || allDays[0] || '',
        processes: processList
      }
    });
  } catch (e) {
    console.error('[dashboard] daily-line error:', e);
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// ==================== 4. 产能利用数据 ====================
// 折线图数据，支持按产线/工序切换
router.get('/capacity', async (req, res) => {
  try {
    const { type, id } = req.query; // type: 'line' | 'process', id: lineId or processId
    const schedules = await getConfirmedSchedules();
    if (schedules.length === 0) {
      return res.json({ success: true, data: { lines: [], processes: [], dates: [], capacityData: {} } });
    }

    // 获取所有产线和工序
    const lineMap = {};
    const procMap = {};
    schedules.forEach(s => {
      if (!lineMap[s.line_id]) lineMap[s.line_id] = { id: s.line_id, name: s.line_name };
      if (!procMap[s.process_name]) procMap[s.process_name] = { id: s.process_id, name: s.process_name, seq: s.process_seq };
    });
    const lines = Object.values(lineMap);
    const processes = Object.values(procMap).sort((a, b) => a.seq - b.seq);

    // 计算产能利用率：按日期汇总 (dailyQty / dailyCapacity)
    const allDates = new Set();
    schedules.forEach(s => allDates.add(s.schedule_date));
    const dates = [...allDates].sort();

    // 构建数据：{ date: { key: { totalQty, capacity } } }
    // capacity是工序在该天的产能，同一天同一工序只取一次（不累加）
    const utilMap = {};
    schedules.forEach(s => {
      if (!utilMap[s.schedule_date]) utilMap[s.schedule_date] = {};

      if (type === 'line') {
        const key = s.process_name;
        if (!utilMap[s.schedule_date][key]) utilMap[s.schedule_date][key] = { qty: 0, cap: 0 };
        utilMap[s.schedule_date][key].qty += s.daily_qty || 0;
        // 产能只取一次（同一天同一工序的cap应该相同）
        if (s.daily_capacity > 0 && utilMap[s.schedule_date][key].cap === 0) {
          utilMap[s.schedule_date][key].cap = s.daily_capacity;
        }
      } else {
        const key = s.line_name;
        if (!utilMap[s.schedule_date][key]) utilMap[s.schedule_date][key] = { qty: 0, cap: 0 };
        utilMap[s.schedule_date][key].qty += s.daily_qty || 0;
        if (s.daily_capacity > 0 && utilMap[s.schedule_date][key].cap === 0) {
          utilMap[s.schedule_date][key].cap = s.daily_capacity;
        }
      }
    });

    // 构建折线图datasets
    const allKeys = new Set();
    dates.forEach(d => Object.keys(utilMap[d] || {}).forEach(k => allKeys.add(k)));

    let keyList, filterKey;
    if (type === 'line') {
      keyList = processes.map(p => p.name);
      // 过滤出目标产线
      if (id) {
        filterKey = id;
        // 重新按产线过滤
        Object.keys(utilMap).forEach(d => {
          const newMap = {};
          Object.entries(utilMap[d]).forEach(([k, v]) => {
            // 这里key已是processName，需要检查该产线
          });
        });
      }
    } else {
      keyList = lines.map(l => l.name);
    }

    const colors = generateColors(keyList.length);
    const datasets = keyList.map((key, i) => ({
      label: key,
      data: dates.map(d => {
        const entry = utilMap[d]?.[key];
        if (!entry || entry.cap === 0) return 0;
        return Math.round((entry.qty / entry.cap) * 100);
      }),
      borderColor: colors[i],
      backgroundColor: colors[i] + '30',
      fill: false,
      tension: 0.3
    }));

    res.json({
      success: true,
      data: {
        type: type || 'line',
        lines,
        processes,
        dates,
        datasets,
        filterId: id || ''
      }
    });
  } catch (e) {
    console.error('[dashboard] capacity error:', e);
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// ==================== 获取产线和工序列表（供前端选择器使用） ====================
router.get('/filters', async (req, res) => {
  try {
    const schedules = await getConfirmedSchedules();

    const lineMap = {};
    const procMap = {};
    schedules.forEach(s => {
      if (!lineMap[s.line_id]) lineMap[s.line_id] = { id: s.line_id, name: s.line_name };
      if (!procMap[s.process_id]) procMap[s.process_id] = { id: s.process_id, name: s.process_name, seq: s.process_seq };
    });

    res.json({
      success: true,
      data: {
        lines: Object.values(lineMap),
        processes: Object.values(procMap).sort((a, b) => a.seq - b.seq)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// ==================== 辅助函数 ====================
function generateColors(count) {
  const base = [
    '#4f6ef7', '#34c759', '#ffa502', '#ff4757', '#a55eea',
    '#2ed573', '#ff6348', '#1e90ff', '#ff6b81', '#7bed9f',
    '#eccc68', '#ff9ff3', '#54a0ff', '#5f27cd', '#01a3a4',
    '#f368e0', '#ff9f43', '#00d2d3', '#ee5a24', '#0abde3'
  ];
  const result = [];
  for (let i = 0; i < count; i++) {
    if (i < base.length) {
      result.push(base[i]);
    } else {
      const hue = (i * 137.5) % 360;
      result.push(`hsl(${hue}, 70%, 55%)`);
    }
  }
  return result;
}

function darkenColor(hex) {
  // 简单降低亮度
  if (hex.startsWith('hsl')) return hex.replace('55%', '40%');
  let r, g, b;
  if (hex.length === 7) {
    r = parseInt(hex.slice(1, 3), 16);
    g = parseInt(hex.slice(3, 5), 16);
    b = parseInt(hex.slice(5, 7), 16);
  } else {
    r = g = b = 128;
  }
  r = Math.max(0, r - 40);
  g = Math.max(0, g - 40);
  b = Math.max(0, b - 40);
  return `rgb(${r},${g},${b})`;
}

module.exports = router;
module.exports.clearCache = clearCache;