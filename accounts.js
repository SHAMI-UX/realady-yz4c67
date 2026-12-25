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
const MAX_TOK = 5;
const MAX_HIST = 5;                                      // 保留最近幾個舊版本                                       // 每個帳號最多同時登入的裝置數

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


// ===== 好友 =====
const MAX_FR = +(process.env.MAX_FR || 20);               // 好友上限
const sha = x => crypto.createHash('sha256').update(x).digest('hex').slice(0, 32);
const frFile = n => path.join(DATA_DIR, 'fr_' + sha(n.toLowerCase()) + '.json');
function readFr(n) { try { const o = JSON.parse(fs.readFileSync(frFile(n), 'utf8')); return { fr: o.fr || [], rin: o.rin || [], rout: o.rout || [] }; } catch (e) { return { fr: [], rin: [], rout: [] }; } }
function writeFr(n, o) { const f = frFile(n), t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, f); }
const low = x => String(x).toLowerCase();
const has = (arr, n) => arr.some(x => low(x) === low(n));
const without = (arr, n) => arr.filter(x => low(x) !== low(n));
const presence = new Map();   // 帳號小寫 -> { lv, map, room, at }（只放記憶體，重啟就清空）
const invites = new Map();    // 收件人小寫 -> [{ from, room, kind, at }]
const tokCache = new Map();   // 帳號小寫 -> { name, set }，避免每次都解析整個存檔檔案
setInterval(() => { const now = Date.now(); for (const [k, p] of presence) if (now - p.at > 600000) presence.delete(k); for (const [k, l] of invites) { const r = l.filter(i => now - i.at < 120000); if (r.length) invites.set(k, r); else invites.delete(k); } }, 60000).unref();

const KICK_MSG = '你的帳號在另一台裝置上線了，這台已登出（存檔還在這支手機上）';
function tokErr(a, t) {
  if (a && typeof t === 'string' && (a.old || []).some(x => x === tokHash(t))) return { ok: false, err: 'kick', msg: KICK_MSG };
  return { ok: false, err: 'token', msg: '登入已失效，請重新登入' };
}
function authFast(name, t) {
  if (typeof t !== 'string' || t.length < 20) return null;
  const k = low(name), h = tokHash(t), c = tokCache.get(k);
  if (c && c.set.has(h)) return c.name;
  const a = readAcc(name);
  if (!a || !authed(a, t)) return null;
  tokCache.set(k, { name: a.name, set: new Set(a.toks) });
  return a.name;
}
const ROOM_RE = /^[a-z0-9_-]{2,24}$/;
const clampInt = (v, a, b) => Math.max(a, Math.min(b, +v | 0));

