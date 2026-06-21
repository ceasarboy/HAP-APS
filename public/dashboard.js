// APS Dashboard - 看板逻辑
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

let charts = {};
let currentTab = 'delivery';
let dailyData = null, capacityData = null, filtersData = null;

// ===== 初始化 =====
document.addEventListener('DOMContentLoaded', () => {
  checkHealth();
  bindTabSwitching();
  bindCapacityViewSwitch();
  loadTab(currentTab);
  const saved = localStorage.getItem('sidebarCollapsed');
  if (saved === 'true') document.querySelector('.sidebar').classList.add('collapsed');
});

function checkHealth() {
  fetch('/api/health').then(r => r.json()).then(d => {
    const dot = $('#statusDot');
    const text = $('#statusText');
    if (d.success) { dot.className = 'status-dot online'; text.textContent = `v${d.version} · 运行中`; }
    else { dot.className = 'status-dot offline'; text.textContent = '连接失败'; }
  }).catch(() => {
    $('#statusDot').className = 'status-dot offline';
    $('#statusText').textContent = '连接失败';
  });
}

// ===== Tab切换 =====
function bindTabSwitching() {
  $$('.dash-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.dash-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentTab = btn.dataset.tab;
      loadTab(currentTab);
    });
  });
}

function loadTab(tab) {
  // 隐藏所有面板
  $$('.dash-panel').forEach(p => p.classList.add('hidden'));
  $(`#tab-${tab}`).classList.remove('hidden');

  switch (tab) {
    case 'delivery': loadDelivery(); break;
    case 'gantt': loadGantt(); break;
    case 'daily': loadDaily(); break;
    case 'capacity': loadCapacity(); break;
  }
}

// ===== Tab 1: 项目交付堆叠图 =====
async function loadDelivery() {
  const canvas = $('#chartDelivery');
  showLoading(canvas);

  try {
    const res = await fetch('/api/dashboard/delivery');
    const json = await res.json();
    hideLoading(canvas);

    if (!json.success || !json.data) {
      canvas.parentElement.innerHTML = '<div class="loading-text">暂无排产数据，请先执行排产</div>';
      return;
    }

    const { dates, datasets } = json.data;
    if (!dates || dates.length === 0) {
      canvas.parentElement.innerHTML = '<div class="loading-text">暂无交付数据</div>';
      return;
    }

    destroyChart('delivery');
    charts.delivery = new Chart(canvas, {
      type: 'bar',
      data: { labels: dates, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          tooltip: { mode: 'index', intersect: false },
          legend: { position: 'bottom', labels: { color: '#8b8fa3', padding: 16, usePointStyle: true, pointStyleWidth: 10 } }
        },
        scales: {
          x: { stacked: true, title: { display: true, text: '日期', color: '#8b8fa3' }, ticks: { color: '#8b8fa3' }, grid: { color: '#2a2d3a' } },
          y: { stacked: true, title: { display: true, text: '交付数量', color: '#8b8fa3' }, ticks: { color: '#8b8fa3' }, grid: { color: '#2a2d3a' }, beginAtZero: true }
        }
      },
      plugins: [{
        id: 'stackLabels',
        afterDatasetsDraw(chart) {
          const ctx = chart.ctx;
          ctx.save();
          chart.data.datasets.forEach((ds, di) => {
            const meta = chart.getDatasetMeta(di);
            if (!meta.hidden) {
              meta.data.forEach((bar, i) => {
                const val = ds.data[i];
                if (!val) return;
                // 只在有值的色块上显示
                const w = bar.width;
                const h = bar.height;
                if (w < 20 || h < 14) return;
                ctx.fillStyle = getContrastColor(ds.backgroundColor);
                ctx.font = 'bold 11px -apple-system, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(val, bar.x, bar.y + h / 2);
              });
            }
          });
          ctx.restore();
        }
      }]
    });
  } catch (e) {
    canvas.parentElement.innerHTML = '<div class="loading-text">加载失败: ' + e.message + '</div>';
  }
}

function getContrastColor(bg) {
  // 计算亮度，返回黑色或白色
  if (!bg || bg === 'transparent') return '#fff';
  let r, g, b;
  if (bg.startsWith('#')) {
    if (bg.length === 7) {
      r = parseInt(bg.slice(1, 3), 16);
      g = parseInt(bg.slice(3, 5), 16);
      b = parseInt(bg.slice(5, 7), 16);
    } else { return '#fff'; }
  } else if (bg.startsWith('rgb')) {
    const m = bg.match(/[\d.]+/g);
    if (!m || m.length < 3) return '#fff';
    r = parseInt(m[0]); g = parseInt(m[1]); b = parseInt(m[2]);
  } else if (bg.startsWith('hsl')) {
    const m = bg.match(/[\d.]+/g);
    if (!m || m.length < 3) return '#fff';
    const l = parseFloat(m[2]);
    return l > 50 ? '#000' : '#fff';
  } else {
    return '#fff';
  }
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.5 ? '#000' : '#fff';
}

