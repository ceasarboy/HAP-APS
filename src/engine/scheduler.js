const hapReader = require('./hapReader');
const comparer = require('./comparer');
const db = require('./db');
const simulator = require('./simulator');
const { geneticStrategy } = require('./geneticStrategy');

// 九种排产策略
const STRATEGIES = {
  forward: {
    key: 'forward',
    name: '正向排程',
    description: '从物料齐套日开始，尽早安排生产'
  },
  backward: {
    key: 'backward',
    name: '逆向排程',
    description: '从交付日倒推，最晚开始生产'
  },
  priority: {
    key: 'priority',
    name: '优先级排程',
    description: '按紧急度+计划数量综合排序'
  },
  bottleneck: {
    key: 'bottleneck',
    name: '瓶颈优先',
    description: '优先排瓶颈工序，非瓶颈工序适应瓶颈节奏'
  },
  minSetup: {
    key: 'minSetup',
    name: '最小换线',
    description: '同产线上同产品连续排产，减少换线次数'
  },
  capacityBalance: {
    key: 'capacityBalance',
    name: '产能均衡',
    description: '尽量均匀分配产线负荷'
  },
  deliveryFirst: {
    key: 'deliveryFirst',
    name: '交付优先',
    description: '以交付率为首要目标，允许适当超负荷'
  },
  combined: {
    key: 'combined',
    name: '综合策略',
    description: '综合考虑交付、产能、换线的平衡策略'
  },
  genetic: {
    key: 'genetic',
    name: '遗传算法',
    description: '用遗传算法搜索最优MPS排序组合'
  }
};

/**
 * 生成唯一任务ID
 */