function friendApi(res, route, name, m) {
  const me = authFast(name, m.t);
  if (!me) return send(res, 200, tokErr(readAcc(name), m.t));
  const lme = low(me), now = Date.now();
  const f = readFr(me);

  if (route === 'fr') {
    if (!hit('fr:' + lme, 20, 60000)) return send(res, 429, { ok: false, err: 'rate', msg: '太頻繁' });
    const p = m.p && typeof m.p === 'object' ? m.p : {};
    presence.set(lme, { lv: clampInt(p.lv, 0, 9999), map: String(p.map || '').slice(0, 12), room: ROOM_RE.test(String(p.room || '')) ? String(p.room) : '', pid: /^[a-z0-9]{3,12}$/.test(String(p.pid || '')) ? String(p.pid) : '', at: now });
    const friends = f.fr.map(n => { const q = presence.get(low(n)), on = !!(q && now - q.at < 60000); return { n, on, lv: on ? q.lv : 0, map: on ? q.map : '', room: on ? q.room : '', pid: on ? q.pid : '' }; });
    const inv = (invites.get(lme) || []).filter(i => now - i.at < 120000);
    return send(res, 200, { ok: true, friends, rin: f.rin, rout: f.rout, inv, max: MAX_FR });
  }

  if (route === 'fadd') {
    if (!hit('fadd:' + lme, 20, 3600000)) return send(res, 429, { ok: false, err: 'rate', msg: '今天加太多次了，請稍後再試' });
    const to = norm(m.to);
    if (!okName(to)) return send(res, 200, { ok: false, err: 'name', msg: '帳號格式不對' });
    if (low(to) === lme) return send(res, 200, { ok: false, err: 'self', msg: '不能加自己' });
    const ta = readAcc(to);
    if (!ta) return send(res, 200, { ok: false, err: 'none', msg: '找不到這個帳號' });
    const tn = ta.name, g = readFr(tn);
    if (has(f.fr, tn)) return send(res, 200, { ok: false, err: 'dup', msg: '已經是好友了' });
    if (f.fr.length >= MAX_FR) return send(res, 200, { ok: false, err: 'full', msg: '你的好友已滿（' + MAX_FR + ' 人）' });
    if (g.fr.length >= MAX_FR) return send(res, 200, { ok: false, err: 'full', msg: '對方好友已滿' });
    if (has(f.rin, tn)) { // 對方也剛好加了我：直接成為好友
      f.rin = without(f.rin, tn); g.rout = without(g.rout, me); f.fr.push(tn); g.fr.push(me);
      writeFr(me, f); writeFr(tn, g);
      return send(res, 200, { ok: true, state: 'friends', n: tn });
    }
    if (has(g.rin, me)) return send(res, 200, { ok: true, state: 'sent', n: tn });
    if (g.rin.length >= 30) return send(res, 200, { ok: false, err: 'full', msg: '對方的好友請求太多了' });
    g.rin.push(me); f.rout.push(tn);
    writeFr(tn, g); writeFr(me, f);
    return send(res, 200, { ok: true, state: 'sent', n: tn });
  }

  if (route === 'fok' || route === 'fno') {
    const from = (f.rin.find(x => low(x) === low(norm(m.from)))) || '';
    if (!from) return send(res, 200, { ok: false, err: 'none', msg: '這個請求已經不存在' });
    const g = readFr(from);
    f.rin = without(f.rin, from); g.rout = without(g.rout, me);
    if (route === 'fok') {
      if (f.fr.length >= MAX_FR) return send(res, 200, { ok: false, err: 'full', msg: '你的好友已滿（' + MAX_FR + ' 人）' });
      if (g.fr.length >= MAX_FR) return send(res, 200, { ok: false, err: 'full', msg: '對方好友已滿' });
      if (!has(f.fr, from)) f.fr.push(from);
      if (!has(g.fr, me)) g.fr.push(me);
    }
    writeFr(me, f); writeFr(from, g);
    return send(res, 200, { ok: true });
  }

  if (route === 'fdel') {
    const t = String(m.n || '');
    const tn = f.fr.find(x => low(x) === low(t)) || f.rout.find(x => low(x) === low(t)) || '';
    if (!tn) return send(res, 200, { ok: true });
    const g = readFr(tn);
    f.fr = without(f.fr, tn); f.rout = without(f.rout, tn); g.fr = without(g.fr, me); g.rin = without(g.rin, me);
    writeFr(me, f); writeFr(tn, g);
    return send(res, 200, { ok: true });
  }

  if (route === 'finv') {
    if (!hit('finv:' + lme, 30, 60000)) return send(res, 429, { ok: false, err: 'rate', msg: '邀請太頻繁' });
    const room = String(m.room || '');
    if (!ROOM_RE.test(room)) return send(res, 200, { ok: false, err: 'room', msg: '房間代碼不正確' });
    const kind = m.kind === 'raid' ? 'raid' : 'room';
    const list = (Array.isArray(m.to) ? m.to : []).slice(0, MAX_FR).map(String);
    let n = 0;
    for (const t of list) {
      const tn = f.fr.find(x => low(x) === low(t)); if (!tn) continue;   // 只能邀請好友
      const arr = (invites.get(low(tn)) || []).filter(i => low(i.from) !== lme && now - i.at < 120000);
      arr.push({ from: me, room, kind, at: now }); invites.set(low(tn), arr.slice(-5)); n++;
    }
    return send(res, 200, { ok: true, n });
  }
  return send(res, 404, { ok: false, err: 'route' });
}

