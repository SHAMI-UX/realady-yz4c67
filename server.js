// 伊法魯斯之島 多人連線中繼伺服器（連線只轉送狀態；帳號雲端存檔需設定 DATA_DIR 才會啟用）
// 啟動： npm install ws && node server.js   （預設埠 8787，可用環境變數 PORT 改）
const http = require('http');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 8787;
const MAX_ROOM = +(process.env.MAX_ROOM || 8);      // 每個房間最多人數
const MAX_BYTES = 1024;                             // 單則訊息上限
const rooms = new Map();                            // 房間代碼 -> Set<ws>

const accounts = require('./accounts');
const server = http.createServer((req, res) => {
  if (accounts.handle(req, res)) return;
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end('ipharus relay ok\n');
});
const wss = new WebSocketServer({ server, maxPayload: MAX_BYTES });

function leave(ws) {
  const set = rooms.get(ws.room);
  if (!set) return;
  set.delete(ws);
  for (const o of set) if (o.readyState === 1) o.send(JSON.stringify({ t: 'l', id: ws.pid }));
  if (!set.size) rooms.delete(ws.room);
  ws.room = null;
}
wss.on('connection', ws => {
  ws.alive = true; ws.tokens = 40; ws.last = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', buf => {
    const now = Date.now();
    ws.tokens = Math.min(40, ws.tokens + (now - ws.last) / 1000 * 20); ws.last = now;   // 每秒約 20 則
    if (ws.tokens < 1) return; ws.tokens--;
    let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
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
