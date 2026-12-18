// Static file server + multiplayer relay.
//
// The world is generated client-side from a shared seed. The server:
//   - relays player state, shots, hits, boarding, heli damage and recruits
//     (rescued civilians joining a base, applied by that chunk's owner),
//   - assigns each active chunk an owner (the client that simulates its
//     enemies/civilians) from the set of clients interested in it,
//   - logs terrain edits and the latest entity snapshot per chunk, and
//     replays them to clients whose sections start overlapping that chunk.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = +(process.env.PORT || 8080);
const SEED = +(process.env.SEED || Math.floor(Math.random() * 2 ** 31));
const RES = process.env.RES === '2' ? 2 : 1; // cell resolution every client must use
const TERRAIN = process.env.TERRAIN === 'hilly' ? 'hilly' : 'classic'; // terrain profile every client must use
const MAX_EDITS_PER_CHUNK = 50000;

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.join(root, p);
  if (!file.startsWith(root + path.sep) || /[\\/](node_modules|server|tests|\.)/.test(path.relative(root, file).replace(/^/, '/'))) {
    res.writeHead(404); res.end(); return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
const clients = new Map();      // id -> { ws, name, interest:Set, color, sent:Set }
const owners = new Map();       // chunk -> client id
const edits = new Map();        // chunk -> [[x,y,r,p,seed], ...]
const snaps = new Map();        // chunk -> last 'ents' message
let nextId = 1;

const CW = 128;
const send = (c, m) => { if (c.ws.readyState === 1) c.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); };
const broadcast = (m, except) => { const s = JSON.stringify(m); for (const [id, c] of clients) if (id !== except) send(c, s); };

function reassignOwners() {
  let changed = false;
  const wanted = new Set();
  for (const c of clients.values()) for (const ci of c.interest) wanted.add(ci);
  for (const ci of [...owners.keys()]) if (!wanted.has(ci)) { owners.delete(ci); changed = true; }
  for (const ci of wanted) {
    const cur = owners.get(ci);
    if (cur && clients.get(cur)?.interest.has(ci)) continue;
    for (const [id, c] of clients) {
      if (c.interest.has(ci)) { owners.set(ci, id); changed = true; break; }
    }
  }
  if (changed) broadcast({ t: 'owners', o: [...owners] });
}

wss.on('connection', (ws) => {
  const id = 'p' + nextId++;
  const c = { ws, name: 'Pilot', interest: new Set(), sent: new Set(), color: (nextId - 2) % 6 };
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    m.from = id;
    switch (m.t) {
      case 'join':
        c.name = String(m.name || 'Pilot').slice(0, 16);
        clients.set(id, c);
        send(c, { t: 'hello', id, seed: SEED, color: c.color, res: RES, terrain: TERRAIN });
        send(c, { t: 'owners', o: [...owners] });
        console.log(`join ${id} (${c.name}), ${clients.size} online`);
        break;
      case 'interest': {
        const next = new Set((m.chunks || []).map(Number));
        // replay history for chunks this client is newly overlapping
        for (const ci of next) {
          if (c.sent.has(ci)) continue;
          c.sent.add(ci);
          const ed = edits.get(ci);
          if (ed && ed.length) send(c, { t: 'edit', list: ed });
          const sn = snaps.get(ci);
          if (sn) send(c, sn);
        }
        c.interest = next;
        reassignOwners();
        break;
      }
      case 'edit':
        for (const e of m.list || []) {
          const x = e[0], r = e.length > 3 ? e[2] : 0; // [x,y,r,p,seed] damage or [x,y,0] engineer fill
          const a = Math.floor((x - r) / CW), b = Math.floor((x + r) / CW);
          for (let ci = a; ci <= b; ci++) {
            let l = edits.get(ci);
            if (!l) edits.set(ci, (l = []));
            if (l.length < MAX_EDITS_PER_CHUNK) l.push(e);
          }
        }
        broadcast(m, id);
        break;
      case 'ents':
        if (owners.get(m.ci) !== id) break; // stale owner
        snaps.set(m.ci, m);
        for (const [oid, o] of clients) if (oid !== id && o.interest.has(m.ci)) send(o, m);
        break;
      case 'board': {
        const t = clients.get(m.to);
        if (t) send(t, m);
        break;
      }
      case 'state': case 'shot': case 'hit': case 'hmask': case 'recruit':
        broadcast(m, id);
        break;
    }
  });
  ws.on('close', () => {
    if (!clients.delete(id)) return;
    broadcast({ t: 'leave', id });
    reassignOwners();
    console.log(`leave ${id}, ${clients.size} online`);
  });
});

server.listen(PORT, () => console.log(`DUSTOFF on http://localhost:${PORT}  (seed ${SEED}, cells ${RES === 2 ? 'half' : 'classic'}, terrain ${TERRAIN})`));
