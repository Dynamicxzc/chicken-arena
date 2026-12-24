'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DT = 1 / 30; // เพิ่มเป็น 30Hz เพื่อให้การเคลื่อนไหวและจังหวะตีลื่นขึ้น

const CFG = {
  arenaR: 10.0,
  gravity: -24,
  attackSlow: 0.35,
  knockFriction: 4,
  jumpAtkRange: 2.6,
  jumpAtkDmgMul: 0.55,
  jumpAtkKnock: 8.5,
  jumpAtkUp: 3.5,
  dashDur: 0.25,
  dashCd: 1.8,
  dashSpeed: 19,
  ultMax: 100,
  ultRange: 4.4,
  ultDmg: 42,
  ultKnock: 18,
  ultUp: 7.5,
  respawn: 2,
  fallY: -4,
  winKills: 2,
  roundEndDelay: 6,
  creditWindow: 5,
  maxPlayers: 4,
};

const BREEDS = {
  ninja:   { id: 'ninja',   name: 'ไก่แจ้นินจา',   maxHp: 250, walkSpeed: 5.5, jumpVel: 9.2,  damage: 25, knock: 10.5, knockUp: 4.2, attackRange: 2.3, attackCos: 0.45, attackCd: 0.65, attackDur: 0.42, attackHitAt: 0.14, lungeSpeed: 0,   bodyColor: '#ffffff' },
  fighter: { id: 'fighter', name: 'ไก่ชนพันธุ์โหด', maxHp: 325, walkSpeed: 4.8, jumpVel: 8.5,  damage: 32, knock: 14.5, knockUp: 5.5, attackRange: 2.4, attackCos: 0.40, attackCd: 0.85, attackDur: 0.50, attackHitAt: 0.17, lungeSpeed: 1.8, bodyColor: '#92400e' },
  silkie:  { id: 'silkie',  name: 'ไก่ซิลกี้ปุกปุย', maxHp: 215, walkSpeed: 6.2, jumpVel: 9.5,  damage: 20, knock: 9.5,  knockUp: 3.8, attackRange: 2.7, attackCos: -1.0, attackCd: 0.72, attackDur: 0.46, attackHitAt: 0.14, lungeSpeed: 0,   bodyColor: '#fef3c7' },
  sky:     { id: 'sky',     name: 'ไก่ดงจ้าวเวหา', maxHp: 225, walkSpeed: 5.7, jumpVel: 11.2, damage: 24, knock: 11.0, knockUp: 4.8, attackRange: 2.9, attackCos: 0.50, attackCd: 0.70, attackDur: 0.45, attackHitAt: 0.15, lungeSpeed: 4.5, bodyColor: '#0f766e' },
};

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms = new Map();
let nextId = 1;

const round2 = (v) => Math.round(v * 100) / 100;
const round3 = (v) => Math.round(v * 1000) / 1000;
const clamp1 = (v) => Math.max(-1, Math.min(1, Number(v) || 0));
const getBreed = (id) => BREEDS[id] || BREEDS.ninja;

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function createRoom() {
  const room = {
    code: makeCode(),
    players: new Map(),
    sockets: new Set(),
    items: [],
    itemTimer: 7,
    phase: 'playing',
    winner: null,
    overT: 0,
    now: 0,
    events: [],
  };
  rooms.set(room.code, room);
  return room;
}

function randomSpawn() {
  const a = Math.random() * Math.PI * 2;
  const r = 4.5;
  return { x: Math.cos(a) * r, z: Math.sin(a) * r };
}

function newPlayer(id, name, breedId) {
  const b = getBreed(breedId);
  const s = randomSpawn();
  return {
    id,
    name,
    breed: b.id,
    color: b.bodyColor,
    x: s.x, y: 0, z: s.z, vy: 0, ry: 0,
    ix: 0, iz: 0,
    kx: 0, kz: 0,
    onGround: true,
    hp: b.maxHp,
    maxHp: b.maxHp,
    ult: 0,
    buffT: 0,
    ninjaCritT: 0,
    kills: 0,
    deaths: 0,
    dead: false,
    respawnT: 0,
    cd: 0,
    atk: null,
    dashCd: 0,
    dashT: 0,
    dashDx: 0,
    dashDz: 0,
    pendingJump: false,
    pendingAttack: false,
    pendingDash: false,
    pendingUlt: false,
    lastHitBy: null,
    lastHitAt: 0,
  };
}

