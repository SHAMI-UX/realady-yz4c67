// 帳號雲端存檔：暱稱 + 密碼。只有設定了環境變數 DATA_DIR（指向持久硬碟）才會啟用。
// 沒設定時 API 會回 {ok:false,err:'off'}，避免免費版重啟後存檔消失卻讓玩家以為有備份。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || '';
const ENABLED = !!DATA_DIR;
const MAX_ACC = +(process.env.MAX_ACC || 200);           // 最多帳號數
const MAX_SAVE = +(process.env.MAX_SAVE || 1500000);     // 單一存檔上限（字元）
const MAX_BODY = MAX_SAVE + 4096;
const ORIGIN = process.env.ALLOW_ORIGIN || '*';          // 可填你的 Netlify 網址來限制來源
const REG_CODE = process.env.REG_CODE || '';             // 有設的話，註冊要填邀請碼（防陌生人註冊）
const MAX_TOK = 5;                                       // 每個帳號最多同時登入的裝置數

if (ENABLED) fs.mkdirSync(DATA_DIR, { recursive: true });

const norm = n => String(n || '').normalize('NFC').trim();
const okName = n => n.length >= 2 && n.length <= 12 && !/[\s\u0000-\u001f<>"'\\\/]/.test(n);
const okPass = p => typeof p === 'string' && p.length >= 6 && p.length <= 64;
const fileOf = n => path.join(DATA_DIR, 'acc_' + crypto.createHash('sha256').update(n.toLowerCase()).digest('hex').slice(0, 32) + '.json');

function readAcc(n) { try { return JSON.parse(fs.readFileSync(fileOf(n), 'utf8')); } catch (e) { return null; } }
function writeAcc(n, o) { const f = fileOf(n), t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, f); }
function countAcc() { try { return fs.readdirSync(DATA_DIR).filter(f => /^acc_.*\.json$/.test(f)).length; } catch (e) { return 0; } }

const hashPw = (p, salt) => crypto.scryptSync(p, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const tokHash = t => crypto.createHash('sha256').update(t).digest('hex');

// 簡單限速：視窗內次數
const buckets = new Map();
function hit(key, max, winMs) {
  const now = Date.now(); let b = buckets.get(key);
  if (!b || now - b.t > winMs) b = { t: now, n: 0 };
  b.n++; buckets.set(key, b); return b.n <= max;
}
function fails(key) { const b = buckets.get(key); return b && Date.now() - b.t <= 900000 ? b.n : 0; }
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 3600000) buckets.delete(k); }, 600000).unref();