// ===== Tab 2: 项目进度甘特图 =====
async function loadGantt() {
  const container = $('#ganttContainer');
  container.innerHTML = '<div class="loading-text">加载中...</div>';

  try {
    const res = await fetch('/api/dashboard/gantt');
    const json = await res.json();
    if (!json.success || !json.data || json.data.length === 0) {
      container.innerHTML = '<div class="loading-text">暂无排产数据，请先执行排产</div>';
      return;
    }

    const projects = json.data;

    // 填充项目选择器
    const select = $('#ganttProjectSelect');
    select.innerHTML = '<option value="">全部项目</option>' +
      projects.map(p => `<option value="${p.mpsId}">${p.mpsCode || p.productName}</option>`).join('');
    select.onchange = () => renderGantt(projects, select.value);

    renderGantt(projects, '');
  } catch (e) {
    container.innerHTML = '<div class="loading-text">加载失败: ' + e.message + '</div>';
  }
}

function renderGantt(projects, filterId) {
  const container = $('#ganttContainer');
  const filtered = filterId ? projects.filter(p => p.mpsId === filterId) : projects;

  if (filtered.length === 0) {
    container.innerHTML = '<div class="loading-text">无匹配项目</div>';
    return;
  }

  // 收集所有日期
  const allDates = new Set();
  filtered.forEach(p => p.allDates.forEach(d => allDates.add(d)));
  const dates = [...allDates].sort();

  // 生成颜色映射
  const colorMap = {};
  const colors = ['#4f6ef7', '#34c759', '#ffa502', '#ff4757', '#a55eea', '#2ed573', '#ff6348', '#1e90ff', '#ff6b81', '#7bed9f', '#eccc68', '#ff9ff3', '#54a0ff', '#5f27cd', '#01a3a4'];
  let colorIdx = 0;

  let html = '';
  filtered.forEach(project => {
    const projColor = colors[colorIdx % colors.length];
    colorIdx++;

    // 计算每个工序完成率
    project.processes.forEach(proc => {
      const key = `${project.mpsId}_${proc.processSeq}`;
      if (!colorMap[key]) {
        colorMap[key] = colors[Object.keys(colorMap).length % colors.length];
      }
    });

    html += `<div class="gantt-project">
      <div class="gantt-project-title">${project.mpsCode || project.productName}</div>
      <div style="overflow-x:auto">
      <table class="gantt-table">
        <thead>
          <tr><th class="gantt-process-name">工序</th>
          ${dates.map(d => `<th>${d.slice(5)}</th>`).join('')}
          <th class="gantt-completion">完成率</th></tr>
        </thead>
        <tbody>`;

    project.processes.forEach(proc => {
      const procColor = colorMap[`${project.mpsId}_${proc.processSeq}`];
      // 计算跨度和完成率
      const totalPlanQty = proc.totalQty || 1;
      const dateSpan = dates.filter(d => {
        const idx = dates.indexOf(d);
        const startIdx = dates.indexOf(proc.startDate);
        const endIdx = dates.indexOf(proc.endDate);
        return idx >= startIdx && idx <= endIdx;
      });

      // 完成率：按时间进度估算
      const today = new Date().toISOString().split('T')[0];
      const daysPast = dates.filter(d => d <= today && d >= proc.startDate && d <= proc.endDate).length;
      const daysTotal = dateSpan.length || 1;
      const completionRate = Math.round((daysPast / daysTotal) * 100);

      html += `<tr>
        <td class="gantt-process-name">${proc.processName}</td>`;

      dates.forEach(d => {
        const qty = proc.dailyData[d] || 0;
        if (qty > 0) {
          // 用颜色深浅表示数量
          const totalForDay = Object.values(proc.dailyData).reduce((a, b) => a + b, 0) || 1;
          const ratio = qty / Math.max(...Object.values(proc.dailyData));
          const alpha = 0.3 + ratio * 0.7;
          html += `<td class="gantt-cell has-qty" style="background:${procColor};opacity:${alpha.toFixed(2)}" title="${d}: ${qty}">${qty}</td>`;
        } else {
          html += `<td class="gantt-cell"></td>`;
        }
      });

      html += `<td class="gantt-completion"><span style="color:${completionRate >= 80 ? '#34c759' : completionRate >= 50 ? '#ffa502' : '#ff4757'}">${completionRate}%</span></td>`;
      html += '</tr>';
    });

    html += '</tbody></table></div></div>';
  });

  container.innerHTML = html;
}