function generateTaskId() {
  return `TASK-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
}

/**
 * 获取日期字符串 YYYY-MM-DD
 */
function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 日期加天数
 */
function addDays(dateStr, n) {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}

/**
 * 解析MPS行数据
 */
function parseMps(r) {
  const productName = hapReader.rN(r.pp_product);
  const mainLine = hapReader.rN(r.pp_line);
  const planQty = parseInt(r.pp_plan_qty) || 0;
  const materialReadyDate = r['6a02b97b3306dca13c3c6561'] || '';
  const deliveryDate = r.pp_verified_time || '';
  const priority = (r.pp_priority || '中').trim();

  let startDate = materialReadyDate ? addDays(materialReadyDate, 1) : fmtDate(new Date());
  const endDate = deliveryDate ? deliveryDate.split(' ')[0] : addDays(startDate, 30);

  const daysToDelivery = Math.max(0, Math.ceil((new Date(endDate) - new Date(startDate)) / 86400000));
  const isUrgent = daysToDelivery < 7;

  return {
    rowId: r.rowid,
    code: r.pp_code || '',
    productName,
    productId: hapReader.rS(r.pp_product),
    mainLine,
    planQty,
    materialReadyDate,
    deliveryDate: endDate,
    startDate,
    isUrgent,
    daysToDelivery,
    priority
  };
}

/**
 * 正向排程策略
 * 从物料齐套日开始，尽早安排每个工序
 */
async function forwardStrategy(data, mpsList, options) {
  return scheduleCore(data, mpsList, { ...options, direction: 'forward', sortField: 'startDate' });
}

/**
 * 逆向排程策略
 * 从交付日倒推，尽量晚开始
 */
async function backwardStrategy(data, mpsList, options) {
  return scheduleCore(data, mpsList, { ...options, direction: 'backward', sortField: 'deliveryDate' });
}

/**
 * 优先级排程策略
 * 按紧急度+数量排序
 */
async function priorityStrategy(data, mpsList, options) {
  const sorted = [...mpsList].sort((a, b) => {
    if (a.isUrgent !== b.isUrgent) return a.isUrgent ? -1 : 1;
    return b.planQty - a.planQty;
  });
  return scheduleCore(data, sorted, { ...options, direction: 'forward', sortField: 'priority' });
}

/**
 * 瓶颈优先策略
 * 先排瓶颈工序，非瓶颈工序围绕瓶颈排
 */
async function bottleneckStrategy(data, mpsList, options) {
  return scheduleCore(data, mpsList, { ...options, direction: 'forward', bottleneckFirst: true, sortField: 'bottleneck' });
}

/**
 * 最小换线策略
 * 同产线同产品尽量连续排
 */
async function minSetupStrategy(data, mpsList, options) {
  // 按产品+产线分组排序
  const sorted = [...mpsList].sort((a, b) => {
    const lineCmp = (a.mainLine || '').localeCompare(b.mainLine || '');
    if (lineCmp !== 0) return lineCmp;
    return (a.productName || '').localeCompare(b.productName || '');
  });
  return scheduleCore(data, sorted, { ...options, direction: 'forward', groupByLine: true, sortField: 'minSetup' });
}

/**
 * 产能均衡策略
 * 轮询分配产线避免集中
 */
async function capacityBalanceStrategy(data, mpsList, options) {
  return scheduleCore(data, mpsList, { ...options, direction: 'forward', balanceLoad: true, sortField: 'capacityBalance' });
}

/**
 * 交付优先策略
 * 以交付率为首要目标
 */
async function deliveryFirstStrategy(data, mpsList, options) {
  const sorted = [...mpsList].sort((a, b) => {
    if (a.daysToDelivery !== b.daysToDelivery) return a.daysToDelivery - b.daysToDelivery;
    return b.planQty - a.planQty;
  });
  return scheduleCore(data, sorted, { ...options, direction: 'forward', allowOverload: true, sortField: 'deliveryFirst' });
}

/**
 * 综合策略
 * 综合考虑交付、产能、瓶颈
 */
async function combinedStrategy(data, mpsList, options) {
  const sorted = [...mpsList].sort((a, b) => {
    const scoreA = (a.isUrgent ? 3 : 0) + Math.min(a.daysToDelivery / 3, 5) + a.planQty / 100;
    const scoreB = (b.isUrgent ? 3 : 0) + Math.min(b.daysToDelivery / 3, 5) + b.planQty / 100;
    return scoreB - scoreA;
  });
  return scheduleCore(data, sorted, { ...options, direction: 'forward', bottleneckFirst: true, balanceLoad: true, sortField: 'combined' });
}

// 策略函数映射
const strategyFnMap = {
  forward: forwardStrategy,
  backward: backwardStrategy,
  priority: priorityStrategy,
  bottleneck: bottleneckStrategy,
  minSetup: minSetupStrategy,
  capacityBalance: capacityBalanceStrategy,
  deliveryFirst: deliveryFirstStrategy,
  combined: combinedStrategy,
  genetic: geneticStrategy
};

/**
 * 查找产线生产计划rowId
 * 产线生产计划表通过 MPS + 工序 定位，没有直接产线字段
 * 优先按 MPS ID + 工序ID 精确匹配，退而按 MPS ID 匹配取第一个
 */
function findLplanRowId(lplanMap, lplanByMps, mpsId, processId) {
  if (!mpsId) return '';
  // 精确匹配：MPS + 工序
  const key = `${mpsId}_${processId}`;
  if (lplanMap[key] && lplanMap[key].length > 0) return lplanMap[key][0];
  // 退而匹配：MPS 下任意工序
  if (lplanByMps[mpsId] && lplanByMps[mpsId].length > 0) return lplanByMps[mpsId][0].rowId;
  return '';
}

/**
 * 根据优先级判断某日期是否可排产
 * 紧急：周六周日都可排
 * 高：周六可排，周日不可排
 * 其他（中/低）：周六周日都不可排
 *
 * 日历isWorkday字段存储选项key:
 *   工作日: 8f0132fe-8657-4693-a8b9-8d82415e250f
 *   节假日: 3583037c-9312-4d3c-8b4a-927f69dcbf23
 */
const HOLIDAY_KEY = '3583037c-9312-4d3c-8b4a-927f69dcbf23';

function canScheduleOnDate(dateStr, priority, cal) {
  const d = new Date(dateStr);
  const dow = d.getDay(); // 0=周日, 6=周六

  // 先检查日历是否明确标记为节假日（如法定假日、设备维护等）
  const calIsOff = cal && cal.isWorkday === HOLIDAY_KEY;

  if (dow === 0) {
    // 周日：只有紧急可排
    if (priority === '紧急') return !calIsOff;
    return false;
  }
  if (dow === 6) {
    // 周六：紧急和高可排
    if (priority === '紧急' || priority === '高') return !calIsOff;
    return false;
  }
  // 工作日：看日历
  return !calIsOff;
}

/**
 * 核心排产算法
 * 按工序顺序逐个排产，支持流水线：前道工序当天完成的数量，后道工序第二天才能消耗
 *
 * 规则：
 * - 读取产品工艺路线，按工序顺序(seq 1→N)逐个排产
 * - 第1道工序：从startDate开始，每天排产直到总量完成
 * - 第N道工序(N>1)：从前道工序第一次有产出的第二天开始
 *   每天可排数量 = 前道工序截至昨天累计完成 - 本道工序已排数量
 * - 优先级高的MPS先排，优先占用产能
 * - 排产数量向下取整为整数
 */
function scheduleCore(data, mpsList, options) {
  const { direction, bottleneckFirst, groupByLine, balanceLoad, allowOverload } = options;
  const { calMap, productProcessMap, lpcByProcess, dschedSet, lplanMap, lplanByMps, completedMap } = data;

  const schedules = [];
  const calOccupied = {}; // 追踪产能占用

  // 不从scheduledQty初始化，因为排产会重新生成所有日排产数据
  // 旧的scheduledQty是上次确认上传的数据，会在确认上传时被覆盖

  // 瓶颈优先：标记瓶颈工序，先分配
  const bottleneckProcesses = new Set();
  if (bottleneckFirst) {
    for (const procName in lpcByProcess) {
      if (lpcByProcess[procName].some(cfg => cfg.isBottleneck)) {
        bottleneckProcesses.add(procName);
      }
    }
  }

  // 诊断：记录可用的产品名称和工序名称
  const availableProducts = Object.keys(productProcessMap);
  const availableProcesses = Object.keys(lpcByProcess);
  console.log(`[scheduler] 可用产品: ${availableProducts.join(', ')}`);
  console.log(`[scheduler] 可用工序(产线工艺配置): ${availableProcesses.join(', ')}`);

  for (const mps of mpsList) {
    const productProc = productProcessMap[mps.productName];

    if (!productProc || productProc.length === 0) {
      console.warn(`[scheduler] MPS ${mps.code} 跳过: 产品"${mps.productName}"无工艺路线，可用产品=[${availableProducts.join(', ')}]`);
      continue;
    }

    // 诊断：检查每道工序是否找到产线工艺配置
    const missingProcesses = [];
    for (const step of productProc) {
      if (!lpcByProcess[step.processName] || lpcByProcess[step.processName].length === 0) {
        missingProcesses.push(step.processName);
      }
    }
    if (missingProcesses.length > 0) {
      console.warn(`[scheduler] MPS ${mps.code} 工序无产线配置: [${missingProcesses.join(', ')}]，可用工序=[${availableProcesses.join(', ')}]`);
    }

    // 瓶颈优先时，对工序排序：瓶颈先排
    let procSteps = [...productProc];
    if (bottleneckFirst && bottleneckProcesses.size > 0) {
      procSteps.sort((a, b) => {
        const aBottleneck = bottleneckProcesses.has(a.processName) ? 1 : 0;
        const bBottleneck = bottleneckProcesses.has(b.processName) ? 1 : 0;
        return bBottleneck - aBottleneck || a.seq - b.seq;
      });
    }

    // 为每道工序选产线
    const stepCfgs = procSteps.map(step => {
      const cfgList = lpcByProcess[step.processName];
      if (!cfgList || cfgList.length === 0) return null;

      let chosenCfg;
      if (groupByLine && mps.mainLine) {
        chosenCfg = cfgList.find(c => c.lineName === mps.mainLine) || cfgList[0];
      } else if (balanceLoad) {
        cfgList.sort((a, b) => {
          const aLoad = getLoadRatio(calMap, calOccupied, a);
          const bLoad = getLoadRatio(calMap, calOccupied, b);
          return aLoad - bLoad;
        });
        chosenCfg = cfgList[0];
      } else {
        chosenCfg = cfgList.find(c => c.lineName === mps.mainLine) || cfgList[0];
      }
      return { step, chosenCfg };
    }).filter(Boolean);

    if (stepCfgs.length === 0) {
      console.warn(`[scheduler] MPS ${mps.code} 跳过: 所有工序均无产线配置`);
      continue;
    }

    if (stepCfgs.length < procSteps.length) {
      const matched = stepCfgs.map(s => s.step.processName);
      const skipped = procSteps.filter(s => !matched.includes(s.processName)).map(s => s.processName);
      console.warn(`[scheduler] MPS ${mps.code} 部分工序无配置被跳过: [${skipped.join(', ')}]`);
    }

    const maxAllowedRatio = allowOverload ? 1.0 : 0.9;

    // 计算每道工序的剩余排产量 = 总需求量 - 已完成数量
    const completedByStep = {}; // { processId: completedQty }
    for (const step of procSteps) {
      const cKey = `${mps.rowId}_${step.processId}`;
      const completed = completedMap[cKey];
      completedByStep[step.processId] = completed ? completed.total : 0;
    }

    // 计算每道工序需要排产的剩余量
    // 第1道工序：remainingQty = planQty - completedQty
    // 后续工序：remainingQty = min(前道remainingQty, 本道planQty) - completedQty
    // 实际上每道工序都需要排满planQty，但已完成的部分不需要再排
    const remainingQtyByStep = {}; // { processId: remainingQty }
    for (const step of procSteps) {
      const completed = completedByStep[step.processId] || 0;
      const remaining = Math.max(0, mps.planQty - completed);
      remainingQtyByStep[step.processId] = remaining;
    }

    // 排产起始日期不应早于今天（未完成的量从今天开始补排）
    // 注意：使用本地时间，避免UTC时区导致日期偏差
    const today = fmtDate(new Date());

    // 逆向排产如果交付日期已过，退化为正向排产
    const effectiveDirection = (direction === 'backward' && mps.deliveryDate < today) ? 'forward' : direction;

    const totalQty = mps.planQty;
    const hasCompleted = Object.values(completedByStep).some(v => v > 0);
    if (hasCompleted) {
      console.log(`[scheduler] MPS ${mps.code} 已完成数量: ${Object.entries(completedByStep).map(([pid, q]) => `${pid}=${q}`).join(', ')}`);
      console.log(`[scheduler] MPS ${mps.code} 剩余排产: ${Object.entries(remainingQtyByStep).map(([pid, q]) => `${pid}=${q}`).join(', ')}`);
    }

    // 按工序顺序逐个排产，支持流水线
    // stepCompleted[si] = 工序si本次排产累计已排数量
    const stepCompleted = new Array(stepCfgs.length).fill(0);
    // stepFirstDoneDate[si] = 工序si最早有产出的日期（含历史完成）
    const stepFirstDoneDate = new Array(stepCfgs.length).fill('');
    // stepDailyOutput[si][date] = 工序si在date日的产出数量（含历史已完成）
    const stepDailyOutput = new Array(stepCfgs.length).fill(null).map(() => ({}));

    // 将历史已完成数量纳入stepDailyOutput和stepFirstDoneDate
    for (let si = 0; si < stepCfgs.length; si++) {
      const { step } = stepCfgs[si];
      const cKey = `${mps.rowId}_${step.processId}`;
      const completed = completedMap[cKey];
      if (completed && completed.byDate) {
        for (const d in completed.byDate) {
          stepDailyOutput[si][d] = completed.byDate[d];
          // 记录最早产出日期
          if (!stepFirstDoneDate[si] || d < stepFirstDoneDate[si]) {
            stepFirstDoneDate[si] = d;
          }
        }
      }
    }

    for (let si = 0; si < stepCfgs.length; si++) {
      const { step, chosenCfg } = stepCfgs[si];
      const remainingQty = remainingQtyByStep[step.processId];

      // 如果本道工序已全部完成，跳过
      if (remainingQty <= 0) {
        console.log(`[scheduler] MPS ${mps.code} 工序 ${step.processName} 已全部完成(${completedByStep[step.processId]}/${totalQty})，跳过`);
        continue;
      }

      // 确定本道工序的开始日期
      let currentDate;
      if (si === 0) {
        // 第1道工序
        if (effectiveDirection === 'backward') {
          // 逆向排产：从交付日期开始倒推
          currentDate = mps.deliveryDate;
        } else {
          // 正向排产：从startDate开始，但不早于今天
          currentDate = mps.startDate < today ? today : mps.startDate;
        }
      } else {
        // 后续工序
        if (stepFirstDoneDate[si - 1]) {
          if (effectiveDirection === 'backward') {
            // 逆向排产：从前道工序首次产出日期的前一天开始
            const dayBeforePrev = addDays(stepFirstDoneDate[si - 1], -1);
            currentDate = dayBeforePrev < today ? today : dayBeforePrev;
          } else {
            // 正向排产：从前道工序首次产出日期的第二天开始
            const nextAfterPrev = addDays(stepFirstDoneDate[si - 1], 1);
            currentDate = nextAfterPrev < today ? today : nextAfterPrev;
          }
        } else {
          // 前道工序无产出（无历史完成也无本次排产），无法排产
          console.log(`[scheduler] MPS ${mps.code} 工序 ${step.processName}: 前道工序无产出，跳过`);
          break;
        }
      }

      const maxDays = 365;
      let dayCount = 0;

      // 排完本道工序的剩余数量
      while (stepCompleted[si] < remainingQty && dayCount < maxDays) {
        const calKey = `${chosenCfg.lineId}_${chosenCfg.processId}_${currentDate}`;
        const cal = calMap[calKey];

        const isWorkday = canScheduleOnDate(currentDate, mps.priority, cal);
        const effectiveCapacity = cal ? cal.effectiveCapacity : (chosenCfg.dailyCapacity || 100);

        if (isWorkday && effectiveCapacity > 0) {
          const occupied = calOccupied[calKey] || 0;
          const maxAllowed = Math.floor(effectiveCapacity * maxAllowedRatio);
          const capacityAvailable = Math.max(0, maxAllowed - occupied);

          if (capacityAvailable > 0) {
            let availableForStep;
            if (si === 0) {
              // 第1道工序：可排 = 剩余量 - 本次已排
              availableForStep = remainingQty - stepCompleted[si];
            } else {
              // 后续工序：依赖前道工序产出
              const prevCompletedQty = completedByStep[step.processId] || 0;
              if (effectiveDirection === 'backward') {
                // 逆向排产：可排 = 前道工序从明天起累计产出(含历史完成) - 本道已完成 - 本次已排
                const nextDate = addDays(currentDate, 1);
                let prevCumulative = 0;
                for (const d in stepDailyOutput[si - 1]) {
                  if (d >= nextDate) {
                    prevCumulative += stepDailyOutput[si - 1][d];
                  }
                }
                availableForStep = prevCumulative - prevCompletedQty - stepCompleted[si];
              } else {
                // 正向排产：可排 = 前道工序截至昨天累计产出(含历史完成) - 本道已完成 - 本次已排
                const prevDate = addDays(currentDate, -1);
                let prevCumulative = 0;
                for (const d in stepDailyOutput[si - 1]) {
                  if (d <= prevDate) {
                    prevCumulative += stepDailyOutput[si - 1][d];
                  }
                }
                availableForStep = prevCumulative - prevCompletedQty - stepCompleted[si];
              }
            }

            if (availableForStep > 0) {
              const qty = Math.floor(Math.min(availableForStep, capacityAvailable, remainingQty - stepCompleted[si]));

              if (qty > 0) {
                schedules.push({
                  mpsId: mps.rowId,
                  mpsCode: mps.code,
                  mpsName: mps.code,
                  productId: mps.productId,
                  productName: mps.productName,
                  priority: mps.priority,
                  lineId: chosenCfg.lineId,
                  lineName: chosenCfg.lineName,
                  processId: step.processId,
                  processName: step.processName,
                  processSeq: step.seq,
                  date: currentDate,
                  dailyQty: qty,
                  calRowId: cal ? cal.calRowId : '',
                  lpcRowId: chosenCfg.rowId || '',
                  lplanRowId: findLplanRowId(lplanMap, lplanByMps, mps.rowId, step.processId),
                  capacityRate: cal ? cal.rate : 0,
                  dailyCapacity: effectiveCapacity,
                  isOverload: qty > effectiveCapacity * 0.9 ? 1 : 0
                });

                calOccupied[calKey] = occupied + qty;
                stepCompleted[si] += qty;
                stepDailyOutput[si][currentDate] = (stepDailyOutput[si][currentDate] || 0) + qty;

                if (!stepFirstDoneDate[si]) stepFirstDoneDate[si] = currentDate;
              }
            }
          }
        }

        // 推进日期
        currentDate = effectiveDirection === 'backward'
          ? addDays(currentDate, -1)
          : addDays(currentDate, 1);
        dayCount++;
      }

      if (stepCompleted[si] < remainingQty) {
        console.warn(`[scheduler] MPS ${mps.code} 工序 ${step.processName}: 仅排产 ${stepCompleted[si]}/${remainingQty}，可能产能不足`);
      }
    }
  }

  return { schedules, calOccupied };
}

function getLoadRatio(calMap, calOccupied, cfg) {
  let totalCap = 0;
  let totalOcc = 0;
  for (const key in calMap) {
    if (key.startsWith(`${cfg.lineId}_${cfg.processId}_`)) {
      totalCap += calMap[key].effectiveCapacity || 0;
      totalOcc += calOccupied[key] || 0;
    }
  }
  return totalCap > 0 ? totalOcc / totalCap : 0;
}

/**
 * 计算方案的指标
 */
function calculateMetrics(schedules, mpsList, data) {
  const totalMps = mpsList.length;
  const uniqueMpsIds = new Set(schedules.map(s => s.mpsId));

  // 交付率：在交付日期前完成最后工序的MPS比例
  let onTimeCount = 0;
  const mpsLastProcess = {};
  schedules.forEach(s => {
    const key = s.mpsId;
    if (!mpsLastProcess[key] || s.processSeq > mpsLastProcess[key].processSeq) {
      mpsLastProcess[key] = s;
    }
  });

  mpsList.forEach(mps => {
    const lastProc = mpsLastProcess[mps.rowId];
    if (lastProc && lastProc.date <= mps.deliveryDate) {
      onTimeCount++;
    }
  });
  const deliveryRate = totalMps > 0 ? onTimeCount / totalMps : 0;

  // 产能利用率：分母仅统计被排产的产线-工序组合的产能
  let totalCapacity = 0;
  let totalScheduled = 0;
  const scheduledLineProcessDates = new Set();
  schedules.forEach(s => {
    totalScheduled += s.dailyQty;
    scheduledLineProcessDates.add(`${s.lineId}_${s.processId}_${s.date}`);
  });

  for (const key of scheduledLineProcessDates) {
    const cal = data.calMap[key];
    if (cal && cal.isWorkday !== HOLIDAY_KEY) {
      totalCapacity += cal.effectiveCapacity || 0;
    }
  }
  const capacityUtilization = totalCapacity > 0 ? totalScheduled / totalCapacity : 0;

  // 换线次数：同一产线上相邻日期的产品/工序切换次数
  let changeoverCount = 0;
  const lineSchedules = {};
  schedules.forEach(s => {
    const lineKey = s.lineId;
    if (!lineSchedules[lineKey]) lineSchedules[lineKey] = [];
    lineSchedules[lineKey].push(s);
  });

  for (const lineKey in lineSchedules) {
    const lineScheds = lineSchedules[lineKey].sort((a, b) => a.date.localeCompare(b.date));
    let prevProduct = '';
    let prevProcess = '';
    for (const s of lineScheds) {
      if (prevProduct && (s.productName !== prevProduct || s.processName !== prevProcess)) {
        changeoverCount++;
      }
      prevProduct = s.productName;
      prevProcess = s.processName;
    }
  }

  // 总排产天数
  const allDates = new Set(schedules.map(s => s.date));
  const totalScheduleDays = allDates.size;

  // 瓶颈利用率
  let bottleneckUtilization = 0;
  const bottleneckProcesses = new Set();
  for (const procName in data.lpcByProcess) {
    if (data.lpcByProcess[procName].some(cfg => cfg.isBottleneck)) {
      bottleneckProcesses.add(procName);
    }
  }
  if (bottleneckProcesses.size > 0) {
    let bottleneckScheduled = 0;
    let bottleneckCapacity = 0;
    schedules.forEach(s => {
      if (bottleneckProcesses.has(s.processName)) {
        bottleneckScheduled += s.dailyQty;
      }
    });
    for (const key in data.calMap) {
      const cal = data.calMap[key];
      // 简化：统计所有瓶颈工序相关日历的产能
      for (const bp of bottleneckProcesses) {
        if (key.includes(bp)) {
          bottleneckCapacity += cal.effectiveCapacity || 0;
          break;
        }
      }
    }
    bottleneckUtilization = bottleneckCapacity > 0 ? bottleneckScheduled / bottleneckCapacity : 0;
  }

  // 在制品数量（同时进行的MPS数）
  const wipCount = uniqueMpsIds.size;

  return {
    deliveryRate: Math.round(deliveryRate * 10000) / 100,
    capacityUtilization: Math.round(capacityUtilization * 10000) / 100,
    changeoverCount,
    totalScheduleDays,
    bottleneckUtilization: Math.round(bottleneckUtilization * 10000) / 100,
    wipCount,
    totalMps,
    completedMps: uniqueMpsIds.size
  };
}

/**
 * 排产前同步明道云数据（委托给sync模块）
 * 1. 同步产线生产计划到本地缓存
 * 2. 同步日排产：删除失效、更新缓存、构建已完成数量映射
 *
 * @returns {{ completedMap, syncInfo }}
 */
async function syncBeforeSchedule() {
  const sync = require('./sync');
  return sync.syncAll();
}

/**
 * 主入口：执行所有策略的排产
 * @param {Object} options
 * @param {string[]} options.mpsIds - MPS ID列表（可选，不过滤则全部排）
 * @param {string[]} options.strategies - 策略key列表（可选，不传则全部8种）
 * @param {string} options.fromDate - 开始日期
 * @param {string} options.toDate - 结束日期
 * @returns {{ taskId, plans, comparison }}
 */
async function scheduleAll(options = {}) {
  const taskId = generateTaskId();
  const startTime = Date.now();

  console.log(`[scheduler] 任务 ${taskId} 开始排产...`);

  // a. 排产前先同步明道云数据（删除失效、读取已完成数量）
  const { completedMap: syncedCompletedMap, syncInfo } = await syncBeforeSchedule();
  console.log(`[scheduler] 同步完成: 总${syncInfo.totalRows}条, 删除失效${syncInfo.expiredDeleted}条, 活跃${syncInfo.activeRows}条, 已完成工序${syncInfo.completedProcesses}个`);

  // b. 从hapReader读取基础数据
  const data = await hapReader.readAll(options);
  // 用同步后的completedMap覆盖hapReader中的（仅当sync有数据时）
  // sync模块从本地缓存构建，hapReader从明道云实时读取
  if (Object.keys(syncedCompletedMap).length > 0) {
    data.completedMap = syncedCompletedMap;
  }

  const mpsList = data.mpsRows.map(parseMps);

  if (mpsList.length === 0) {
    return { taskId, plans: {}, comparison: {}, error: '没有可排产的MPS数据' };
  }

  console.log(`[scheduler] 共 ${mpsList.length} 条MPS待排产`);

  // b. 识别瓶颈工序
  const bottleneckSet = new Set();
  for (const procName in data.lpcByProcess) {
    if (data.lpcByProcess[procName].some(cfg => cfg.isBottleneck)) {
      bottleneckSet.add(procName);
    }
  }
  console.log(`[scheduler] 识别瓶颈工序: ${[...bottleneckSet].join(', ') || '无'}`);

  // c. 确定策略列表
  const strategyKeys = options.strategies || Object.keys(STRATEGIES);
  const activeStrategies = strategyKeys.filter(k => STRATEGIES[k]);

  // 并行运行所有策略
  const strategyResults = {};
  const strategyPromises = activeStrategies.map(async (key) => {
    const fn = strategyFnMap[key];
    if (!fn) return;
    const result = await fn(data, mpsList, options);
    const metrics = calculateMetrics(result.schedules, mpsList, data);
    strategyResults[key] = {
      name: STRATEGIES[key].name,
      schedules: result.schedules,
      metrics,
      gaMeta: result.gaMeta || undefined
    };
    console.log(`[scheduler] 策略 [${STRATEGIES[key].name}] 完成，排产 ${result.schedules.length} 条`);
  });

  await Promise.all(strategyPromises);

  // d. 收集所有方案
  const plans = {};
  for (const key of activeStrategies) {
    if (strategyResults[key]) {
      plans[key] = strategyResults[key];
    }
  }

  // e. 仿真验证（可选，通过 simulate 选项启用）
  if (options.simulate) {
    console.log(`[scheduler] 开始仿真验证...`);
    const simOptions = {
      runs: options.simulateRuns || 1,
      capacityVariation: options.capacityVariation || 0,
      trackWip: options.trackWip || false,
      seed: options.simulateSeed || 42
    };
    for (const key in plans) {
      const plan = plans[key];
      const simResult = simulator.simulate(plan.schedules, data, mpsList, simOptions);
      plan.simMetrics = simResult;
      console.log(`[scheduler] 策略 [${plan.name}] 仿真完成: 交付率=${simResult.deliveryRate}%, 平均延迟=${simResult.avgDelay}天`);
    }
  }

  // f. 保存到本地SQLite缓存
  saveToCache(taskId, plans, mpsList);

  // g. 对比
  const comparison = comparer.compare(plans);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[scheduler] 任务 ${taskId} 完成，耗时 ${elapsed}s`);

  return { taskId, plans, comparison, elapsed, syncInfo };
}

