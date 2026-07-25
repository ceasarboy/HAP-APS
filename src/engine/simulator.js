/**
 * 仿真引擎模块（基于 discrete-sim）
 *
 * 职责：
 * 1. 将 scheduleCore 的排产方案"回放"到离散事件仿真模型中
 * 2. 支持加入随机扰动（产能波动、设备停机等）验证方案鲁棒性
 * 3. 收集仿真指标：交付率、延迟分布、WIP曲线、资源利用率、缓冲区水位
 *
 * 仿真时间单位：天（1个时间单位 = 1天）
 */

const { Simulation, Resource, Buffer, timeout } = require('discrete-sim');

/**
 * 日期字符串转天数偏移（相对于基准日期）
 */
function dateToDay(dateStr, baseDate) {
  return Math.round((new Date(dateStr) - new Date(baseDate)) / 86400000);
}

/**
 * 运行仿真验证
 *
 * @param {Object} schedules - scheduleCore 的排产结果数组
 * @param {Object} data - 基础数据（calMap, productProcessMap, lpcByProcess 等）
 * @param {Object} mpsList - MPS列表
 * @param {Object} options - 仿真选项
 * @param {number} options.runs - 仿真次数（默认1，确定性回放）
 * @param {number} options.capacityVariation - 产能波动幅度（0-1，默认0表示无波动）
 * @param {boolean} options.trackWip - 是否追踪WIP随时间变化（默认false）
 * @param {number} options.seed - 随机种子（默认42）
 * @returns {Object} 仿真指标
 */
function simulate(schedules, data, mpsList, options = {}) {
  const {
    runs = 1,
    capacityVariation = 0,
    trackWip = false,
    seed = 42
  } = options;

  const allRunResults = [];

  for (let run = 0; run < runs; run++) {
    const result = runSimulation(schedules, data, mpsList, {
      capacityVariation,
      trackWip,
      seed: seed + run
    });
    allRunResults.push(result);
  }

  if (runs === 1) {
    return allRunResults[0];
  }

  return aggregateResults(allRunResults);
}

/**
 * 执行单次仿真
 */