// ===== Tab 3: 产线日清图 =====
async function loadDaily() {
  try {
    const res = await fetch('/api/dashboard/daily-line');
    const json = await res.json();
    if (!json.success || !json.data) {
      $('#tab-daily').querySelector('.chart-container').innerHTML = '<div class="loading-text">暂无数据</div>';
      return;
    }
    dailyData = json.data;
    renderDailyFilters();
    renderDailyChart();
  } catch (e) {
    $('#tab-daily').querySelector('.chart-container').innerHTML = '<div class="loading-text">加载失败</div>';
  }
}

function renderDailyFilters() {
  const { lines, days } = dailyData;
  const lineSelect = $('#dailyLineSelect');
  lineSelect.innerHTML = lines.map(l => `<option value="${l.lineId}">${l.lineName}</option>`).join('');
  lineSelect.value = dailyData.targetLineId || (lines[0]?.lineId || '');
  lineSelect.onchange = () => refreshDaily();

  // 日期切换按钮
  const daySwitcher = $('#daySwitcher');
  // 显示一周（7天）
  const weekDays = days.slice(0, 7);
  daySwitcher.innerHTML = weekDays.map((d, i) =>
    `<button class="day-btn${d === dailyData.targetDate ? ' active' : ''}" data-date="${d}">${d.slice(5)}</button>`
  ).join('');

  $$('.day-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.day-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      refreshDaily();
    });
  });
}

function getActiveDate() {
  const activeBtn = document.querySelector('.day-btn.active');
  return activeBtn ? activeBtn.dataset.date : '';
}

async function refreshDaily() {
  const lineId = $('#dailyLineSelect').value;
  const date = getActiveDate();
  try {
    const res = await fetch(`/api/dashboard/daily-line?lineId=${encodeURIComponent(lineId)}&date=${encodeURIComponent(date)}`);
    const json = await res.json();
    if (json.success) {
      dailyData = json.data;
      renderDailyChart();
      renderDailyTable();
    }
  } catch (e) { console.error(e); }
}

function renderDailyChart() {
  const processes = dailyData.processes || [];
  const canvas = $('#chartDaily');
  destroyChart('daily');

  if (processes.length === 0) {
    canvas.parentElement.innerHTML = '<div class="loading-text" style="padding:40px">该日期该产线无排产数据</div>';
    return;
  }

  // 按工序分组，每个项目作为dataset
  const projectMap = {};
  processes.forEach(proc => {
    proc.items.forEach(item => {
      if (!projectMap[item.mpsCode]) projectMap[item.mpsCode] = [];
      projectMap[item.mpsCode].push({ process: proc.processName, qty: item.dailyQty });
    });
  });

  const processNames = processes.map(p => p.processName);
  const colors = ['#4f6ef7', '#34c759', '#ffa502', '#ff4757', '#a55eea', '#2ed573', '#ff6348', '#1e90ff'];
  const datasets = Object.entries(projectMap).map(([proj, items], i) => {
    const data = processNames.map(pn => {
      const found = items.find(it => it.process === pn);
      return found ? found.qty : 0;
    });
    return {
      label: proj,
      data,
      backgroundColor: colors[i % colors.length],
      borderColor: colors[i % colors.length],
      borderWidth: 1
    };
  });

  charts.daily = new Chart(canvas, {
    type: 'bar',
    data: { labels: processNames, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        tooltip: {},
        legend: { position: 'bottom', labels: { color: '#8b8fa3', padding: 14, usePointStyle: true } }
      },
      scales: {
        x: { stacked: true, title: { display: true, text: '工序', color: '#8b8fa3' }, ticks: { color: '#8b8fa3' }, grid: { color: '#2a2d3a' } },
        y: { stacked: true, title: { display: true, text: '数量', color: '#8b8fa3' }, ticks: { color: '#8b8fa3' }, grid: { color: '#2a2d3a' }, beginAtZero: true }
      }
    },
    plugins: [{
      id: 'dailyLabels',
      afterDatasetsDraw(chart) {
        const ctx = chart.ctx;
        ctx.save();
        chart.data.datasets.forEach((ds, di) => {
          const meta = chart.getDatasetMeta(di);
          if (meta.hidden) return;
          meta.data.forEach((bar, i) => {
            const val = ds.data[i];
            if (!val || bar.width < 20 || bar.height < 14) return;
            ctx.fillStyle = getContrastColor(ds.backgroundColor);
            ctx.font = 'bold 11px -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(val, bar.x, bar.y + bar.height / 2);
          });
        });
        ctx.restore();
      }
    }]
  });
}