/**
 * 排产+对比（scheduleAll的别名，语义更清晰）
 */
async function scheduleAndCompare(options) {
  return scheduleAll(options);
}

/**
 * 保存方案到SQLite
 */
function saveToCache(taskId, plans, mpsList) {
  db.run(`CREATE TABLE IF NOT EXISTS aps_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT UNIQUE NOT NULL,
    mps_count INTEGER DEFAULT 0,
    status TEXT DEFAULT 'completed',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS aps_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    strategy_key TEXT NOT NULL,
    strategy_name TEXT DEFAULT '',
    metrics TEXT DEFAULT '{}',
    schedules_count INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS aps_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    strategy_key TEXT NOT NULL,
    mps_id TEXT DEFAULT '',
    mps_code TEXT DEFAULT '',
    product_id TEXT DEFAULT '',
    product_name TEXT DEFAULT '',
    line_id TEXT DEFAULT '',
    line_name TEXT DEFAULT '',
    process_id TEXT DEFAULT '',
    process_name TEXT DEFAULT '',
    process_seq INTEGER DEFAULT 0,
    schedule_date TEXT DEFAULT '',
    daily_qty INTEGER DEFAULT 0,
    cal_row_id TEXT DEFAULT '',
    lpc_row_id TEXT DEFAULT '',
    lplan_row_id TEXT DEFAULT '',
    capacity_rate REAL DEFAULT 0,
    daily_capacity REAL DEFAULT 0,
    is_overload INTEGER DEFAULT 0,
    priority TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run('INSERT INTO aps_tasks (task_id, mps_count) VALUES (?, ?)', [taskId, mpsList.length]);

  for (const key in plans) {
    const plan = plans[key];
    db.run('INSERT INTO aps_plans (task_id, strategy_key, strategy_name, metrics, schedules_count) VALUES (?, ?, ?, ?, ?)',
      [taskId, key, plan.name, JSON.stringify(plan.metrics), plan.schedules.length]);

    for (const s of plan.schedules) {
      db.run(`INSERT INTO aps_schedules (task_id, strategy_key, mps_id, mps_code, product_id, product_name, line_id, line_name, process_id, process_name, process_seq, schedule_date, daily_qty, cal_row_id, lpc_row_id, lplan_row_id, capacity_rate, daily_capacity, is_overload, priority)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [taskId, key, s.mpsId, s.mpsCode, s.productId || '', s.productName, s.lineId || '', s.lineName, s.processId || '', s.processName, s.processSeq, s.date, s.dailyQty, s.calRowId || '', s.lpcRowId || '', s.lplanRowId || '', s.capacityRate, s.dailyCapacity || 0, s.isOverload || 0, s.priority || '']);
    }
  }

  db.save();
}

