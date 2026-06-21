/**
 * 明道云 API V2 客户端
 * 纯V2 API，不支持V3
 * 
 * Auth: appKey + sign 放在请求体中
 * 路径: /v2/open/worksheet/{action}
 */

const https = require('https');
const querystring = require('querystring');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', '..', 'hap_config.json');

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
      return JSON.parse(raw);
    }
  } catch { /* 忽略 */ }
  return {};
}

function getCredentials() {
  const config = loadConfig();
  return {
    appKey: config.appKey || process.env.HAP_APP_KEY || process.env.HAP_APPKEY || '',
    sign: config.sign || process.env.HAP_SIGN || '',
    host: config.host || process.env.HAP_HOST || 'api.mingdao.com'
  };
}

const REQUEST_TIMEOUT = 60000;
const MAX_RESPONSE_SIZE = 10 * 1024 * 1024; // 10MB

/**
 * 发送HTTP请求
 */
function request(method, path, data = null) {
  const creds = getCredentials();
  return new Promise((resolve, reject) => {
    const bodyData = data ? JSON.stringify(data) : '';
    const options = {
      hostname: creds.host,
      port: 443,
      path: path,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyData)
      },
      timeout: REQUEST_TIMEOUT
    };

    const req = https.request(options, (res) => {
      let body = '';
      let bodySize = 0;
      res.on('data', (chunk) => {
        bodySize += chunk.length;
        if (bodySize > MAX_RESPONSE_SIZE) {
          req.destroy(new Error('响应体超过大小限制'));
          return;
        }
        body += chunk;
      });
      res.on('end', () => {
        try {
          const result = JSON.parse(body);
          resolve(result);
        } catch (e) {
          resolve({ success: false, raw: body, error: e.message });
        }
      });
    });

    req.on('error', (e) => { reject(e); });
    req.on('timeout', () => { req.destroy(new Error(`请求超时(${REQUEST_TIMEOUT}ms): ${method} ${path}`)); });

    if (data) { req.write(bodyData); }
    req.end();
  });
}

/**
 * V2 API 统一鉴权参数
 */
function buildAuthParams(params = {}) {
  const creds = getCredentials();
  return {
    appKey: creds.appKey,
    sign: creds.sign,
    ...params
  };
}

/**
 * 获取工作表字段信息
 */
async function getWorksheetInfo(worksheetId) {
  const data = buildAuthParams({ worksheetId });
  return request('POST', '/v2/open/worksheet/getWorksheetInfo', data);
}

/**
 * V2 分页获取工作表数据行
 * @returns { success, data: { rows, totalCount } }
 */
async function getFilterRows(worksheetId, options = {}) {
  const {
    pageSize = 100,
    pageIndex = 1,
    filters,
    sortId,
    isAsc,
    viewId,
    keyWords
  } = options;

  const data = buildAuthParams({
    worksheetId,
    pageSize,
    pageIndex,
    listType: 1
  });

  if (viewId) data.viewId = viewId;
  if (filters && filters.length > 0) data.filters = filters;
  if (sortId) data.sortId = sortId;
  if (isAsc !== undefined) data.isAsc = isAsc;
  if (keyWords) data.keyWords = keyWords;

  return request('POST', '/v2/open/worksheet/getFilterRows', data);
}

/**
 * 获取单行数据
 */
async function getRowById(worksheetId, rowId) {
  const data = buildAuthParams({ worksheetId, rowId });
  const path = '/v2/open/worksheet/getRowById?' + querystring.stringify(data);
  return request('GET', path);
}

/**
 * V2 新增单条行
 * @param controls - controls 数组 [{ controlId, value }]
 * @param triggerWorkflow - 是否触发工作流
 */
async function addRow(worksheetId, controls, options = {}) {
  const { triggerWorkflow = true } = options;
  const data = buildAuthParams({
    worksheetId,
    controls,
    triggerWorkflow
  });
  return request('POST', '/v2/open/worksheet/addRow', data);
}

/**
 * V2 批量新增行
 * @param rows - 二维数组，每个元素是 controls 数组 [{ controlId, value }]
 * @param triggerWorkflow - 是否触发工作流
 */
async function addRows(worksheetId, rows, options = {}) {
  const { triggerWorkflow = true, returnRowIds = true } = options;
  const data = buildAuthParams({
    worksheetId,
    rows,
    triggerWorkflow,
    returnRowIds
  });
  return request('POST', '/v2/open/worksheet/addRows', data);
}

/**
 * V2 批量编辑行
 * @param rowIds - 行ID数组
 * @param controls - controls 数组 [{ controlId, value }]
 */
async function editRows(worksheetId, rowIds, controls, options = {}) {
  const { triggerWorkflow = true } = options;
  const data = buildAuthParams({
    worksheetId,
    rowIds,
    controls,
    triggerWorkflow
  });
  return request('POST', '/v2/open/worksheet/editRows', data);
}

/**
 * V2 删除行
 * @param rowIds - 行ID数组或单个行ID
 */
async function deleteRows(worksheetId, rowIds, options = {}) {
  const { triggerWorkflow = false } = options;
  const ids = Array.isArray(rowIds) ? rowIds : [rowIds];
  const results = [];
  // V2 API 逐条删除（deleteRow 单条接口更可靠）
  for (const rowId of ids) {
    const data = buildAuthParams({
      worksheetId,
      rowId,
      triggerWorkflow
    });
    try {
      const result = await request('POST', '/v2/open/worksheet/deleteRow', data);
      results.push(result);
    } catch (e) {
      results.push({ success: false, error: e.message });
    }
  }
  return results;
}

/**
 * 分页全量读取工作表数据（兼容hapReader的getAllRows接口）
 */
async function getAllRows(worksheetId, options = {}) {
  const { pageSize = 500 } = options;
  const allRows = [];
  let pageIndex = 1;
  while (true) {
    const result = await getFilterRows(worksheetId, { pageIndex, pageSize });
    if (!result || !result.success) break;
    const rows = result.data?.rows || [];
    allRows.push(...rows);
    if (rows.length < pageSize) break;
    pageIndex++;
  }
  return allRows;
}

/**
 * 辅助：构建关联字段值 [{ rowId }]
 */
function buildRelationValue(rowId) {
  if (Array.isArray(rowId)) {
    return rowId.map(id => ({ rowId: id }));
  }
  return [{ rowId: rowId }];
}

/**
 * 辅助：构建选项字段值 { key }
 */
function buildOptionValue(key) {
  return { key };
}

module.exports = {
  request,
  buildAuthParams,
  getWorksheetInfo,
  getFilterRows,
  getRowById,
  addRow,
  addRows,
  editRows,
  deleteRows,
  getAllRows,
  buildRelationValue,
  buildOptionValue
};