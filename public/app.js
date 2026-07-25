// APS 排产引擎 前端

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// HTML转义，防止XSS
function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// === 状态 ===
let currentTaskId = null;
let scheduleResult = null;
let pollTimer = null;
let currentStrategyKey = null;
let modifiedSchedules = null;
let currentView = 'matrix';

// === 初始化 ===
document.addEventListener('DOMContentLoaded', () => {
  checkHealth();
  bindEvents();
  loadStrategies();
  loadOverview();
  const saved = localStorage.getItem('sidebarCollapsed');
  if (saved === 'true') {
    document.querySelector('.sidebar').classList.add('collapsed');
  }
});

// === 健康检查 ===
async function checkHealth() {
  const dot = $('#statusDot');
  const text = $('#statusText');
  dot.className = 'status-dot checking';
  text.textContent = '检测中...';
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    if (data.success) {
      dot.className = 'status-dot online';
      text.textContent = `v${data.version} 在线`;
    } else {
      throw new Error('unhealthy');
    }
  } catch {
    dot.className = 'status-dot offline';
    text.textContent = '离线';
  }
}

// === 事件绑定 ===
function bindEvents() {
  // 侧边栏导航
  $$('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.nav-item').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      switchPanel(btn.dataset.panel);
    });
  });

  // 排产按钮
  $('#btnRunSchedule').addEventListener('click', runSchedule);

  // 确认上传
  $('#btnConfirm').addEventListener('click', confirmSchedule);

  // 仿真验证开关
  $('#simEnable').addEventListener('change', (e) => {
    const checked = e.target.checked;
    $('#simOptions').classList.toggle('hidden', !checked);
    $('#simHint').classList.toggle('hidden', checked);
  });

  // 视图切换
  $$('.vtab').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.vtab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentView = btn.dataset.view;
      $('#viewMatrix').classList.toggle('hidden', currentView !== 'matrix');
      $('#viewGantt').classList.toggle('hidden', currentView !== 'gantt');
      if (currentView === 'gantt') {
        const schedules = (scheduleResult && currentStrategyKey && scheduleResult.plans[currentStrategyKey])
          ? (scheduleResult.plans[currentStrategyKey].schedules || [])
          : [];
        renderGanttView(schedules);
      }
    });
  });

  // 日历生成
  $('#btnRunCalendar').addEventListener('click', runCalendar);

  // 报工提交
  $('#btnSubmitReport').addEventListener('click', submitReport);
  
  // 报工日期变化
  $('#reportDate').addEventListener('change', (e) => {
    loadDschedList(e.target.value);
  });
  
  // 报工记录选择
  $('#reportDschedSelect').addEventListener('change', onDschedChange);
}

// === 面板切换 ===
const PANEL_TITLES = {
  overview: '概览',
  schedule: '排程',
  calendar: '资源日历',
  report: '工单报工',
  history: '任务历史'
};

function switchPanel(panelKey) {
  // 隐藏所有面板
  $$('.panel').forEach(p => p.classList.add('hidden'));
  // 显示目标面板
  const target = $(`#${panelKey}Panel`);
  if (target) target.classList.remove('hidden');
  // 更新标题
  $('#pageTitle').textContent = PANEL_TITLES[panelKey] || 'APS Plugin';
  // 概览面板加载状态
  if (panelKey === 'overview') loadOverview();
  // 历史面板自动加载
  if (panelKey === 'history') loadHistory();
  // 报工面板初始化日期并加载数据
  if (panelKey === 'report') {
    const today = new Date().toISOString().split('T')[0];
    $('#reportDate').value = today;
    clearStatus('reportStatus');
    loadDschedList(today);
  }
  // 日历面板清除状态
  if (panelKey === 'calendar') clearStatus('calendarStatus');
}

// === 概览面板 ===
async function loadOverview() {
  // 服务状态
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    const el = $('#ovServerStatus');
    if (data.success) {
      el.textContent = '在线';
      el.style.color = 'var(--green)';
      const vEl = $('#ovVersion');
      if (vEl) vEl.textContent = 'v' + data.version;
    } else {
      el.textContent = '错误';
      el.style.color = 'var(--red)';
    }
  } catch {
    const el = $('#ovServerStatus');
    el.textContent = '离线';
    el.style.color = 'var(--red)';
  }

  // 策略数量
  try {
    const res = await fetch('/api/strategies');
    const data = await res.json();
    if (data.success) {
      const list = Array.isArray(data.data) ? data.data : Object.values(data.data);
      $('#ovStrategyCount').textContent = list.length;
    }
  } catch { /* ignore */ }

  // 历史任务数
  try {
    const res = await fetch('/api/schedule');
    const data = await res.json();
    if (data.success) {
      $('#ovTaskCount').textContent = data.data.length;
    }
  } catch { /* ignore */ }
}