function renderDailyTable() {
  const processes = dailyData.processes || [];
  const container = $('#dailyTable');
  if (processes.length === 0) { container.innerHTML = ''; return; }

  const colors = ['#4f6ef7', '#34c759', '#ffa502', '#a55eea', '#ff4757', '#2ed573', '#1e90ff', '#7bed9f'];
  let colorIdx = 0;
  const procColorMap = {};
  processes.forEach(p => {
    procColorMap[p.processName] = colors[colorIdx % colors.length];
    colorIdx++;
  });

  container.innerHTML = `
    <table class="daily-table">
      <thead><tr><th>工序</th><th>项目</th><th>数量</th></tr></thead>
      <tbody>
        ${processes.map(p => p.items.map(it => `
          <tr>
            <td>${p.processName}</td>
            <td>${it.mpsCode || it.productName}</td>
            <td><span class="qty-badge" style="background:${procColorMap[p.processName]}22;color:${procColorMap[p.processName]}">${it.dailyQty}</span></td>
          </tr>
        `).join('')).join('')}
      </tbody>
    </table>`;
}

// ===== Tab 4: 产能利用折线图 =====
let capacityView = 'line';

function bindCapacityViewSwitch() {
  $$('.capacity-view-switch .btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('.capacity-view-switch .btn').forEach(b => { b.classList.remove('btn-primary'); b.classList.add('btn-outline'); });
      btn.classList.remove('btn-outline');
      btn.classList.add('btn-primary');
      capacityView = btn.dataset.view;
      loadCapacity();
    });
  });
}

async function loadCapacity() {
  try {
    const res = await fetch(`/api/dashboard/capacity?type=${capacityView}`);
    const json = await res.json();
    if (!json.success || !json.data) {
      $('#tab-capacity').querySelector('.chart-container').innerHTML = '<div class="loading-text">暂无数据</div>';
      return;
    }
    capacityData = json.data;
    renderCapacityFilters();
    renderCapacityChart();
  } catch (e) {
    $('#tab-capacity').querySelector('.chart-container').innerHTML = '<div class="loading-text">加载失败</div>';
  }
}

function renderCapacityFilters() {
  const { lines, processes } = capacityData;
  const select = $('#capacityFilterSelect');

  if (capacityView === 'line') {
    select.innerHTML = lines.map(l => `<option value="${l.id}">${l.name}</option>`).join('');
    select.onchange = () => refreshCapacity();
  } else {
    select.innerHTML = processes.map(p => `<option value="${p.name}">${p.name}</option>`).join('');
    select.onchange = () => refreshCapacity();
  }
}

async function refreshCapacity() {
  const filterId = $('#capacityFilterSelect').value;
  try {
    const res = await fetch(`/api/dashboard/capacity?type=${capacityView}&id=${encodeURIComponent(filterId)}`);
    const json = await res.json();
    if (json.success) {
      capacityData = json.data;
      renderCapacityChart();
    }
  } catch (e) { console.error(e); }
}

function renderCapacityChart() {
  const canvas = $('#chartCapacity');
  destroyChart('capacity');

  const { dates, datasets } = capacityData;
  if (!datasets || datasets.length === 0) {
    canvas.parentElement.innerHTML = '<div class="loading-text" style="padding:40px">暂无产能数据</div>';
    return;
  }

  charts.capacity = new Chart(canvas, {
    type: 'line',
    data: { labels: dates, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        tooltip: { callbacks: { label: ctx => `${ctx.dataset.label}: ${ctx.parsed.y}%` } },
        legend: { position: 'bottom', labels: { color: '#8b8fa3', padding: 14, usePointStyle: true } }
      },
      scales: {
        x: { title: { display: true, text: '日期', color: '#8b8fa3' }, ticks: { color: '#8b8fa3' }, grid: { color: '#2a2d3a' } },
        y: {
          title: { display: true, text: '利用率 (%)', color: '#8b8fa3' },
          ticks: { color: '#8b8fa3', callback: v => v + '%' },
          grid: { color: '#2a2d3a' },
          min: 0, max: 120
        }
      }
    }
  });
}

// ===== 辅助 =====
function destroyChart(name) {
  if (charts[name]) { charts[name].destroy(); delete charts[name]; }
}

function showLoading(canvas) {
  if (!canvas.parentElement.querySelector('.loading-overlay')) {
    const overlay = document.createElement('div');
    overlay.className = 'loading-overlay';
    overlay.innerHTML = '<div class="loading-spinner"></div>';
    canvas.parentElement.style.position = 'relative';
    canvas.parentElement.appendChild(overlay);
  }
}

function hideLoading(canvas) {
  const overlay = canvas.parentElement.querySelector('.loading-overlay');
  if (overlay) overlay.remove();
}

function toggleSidebar() {
  const sidebar = document.querySelector('.sidebar');
  sidebar.classList.toggle('collapsed');
  localStorage.setItem('sidebarCollapsed', sidebar.classList.contains('collapsed'));
}