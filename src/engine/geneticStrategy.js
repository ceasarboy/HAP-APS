/**
 * 遗传算法排产策略
 *
 * 染色体编码：每个MPS一个权重基因，GA搜索最优权重组合
 * 适应度：排产结果的交付率 + 产能利用率 + 换线惩罚
 * 流程：GA生成权重 → 按权重排序MPS → scheduleCore排产 → 计算适应度
 */
const {
  GeneticSearch,
  DescendingSortingStrategy,
  TournamentSelectionStrategy,
  SimplePhenomeCache
} = require('genetic-search');

/**
 * GA排产策略主函数
 */
async function geneticStrategy(data, mpsList, options) {
  const gaOptions = options.gaOptions || {};
  const populationSize = gaOptions.populationSize || 20;
  const generations = gaOptions.generations || 30;
  const mutationRate = gaOptions.mutationRate || 0.3;
  const crossoverRate = gaOptions.crossoverRate || 0.5;
  const tournamentSize = gaOptions.tournamentSize || 3;
  const seed = gaOptions.seed || 42;

  const n = mpsList.length;
  if (n === 0) {
    return { schedules: [], calOccupied: {} };
  }

  // 如果只有1个MPS，直接排产
  if (n === 1) {
    const scheduler = require('./scheduler');
    return scheduler._scheduleCore(data, mpsList, { ...options, direction: 'forward', sortField: 'genetic' });
  }

  // 延迟引用避免循环依赖（scheduler在文件顶部require了本模块）
  const scheduler = require('./scheduler');
  const scheduleCoreFn = scheduler._scheduleCore;
  const calcMetricsFn = scheduler._calculateMetrics;

  if (!scheduleCoreFn) {
    console.error('[genetic] scheduleCore 不可用（循环依赖），回退到正向排程');
    return { schedules: [], calOccupied: {}, gaMeta: { error: 'scheduleCore unavailable' } };
  }

  // 随机数生成器（可复现）
  let rngState = seed;
  function rng() {
    rngState = (rngState * 1664525 + 1013904223) & 0x7fffffff;
    return rngState / 0x7fffffff;
  }

  // === GA 策略实现 ===

  // 基因组：{ id, weights: number[] }，weights[i] 对应 mpsList[i] 的排序权重
  class SchedPopulateStrategy {
    populate(size, idGen) {
      const result = [];
      for (let i = 0; i < size; i++) {
        const weights = [];
        for (let j = 0; j < n; j++) {
          weights.push(rng());
        }
        result.push({ id: idGen.nextId(), weights });
      }
      return result;
    }
  }

  // Phenome策略：执行排产并收集指标
  class SchedPhenomeStrategy {
    async collect(population, cache) {
      const results = [];
      for (const genome of population) {
        // 检查缓存
        const cached = cache.getReady(genome.id);
        if (cached) {
          results.push(cached);
          continue;
        }

        // 按权重排序MPS
        const sorted = [...mpsList].sort((a, b) => {
          const idxA = mpsList.indexOf(a);
          const idxB = mpsList.indexOf(b);
          return genome.weights[idxB] - genome.weights[idxA];
        });

        // 执行排产
        const schedResult = scheduleCoreFn(data, sorted, { ...options, direction: 'forward', sortField: 'genetic' });
        const metrics = calcMetricsFn(schedResult.schedules, mpsList, data);

        // Phenome: [交付率, 利用率, 换线惩罚的倒数]
        const deliveryRate = metrics.deliveryRate || 0;
        const capacityUtil = metrics.capacityUtilization || 0;
        const setupChanges = metrics.setupChanges || 0;
        const setupPenalty = setupChanges > 0 ? 1 / setupChanges : 1;

        const phenome = [deliveryRate, capacityUtil, setupPenalty];
        cache.set(genome.id, phenome);
        results.push(phenome);
      }
      return results;
    }
  }

  // 适应度：加权求和（交付率权重最高）
  class SchedFitnessStrategy {
    score(phenomeMatrix) {
      return phenomeMatrix.map(row => {
        const [deliveryRate, capacityUtil, setupPenalty] = row;
        // 交付率权重0.6，利用率权重0.25，换线权重0.15
        return deliveryRate * 0.6 + capacityUtil * 0.25 + setupPenalty * 0.15;
      });
    }
  }

  // 变异：随机扰动部分权重
  class SchedMutationStrategy {
    constructor() {
      this.config = { probability: mutationRate };
    }
    mutate(genome, newId) {
      const newWeights = [...genome.weights];
      const mutateCount = Math.max(1, Math.floor(n * 0.3));  // 变异30%的基因
      for (let k = 0; k < mutateCount; k++) {
        const idx = Math.floor(rng() * n);
        newWeights[idx] = Math.max(0, Math.min(1, newWeights[idx] + (rng() - 0.5) * 0.4));
      }
      return { id: newId, weights: newWeights };
    }
  }

  // 交叉：均匀交叉
  class SchedCrossoverStrategy {
    cross(parents, newId) {
      const child = parents[0].weights.map((w, i) =>
        rng() < 0.5 ? w : parents[1].weights[i]
      );
      return { id: newId, weights: child };
    }
  }

  // 组装GA
  const config = {
    populationSize,
    survivalRate: 0.5,
    crossoverRate
  };

  const strategies = {
    populate: new SchedPopulateStrategy(),
    phenome: new SchedPhenomeStrategy(),
    fitness: new SchedFitnessStrategy(),
    sorting: new DescendingSortingStrategy(),
    selection: new TournamentSelectionStrategy(2, tournamentSize),
    mutation: new SchedMutationStrategy(),
    crossover: new SchedCrossoverStrategy(),
    cache: new SimplePhenomeCache(),
  };

  const search = new GeneticSearch(config, strategies);

  // 运行GA
  console.log(`[genetic] 开始遗传算法: 种群=${populationSize}, 代数=${generations}, MPS数=${n}`);

  let bestFitness = -Infinity;
  let stagnationCount = 0;

  await search.fit({
    generationsCount: generations,
    afterStep: (gen, scores) => {
      const best = Math.max(...scores);
      if (best > bestFitness) {
        bestFitness = best;
        stagnationCount = 0;
      } else {
        stagnationCount++;
      }
      if (gen % 5 === 0 || gen === generations - 1) {
        console.log(`[genetic] 第${gen}代: 最佳适应度=${best.toFixed(4)}, 停滞=${stagnationCount}`);
      }
    },
    stopCondition: (scores) => {
      // 交付率达到100%或停滞超过10代
      const best = Math.max(...scores);
      return best >= 0.99 || stagnationCount >= 10;
    }
  });

  // 用最优基因组排产
  const bestGenome = search.bestGenome;
  const sortedBest = [...mpsList].sort((a, b) => {
    const idxA = mpsList.indexOf(a);
    const idxB = mpsList.indexOf(b);
    return bestGenome.weights[idxB] - bestGenome.weights[idxA];
  });

  console.log(`[genetic] GA完成: 最佳适应度=${bestFitness.toFixed(4)}`);
  console.log(`[genetic] 最优排序: ${sortedBest.map(m => m.code).join(' → ')}`);

  const result = scheduleCoreFn(data, sortedBest, { ...options, direction: 'forward', sortField: 'genetic' });

  // 附加GA元数据
  result.gaMeta = {
    bestFitness,
    generations: search.generation,
    bestWeights: bestGenome.weights,
    bestOrder: sortedBest.map(m => m.code),
    populationSize,
    stagnationCount
  };

  return result;
}

module.exports = { geneticStrategy };