// === 加载策略 ===
async function loadStrategies() {
  try {
    const res = await fetch('/api/strategies');
    const data = await res.json();
    if (data.success) renderStrategies(data.data);
  } catch (e) {
    showToast('加载策略失败', 'error');
  }
}

function renderStrategies(strategies) {
  const container = $('#strategyList');
  const list = Array.isArray(strategies) ? strategies : Object.values(strategies);
  container.innerHTML = list.map(s => `
    <label class="strategy-item selected">
      <input type="checkbox" value="${s.key}" checked />
      <span>${s.name}</span>
    </label>
  `).join('');
  container.querySelectorAll('.strategy-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.tagName === 'INPUT') return;
      const cb = item.querySelector('input');
      cb.checked = !cb.checked;
      item.classList.toggle('selected', cb.checked);
    });
    item.querySelector('input').addEventListener('change', (e) => {
      e.stopPropagation();
      item.classList.toggle('selected', e.target.checked);
    });
  });
}

function getSelectedStrategies() {
  return [...$$('#strategyList input:checked')].map(cb => cb.value);
}

// === 排产执行 ===
async function runSchedule() {
  const strategies = getSelectedStrategies();
  if (strategies.length === 0) {
    showStatus('scheduleStatus', '请至少选择一个策略', 'error');
    return;
  }

  const simEnabled = $('#simEnable').checked;
  const requestBody = { strategies, async: true };
  if (simEnabled) {
    requestBody.simulate = true;
    requestBody.simulateRuns = parseInt($('#simRuns').value) || 10;
    requestBody.capacityVariation = (parseInt($('#simVariation').value) || 0) / 100;
    requestBody.simulateSeed = parseInt($('#simSeed').value) || 42;
    requestBody.trackWip = $('#simTrackWip').checked;
  }

  requestBody.gaOptions = {
    populationSize: parseInt($('#gaPopSize').value) || 20,
    generations: parseInt($('#gaGenerations').value) || 30,
    mutationRate: (parseInt($('#gaMutationRate').value) || 30) / 100,
    crossoverRate: (parseInt($('#gaCrossoverRate').value) || 50) / 100,
    tournamentSize: parseInt($('#gaTournamentSize').value) || 3,
    seed: parseInt($('#gaSeed').value) || 42
  };

  showStatus('scheduleStatus', '正在创建排产任务...', 'loading');
  $('#btnRunSchedule').disabled = true;
  $('#btnRunSchedule').classList.add('loading');

  try {
    const res = await fetch('/api/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    });
    const data = await res.json();
    if (!data.success) {
      showStatus('scheduleStatus', '排产请求失败: ' + (data.error?.message || ''), 'error');
      $('#btnRunSchedule').disabled = false;
      $('#btnRunSchedule').classList.remove('loading');
      return;
    }
    currentTaskId = data.data.taskId;
    showStatus('scheduleStatus', `任务 ${currentTaskId} 计算中...`, 'loading');

    let attempts = 0;
    pollTimer = setInterval(async () => {
      attempts++;
      try {
        const r = await fetch(`/api/schedule/${currentTaskId}`);
        const d = await r.json();
        if (d.data?.status === 'completed') {
          clearInterval(pollTimer); pollTimer = null;
          scheduleResult = d.data.result;
          clearStatus('scheduleStatus');
          showResult(scheduleResult, currentTaskId);
          $('#btnRunSchedule').disabled = false;
          $('#btnRunSchedule').classList.remove('loading');
        } else if (d.data?.status === 'failed') {
          clearInterval(pollTimer); pollTimer = null;
          showStatus('scheduleStatus', '排产失败: ' + (d.data.error || '未知错误'), 'error');
          $('#btnRunSchedule').disabled = false;
          $('#btnRunSchedule').classList.remove('loading');
        } else if (attempts > 120) {
          clearInterval(pollTimer); pollTimer = null;
          showStatus('scheduleStatus', `超时，任务ID: ${currentTaskId}`, 'info');
          $('#btnRunSchedule').disabled = false;
          $('#btnRunSchedule').classList.remove('loading');
        } else {
          showStatus('scheduleStatus', `计算中... (${attempts * 2}秒)`, 'loading');
        }
      } catch { /* continue */ }
    }, 2000);
  } catch (e) {
    showStatus('scheduleStatus', '请求失败: ' + e.message, 'error');
    $('#btnRunSchedule').disabled = false;
    $('#btnRunSchedule').classList.remove('loading');
  }
}

// ==================== 排产结果展示 ====================
function showResult(result, taskId) {
  currentTaskId = taskId;
  scheduleResult = result;
  modifiedSchedules = null;
  currentView = 'matrix';

  // 隐藏空状态，显示结果
  $('#emptyState').classList.add('hidden');
  $('#resultPanel').classList.remove('hidden');
  $('#btnConfirm').disabled = false;
  $('#modifiedHint').classList.add('hidden');
  clearStatus('confirmStatus');

  // 重置视图状态
  $('#viewMatrix').classList.remove('hidden');
  $('#viewGantt').classList.add('hidden');
  $$('.vtab').forEach(b => b.classList.remove('active'));
  const matrixBtn = document.querySelector('.vtab[data-view="matrix"]');
  if (matrixBtn) matrixBtn.classList.add('active');

  const plans = result.plans || {};
  const rankings = result.comparison?.rankings || [];
  const best = rankings[0]?.key;

  // 渲染策略Tab
  const tabsEl = $('#strategyTabs');
  const planEntries = Object.entries(plans);
  tabsEl.innerHTML = planEntries.map(([key, plan]) => {
    const rank = rankings.find(r => r.key === key);
    const isBest = key === best;
    const label = rank ? `#${rankings.indexOf(rank) + 1} ` : '';
    return `<button class="stab ${isBest ? 'active' : ''} ${isBest ? 'best' : ''}" data-key="${key}">
      ${label}${plan.name} ${isBest ? '★' : ''}
    </button>`;
  }).join('');

  // Tab切换事件
  tabsEl.querySelectorAll('.stab').forEach(btn => {
    btn.addEventListener('click', () => {
      tabsEl.querySelectorAll('.stab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      switchStrategy(btn.dataset.key);
    });
  });

  // 默认显示最佳策略
  const defaultKey = best || planEntries[0]?.[0];
  if (defaultKey) switchStrategy(defaultKey);
}

function switchStrategy(key) {
  currentStrategyKey = key;
  modifiedSchedules = null;
  $('#modifiedHint').classList.add('hidden');
  const plan = scheduleResult.plans[key];
  if (!plan) return;

  const stats = plan.stats || {};
  const rankings = scheduleResult.comparison?.rankings || [];
  const rank = rankings.find(r => r.key === key);
  $('#strategyOverview').innerHTML = `
    <div class="ov-item"><span class="ov-label">排产项</span><span class="ov-val">${plan.schedules?.length || 0}</span></div>
    <div class="ov-item"><span class="ov-label">完成率</span><span class="ov-val">${stats.completionRate != null ? (stats.completionRate * 100).toFixed(1) + '%' : '-'}</span></div>
    <div class="ov-item"><span class="ov-label">换线次数</span><span class="ov-val">${stats.setupChanges ?? '-'}</span></div>
    <div class="ov-item"><span class="ov-label">总工时</span><span class="ov-val">${stats.totalHours != null ? stats.totalHours.toFixed(0) + 'h' : '-'}</span></div>
    ${rank ? `<div class="ov-item"><span class="ov-label">评分</span><span class="ov-val">${rank.score.toFixed(1)}</span></div>` : ''}
  `;

  // 仿真指标面板
  const simPanel = $('#simPanel');
  if (plan.simMetrics) {
    simPanel.classList.remove('hidden');
    renderSimMetrics(plan.simMetrics, key);
  } else {
    simPanel.classList.add('hidden');
  }

  // GA元数据面板
  const gaPanel = $('#gaPanel');
  if (plan.gaMeta) {
    gaPanel.classList.remove('hidden');
    renderGaMeta(plan.gaMeta);
  } else {
    gaPanel.classList.add('hidden');
  }

  renderSchedTable(plan.schedules || []);

  if (currentView === 'gantt') {
    renderGanttView(plan.schedules || []);
  }
}

function renderSchedTable(schedules) {
  if (!schedules || schedules.length === 0) {
    $('#schedThead').innerHTML = '';
    $('#schedTbody').innerHTML = '<tr><td colspan="99" class="loading-text">无排产数据</td></tr>';
    return;
  }

  const dateSet = new Set();
  schedules.forEach(s => dateSet.add(s.date));
  const dates = [...dateSet].sort();

  const groupMap = {};
  schedules.forEach(s => {
    const gKey = `${s.lineName} | ${s.processName}`;
    if (!groupMap[gKey]) {
      groupMap[gKey] = {
        lineId: s.lineId, lineName: s.lineName,
        processId: s.processId, processName: s.processName,
        processSeq: s.processSeq,
        daily: {}
      };
    }
    const g = groupMap[gKey];
    if (!g.daily[s.date]) g.daily[s.date] = [];
    g.daily[s.date].push({
      mpsCode: s.mpsCode,
      productName: s.productName,
      qty: s.dailyQty,
      idx: schedules.indexOf(s)
    });
    if (!g.capacity && s.dailyCapacity) g.capacity = s.dailyCapacity;
  });

  const groups = Object.values(groupMap).sort((a, b) => {
    const lc = (a.lineName || '').localeCompare(b.lineName || '');
    return lc !== 0 ? lc : a.processSeq - b.processSeq;
  });

  $('#schedThead').innerHTML = `<tr>
    <th class="sth sth-group">产线 | 工序</th>
    ${dates.map(d => `<th class="sth sth-date">${d.slice(5)}</th>`).join('')}
    <th class="sth sth-total">合计</th>
  </tr>`;

  const colors = ['#4f6ef7', '#34c759', '#ffa502', '#ff4757', '#a55eea', '#2ed573', '#ff6348', '#1e90ff'];
  let colorIdx = 0;
  const mpsColorMap = {};
  function getMpsColor(code) {
    if (!mpsColorMap[code]) { mpsColorMap[code] = colors[colorIdx % colors.length]; colorIdx++; }
    return mpsColorMap[code];
  }

  let tbody = '';
  groups.forEach(g => {
    let rowTotal = 0;
    let cells = '';
    dates.forEach(d => {
      const items = g.daily[d];
      if (items && items.length > 0) {
        const totalQty = items.reduce((s, it) => s + it.qty, 0);
        rowTotal += totalQty;
        const inner = items.map(it => {
          const c = getMpsColor(it.mpsCode || it.productName);
          return `<div class="qty-chip" style="background:${c}" data-idx="${it.idx}" title="${it.mpsCode || it.productName}: ${it.qty}">${it.qty}</div>`;
        }).join('');
        cells += `<td class="std std-qty">${inner}</td>`;
      } else {
        cells += `<td class="std"></td>`;
      }
    });
    tbody += `<tr>
      <td class="std std-group">${g.lineName} | ${g.processName}<span class="cap-badge">${g.capacity || '-'}/日</span></td>
      ${cells}
      <td class="std std-total">${rowTotal > 0 ? rowTotal : ''}</td>
    </tr>`;
  });

  $('#schedTbody').innerHTML = tbody;
  bindDragEdit(schedules);
}

// === 拖拽修改数量 ===
function bindDragEdit(schedules) {
  document.querySelectorAll('.qty-chip').forEach(chip => {
    chip.addEventListener('dblclick', (e) => {
      e.preventDefault();
      const idx = parseInt(chip.dataset.idx);
      const currentQty = schedules[idx].dailyQty;
      const input = document.createElement('input');
      input.type = 'number';
      input.value = currentQty;
      input.min = '1';
      input.className = 'qty-edit-input';
      input.style.width = '36px';
      chip.style.display = 'none';
      chip.parentNode.insertBefore(input, chip);
      input.focus();
      input.select();

      const finish = () => {
        const newQty = parseInt(input.value) || currentQty;
        if (newQty !== currentQty && newQty > 0) {
          if (!modifiedSchedules) {
            modifiedSchedules = JSON.parse(JSON.stringify(schedules));
          }
          modifiedSchedules[idx].dailyQty = newQty;
          chip.textContent = newQty;
          chip.title = `${schedules[idx].mpsCode || schedules[idx].productName}: ${newQty}`;
          $('#modifiedHint').classList.remove('hidden');
          showToast(`已修改: ${currentQty} → ${newQty}`, 'info');
        }
        chip.style.display = '';
        input.remove();
      };

      input.addEventListener('blur', finish);
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') input.blur();
        if (ev.key === 'Escape') { input.value = currentQty; input.blur(); }
      });
    });
  });
}