// ===== 排行榜（永久，一個帳號只會有一列，自己刷新自己）=====
const BOARD_FILE = ENABLED ? path.join(DATA_DIR, 'board.json') : '';
const BOARD_TOP = 20;
let board = { raid: {}, tower: {}, nicks: {} };
try { if (BOARD_FILE) { const o = JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8')); board = { raid: o.raid || {}, tower: o.tower || {}, nicks: o.nicks || {} }; } } catch (e) {}
function saveBoard() { const t = BOARD_FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(board)); fs.renameSync(t, BOARD_FILE); }
// 巨龍榜：比「傷害 ÷ 當時等級的標準值」；同分先達成的在前。無限塔榜：比最高層數；同層先達成的在前。
const better = (k, x, y) => k === 'raid' ? (x.r > y.r) : (x.f > y.f);
function sorted(k) {
  return Object.keys(board[k]).map(n => Object.assign({ a: n }, board[k][n], { n: board.nicks[n] || n })).sort((x, y) => (k === 'raid' ? y.r - x.r : y.f - x.f) || x.at - y.at);
}
function boardGet(res, who) {
  const out = {};
  for (const k of ['raid', 'tower']) {
    const all = sorted(k);
    const row = (o, i) => Object.assign(k === 'raid' ? { rk: i + 1, n: o.n, lv: o.lv, r: o.r, d: o.d } : { rk: i + 1, n: o.n, lv: o.lv, f: o.f }, who && low(o.a) === low(who) ? { me: 1 } : {});
    out[k] = all.slice(0, BOARD_TOP).map(row);
    const i = who ? all.findIndex(o => low(o.a) === low(who)) : -1;
    out['me_' + k] = i >= 0 ? row(all[i], i) : null;
    out['n_' + k] = all.length;
  }
  return send(res, 200, Object.assign({ ok: true }, out));
}
function boardPut(res, a, m) {
  const lme = low(a.name);
  if (!hit('bput:' + lme, 30, 60000)) return send(res, 429, { ok: false, err: 'rate', msg: '太頻繁' });
  const lv = clampInt(m.lv, 1, 9999);
  const changed = []; let changed0 = false;
  if (!board.nicks[a.name]) { const nk = String(m.nk || '').replace(/[\u0000-\u001f<>"'\\\/]/g, '').trim().slice(0, 10); board.nicks[a.name] = nk || a.name; changed0 = true; }
  const put = (k, rec) => {
    const old = board[k][a.name];
    if (!old || better(k, rec, old)) { board[k][a.name] = Object.assign(rec, { lv, at: Date.now() }); changed.push(k); }
    else if (old.lv !== lv && !better(k, old, rec) && old.lv < lv) { old.lv = lv; changed.push(k); }   // 同成績只更新等級，不動先後
  };
  const r = +m.r, d = +m.d, f = m.f | 0;
  if (Number.isFinite(r) && r > 0 && r <= 60 && Number.isFinite(d) && d > 0 && d < 1e18) put('raid', { r: Math.round(r * 1e4) / 1e4, d: Math.round(d) });
  if (f > 0 && f <= 9999) put('tower', { f });
  if (changed.length || changed0) { try { saveBoard(); } catch (e) { console.error('board save', e && e.message); } }
  return send(res, 200, { ok: true, changed });
}

function api(req, res, route, m) {
  const ip = ipOf(req);
  if (route === 'info') return send(res, 200, { ok: true, on: true, maxSave: MAX_SAVE, inv: !!REG_CODE });
  if (route === 'bget') { if (!hit('bget:' + ip, 60, 60000)) return send(res, 429, { ok: false, err: 'rate', msg: '太頻繁' }); const w = norm(m.u); return boardGet(res, okName(w) && authFast(w, m.t) ? w : ''); }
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

  if (['fr', 'fadd', 'fok', 'fno', 'fdel', 'finv'].includes(route)) return friendApi(res, route, name, m);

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
    a.old = (a.old || []).concat(a.toks || []).slice(-12);          // 被擠掉的舊登入，讓舊裝置知道原因
    a.toks = [tokHash(tok)];                                         // 一個帳號同時只有一台裝置在線
    writeAcc(name, a); tokCache.delete(low(name)); presence.delete(low(name));
    return send(res, 200, { ok: true, tok, meta: meta(a) });
  }

  // 以下需要 token
  if (!a || !authed(a, m.t)) return send(res, 200, tokErr(a, m.t));
  if (route === 'meta') return send(res, 200, { ok: true, meta: meta(a) });
  if (route === 'hist') return send(res, 200, { ok: true, list: (a.hist || (a.prev ? [a.prev] : [])).map(h => ({ lv: h.lv, at: h.at, v: h.v })) });
  if (route === 'get') {
    const h = m.h | 0;
    if (h > 0) { const o = (a.hist || (a.prev ? [a.prev] : []))[h - 1]; if (!o) return send(res, 200, { ok: false, err: 'none', msg: '沒有這個舊版本' }); return send(res, 200, { ok: true, meta: { rev: a.rev, lv: o.lv, at: o.at, v: o.v, n: o.code.length }, code: o.code }); }
    return send(res, 200, { ok: true, meta: meta(a), code: a.save ? a.save.code : '' });
  }
  if (route === 'bput') return boardPut(res, a, m);
  if (route === 'put') {
    if (!hit('put:' + name.toLowerCase(), 40, 60000)) return send(res, 429, { ok: false, err: 'rate', msg: '上傳太頻繁' });
    const code = m.code;
    if (typeof code !== 'string' || !/^HZ[12]\.[0-9a-z]+\.[A-Za-z0-9+\/=]+$/.test(code) || code.length > MAX_SAVE) return send(res, 200, { ok: false, err: 'code', msg: '存檔格式不正確或太大' });
    if (+m.base !== a.rev) return send(res, 200, { ok: false, err: 'conflict', msg: '雲端存檔已被別的裝置更新', meta: meta(a) });
    if (a.save) a.hist = [a.save].concat(a.hist || (a.prev ? [a.prev] : [])).slice(0, MAX_HIST); a.prev = null; a.save = { code, lv: Math.max(0, Math.min(9999, +m.lv | 0)), at: Date.now(), v: String(m.v || '').slice(0, 12) }; a.rev++;
    writeAcc(name, a);
    return send(res, 200, { ok: true, meta: meta(a) });
  }
  if (route === 'logout') { const h = tokHash(m.t); a.toks = a.toks.filter(x => !same(x, h)); writeAcc(name, a); tokCache.delete(low(name)); return send(res, 200, { ok: true }); }
  if (route === 'pass') {
    if (!okPass(m.np)) return send(res, 200, { ok: false, err: 'pass', msg: '新密碼要 6–64 字' });
    if (typeof m.p !== 'string' || !same(hashPw(m.p, a.salt), a.pw)) return send(res, 200, { ok: false, err: 'auth', msg: '舊密碼不正確' });
    a.salt = crypto.randomBytes(16).toString('hex'); a.pw = hashPw(m.np, a.salt); a.toks = [tokHash(m.t)];
    writeAcc(name, a); tokCache.delete(low(name));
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