function respawn(p) {
  const b = getBreed(p.breed);
  const s = randomSpawn();
  Object.assign(p, {
    x: s.x, y: 0, z: s.z, vy: 0, kx: 0, kz: 0,
    onGround: true, hp: b.maxHp, maxHp: b.maxHp,
    dead: false, atk: null, cd: 0, dashCd: 0, dashT: 0, buffT: 0, ninjaCritT: 0,
    pendingJump: false, pendingAttack: false, pendingDash: false, pendingUlt: false,
  });
}

function killPlayer(p, room, killerId, cause) {
  if (p.dead) return;
  p.dead = true;
  p.hp = 0;
  p.atk = null;
  p.deaths++;
  p.respawnT = CFG.respawn;

  let by = cause === 'hit' ? killerId : null;
  if (!by && p.lastHitBy && room.now - p.lastHitAt <= CFG.creditWindow) {
    by = p.lastHitBy;
  }
  room.events.push({ k: 'die', id: p.id, by, cause });

  if (by && room.phase === 'playing') {
    const killer = room.players.get(by);
    if (killer) {
      killer.kills++;
      killer.hp = killer.maxHp; // รีเลือดเต็มให้ผู้ชนะเมื่อกำจัดคู่ต่อสู้ได้
      killer.ult = Math.min(CFG.ultMax, killer.ult + 35);
      if (killer.kills >= CFG.winKills) {
        room.phase = 'over';
        room.winner = killer.name;
        room.overT = 0; // บังคับจบเกมทันที
        for (const pl of room.players.values()) {
          pl.ix = 0; pl.iz = 0; pl.kx = 0; pl.kz = 0;
          pl.atk = null; pl.dashT = 0;
          pl.pendingJump = false; pl.pendingAttack = false; pl.pendingDash = false; pl.pendingUlt = false;
        }
        room.events.push({ k: 'win', winner: killer.name });
      }
    }
  }
}

function resetRound(room) {
  room.phase = 'playing';
  room.winner = null;
  for (const p of room.players.values()) {
    p.kills = 0;
    p.deaths = 0;
    p.ult = 0;
    p.respawnT = 0;
    respawn(p);
  }
}

function attackHits(p, room) {
  const b = getBreed(p.breed);
  const fx = Math.sin(p.ry);
  const fz = Math.cos(p.ry);
  const isCrit = p.breed === 'ninja' && p.ninjaCritT > 0;
  const dmgMult = (p.buffT > 0 ? 1.45 : 1) * (isCrit ? 1.5 : 1);
  for (const o of room.players.values()) {
    if (o === p || o.dead) continue;
    const dx = o.x - p.x;
    const dz = o.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d === 0 || d > b.attackRange) continue;
    if (b.attackCos > -0.99 && (dx * fx + dz * fz) / d < b.attackCos) continue;
    if (o.dashT > 0) {
      room.events.push({ k: 'dodge', id: o.id });
      continue;
    }

    o.hp -= Math.round(b.damage * dmgMult);
    o.kx = (dx / d) * b.knock * dmgMult;
    o.kz = (dz / d) * b.knock * dmgMult;
    o.vy = b.knockUp;
    o.onGround = false;
    o.lastHitBy = p.id;
    o.lastHitAt = room.now;
    p.ult = Math.min(CFG.ultMax, p.ult + 18);
    o.ult = Math.min(CFG.ultMax, o.ult + 10);
    if (isCrit) {
      p.ninjaCritT = 0;
      room.events.push({ k: 'pickup', id: p.id, text: '⚔️ คริติคอลเงา!' });
    }
    room.events.push({ k: 'hit', from: p.id, to: o.id });
    if (o.hp <= 0) killPlayer(o, room, p.id, 'hit');
  }
}