// 在 Render 這類代理後面，取 x-forwarded-for 最後一段（由代理自己加上，不是玩家能偽造的那段）
function ipOf(req) { const x = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean); return x.length ? x[x.length - 1] : String(req.socket.remoteAddress || ''); }

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': ORIGIN, 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function body(req, cb) {
  let n = 0; const chunks = []; let dead = false;
  req.on('data', c => { n += c.length; if (n > MAX_BODY) { dead = true; cb(null, 'big'); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { if (dead) return; try { cb(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { cb(null, 'bad'); } });
  req.on('error', () => {});
}

function meta(a) { const s = a.save; return s ? { rev: a.rev, lv: s.lv, at: s.at, v: s.v, n: s.code.length } : { rev: a.rev, lv: 0, at: 0, n: 0 }; }

function authed(a, t) { if (typeof t !== 'string' || t.length < 20) return false; const h = tokHash(t); return (a.toks || []).some(x => same(x, h)); }

function api(req, res, route, m) {
  const ip = ipOf(req);
  if (route === 'info') return send(res, 200, { ok: true, on: true, maxSave: MAX_SAVE, inv: !!REG_CODE });
  const name = norm(m.u);
  if (!okName(name)) return send(res, 200, { ok: false, err: 'name', msg: '帳號要 2–12 字，不能有空白或特殊符號' });

  if (route === 'reg') {
    if (!hit('reg:' + ip, 10, 3600000)) return send(res, 429, { ok: false, err: 'rate', msg: '嘗試太多次，請稍後再試' });
    if (REG_CODE && !(typeof m.inv === 'string' && same(m.inv.trim(), REG_CODE))) return send(res, 200, { ok: false, err: 'inv', msg: '邀請碼不正確' });
    if (!okPass(m.p)) return send(res, 200, { ok: false, err: 'pass', msg: '密碼要 6–64 字' });
    if (readAcc(name)) return send(res, 200, { ok: false, err: 'exists', msg: '這個帳號已經有人用了，換一個' });
    if (countAcc() >= MAX_ACC) return send(res, 200, { ok: false, err: 'full', msg: '帳號數量已滿' });
    const salt = crypto.randomBytes(16).toString('hex'), tok = crypto.randomBytes(24).toString('hex');
    const a = { name, salt, pw: hashPw(m.p, salt), toks: [tokHash(tok)], rev: 0, save: null, prev: null, created: Date.now() };
    writeAcc(name, a);
    return send(res, 200, { ok: true, tok, meta: meta(a) });
  }

  const a = readAcc(name);
  if (route === 'login') {
    const fk = 'fail:' + name.toLowerCase() + ':' + ip;
    const gk = 'failn:' + name.toLowerCase();
    if (fails(fk) >= 8 || fails(gk) >= 30) return send(res, 429, { ok: false, err: 'lock', msg: '密碼錯太多次，請 15 分鐘後再試' });
    if (!a || typeof m.p !== 'string' || !same(hashPw(m.p, a.salt), a.pw)) {
      hit(fk, 1e9, 900000); hit(gk, 1e9, 900000);
      return send(res, 200, { ok: false, err: 'auth', msg: '帳號或密碼不正確' });
    }
    buckets.delete(fk); buckets.delete(gk);
    const tok = crypto.randomBytes(24).toString('hex');
    a.toks = (a.toks || []).concat(tokHash(tok)).slice(-MAX_TOK);
    writeAcc(name, a);
    return send(res, 200, { ok: true, tok, meta: meta(a) });
  }

  // 以下需要 token
  if (!a || !authed(a, m.t)) return send(res, 200, { ok: false, err: 'token', msg: '登入已失效，請重新登入' });
  if (route === 'meta') return send(res, 200, { ok: true, meta: meta(a) });
  if (route === 'get') return send(res, 200, { ok: true, meta: meta(a), code: a.save ? a.save.code : '' });
  if (route === 'put') {
    if (!hit('put:' + name.toLowerCase(), 40, 60000)) return send(res, 429, { ok: false, err: 'rate', msg: '上傳太頻繁' });
    const code = m.code;
    if (typeof code !== 'string' || !/^HZ[12]\.[0-9a-z]+\.[A-Za-z0-9+\/=]+$/.test(code) || code.length > MAX_SAVE) return send(res, 200, { ok: false, err: 'code', msg: '存檔格式不正確或太大' });
    if (+m.base !== a.rev) return send(res, 200, { ok: false, err: 'conflict', msg: '雲端存檔已被別的裝置更新', meta: meta(a) });
    a.prev = a.save; a.save = { code, lv: Math.max(0, Math.min(9999, +m.lv | 0)), at: Date.now(), v: String(m.v || '').slice(0, 12) }; a.rev++;
    writeAcc(name, a);
    return send(res, 200, { ok: true, meta: meta(a) });
  }
  if (route === 'logout') { const h = tokHash(m.t); a.toks = a.toks.filter(x => !same(x, h)); writeAcc(name, a); return send(res, 200, { ok: true }); }
  if (route === 'pass') {
    if (!okPass(m.np)) return send(res, 200, { ok: false, err: 'pass', msg: '新密碼要 6–64 字' });
    if (typeof m.p !== 'string' || !same(hashPw(m.p, a.salt), a.pw)) return send(res, 200, { ok: false, err: 'auth', msg: '舊密碼不正確' });
    a.salt = crypto.randomBytes(16).toString('hex'); a.pw = hashPw(m.np, a.salt); a.toks = [tokHash(m.t)];
    writeAcc(name, a);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { ok: false, err: 'route' });
}

// 回傳 true 代表這個請求已由帳號 API 處理
function handle(req, res) {
  const u = String(req.url || '').split('?')[0];
  if (!u.startsWith('/api/')) return false;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': ORIGIN, 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' });
    res.end(); return true;
  }
  const route = u.slice(5);
  if (!ENABLED) { send(res, 200, { ok: false, err: 'off', on: false, msg: '伺服器尚未開啟雲端存檔' }); return true; }
  if (route === 'info') { api(req, res, 'info', {}); return true; }
  if (req.method !== 'POST') { send(res, 405, { ok: false, err: 'method' }); return true; }
  body(req, (m, err) => {
    if (err === 'big') return send(res, 413, { ok: false, err: 'big', msg: '存檔太大' });
    if (!m || typeof m !== 'object') return send(res, 400, { ok: false, err: 'bad' });
    try { api(req, res, route, m); } catch (e) { console.error('api error', route, e && e.message); send(res, 500, { ok: false, err: 'server', msg: '伺服器錯誤' }); }
  });
  return true;
}

module.exports = { handle, ENABLED };
