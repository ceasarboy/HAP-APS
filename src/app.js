require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { initDB } = require('./engine/db');

async function start() {
  // 初始化数据库
  await initDB();
  console.log('[APS] 数据库初始化完成');

  const app = express();
  const PORT = process.env.PORT || 3006;

  // 中间件
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // 请求日志
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - start;
      console.log(`[APS] ${req.method} ${req.originalUrl} ${res.statusCode} ${ms}ms`);
    });
    next();
  });

  // 静态文件（前端界面）
  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir));

  // 首页
  app.get('/', (req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // 看板页
  app.get('/dashboard', (req, res) => {
    res.sendFile(path.join(publicDir, 'dashboard.html'));
  });

  // 设置页
  app.get('/settings', (req, res) => {
    res.sendFile(path.join(publicDir, 'settings.html'));
  });

  // API 路由
  const scheduleRoutes = require('./routes/schedule');
  const workReportRoutes = require('./routes/workReport');
  const dashboardRoutes = require('./routes/dashboard');
  const settingsRoutes = require('./routes/settings');
  const calendarRoutes = require('./routes/calendar');

  app.use('/api/schedule', scheduleRoutes);
  app.use('/api/work-report', workReportRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/calendar', calendarRoutes);

  // 健康检查
  app.get('/api/health', (req, res) => {
    res.json({
      success: true,
      service: 'APS Engine',
      version: '1.0.0',
      timestamp: new Date().toISOString()
    });
  });

  // 同步状态
  app.get('/api/sync/status', (req, res) => {
    const { getSyncStatus } = require('./engine/sync');
    res.json({ success: true, data: getSyncStatus() });
  });

  // 策略列表（供前端选择）
  app.get('/api/strategies', (req, res) => {
    const { STRATEGIES } = require('./engine/scheduler');
    res.json({ success: true, data: STRATEGIES });
  });

  // 404 — 仅对 /api 路径返回JSON，其他走前端路由
  app.use('/api', (req, res) => {
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: '接口不存在' } });
  });

  // 错误处理
  app.use((err, req, res, next) => {
    console.error('[APS] Server Error:', err);
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: err.message || '服务器内部错误' } });
  });

  // 确保data目录存在
  const dataDir = path.join(__dirname, '..', 'data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  app.listen(PORT, () => {
    console.log('============================================================');
    console.log(`  APS Engine running on port ${PORT}`);
    console.log(`  Web:     http://localhost:${PORT}/`);
    console.log(`  Health:  http://localhost:${PORT}/api/health`);
    console.log(`  Schedule: POST http://localhost:${PORT}/api/schedule`);
    console.log(`  WReport:  POST http://localhost:${PORT}/api/work-report`);
    console.log('============================================================');
  });
}

start().catch(e => {
  console.error('[APS] 启动失败:', e);
  process.exit(1);
});