// === 甘特图视图 ===
function renderGanttView(schedules) {
  const container = $('#viewGantt');
  if (!schedules || schedules.length === 0) {
    container.innerHTML = '<div class="loading-text">无排产数据</div>';
    return;
  }

  const dateSet = new Set();
  schedules.forEach(s => dateSet.add(s.date));
  const dates = [...dateSet].sort();

  const mpsMap = {};
  schedules.forEach(s => {
    if (!mpsMap[s.mpsId]) {
      mpsMap[s.mpsId] = {
        mpsId: s.mpsId, mpsCode: s.mpsCode, productName: s.productName, processes: {}
      };
    }
    const procKey = `${s.processName}_${s.processSeq}`;
    if (!mpsMap[s.mpsId].processes[procKey]) {
      mpsMap[s.mpsId].processes[procKey] = {
        processName: s.processName, processSeq: s.processSeq,
        lineName: s.lineName, capacity: s.dailyCapacity || 0,
        dailyData: {}, totalQty: 0
      };
    }
    const proc = mpsMap[s.mpsId].processes[procKey];
    proc.dailyData[s.date] = (proc.dailyData[s.date] || 0) + (s.dailyQty || 0);
    proc.totalQty += s.dailyQty || 0;
    if (!proc.lineName && s.lineName) proc.lineName = s.lineName;
    if (!proc.capacity && s.dailyCapacity) proc.capacity = s.dailyCapacity;
  });

  const colors = ['#4f6ef7', '#34c759', '#ffa502', '#ff4757', '#a55eea', '#2ed573', '#ff6348', '#1e90ff', '#ff6b81', '#7bed9f'];
  let colorIdx = 0;

  let html = '';
  Object.values(mpsMap).forEach(project => {
    const projColor = colors[colorIdx % colors.length];
    colorIdx++;
    const processList = Object.values(project.processes).sort((a, b) => a.processSeq - b.processSeq);

    html += `<div class="gantt-project-block">
      <div class="gantt-proj-title" style="border-left:3px solid ${projColor};padding-left:10px">
        ${project.mpsCode || project.productName}
      </div>
      <div style="overflow-x:auto">
      <table class="gantt-proj-table">
        <thead><tr>
          <th class="gantt-proc-name">工序</th>
          ${dates.map(d => `<th>${d.slice(5)}</th>`).join('')}
          <th>合计</th>
          <th class="gantt-cell-rate">完成率</th>
        </tr></thead>
        <tbody>`;

    processList.forEach(proc => {
      const today = new Date().toISOString().split('T')[0];
      const procDates = dates.filter(d => proc.dailyData[d] !== undefined);
      const daysPast = procDates.filter(d => d <= today).length;
      const daysTotal = procDates.length || 1;
      const rate = Math.round((daysPast / daysTotal) * 100);

      html += `<tr>
        <td class="gantt-proc-name">
          ${proc.processName}
          <span class="gantt-cap">${proc.capacity || '-'}${proc.lineName ? ' · ' + proc.lineName : ''}</span>
        </td>`;

      dates.forEach(d => {
        const qty = proc.dailyData[d] || 0;
        if (qty > 0) {
          const ratio = qty / Math.max(...Object.values(proc.dailyData), 1);
          const alpha = 0.3 + ratio * 0.7;
          html += `<td class="gantt-cell has-qty" style="background:${projColor};opacity:${alpha.toFixed(2)}">${qty}</td>`;
        } else {
          html += `<td class="gantt-cell"></td>`;
        }
      });

      const rateColor = rate >= 80 ? 'var(--green)' : rate >= 50 ? 'var(--orange)' : 'var(--red)';
      html += `<td style="font-weight:600">${proc.totalQty}</td>
        <td class="gantt-cell-rate" style="color:${rateColor}">${rate}%</td>
      </tr>`;
    });

    html += '</tbody></table></div></div>';
  });

  container.innerHTML = html;
}