function jumpWingAttack(p, room) {
  const b = getBreed(p.breed);
  const dmg = Math.max(8, Math.round(b.damage * CFG.jumpAtkDmgMul * (p.buffT > 0 ? 1.3 : 1)));
  for (const o of room.players.values()) {
    if (o === p || o.dead) continue;
    const dx = o.x - p.x;
    const dz = o.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d === 0 || d > CFG.jumpAtkRange || Math.abs(o.y - p.y) > 2.2) continue;
    if (o.dashT > 0) {
      room.events.push({ k: 'dodge', id: o.id });
      continue;
    }
    o.hp -= dmg;
    o.kx = (dx / d) * CFG.jumpAtkKnock;
    o.kz = (dz / d) * CFG.jumpAtkKnock;
    o.vy = CFG.jumpAtkUp;
    o.onGround = false;
    o.lastHitBy = p.id;
    o.lastHitAt = room.now;
    room.events.push({ k: 'hit', from: p.id, to: o.id, wing: true });
    if (o.hp <= 0) killPlayer(o, room, p.id, 'hit');
  }
}

function triggerUlt(p, room) {
  p.ult = 0;
  p.vy = 6.5;
  p.onGround = false;
  const isNinja = p.breed === 'ninja';
  const uRange = isNinja ? CFG.ultRange + 1.2 : CFG.ultRange;
  const uDmg = isNinja ? Math.round(CFG.ultDmg * 1.25) : CFG.ultDmg;
  if (isNinja) p.dashCd = 0;
  room.events.push({ k: 'ult', id: p.id, x: round2(p.x), z: round2(p.z) });
  for (const o of room.players.values()) {
    if (o === p || o.dead) continue;
    const dx = o.x - p.x;
    const dz = o.z - p.z;
    const d = Math.hypot(dx, dz);
    if (d > uRange) continue;
    if (o.dashT > 0) {
      room.events.push({ k: 'dodge', id: o.id });
      continue;
    }
    const nx = d > 0 ? dx / d : 1;
    const nz = d > 0 ? dz / d : 0;
    o.hp -= uDmg;
    o.kx = nx * CFG.ultKnock * (isNinja ? 1.2 : 1);
    o.kz = nz * CFG.ultKnock * (isNinja ? 1.2 : 1);
    o.vy = CFG.ultUp;
    o.onGround = false;
    o.lastHitBy = p.id;
    o.lastHitAt = room.now;
    room.events.push({ k: 'hit', from: p.id, to: o.id, ult: true });
    if (o.hp <= 0) killPlayer(o, room, p.id, 'hit');
  }
}

