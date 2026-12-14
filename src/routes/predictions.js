'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { execFileSync } = require('child_process');
const db = require('../db');
const config = require('../config');
const { MARKETS, STOCK_MARKETS, normalizeSymbol, resolveSymbolName, fetchSecurityName, expandMarketFilter } = require('../market');
const { resolveUser } = require('../auth');
const { manualVerify } = require('../verify');
const router = express.Router();

function nextTradingDay(from = new Date()) {
  const d = new Date(from);
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

function todayStr() { return new Date().toISOString().slice(0, 10); }

const COS_PYTHON = process.env.COS_PYTHON || '/opt/experience/backend/.venv/bin/python';
const COS_HELPER = process.env.COS_UPLOAD_HELPER || path.resolve(__dirname, '..', '..', 'scripts', 'cos_upload.py');

function runCosHelper(args, input) {
  if (process.env.COS_ENABLED === 'false') return null;
  try {
    const out = execFileSync(COS_PYTHON, [COS_HELPER, ...args], {
      input: input || Buffer.alloc(0),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(out);
    return parsed && parsed.ok ? parsed : null;
  } catch (err) {
    console.error('[cos] helper failed', err.message);
    return null;
  }
}

function readCosObject(key) {
  return execFileSync(COS_PYTHON, [COS_HELPER, '--get', key], {
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function cosKeyFromUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const key = decodeURIComponent(new URL(value).pathname.replace(/^\//, ''));
    return key || null;
  } catch {
    return null;
  }
}

function storeReasonHtml(row, html) {
  const key = `stockforecast/reasons/${row.id}.html`;
  const cos = runCosHelper(['--private', key], html);
  if (cos?.url) return cos.url;
  const safeName = `${row.id}.html`;
  fs.writeFileSync(path.join(config.reasonsDir, safeName), html);
  return safeName;
}

function removeReasonFile(value) {
  if (!value) return;
  const key = cosKeyFromUrl(value);
  if (key) {
    runCosHelper(['--delete', key]);
    return;
  }
  if (!/^[A-Za-z0-9_-]+\.html$/.test(value)) return;
  const fp = path.join(config.reasonsDir, value);
  if (fs.existsSync(fp)) fs.unlinkSync(fp);
}

// 上传的 HTML 文件优先私有写入 COS，失败时回退本地 reasonsDir
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.reasonMaxBytes },
  fileFilter: (req, file, cb) => {
    const ok = /\.html?$/i.test(file.originalname) || /html/i.test(file.mimetype || '');
    cb(null, !!ok);
  },
});

// 提交预测（支持 multipart 上传 HTML 文件，或 JSON 传 reason_html 文本）
router.post('/', (req, res, next) => {
  upload.single('reason_file')(req, res, (err) => {
    if (err) return res.status(400).json({ code: 400, msg: 'HTML 文件上传失败：' + err.message });
    next();
  });
}, resolveUser, async (req, res) => {
  const body = req.body || {};
  const market = body.market;
  const symbol = body.symbol;
  const target_date = body.target_date;
  const direction = body.direction;
  const caption = (body.reason || '').toString().slice(0, 500);
  const symbolNameInput = (body.symbol_name || '').toString().trim();
  // 提交方式：Bearer API Key 视为接口提交，否则为网页手工提交
  const submitSource = (req.headers['authorization'] && /^Bearer\s+/i.test(req.headers['authorization'])) ? 'api' : 'web';

  if (!MARKETS[market]) return res.status(400).json({ code: 400, msg: 'market 非法' });
  if (!['UP', 'DOWN'].includes(direction)) return res.status(400).json({ code: 400, msg: 'direction 必须为 UP 或 DOWN' });
  const sym = normalizeSymbol(market, symbol);
  if (!sym) return res.status(400).json({ code: 400, msg: '证券代码格式非法' });
  const tdate = target_date || nextTradingDay();
  if (tdate < todayStr()) return res.status(400).json({ code: 400, msg: '目标交易日不能早于今天' });

  if (tdate === todayStr()) {
    const now = new Date();
    if (now.getHours() > config.submitDeadlineHour ||
       (now.getHours() === config.submitDeadlineHour && now.getMinutes() >= config.submitDeadlineMinute)) {
      return res.status(400).json({ code: 400, msg: '已过今日提交截止时间' });
    }
  }

  // 个股优先使用用户提交的证券名称；预设大盘用映射；其余回退到代码
  // 用户未填真实名称（输入与代码相同）时忽略，统一解析中文名，避免存成英文代码
  const effectiveInput = (symbolNameInput && symbolNameInput.toLowerCase() !== sym) ? symbolNameInput : '';
  // 预置指数命中则用中文名（resolveSymbolName 未命中会回退成代码，故与代码比较判断是否真正命中）
  const preset = resolveSymbolName(sym, '');
  let symbolName = effectiveInput || (preset && preset.toLowerCase() !== sym ? preset : '');
  // 个股未命中预置映射且用户未填名称时，尝试从行情源拉取证券中文名（best-effort）
  if (!symbolName && STOCK_MARKETS.includes(market)) {
    try {
      const fetched = await fetchSecurityName(sym);
      if (fetched) symbolName = fetched;
    } catch (e) { /* 忽略，回退到代码 */ }
  }
  if (!symbolName) symbolName = sym;

  try {
    db.prepare(`INSERT INTO predictions (user_id, market, symbol, symbol_name, target_date, direction, reason, submit_source)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id, symbol, target_date) DO UPDATE SET
        direction=excluded.direction, reason=excluded.reason, status='PENDING',
        actual_change=NULL, is_hit=NULL, verified_at=NULL, updated_at=datetime('now'),
        submit_source=excluded.submit_source`)
      .run(req.user.id, market, sym, symbolName, tdate, direction, caption, submitSource);

    const row = db.prepare('SELECT * FROM predictions WHERE user_id=? AND symbol=? AND target_date=?')
      .get(req.user.id, sym, tdate);

    // 解析 HTML 逻辑内容（来源于上传文件或 JSON 字段 reason_html）
    let html = null;
    if (req.file && req.file.buffer && req.file.buffer.length) html = req.file.buffer;
    else if (typeof body.reason_html === 'string' && body.reason_html.length) html = Buffer.from(body.reason_html, 'utf8');

    if (html) {
      if (html.length > config.reasonMaxBytes) {
        return res.status(400).json({ code: 400, msg: 'HTML 文件超出大小限制' });
      }
      const reasonFile = storeReasonHtml(row, html);
      db.prepare('UPDATE predictions SET reason_file=?, reason=? WHERE id=?')
        .run(reasonFile, caption, row.id);
      row.reason_file = reasonFile;
      row.reason = caption;
    }

    res.json({ code: 0, data: row });
  } catch (e) {
    res.status(500).json({ code: 500, msg: '提交失败: ' + e.message });
  }
});

// 读取某条预测关联的 HTML 逻辑文件（需鉴权，仅本人可见）
router.get('/:id/reason', resolveUser, (req, res) => {
  const ids = req.viewUserIds;
  const ph = ids.map(() => '?').join(',');
  const row = db.prepare(`SELECT * FROM predictions WHERE id=? AND user_id IN (${ph})`).get(parseInt(req.params.id, 10), ...ids);
  if (!row || !row.reason_file) return res.status(404).json({ code: 404, msg: '无关联逻辑文件' });
  const cosKey = cosKeyFromUrl(row.reason_file);
  let bytes;
  if (cosKey) {
    try {
      bytes = readCosObject(cosKey);
    } catch (err) {
      console.error('[cos] 读取逻辑文件失败', err.message);
      return res.status(404).json({ code: 404, msg: '文件不存在' });
    }
  } else {
    if (!/^[A-Za-z0-9_-]+\.html$/.test(row.reason_file)) return res.status(404).json({ code: 404, msg: '文件不存在' });
    const fp = path.join(config.reasonsDir, row.reason_file);
    if (!fs.existsSync(fp)) return res.status(404).json({ code: 404, msg: '文件不存在' });
    bytes = fs.readFileSync(fp);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: *; font-src * data:; connect-src 'none'");
  res.send(bytes);
});

// 列表/筛选（同一 symbol+target_date 只保留最新一条，避免重复提交导致多条）
router.get('/', resolveUser, (req, res) => {
  const { market, status, symbol, target_date, source, start_date, end_date, page = 1, size = 20 } = req.query;
  let ids = req.viewUserIds;
  if (req.query.user) ids = [parseInt(req.query.user, 10)];
  const ph = ids.map(() => '?').join(',');
  const where = [`user_id IN (${ph})`];
  const params = [...ids];
  const markets = expandMarketFilter(market);
  if (markets) { where.push(`market IN (${markets.map(() => '?').join(',')})`); params.push(...markets); }
  if (symbol) { where.push('symbol=?'); params.push(symbol); }
  if (status) { where.push('status=?'); params.push(status); }
  if (target_date) { where.push('target_date=?'); params.push(target_date); }
  if (source) { where.push('submit_source=?'); params.push(source); }
  if (start_date) { where.push('target_date>=?'); params.push(start_date); }
  if (end_date) { where.push('target_date<=?'); params.push(end_date); }
  // 去重：ROW_NUMBER() 按每个 symbol+target_date 取 id DESC 最新一条
  const sql = `SELECT * FROM (
    SELECT *, ROW_NUMBER() OVER(PARTITION BY symbol, target_date ORDER BY id DESC) AS _rn
    FROM predictions WHERE ${where.join(' AND ')}) t
    WHERE _rn=1 ORDER BY target_date DESC, id DESC LIMIT ? OFFSET ?`;
  const list = db.prepare(sql).all(...params, parseInt(size, 10), (parseInt(page, 10) - 1) * parseInt(size, 10));
  // 总数也按去重后计算
  const totalSql = `SELECT COUNT(*) c FROM (
    SELECT 1 FROM predictions WHERE ${where.join(' AND ')}
    GROUP BY symbol, target_date)`;
  const total = db.prepare(totalSql).get(...params).c;
  res.json({ code: 0, data: { list, total, page: parseInt(page, 10), size: parseInt(size, 10) } });
});

router.get('/:id', resolveUser, (req, res) => {
  const ids = req.viewUserIds;
  const ph = ids.map(() => '?').join(',');
  const row = db.prepare(`SELECT * FROM predictions WHERE id=? AND user_id IN (${ph})`).get(req.params.id, ...ids);
  if (!row) return res.status(404).json({ code: 404, msg: '未找到' });
  res.json({ code: 0, data: row });
});

// 编辑预测信息（仅本人/同 scope 或管理员）：方向、理由、逻辑 HTML 文件
router.patch('/:id', (req, res, next) => {
  upload.single('reason_file')(req, res, (err) => {
    if (err) return res.status(400).json({ code: 400, msg: 'HTML 文件上传失败：' + err.message });
    next();
  });
}, resolveUser, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare('SELECT * FROM predictions WHERE id=?').get(id);
  if (!row) return res.status(404).json({ code: 404, msg: '未找到预测' });
  const isAdmin = req.headers['x-admin-pass'] === config.adminPass;
  if (!req.viewUserIds.includes(row.user_id) && !isAdmin) {
    return res.status(403).json({ code: 403, msg: '无权修改该预测' });
  }
  const body = req.body || {};
  const direction = body.direction;
  if (direction && !['UP', 'DOWN'].includes(direction)) {
    return res.status(400).json({ code: 400, msg: 'direction 必须为 UP 或 DOWN' });
  }
  const dir = (direction && ['UP', 'DOWN'].includes(direction)) ? direction : row.direction;
  const reason = body.reason !== undefined ? (body.reason || '').toString().slice(0, 500) : row.reason;
  const dirChanged = dir !== row.direction;

  // 处理逻辑 HTML 文件：上传新文件则覆盖，否则可按要求删除
  let reasonFile = row.reason_file;
  const html = (req.file && req.file.buffer && req.file.buffer.length)
    ? req.file.buffer
    : (typeof body.reason_html === 'string' && body.reason_html.length ? Buffer.from(body.reason_html, 'utf8') : null);
  if (html) {
    if (html.length > config.reasonMaxBytes) return res.status(400).json({ code: 400, msg: 'HTML 文件超出大小限制' });
    reasonFile = storeReasonHtml(row, html);
  } else if (parseInt(body.remove_reason_file, 10) === 1 && row.reason_file) {
    removeReasonFile(row.reason_file);
    reasonFile = null;
  }

  try {
    const sets = ['direction=?', 'reason=?', 'reason_file=?', "updated_at=datetime('now')"];
    const params = [dir, reason, reasonFile];
    // 方向改变则重置校验状态（旧的命中/未中已无意义）
    if (dirChanged) {
      sets.push("status='PENDING'", 'actual_change=NULL', 'is_hit=NULL', 'verified_at=NULL');
    }
    db.prepare(`UPDATE predictions SET ${sets.join(', ')} WHERE id=?`).run(...params, id);
    res.json({ code: 0, data: db.prepare('SELECT * FROM predictions WHERE id=?').get(id) });
  } catch (e) {
    res.status(500).json({ code: 500, msg: '保存失败: ' + e.message });
  }
});

// 删除预测（仅本人/同 scope 或管理员）
router.delete('/:id', resolveUser, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare('SELECT * FROM predictions WHERE id=?').get(id);
  if (!row) return res.status(404).json({ code: 404, msg: '未找到预测' });
  const isAdmin = req.headers['x-admin-pass'] === config.adminPass;
  if (!req.viewUserIds.includes(row.user_id) && !isAdmin) {
    return res.status(403).json({ code: 403, msg: '无权删除该预测' });
  }
  try {
    if (row.reason_file) removeReasonFile(row.reason_file);
    db.prepare('DELETE FROM predictions WHERE id=?').run(id);
    res.json({ code: 0, msg: '已删除' });
  } catch (e) {
    res.status(500).json({ code: 500, msg: '删除失败: ' + e.message });
  }
});

// 手动修正预测结果（仅本人或管理员）
//  - result: 'HIT' | 'MISS'   -> 直接判定命中/未中（VERIFIED）
//  - result: 'PENDING'        -> 恢复为待校验
//  - actual_change(兼容)       -> 按涨跌幅规则自动判定
router.patch('/:id/result', resolveUser, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare('SELECT * FROM predictions WHERE id=?').get(id);
  if (!row) return res.status(404).json({ code: 404, msg: '未找到预测' });
  const isAdmin = req.headers['x-admin-pass'] === config.adminPass;
  if (!req.viewUserIds.includes(row.user_id) && !isAdmin) {
    return res.status(403).json({ code: 403, msg: '无权修改该预测' });
  }
  const body = req.body || {};
  // 直接设置命中 / 未中
  if (body.result === 'HIT' || body.result === 'MISS') {
    const hit = body.result === 'HIT' ? 1 : 0;
    db.prepare(`UPDATE predictions SET status='VERIFIED', is_hit=?, verified_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
      .run(hit, id);
    return res.json({ code: 0, data: db.prepare('SELECT * FROM predictions WHERE id=?').get(id) });
  }
  // 恢复为待校验
  if (body.result === 'PENDING' || body.reset) {
    db.prepare(`UPDATE predictions SET status='PENDING', actual_change=NULL, is_hit=NULL, verified_at=NULL, updated_at=datetime('now') WHERE id=?`)
      .run(id);
    return res.json({ code: 0, data: db.prepare('SELECT * FROM predictions WHERE id=?').get(id) });
  }
  // 兼容：传实际涨跌幅则按规则自动判定
  if (body.actual_change !== undefined && body.actual_change !== null && body.actual_change !== '') {
    const actual = parseFloat(body.actual_change);
    if (isNaN(actual)) return res.status(400).json({ code: 400, msg: '实际涨跌幅无效' });
    const r = manualVerify(id, actual);
    if (!r) return res.status(404).json({ code: 404, msg: '未找到预测' });
    return res.json({ code: 0, data: r });
  }
  return res.status(400).json({ code: 400, msg: '缺少有效的修改参数' });
});

module.exports = router;
module.exports.nextTradingDay = nextTradingDay;
