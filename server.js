// 伊法魯斯之島 多人連線中繼伺服器（連線只轉送狀態；帳號雲端存檔需設定 DATA_DIR 才會啟用）
// 啟動： npm install ws && node server.js   （預設埠 8787，可用環境變數 PORT 改）
const http = require('http');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 8787;
const MAX_ROOM = +(process.env.MAX_ROOM || 8);      // 每個房間最多人數
const MAX_BYTES = 1024;                             // 狀態訊息(s)上限
const MAX_V = 6000;                                 // 助戰訊息(v，怪物快照等)上限
const V_KINDS = new Set(['sn', 'hit', 'kill', 'hurt', 'join', 'bye', 'fx']);
const rooms = new Map();                            // 房間代碼 -> Set<ws>

const accounts = require('./accounts');
const server = http.createServer((req, res) => {
  if (accounts.handle(req, res)) return;
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('ipharus relay ok\n');
});
const wss = new WebSocketServer({ server, maxPayload: MAX_V });

function leave(ws) {
  const set = rooms.get(ws.room);
  if (!set) return;
  set.delete(ws);
  for (const o of set) if (o.readyState === 1) o.send(JSON.stringify({ t: 'l', id: ws.pid }));
  if (!set.size) rooms.delete(ws.room);
  ws.room = null;
}
wss.on('connection', ws => {
  ws.alive = true; ws.tokens = 40; ws.last = Date.now(); ws.vtok = 80; ws.vlast = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', buf => {
    const now = Date.now();
    let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'v') {                                   // 助戰訊息：只轉送，不存任何東西
      ws.vtok = Math.min(80, ws.vtok + (now - ws.vlast) / 1000 * 40); ws.vlast = now;   // 每秒約 40 則
      if (ws.vtok < 1 || !ws.room || !V_KINDS.has(m.k)) return; ws.vtok--;
      m.id = ws.pid;                                     // 寄件人由伺服器蓋章，不能冒充
      const out = JSON.stringify(m), set = rooms.get(ws.room);
      if (typeof m.to === 'string' && m.to) { for (const o of set) if (o.pid === m.to && o !== ws && o.readyState === 1) o.send(out); }
      else for (const o of set) if (o !== ws && o.readyState === 1) o.send(out);
      return;
    }
    if (buf.length > MAX_BYTES) return;
    ws.tokens = Math.min(40, ws.tokens + (now - ws.last) / 1000 * 20); ws.last = now;   // 每秒約 20 則
    if (ws.tokens < 1) return; ws.tokens--;
    if (m.t === 'j') {
      if (ws.room) return;
      const room = String(m.room || '').toLowerCase();
      const id = String(m.id || '');
      if (!/^[a-z0-9_-]{2,24}$/.test(room) || !/^[a-z0-9]{3,12}$/.test(id)) { ws.close(); return; }
      let set = rooms.get(room); if (!set) rooms.set(room, set = new Set());
      if (set.size >= MAX_ROOM) { ws.send(JSON.stringify({ t: 'full' })); ws.close(); return; }
      ws.room = room; ws.pid = id; set.add(ws);
      ws.send(JSON.stringify({ t: 'ok', n: set.size }));
    } else if (m.t === 's' && ws.room && m.s && typeof m.s === 'object') {
      const out = JSON.stringify({ t: 's', id: ws.pid, s: m.s });
      for (const o of rooms.get(ws.room)) if (o !== ws && o.readyState === 1) o.send(out);
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => {});
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} } }, 15000);
server.listen(PORT, () => console.log('relay listening on ' + PORT));