function runSimulation(schedules, data, mpsList, options) {
  const { capacityVariation, trackWip, seed } = options;

  // 伪随机数生成器（简单LCG）
  let rngState = seed;
  function random() {
    rngState = (rngState * 1664525 + 1013904223) & 0x7fffffff;
    return rngState / 0x7fffffff;
  }

  const sim = new Simulation();

  if (schedules.length === 0) {
    return emptyResult();
  }

  // 确定仿真时间范围
  const allDates = schedules.map(s => s.date).sort();
  const baseDate = allDates[0];
  const maxDate = allDates[allDates.length - 1];
  const endDay = dateToDay(maxDate, baseDate) + 2;

  // 构建产线资源：每个 (lineId_processId) 组合一个 Resource
  const resourceMap = {};
  // 手动追踪资源利用率：记录每个资源的总占用时间
  const resourceBusyTime = {};  // key → number (总占用天数)

  const lineProcessKeys = new Set();
  schedules.forEach(s => {
    lineProcessKeys.add(`${s.lineId}_${s.processId}`);
  });

  for (const key of lineProcessKeys) {
    resourceMap[key] = new Resource(sim, 1, { name: key });
    resourceBusyTime[key] = 0;
  }

  // 构建工序间缓冲区：每个 (mpsId_工序序号) 组合一个 Buffer
  const bufferMap = {};

  // 按 MPS 分组排产记录
  const mpsSchedules = {};
  schedules.forEach(s => {
    if (!mpsSchedules[s.mpsId]) mpsSchedules[s.mpsId] = [];
    mpsSchedules[s.mpsId].push(s);
  });

  // 为每个 MPS 的每道工序创建缓冲区
  for (const mpsId in mpsSchedules) {
    const steps = mpsSchedules[mpsId];
    const maxSeq = Math.max(...steps.map(s => s.processSeq || 0));
    for (let seq = 0; seq <= maxSeq; seq++) {
      const key = `${mpsId}_${seq}`;
      bufferMap[key] = new Buffer(sim, 999999, 0, { name: key });
    }
  }

  // 仿真指标收集
  const completedOrders = [];
  const wipTimeline = [];

  // 按 MPS 跟踪最后工序的完成情况
  // mpsLastStepCount[mpsId] = 最后工序的排产记录数
  // mpsLastStepDone[mpsId] = 已完成的最后工序排产记录数
  // mpsLastStepMaxDay[mpsId] = 最后工序最晚完成日
  const mpsLastStepCount = {};
  const mpsLastStepDone = {};
  const mpsLastStepMaxDay = {};

  for (const mpsId in mpsSchedules) {
    const steps = mpsSchedules[mpsId];
    const maxSeq = Math.max(...steps.map(s => s.processSeq || 0));
    const lastStepCount = steps.filter(s => s.processSeq === maxSeq).length;
    mpsLastStepCount[mpsId] = lastStepCount;
    mpsLastStepDone[mpsId] = 0;
    mpsLastStepMaxDay[mpsId] = 0;
  }

  // 为每个排产记录创建仿真进程
  for (const mpsId in mpsSchedules) {
    const steps = mpsSchedules[mpsId];
    const mps = mpsList.find(m => m.rowId === mpsId);
    // deliveryDay可能为负数（交付日期早于排产开始日期），clamp为0避免异常
    const rawDeliveryDay = mps ? dateToDay(mps.deliveryDate, baseDate) : endDay + 100;
    const deliveryDay = Math.max(0, rawDeliveryDay);

    steps.sort((a, b) => (a.processSeq || 0) - (b.processSeq || 0));

    steps.forEach((step, stepIdx) => {
      const resKey = `${step.lineId}_${step.processId}`;
      const resource = resourceMap[resKey];
      if (!resource) return;

      const startDay = dateToDay(step.date, baseDate);
      const prevBufferKey = stepIdx > 0 ? `${mpsId}_${steps[stepIdx - 1].processSeq}` : null;
      const thisBufferKey = `${mpsId}_${step.processSeq}`;

      // 产能波动
      let effectiveQty = step.dailyQty;
      if (capacityVariation > 0) {
        const variation = 1 + (random() * 2 - 1) * capacityVariation;
        effectiveQty = Math.max(1, Math.floor(step.dailyQty * variation));
      }

      const processTime = 1;  // 每条排产记录占1天

      // 判断是否最后工序
      const maxSeq = Math.max(...steps.map(s => s.processSeq || 0));
      const isLastStep = step.processSeq === maxSeq;

      sim.process((function (sd, qty, res, pBuf, tBuf, mpsId_, deliveryDay_, isLast, rKey) {
        return function* () {
          // 等到排产日期
          if (sd > 0) yield* timeout(sd);

          // 如果有前道工序缓冲区，等待物料可用
          if (pBuf) {
            const available = Math.min(qty, pBuf.level || 0);
            if (available > 0) {
              yield pBuf.get(available);
            }
          }

          // 请求产线资源
          yield res.request();

          // 记录加工开始时间（获得资源后）
          const processStart = sim.now;

          // 加工
          yield* timeout(processTime);

          // 释放产线
          res.release();

          // 记录实际占用时间（不含排队等待）
          resourceBusyTime[rKey] = (resourceBusyTime[rKey] || 0) + (sim.now - processStart);

          // 产出放入本道工序缓冲区
          if (tBuf) {
            yield tBuf.put(qty);
          }

          // 最后工序：跟踪完成进度
          if (isLast) {
            mpsLastStepDone[mpsId_] = (mpsLastStepDone[mpsId_] || 0) + 1;
            if (sim.now > (mpsLastStepMaxDay[mpsId_] || 0)) {
              mpsLastStepMaxDay[mpsId_] = sim.now;
            }
            // 所有最后工序排产记录都完成，标记MPS完成
            if (mpsLastStepDone[mpsId_] >= mpsLastStepCount[mpsId_]) {
              completedOrders.push({
                mpsId: mpsId_,
                completionDay: mpsLastStepMaxDay[mpsId_],
                deliveryDay: deliveryDay_,
                onTime: mpsLastStepMaxDay[mpsId_] <= deliveryDay_
              });
            }
          }
        };
      })(startDay, effectiveQty, resource, prevBufferKey ? bufferMap[prevBufferKey] : null, thisBufferKey ? bufferMap[thisBufferKey] : null, mpsId, deliveryDay, isLastStep, resKey));
    });
  }

  // WIP 追踪进程
  if (trackWip) {
    sim.process(function* () {
      for (let day = 0; day <= endDay; day++) {
        let totalBufferLevel = 0;
        for (const key in bufferMap) {
          totalBufferLevel += bufferMap[key].level || 0;
        }
        wipTimeline.push({ day, wipCount: totalBufferLevel });
        yield* timeout(1);
      }
    });
  }

  // 运行仿真
  sim.run();

  // 收集指标
  const totalOrders = mpsList.length;
  const onTimeCount = completedOrders.filter(o => o.onTime).length;
  const deliveryRate = totalOrders > 0 ? onTimeCount / totalOrders : 0;

  // 延迟分布
  const delays = completedOrders.map(o => Math.max(0, o.completionDay - o.deliveryDay));
  const avgDelay = delays.length > 0 ? delays.reduce((a, b) => a + b, 0) / delays.length : 0;
  const maxDelay = delays.length > 0 ? Math.max(...delays) : 0;

  // 资源利用率 = 总占用时间 / 仿真总时长
  const resourceUtilization = {};
  const simDuration = Math.max(sim.now, 1);
  for (const key in resourceMap) {
    const busyTime = resourceBusyTime[key] || 0;
    resourceUtilization[key] = Math.round((busyTime / simDuration) * 10000) / 100;
  }

  // 瓶颈利用率
  let bottleneckUtilization = 0;
  const bottleneckProcesses = new Set();
  if (data.lpcByProcess) {
    for (const procName in data.lpcByProcess) {
      if (data.lpcByProcess[procName].some(cfg => cfg.isBottleneck)) {
        bottleneckProcesses.add(procName);
      }
    }
  }
  if (bottleneckProcesses.size > 0) {
    let totalUtil = 0;
    let count = 0;
    for (const key in resourceUtilization) {
      for (const bp of bottleneckProcesses) {
        if (key.includes(bp)) {
          totalUtil += resourceUtilization[key];
          count++;
          break;
        }
      }
    }
    bottleneckUtilization = count > 0 ? totalUtil / count : 0;
  }

  // 平均资源利用率
  const utilValues = Object.values(resourceUtilization);
  const avgUtilization = utilValues.length > 0
    ? utilValues.reduce((a, b) => a + b, 0) / utilValues.length
    : 0;

  return {
    deliveryRate: Math.round(deliveryRate * 10000) / 100,
    avgDelay: Math.round(avgDelay * 100) / 100,
    maxDelay,
    avgResourceUtilization: Math.round(avgUtilization * 100) / 100,
    bottleneckUtilization: Math.round(bottleneckUtilization * 10000) / 100,
    completedOrders: completedOrders.length,
    totalOrders,
    wipTimeline,
    resourceUtilization,
    simEndTime: sim.now
  };
}