function stepPlayer(p, room) {
  const b = getBreed(p.breed);
  if (p.buffT > 0) p.buffT = Math.max(0, p.buffT - DT);
  if (p.ninjaCritT > 0) p.ninjaCritT = Math.max(0, p.ninjaCritT - DT);
  if (p.dead) {
    p.respawnT -= DT;
    if (room.phase === 'playing' && p.respawnT <= 0) respawn(p);
    p.pendingJump = false;
    p.pendingAttack = false;
    p.pendingDash = false;
    p.pendingUlt = false;
    return;
  }

  if (p.pendingUlt && room.phase === 'playing' && p.ult >= CFG.ultMax) {
    p.pendingUlt = false;
    triggerUlt(p, room);
  }
  p.pendingUlt = false;

  p.dashCd = Math.max(0, p.dashCd - DT);
  if (p.pendingDash && room.phase === 'playing' && p.dashCd <= 0 && p.dashT <= 0) {
    const l = Math.hypot(p.ix, p.iz);
    p.dashDx = l > 0.1 ? p.ix / l : Math.sin(p.ry);
    p.dashDz = l > 0.1 ? p.iz / l : Math.cos(p.ry);
    p.ry = Math.atan2(p.dashDx, p.dashDz);
    p.dashT = CFG.dashDur;
    p.dashCd = p.breed === 'ninja' ? 1.2 : CFG.dashCd;
    if (p.breed === 'ninja') p.ninjaCritT = 1.5;
    p.atk = null;
    room.events.push({ k: 'dash', id: p.id });
  }
  p.pendingDash = false;
  if (p.dashT > 0) p.dashT = Math.max(0, p.dashT - DT);

  p.cd = Math.max(0, p.cd - DT);
  if (p.pendingAttack && room.phase === 'playing' && p.cd <= 0 && !p.atk && p.dashT <= 0) {
    p.atk = { t: 0, hit: false };
    p.cd = b.attackCd;
    if (b.lungeSpeed > 0) {
      p.kx += Math.sin(p.ry) * b.lungeSpeed;
      p.kz += Math.cos(p.ry) * b.lungeSpeed;
    }
    room.events.push({ k: 'swing', id: p.id });
  }
  p.pendingAttack = false;
  if (p.atk) {
    p.atk.t += DT;
    if (!p.atk.hit && p.atk.t >= b.attackHitAt) {
      p.atk.hit = true;
      attackHits(p, room);
    }
    if (p.atk && p.atk.t >= b.attackDur) p.atk = null;
  }

  if (p.dashT > 0) {
    p.x += (p.dashDx * CFG.dashSpeed + p.kx * 0.25) * DT;
    p.z += (p.dashDz * CFG.dashSpeed + p.kz * 0.25) * DT;
  } else {
    if (Math.hypot(p.ix, p.iz) > 0.1) p.ry = Math.atan2(p.ix, p.iz);
    const mul = p.atk ? CFG.attackSlow : 1;
    p.x += (p.ix * b.walkSpeed * mul + p.kx) * DT;
    p.z += (p.iz * b.walkSpeed * mul + p.kz) * DT;
  }

  const f = Math.max(0, 1 - CFG.knockFriction * DT);
  p.kx *= f;
  p.kz *= f;

  if (p.pendingJump && p.onGround) {
    p.vy = b.jumpVel;
    p.onGround = false;
    room.events.push({ k: 'jump', id: p.id });
    jumpWingAttack(p, room);
  }
  p.pendingJump = false;

  p.vy += CFG.gravity * DT;
  p.y += p.vy * DT;
  const rr = Math.hypot(p.x, p.z);
  const cageR = CFG.arenaR - 0.55;
  if (rr > cageR && p.y < 1.35) {
    const nx = p.x / (rr || 1);
    const nz = p.z / (rr || 1);
    p.x = nx * cageR;
    p.z = nz * cageR;
    const vn = p.kx * nx + p.kz * nz;
    if (vn > 0) {
      p.kx -= 1.35 * vn * nx;
      p.kz -= 1.35 * vn * nz;
    }
  }
  if (p.y <= 0 && Math.hypot(p.x, p.z) <= CFG.arenaR) {
    p.y = 0;
    p.vy = 0;
    p.onGround = true;
  } else {
    p.onGround = false;
  }

  if (p.y < CFG.fallY) killPlayer(p, room, null, 'fall');
}

function snapshot(room) {
  return {
    t: 'state',
    ph: room.phase,
    winner: room.winner,
    overT: round2(Math.max(0, room.overT)),
    ev: room.events,
    items: room.items,
    p: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      breed: p.breed,
      color: p.color,
      x: round2(p.x),
      y: round2(p.y),
      z: round2(p.z),
      ry: round2(p.ry),
      hp: Math.max(0, Math.round(p.hp)),
      maxHp: p.maxHp,
      ult: Math.round(p.ult),
      k: p.kills,
      d: p.deaths,
      dead: p.dead,
      dashCd: round2(p.dashCd),
      st: p.dead ? 'dead' : p.dashT > 0 ? 'dash' : p.atk ? 'atk' : !p.onGround ? 'air' : Math.hypot(p.ix, p.iz) > 0.1 ? 'run' : 'idle',
      at: p.atk ? round2(p.atk.t) : 0,
    })),
  };
}

