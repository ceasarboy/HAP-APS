/**
 * 方案对比模块
 * 输入多套方案，输出排序后的对比数据
 * 支持静态指标和仿真指标
 */

// 对比维度和权重
const DIMENSIONS = {
  deliveryRate: { name: '交付率', weight: 0.30, higherIsBetter: true },
  capacityUtilization: { name: '产能利用率', weight: 0.20, higherIsBetter: true },
  changeoverCount: { name: '换线次数', weight: 0.15, higherIsBetter: false },
  totalScheduleDays: { name: '总排产天数', weight: 0.10, higherIsBetter: false },
  bottleneckUtilization: { name: '瓶颈利用率', weight: 0.15, higherIsBetter: true },
  wipCount: { name: '在制品数量', weight: 0.10, higherIsBetter: false }
};

// 仿真指标维度（仅当方案包含 simMetrics 时参与评分）
const SIM_DIMENSIONS = {
  simDeliveryRate: { name: '仿真交付率', weight: 0.25, higherIsBetter: true, source: 'deliveryRate' },
  simAvgDelay: { name: '仿真平均延迟', weight: 0.20, higherIsBetter: false, source: 'avgDelay' },
  simBottleneckUtil: { name: '仿真瓶颈利用率', weight: 0.15, higherIsBetter: true, source: 'bottleneckUtilization' },
  simRobustness: { name: '鲁棒性评分', weight: 0.20, higherIsBetter: true, source: 'robustnessScore' },
  simAvgUtilization: { name: '仿真资源利用率', weight: 0.10, higherIsBetter: true, source: 'avgResourceUtilization' },
  simMaxDelay: { name: '仿真最大延迟', weight: 0.10, higherIsBetter: false, source: 'maxDelay' }
};

/**
 * 对比多套方案
 * @param {Object} plans - { key: { name, schedules, metrics, simMetrics? } }
 * @returns 排序后的对比结果
 */
function compare(plans) {
  const keys = Object.keys(plans);
  if (keys.length === 0) return { dimensions: DIMENSIONS, results: [], best: null };

  // 检测是否有仿真指标
  const hasSimMetrics = keys.some(k => plans[k].simMetrics);

  // 合并维度：有仿真指标时使用仿真维度替代部分静态维度
  const activeDimensions = hasSimMetrics
    ? { ...DIMENSIONS, ...SIM_DIMENSIONS }
    : DIMENSIONS;

  // 收集所有指标值，用于归一化
  const metricValues = {};
  for (const dimKey of Object.keys(activeDimensions)) {
    metricValues[dimKey] = keys.map(k => getMetricValue(plans[k], dimKey));
  }

  // 计算每个方案每个维度的分数（0-100）
  const results = keys.map(key => {
    const plan = plans[key];
    const scores = {};
    let totalScore = 0;

    for (const dimKey of Object.keys(activeDimensions)) {
      const dim = activeDimensions[dimKey];
      const val = getMetricValue(plan, dimKey);
      const values = metricValues[dimKey];

      const min = Math.min(...values);
      const max = Math.max(...values);
      const range = max - min;

      let score;
      if (range === 0) {
        score = 100;
      } else {
        const normalized = (val - min) / range;
        score = dim.higherIsBetter
          ? Math.round(normalized * 100)
          : Math.round((1 - normalized) * 100);
      }

      scores[dimKey] = score;
      totalScore += score * dim.weight;
    }

    totalScore = Math.round(totalScore);

    const result = {
      key,
      name: plan.name,
      metrics: plan.metrics,
      scores,
      totalScore,
      scheduleCount: plan.schedules.length
    };

    // 附带仿真指标
    if (plan.simMetrics) {
      result.simMetrics = plan.simMetrics;
    }

    return result;
  });

  // 按总分降序
  results.sort((a, b) => b.totalScore - a.totalScore);

  return {
    dimensions: activeDimensions,
    hasSimMetrics,
    results,
    best: results[0]?.key || null,
    recommendation: results.length > 0
      ? `推荐方案：${results[0].name}（综合得分 ${results[0].totalScore}）`
      : ''
  };
}

/**
 * 获取方案在某个维度的指标值
 * 仿真维度从 simMetrics 中读取，静态维度从 metrics 中读取
 */
function getMetricValue(plan, dimKey) {
  const simDim = SIM_DIMENSIONS[dimKey];
  if (simDim && plan.simMetrics) {
    return plan.simMetrics[simDim.source] || 0;
  }
  return plan.metrics[dimKey] || 0;
}

module.exports = { compare, DIMENSIONS, SIM_DIMENSIONS };
