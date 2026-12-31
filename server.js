const http = require('http'), fs = require('fs'), zlib = require('zlib');
const { WebSocketServer } = require('ws');

// Serves your game file as it is in the repo, so updating the game means replacing that one file.
let html = fs.readFileSync(__dirname + '/Hyper Clash.html');
// Fix: send movement over the lobby connection when you are in a lobby-panel room.
const A = "if(ws&&ws.readyState===1)ws.send(payload);else if(extSocket&&extSocket.readyState===1)extSocket.send(payload);}";
const B = "const s=(extSocket&&extSocket.readyState===1&&window.HCOnlineRooms&&window.HCOnlineRooms.room)?extSocket:ws;if(s&&s.readyState===1)s.send(payload);}";
const at = html.indexOf(A);
if (at >= 0) html = Buffer.concat([html.subarray(0, at), Buffer.from(B), html.subarray(at + Buffer.byteLength(A))]);
const gz = zlib.gzipSync(html);
const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  const send = (code, type, body, extra) => { res.writeHead(code, { 'Content-Type': type, ...extra }); res.end(body); };
  if (path === '/api/download-server') return send(200, 'application/javascript', fs.readFileSync(__filename), { 'X-HC-Export': '1' });
  if (path === '/api/download-game') return send(200, 'text/html; charset=utf-8', html, { 'X-HC-Export': '1' });
  if (path !== '/' && path !== '/index.html') return send(404, 'text/plain', 'Not found');
  const zip = /gzip/.test(req.headers['accept-encoding'] || '');
  send(200, 'text/html; charset=utf-8', zip ? gz : html, zip ? { 'Content-Encoding': 'gzip' } : {});
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
const rooms = new Map();
let nextId = 1;

const out = (ws, type, data = {}) => { if (ws.readyState === 1) ws.send(JSON.stringify({ ...data, type })); };
const clean = (v, n = 24) => String(v || '').replace(/[<>]/g, '').trim().slice(0, n);
const roster = r => [...r.members].map(c => ({ id: c.id, name: c.name, ready: c.ready }));
const info = r => ({ id: r.id, name: r.name, mode: r.mode });
const list = () => [...rooms.values()].map(r => ({ ...info(r), players: r.members.size, maxPlayers: r.max }));
const sendList = () => { const l = list(); for (const c of wss.clients) out(c, 'room_list', { rooms: l }); };
const toRoom = (r, type, data, skip) => { for (const c of r.members) if (c !== skip) out(c, type, data); };
const update = r => { for (const c of r.members) c.lobby
  ? out(c, 'room', { roomId: r.id, players: roster(r) })
  : out(c, 'room_state', { room: info(r), players: roster(r) }); };

function leave(c) {
  const r = c.room;
  if (!r) return;
  r.members.delete(c); c.room = null; c.ready = false;
  if (r.members.size) update(r); else rooms.delete(r.id);
  sendList();
}
function join(c, r, created) {
  if (!r) return out(c, 'error', { message: 'Room not found' });
  if (c.room === r) return;
  if (r.members.size >= r.max) return out(c, 'error', { message: 'Room is full' });
  leave(c);
  rooms.set(r.id, r); r.members.add(c); c.room = r;
  if (c.lobby) out(c, created ? 'created' : 'joined', { roomId: r.id, playerId: c.id, players: roster(r) });
  else out(c, 'room_joined', { room: info(r), players: roster(r) });
  update(r); sendList();
}
function make(c, name, mode, max) {
  let id;
  do id = Math.random().toString(36).slice(2, 7).toUpperCase(); while (rooms.has(id));
  join(c, { id, name: clean(name) || c.name + "'s room", mode: clean(mode) || 'ffa',
    max: Math.min(100, Math.max(2, Number(max) || 8)), members: new Set() }, true);
}

wss.on('connection', ws => {
  Object.assign(ws, { id: 'p' + nextId++, name: 'Player', room: null, ready: false, alive: true, lobby: false });
  out(ws, 'welcome', { id: ws.id });
  out(ws, 'room_list', { rooms: list() });
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => leave(ws));
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const r = ws.room;
    switch (m.type) {
      case 'hello': ws.name = clean(m.name) || ws.name; break;
      case 'create': ws.lobby = true; ws.name = clean(m.name) || ws.name; make(ws); break;
      case 'create_room': ws.lobby = false; make(ws, m.name, m.mode, m.maxPlayers); break;
      case 'join': ws.lobby = true; ws.name = clean(m.name) || ws.name; join(ws, rooms.get(clean(m.roomId).toUpperCase())); break;
      case 'join_room': ws.lobby = false; join(ws, rooms.get(clean(m.roomId).toUpperCase())); break;
      case 'quick_match': {
        ws.lobby = false;
        const open = [...rooms.values()].find(x => x.mode === m.mode && x.members.size < x.max);
        open ? join(ws, open) : make(ws, '', m.mode);
        break;
      }
      case 'leave': case 'leave_room': leave(ws); out(ws, ws.lobby ? 'left' : 'room_left'); break;
      case 'ready': if (r) { ws.ready = 'ready' in m ? !!m.ready : !ws.ready; update(r); } break;
      case 'chat': if (r) toRoom(r, 'chat', { name: ws.name, text: clean(m.text, 180) }); break;
      case 'start_match': case 'start_room':
        if (!r) break;
        if ([...r.members][0] !== ws) return out(ws, 'error', { message: 'Only the room host can start' });
        toRoom(r, 'match_started', { roomId: r.id, mode: clean(m.mode) || r.mode, mapIdx: Number(m.mapIdx) || 0 });
        break;
      case 'player_state': if (r) toRoom(r, 'remote_state', { id: ws.id, name: ws.name, team: 1, state: m.state }, ws); break;
      case 'net_shoot': if (r) toRoom(r, 'remote_shoot', { ...m, id: ws.id }, ws); break;
      case 'net_hit': {
        const t = r && [...r.members].find(c => c.id === m.targetId);
        if (t) out(t, 'remote_hit', { dmg: Math.min(1000, Math.max(0, Number(m.dmg) || 0)), head: !!m.head, fromName: ws.name });
        break;
      }
    }
  });
});

setInterval(() => {
  for (const c of wss.clients) {
    if (!c.alive) { c.terminate(); continue; }
    c.alive = false; c.ping();
  }
}, 30000);

server.listen(process.env.PORT || 8787, '0.0.0.0', () => console.log('HYPER CLASH server running'));
