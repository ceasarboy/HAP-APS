const fs = require('fs');
const path = require('path');
const router = require('express').Router();

const CONFIG_PATH = path.join(__dirname, '..', '..', 'hap_config.json');

// 简单Token鉴权：通过环境变量 ADMIN_TOKEN 或配置文件中的 adminToken 校验
function requireAuth(req, res, next) {
  const token = process.env.ADMIN_TOKEN || readConfig().adminToken || '';
  if (!token) return next(); // 未配置Token时跳过鉴权
  const authHeader = req.headers.authorization || '';
  const providedToken = authHeader.replace('Bearer ', '') || req.body._adminToken || '';
  if (providedToken !== token) {
    return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: '需要管理员Token' } });
  }
  next();
}

// 默认配置
const DEFAULT_CONFIG = {
  appKey: '',
  sign: '',
  host: 'api.mingdao.com'
};

function readConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error('[settings] 读取配置失败:', e.message);
  }
  return { ...DEFAULT_CONFIG };
}

function writeConfig(config) {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

// 获取当前配置（脱敏）
router.get('/', (req, res) => {
  try {
    const config = readConfig();
    // 脱敏返回
    const masked = {
      appKey: maskString(config.appKey),
      sign: maskString(config.sign),
      host: config.host || DEFAULT_CONFIG.host
    };
    res.json({ success: true, data: masked });
  } catch (e) {
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// 保存配置
router.post('/', requireAuth, (req, res) => {
  try {
    const { appKey, sign, host } = req.body;
    const config = readConfig();

    if (appKey !== undefined) config.appKey = appKey;
    if (sign !== undefined) config.sign = sign;
    if (host !== undefined) config.host = host || DEFAULT_CONFIG.host;

    writeConfig(config);

    // 清除数据缓存，下次会用新凭证
    const dashboard = require('./dashboard');
    if (dashboard.clearCache) dashboard.clearCache();

    res.json({ success: true, data: { message: '配置已保存' } });
  } catch (e) {
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

// 测试连接
router.post('/test', requireAuth, async (req, res) => {
  try {
    const { appKey, sign, host } = req.body;
    const testKey = appKey || readConfig().appKey;
    const testSign = sign || readConfig().sign;
    const testHost = host || readConfig().host || DEFAULT_CONFIG.host;

    if (!testKey || !testSign) {
      return res.json({ success: false, message: '请先填写 AppKey 和 Sign' });
    }

    const https = require('https');

    // 用 getWorksheetInfo 测试凭证有效性（V2 API POST）
    const testData = JSON.stringify({
      appKey: testKey,
      sign: testSign,
      worksheetId: '_test_connection_'
    });

    const result = await new Promise((resolve) => {
      const req = https.request({
        hostname: testHost,
        port: 443,
        path: '/v2/open/worksheet/getWorksheetInfo',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(testData) },
        timeout: 10000
      }, (r) => {
        let body = '';
        r.on('data', c => body += c);
        r.on('end', () => {
          if (r.statusCode >= 500) {
            resolve({ success: false, message: `服务器错误 (${r.statusCode})` });
            return;
          }
          if (r.statusCode === 405 || r.statusCode === 400) {
            resolve({ success: false, message: `请求被拒绝 (${r.statusCode})，请检查Host配置` });
            return;
          }
          try {
            const data = JSON.parse(body);
            if (data.success === true) {
              resolve({ success: true, message: '连接成功，凭证有效' });
            } else if (data.error_code === 4) {
              resolve({ success: false, message: '凭证无效，AppKey或Sign不正确' });
            } else if (data.error_code && data.error_msg) {
              // 其他业务错误（如worksheetId不存在）说明凭证已通过验证
              resolve({ success: true, message: '凭证有效，服务连接正常' });
            } else {
              resolve({ success: false, message: data.error_msg || '未知响应' });
            }
          } catch (e) {
            resolve({ success: false, message: '返回格式异常，请检查Host是否正确' });
          }
        });
      });
      req.on('error', (e) => resolve({ success: false, message: '连接失败: ' + e.message }));
      req.on('timeout', () => { req.destroy(); resolve({ success: false, message: '连接超时（10秒）' }); });
      req.write(testData);
      req.end();
    });

    res.json(result);
  } catch (e) {
    res.status(500).json({ success: false, error: { message: e.message } });
  }
});

function maskString(str) {
  if (!str || str.length <= 8) return '****';
  return str.substring(0, 4) + '****' + str.substring(str.length - 4);
}

module.exports = router;