/**
 * 从缓存加载任务
 */
function loadFromCache(taskId) {
  const task = db.queryOne('SELECT * FROM aps_tasks WHERE task_id = ?', [taskId]);
  if (!task) return null;

  const planRows = db.queryAll('SELECT * FROM aps_plans WHERE task_id = ?', [taskId]);
  const plans = {};
  for (const p of planRows) {
    const schedules = db.queryAll('SELECT * FROM aps_schedules WHERE task_id = ? AND strategy_key = ?',
      [taskId, p.strategy_key]);
    plans[p.strategy_key] = {
      name: p.strategy_name,
      metrics: JSON.parse(p.metrics || '{}'),
      schedules: schedules.map(s => ({
        mpsId: s.mps_id,
        mpsCode: s.mps_code,
        productId: s.product_id,
        productName: s.product_name,
        lineId: s.line_id,
        lineName: s.line_name,
        processId: s.process_id,
        processName: s.process_name,
        processSeq: s.process_seq,
        date: s.schedule_date,
        dailyQty: s.daily_qty,
        calRowId: s.cal_row_id,
        lpcRowId: s.lpc_row_id,
        lplanRowId: s.lplan_row_id,
        capacityRate: s.capacity_rate,
        dailyCapacity: s.daily_capacity,
        isOverload: s.is_overload,
        priority: s.priority
      }))
    };
  }

  return { taskId, plans, task };
}

module.exports = { scheduleAll, scheduleAndCompare, loadFromCache, STRATEGIES, generateTaskId, _scheduleCore: scheduleCore, _calculateMetrics: calculateMetrics };