// === 确认上传 ===
async function confirmSchedule() {
  if (!currentTaskId || !currentStrategyKey) {
    showStatus('confirmStatus', '无可用方案', 'error');
    return;
  }

  showStatus('confirmStatus', '正在上传到明道云...', 'loading');
  $('#btnConfirm').disabled = true;

  try {
    if (modifiedSchedules) {
      const plan = scheduleResult.plans[currentStrategyKey];
      plan.schedules = modifiedSchedules;
    }

    const res = await fetch(`/api/schedule/${currentTaskId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategyKey: currentStrategyKey })
    });
    const data = await res.json();
    if (data.success) {
      showStatus('confirmStatus',
        `已上传明道云: 新增 ${data.data.created} 条, 跳过 ${data.data.skipped} 条`, 'success');
      showToast('方案已确认并上传明道云', 'success');
    } else {
      showStatus('confirmStatus', '上传失败: ' + (data.error?.message || ''), 'error');
    }
  } catch (e) {
    showStatus('confirmStatus', '请求失败: ' + e.message, 'error');
  }
  $('#btnConfirm').disabled = false;
}

// === 资源日历 ===
async function runCalendar() {
  const days = parseInt($('#calDays').value) || 30;
  showStatus('calendarStatus', `正在生成 ${days} 天的资源日历...`, 'loading');
  $('#btnRunCalendar').disabled = true;

  try {
    const res = await fetch('/api/calendar/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days })
    });
    const data = await res.json();
    if (data.success) {
      const d = data.data;
      showStatus('calendarStatus',
        `完成! 新增 ${d.created} 条, 跳过(已存在) ${d.skipped} 条, 产线工序组合 ${d.totalCombinations} 个`,
        'success');
      showToast(`资源日历已生成: ${d.created} 条`, 'success');
    } else {
      showStatus('calendarStatus', '生成失败: ' + (data.error?.message || ''), 'error');
    }
  } catch (e) {
    showStatus('calendarStatus', '请求失败: ' + e.message, 'error');
  }
  $('#btnRunCalendar').disabled = false;
}

// === 报工 ===
let dschedList = [];

// 加载日排产记录列表
async function loadDschedList(date) {
  const select = $('#reportDschedSelect');
  select.innerHTML = '<option value="">加载中...</option>';
  
  try {
    const res = await fetch(`/api/work-report/dsched?date=${date}`);
    const data = await res.json();
    
    if (data.success && data.data.length > 0) {
      dschedList = data.data;
      select.innerHTML = '<option value="">请选择排产记录</option>' +
        data.data.map(r => {
          const doneTag = r.status === '已完成' ? ' [已完成-不可报工]' : '';
          const disabled = r.status === '已完成' ? ' disabled' : '';
          return `<option value="${escapeHtml(r.rowid)}"${disabled}>${escapeHtml(r.productName || r.mpsId)} | ${escapeHtml(r.lineName || r.lineId)} | ${escapeHtml(r.processName || r.processId)} | 计划:${r.dailyQty} 已完成:${r.completedQty}${doneTag}</option>`;
        }).join('');
    } else {
      select.innerHTML = '<option value="">当日无排产记录</option>';
      dschedList = [];
    }
    // 清空其他字段
    $('#reportDailyQty').value = '';
    $('#reportCompletedQty').value = '';
    $('#reportActualQty').value = '';
  } catch (e) {
    select.innerHTML = '<option value="">加载失败</option>';
    console.error('加载日排产记录失败:', e);
  }
}

// 选择记录时填充信息
function onDschedChange() {
  const rowid = $('#reportDschedSelect').value;
  if (!rowid) {
    $('#reportDailyQty').value = '';
    $('#reportCompletedQty').value = '';
    return;
  }
  const record = dschedList.find(r => r.rowid === rowid);
  if (record) {
    $('#reportDailyQty').value = record.dailyQty;
    $('#reportCompletedQty').value = record.completedQty;
  }
}

// 提交报工
async function submitReport() {
  const dschedRowId = $('#reportDschedSelect').value;
  const completedQty = parseInt($('#reportActualQty').value) || 0;
  
  if (!dschedRowId) {
    showStatus('reportStatus', '请选择排产记录', 'error');
    return;
  }
  if (completedQty <= 0) {
    showStatus('reportStatus', '请输入有效的报工数量', 'error');
    return;
  }
  
  showStatus('reportStatus', '提交中...', 'loading');
  
  try {
    const res = await fetch('/api/work-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dschedRowId,
        completedQty,
        operator: $('#reportOperator').value.trim()
      })
    });
    const data = await res.json();
    
    if (data.success) {
      showStatus('reportStatus', '报工成功！状态已更新为"已完成"，系统已自动触发重排产。', 'success');
      showToast('报工提交成功，重排产已触发', 'success');
      // 刷新列表
      loadDschedList($('#reportDate').value);
    } else {
      showStatus('reportStatus', '报工失败: ' + (data.error?.message || ''), 'error');
    }
  } catch (e) {
    showStatus('reportStatus', '请求失败: ' + e.message, 'error');
  }
}

// === 历史任务 ===
async function loadHistory() {
  const container = $('#tasksContent');
  container.innerHTML = '<div class="loading-text">加载中...</div>';
  try {
    const res = await fetch('/api/schedule');
    const data = await res.json();
    if (data.success && data.data.length > 0) {
      container.innerHTML = data.data.map(t => {
        const statusLabel = t.status === 'completed' ? '已完成' : t.status === 'failed' ? '失败' : t.status;
        const statusClass = t.status === 'completed' ? 'success' : t.status === 'failed' ? 'error' : 'info';
        return `<div class="task-item" onclick="loadTask('${escapeHtml(t.task_id)}')" style="cursor:pointer">
          <div class="task-item-header">
            <span class="task-id">${escapeHtml(t.task_id || t.id)}</span>
            <span class="task-time">${escapeHtml(t.created_at || '')}</span>
          </div>
          <span class="task-status" style="color:var(--${statusClass})">${escapeHtml(statusLabel)}</span>
          <span style="margin-left:12px;font-size:12px;color:var(--text-tertiary)">
            ${escapeHtml(t.strategies || '')} ${t.schedules_count != null ? `· ${t.schedules_count}条排产` : ''}
          </span>
        </div>`;
      }).join('');
    } else {
      container.innerHTML = '<div class="loading-text">暂无历史任务</div>';
    }
  } catch (e) {
    container.innerHTML = '<div class="loading-text">加载失败</div>';
  }
}

// 加载历史任务详情
async function loadTask(taskId) {
  try {
    const res = await fetch(`/api/schedule/${taskId}`);
    const data = await res.json();
    if (data.success && data.data.status === 'completed' && data.data.result) {
      // 切换到排产面板并显示结果
      $$('.nav-item').forEach(b => b.classList.remove('active'));
      document.querySelector('.nav-item[data-panel="schedule"]').classList.add('active');
      switchPanel('schedule');
      showResult(data.data.result, taskId);
    } else {
      alert('任务未完成或数据不可用');
    }
  } catch (e) {
    alert('加载失败: ' + e.message);
  }
}

// === 仿真指标渲染 ===
function renderSimMetrics(sim, strategyKey) {
  const container = $('#simContent');
  const runs = sim.runs || 1;

  let html = `
    <div class="sim-metrics-grid">
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.deliveryRate}%</div>
        <div class="sim-metric-label">仿真交付率</div>
        ${sim.deliveryRateStdDev != null ? `<div class="sim-metric-sub">标准差 ${sim.deliveryRateStdDev}%</div>` : ''}
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.avgDelay}</div>
        <div class="sim-metric-label">平均延迟(天)</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.maxDelay}</div>
        <div class="sim-metric-label">最大延迟(天)</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.robustnessScore != null ? sim.robustnessScore : '-'}</div>
        <div class="sim-metric-label">鲁棒性评分</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.avgResourceUtilization}%</div>
        <div class="sim-metric-label">平均资源利用率</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.bottleneckUtilization}%</div>
        <div class="sim-metric-label">瓶颈利用率</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${sim.completedOrders}/${sim.totalOrders}</div>
        <div class="sim-metric-label">完成订单</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${runs}</div>
        <div class="sim-metric-label">仿真次数</div>
      </div>
    </div>
  `;

  if (sim.wipTimeline && sim.wipTimeline.length > 0) {
    html += renderWipChart(sim.wipTimeline, strategyKey);
  }

  if (sim.resourceUtilization && Object.keys(sim.resourceUtilization).length > 0) {
    html += renderResourceUtilChart(sim.resourceUtilization);
  }

  container.innerHTML = html;
}

function renderWipChart(timeline, strategyKey) {
  const maxWip = Math.max(...timeline.map(t => t.wipCount), 1);
  const chartHeight = 120;
  const chartWidth = Math.max(timeline.length * 20, 400);

  let bars = '';
  timeline.forEach((t, i) => {
    const h = Math.max(2, (t.wipCount / maxWip) * chartHeight);
    const x = i * 20 + 10;
    const y = chartHeight - h;
    bars += `<rect x="${x}" y="${y}" width="16" height="${h}" rx="2" fill="var(--accent)" opacity="0.8" />`;
    if (t.wipCount > 0) {
      bars += `<text x="${x + 8}" y="${y - 4}" text-anchor="middle" fill="var(--text-secondary)" font-size="10">${t.wipCount}</text>`;
    }
  });

  let xLabels = '';
  if (timeline.length > 0) {
    const first = timeline[0];
    const last = timeline[timeline.length - 1];
    xLabels += `<text x="18" y="${chartHeight + 16}" text-anchor="middle" fill="var(--text-tertiary)" font-size="10">Day${first.day}</text>`;
    if (timeline.length > 2) {
      const mid = timeline[Math.floor(timeline.length / 2)];
      xLabels += `<text x="${Math.floor(timeline.length / 2) * 20 + 18}" y="${chartHeight + 16}" text-anchor="middle" fill="var(--text-tertiary)" font-size="10">Day${mid.day}</text>`;
    }
    xLabels += `<text x="${(timeline.length - 1) * 20 + 18}" y="${chartHeight + 16}" text-anchor="middle" fill="var(--text-tertiary)" font-size="10">Day${last.day}</text>`;
  }

  return `
    <div class="sim-section">
      <h4 class="sim-section-title">WIP 在制品变化</h4>
      <div class="sim-chart-wrap">
        <svg width="${chartWidth}" height="${chartHeight + 24}" viewBox="0 0 ${chartWidth} ${chartHeight + 24}">
          ${bars}
          ${xLabels}
        </svg>
      </div>
    </div>
  `;
}

function renderResourceUtilChart(utilMap) {
  const entries = Object.entries(utilMap).sort((a, b) => b[1] - a[1]);
  const maxUtil = Math.max(...entries.map(e => e[1]), 100);

  let bars = '';
  entries.forEach(([key, util]) => {
    const label = key.split('_').pop();
    const color = util > 90 ? 'var(--red)' : util > 70 ? 'var(--orange)' : 'var(--green)';
    bars += `
      <div class="sim-bar-row">
        <span class="sim-bar-label" title="${key}">${label}</span>
        <div class="sim-bar-track">
          <div class="sim-bar-fill" style="width:${(util / maxUtil * 100).toFixed(1)}%; background:${color}"></div>
        </div>
        <span class="sim-bar-val">${util}%</span>
      </div>
    `;
  });

  return `
    <div class="sim-section">
      <h4 class="sim-section-title">资源利用率</h4>
      <div class="sim-bars">${bars}</div>
    </div>
  `;
}

function renderGaMeta(meta) {
  const container = $('#gaContent');
  if (meta.error) {
    container.innerHTML = `<div class="sim-metrics-grid"><div class="sim-metric-card"><div class="sim-metric-val">-</div><div class="sim-metric-label">${meta.error}</div></div></div>`;
    return;
  }

  let html = `
    <div class="sim-metrics-grid">
      <div class="sim-metric-card">
        <div class="sim-metric-val">${meta.bestFitness?.toFixed(2) || '-'}</div>
        <div class="sim-metric-label">最佳适应度</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${meta.generations ?? '-'}</div>
        <div class="sim-metric-label">进化代数</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${meta.populationSize ?? '-'}</div>
        <div class="sim-metric-label">种群大小</div>
      </div>
      <div class="sim-metric-card">
        <div class="sim-metric-val">${meta.stagnationCount ?? '-'}</div>
        <div class="sim-metric-label">停滞代数</div>
      </div>
    </div>
  `;

  if (meta.bestOrder && meta.bestOrder.length > 0) {
    html += `
      <div class="sim-section">
        <h4 class="sim-section-title">最优MPS排序</h4>
        <div class="ga-order-flow">
          ${meta.bestOrder.map((code, i) => `<span class="ga-order-node">${code}</span>${i < meta.bestOrder.length - 1 ? '<span class="ga-order-arrow">→</span>' : ''}`).join('')}
        </div>
      </div>
    `;
  }

  if (meta.bestWeights && meta.bestWeights.length > 0) {
    const maxW = Math.max(...meta.bestWeights);
    html += `
      <div class="sim-section">
        <h4 class="sim-section-title">权重分布</h4>
        <div class="sim-bars">
          ${meta.bestWeights.map((w, i) => {
            const label = meta.bestOrder?.[i] || `M${i + 1}`;
            const pct = maxW > 0 ? (w / maxW * 100).toFixed(1) : 0;
            const color = w === maxW ? 'var(--accent)' : 'var(--green)';
            return `<div class="sim-bar-row">
              <span class="sim-bar-label">${label}</span>
              <div class="sim-bar-track"><div class="sim-bar-fill" style="width:${pct}%;background:${color}"></div></div>
              <span class="sim-bar-val">${w.toFixed(3)}</span>
            </div>`;
          }).join('')}
        </div>
      </div>
    `;
  }

  container.innerHTML = html;
}

// === 辅助 ===
function showStatus(id, msg, type) {
  const el = $(`#${id}`);
  el.classList.remove('hidden');
  el.textContent = msg;
  el.className = 'status-msg ' + type;
  if (!msg) el.classList.add('hidden');
}

function clearStatus(id) {
  const el = $(`#${id}`);
  el.classList.add('hidden');
  el.textContent = '';
}

function showToast(msg, type) {
  const toast = $('#toast');
  toast.textContent = msg;
  toast.className = `toast ${type}`;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 3000);
}

function toggleSidebar() {
  const sidebar = document.querySelector('.sidebar');
  sidebar.classList.toggle('collapsed');
  const isCollapsed = sidebar.classList.contains('collapsed');
  localStorage.setItem('sidebarCollapsed', isCollapsed);
}