function tickRoom(room) {
  room.now += DT;
  room.events = [];
  if (room.phase === 'over') {
    if (room.sockets.size === 0) return;
    const msg = JSON.stringify(snapshot(room));
    for (const ws of room.sockets) {
      if (ws.readyState === 1 && ws.bufferedAmount < 65536) ws.send(msg);
    }
    return;
  }
  room.itemTimer -= DT;
  if (room.itemTimer <= 0 && room.items.length < 2) {
    room.itemTimer = 10;
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * 5.5;
    const kinds = ['heal', 'fury'];
    room.items.push({
      id: Math.random().toString(36).slice(2, 7),
      kind: kinds[Math.floor(Math.random() * kinds.length)],
      x: round2(Math.cos(a) * r),
      z: round2(Math.sin(a) * r),
    });
  }
  for (const p of room.players.values()) {
    stepPlayer(p, room);
    if (!p.dead) {
      for (let i = room.items.length - 1; i >= 0; i--) {
        const it = room.items[i];
        if (Math.hypot(p.x - it.x, p.z - it.z) < 1.5) {
          if (it.kind === 'heal') {
            p.hp = Math.min(p.maxHp, p.hp + 35);
            room.events.push({ k: 'pickup', id: p.id, text: '💚 ฟื้นเลือด +35' });
          } else {
            p.buffT = 7;
            room.events.push({ k: 'pickup', id: p.id, text: '🔥 บัฟพลัง 7 วิ!' });
          }
          room.items.splice(i, 1);
        }
      }
    }
  }
  if (room.sockets.size === 0) return;
  const msg = JSON.stringify(snapshot(room));
  for (const ws of room.sockets) {
    if (ws.readyState === 1 && ws.bufferedAmount < 65536) ws.send(msg);
  }
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function handleJoin(ws, m) {
  const name = String(m.name || '').trim().slice(0, 12) || ('ไก่' + Math.floor(Math.random() * 100));
  const breed = BREEDS[m.breed] ? m.breed : 'ninja';
  const code = String(m.code || '').trim().toUpperCase();

  let room;
  if (code) {
    room = rooms.get(code);
    if (!room) return send(ws, { t: 'err', msg: `ไม่พบห้อง ${code}` });
    if (room.players.size >= CFG.maxPlayers) return send(ws, { t: 'err', msg: `ห้อง ${code} เต็มแล้ว` });
  } else {
    room = createRoom();
  }

  const id = nextId++;
  room.players.set(id, newPlayer(id, name, breed));
  room.sockets.add(ws);
  ws.room = room;
  ws.pid = id;
  send(ws, { t: 'joined', id, code: room.code, max: CFG.maxPlayers, ultMax: CFG.ultMax });
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.players.delete(ws.pid);
  room.sockets.delete(ws);
  ws.room = null;
  if (room.players.size === 0) rooms.delete(room.code);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, perMessageDeflate: false });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;

    if (!ws.room) {
      if (m.t === 'join') handleJoin(ws, m);
      return;
    }
    const p = ws.room.players.get(ws.pid);
    if (!p) return;

    if (m.t === 'input') {
      let x = clamp1(m.x);
      let z = clamp1(m.z);
      const len = Math.hypot(x, z);
      if (len > 1) { x /= len; z /= len; }
      p.ix = x;
      p.iz = z;
    } else if (m.t === 'act') {
      if (m.a === 'jump') p.pendingJump = true;
      else if (m.a === 'attack') p.pendingAttack = true;
      else if (m.a === 'dash') p.pendingDash = true;
      else if (m.a === 'ult') p.pendingUlt = true;
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => {});
});

setInterval(() => {
  for (const room of rooms.values()) tickRoom(room);
}, DT * 1000);

server.listen(PORT, () => {
  console.log(`Chicken Arena Server v0.1 (30Hz low-lag) running on port ${PORT}`);
});
