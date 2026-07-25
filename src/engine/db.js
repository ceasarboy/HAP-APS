const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'aps.db');

let db = null;
let saveTimer = null;
const SAVE_DELAY = 500;

async function initDB() {
  const SQL = await initSqlJs();

  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  // 创建同步状态表
  db.run(`CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);

  // 创建日排产缓存表
  db.run(`CREATE TABLE IF NOT EXISTS dsched_cache (
    rowid TEXT PRIMARY KEY,
    mps_id TEXT DEFAULT '',
    process_id TEXT DEFAULT '',
    line_id TEXT DEFAULT '',
    line_name TEXT DEFAULT '',
    process_name TEXT DEFAULT '',
    date TEXT DEFAULT '',
    daily_qty INTEGER DEFAULT 0,
    completed_qty INTEGER DEFAULT 0,
    status TEXT DEFAULT '',
    lplan_rowid TEXT DEFAULT '',
    updated_at TEXT DEFAULT ''
  )`);

  // 兼容旧表：如果 line_name/process_name 列不存在则添加
  try {
    db.run('ALTER TABLE dsched_cache ADD COLUMN line_name TEXT DEFAULT ""');
  } catch (e) { /* 列已存在 */ }
  try {
    db.run('ALTER TABLE dsched_cache ADD COLUMN process_name TEXT DEFAULT ""');
  } catch (e) { /* 列已存在 */ }

  // 创建产线生产计划缓存表
  db.run(`CREATE TABLE IF NOT EXISTS lplan_cache (
    rowid TEXT PRIMARY KEY,
    mps_id TEXT DEFAULT '',
    process_id TEXT DEFAULT '',
    line_id TEXT DEFAULT '',
    plan_qty INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT ''
  )`);

  // 创建MPS缓存表（供报工接口反查产品名）
  db.run(`CREATE TABLE IF NOT EXISTS mps_cache (
    rowid TEXT PRIMARY KEY,
    code TEXT DEFAULT '',
    product_id TEXT DEFAULT '',
    product_name TEXT DEFAULT '',
    plan_qty INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT ''
  )`);

  return db;
}

function save() {
  if (!db) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(doSave, SAVE_DELAY);
}

function saveSync() {
  if (!db) return;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  doSaveSync();
}

function doSave() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFile(DB_PATH, buffer, (err) => {
    if (err) console.error('[db] 异步保存失败:', err.message);
  });
  saveTimer = null;
}

// 真正的同步写入，用于关键操作（进程崩溃前确保落盘）
function doSaveSync() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(DB_PATH, buffer);
  } catch (e) {
    console.error('[db] 同步保存失败:', e.message);
  }
  saveTimer = null;
}

function run(sql, params = []) {
  if (!db) return { lastInsertRowid: 0 };
  db.run(sql, params);
  save();
  // 仅对INSERT语句查询last_insert_rowid
  const isInsert = /^\s*INSERT\s/i.test(sql);
  if (isInsert) {
    const result = queryOne('SELECT last_insert_rowid() as id');
    return { lastInsertRowid: result ? result.id : 0 };
  }
  return { lastInsertRowid: 0 };
}

function queryAll(sql, params = []) {
  if (!db) return [];
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

module.exports = { initDB, db: () => db, run, queryAll, queryOne, save, saveSync };