/**
 * 聚合多次仿真结果
 */
function aggregateResults(results) {
  if (results.length === 0) return emptyResult();
  if (results.length === 1) return results[0];

  const n = results.length;
  const avgDeliveryRate = results.reduce((s, r) => s + r.deliveryRate, 0) / n;
  const avgDelay = results.reduce((s, r) => s + r.avgDelay, 0) / n;
  const maxDelay = Math.max(...results.map(r => r.maxDelay));
  const avgUtil = results.reduce((s, r) => s + r.avgResourceUtilization, 0) / n;
  const avgBottleneck = results.reduce((s, r) => s + r.bottleneckUtilization, 0) / n;

  // 交付率标准差（鲁棒性指标）
  const deliveryRates = results.map(r => r.deliveryRate);
  const mean = deliveryRates.reduce((a, b) => a + b, 0) / n;
  const variance = deliveryRates.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  const deliveryRateStdDev = Math.sqrt(variance);

  // 鲁棒性评分：交付率均值高且标准差低 → 评分高
  const robustnessScore = Math.max(0, Math.round(mean - deliveryRateStdDev * 2));

  return {
    deliveryRate: Math.round(avgDeliveryRate * 100) / 100,
    deliveryRateStdDev: Math.round(deliveryRateStdDev * 100) / 100,
    robustnessScore,
    avgDelay: Math.round(avgDelay * 100) / 100,
    maxDelay,
    avgResourceUtilization: Math.round(avgUtil * 100) / 100,
    bottleneckUtilization: Math.round(avgBottleneck * 100) / 100,
    completedOrders: Math.round(results.reduce((s, r) => s + r.completedOrders, 0) / n),
    totalOrders: results[0].totalOrders,
    runs: n,
    wipTimeline: results[0].wipTimeline,
    resourceUtilization: results[0].resourceUtilization
  };
}

function emptyResult() {
  return {
    deliveryRate: 0,
    avgDelay: 0,
    maxDelay: 0,
    avgResourceUtilization: 0,
    bottleneckUtilization: 0,
    completedOrders: 0,
    totalOrders: 0,
    wipTimeline: [],
    resourceUtilization: {},
    simEndTime: 0
  };
}

module.exports = { simulate };
