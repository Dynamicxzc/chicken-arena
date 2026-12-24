'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DT = 1 / 20; // 20 ticks ต่อวินาที
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 4;

  const ARENA_R = 10.0;
  const CFG = {
    arenaR: ARENA_R,
    gravity: -24,
    attackSlow: 0.35,
    knockFriction: 4,
    jumpAtkRange: 2.6,
    jumpAtkDmgMul: 0.55,
    jumpAtkKnock: 8.5,
    jumpAtkUp: 3.5,
    dashDur: 0.22,
    dashCd: 1.8,
    dashSpeed: 15,
    ultMax: 100,
    ultRange: 4.4,
    ultDmg: 42,
    ultKnock: 18,
    ultUp: 7.5,
    respawn: 2,
    fallY: -4,
    winKills: 10,
    roundEndDelay: 6,
    creditWindow: 5,
    maxPlayers: 4,
  };

  const BREEDS = {
    ninja:   { id: 'ninja',   name: 'ไก่แจ้นินจา',   emoji: '🥷', maxHp: 100, walkSpeed: 5.5, jumpVel: 9.2,  damage: 25, knock: 10.5, knockUp: 4.2, attackRange: 2.3, attackCos: 0.45, attackCd: 0.65, attackDur: 0.42, attackHitAt: 0.14, lungeSpeed: 0,   scale: 1.0,  bodyColor: '#ffffff', maskColor: '#111111', combColor: '#dc2626' },
    fighter: { id: 'fighter', name: 'ไก่ชนพันธุ์โหด', emoji: '🥊', maxHp: 130, walkSpeed: 4.8, jumpVel: 8.5,  damage: 32, knock: 14.5, knockUp: 5.5, attackRange: 2.4, attackCos: 0.40, attackCd: 0.85, attackDur: 0.50, attackHitAt: 0.17, lungeSpeed: 1.8, scale: 1.18, bodyColor: '#92400e', maskColor: '#7f1d1d', combColor: '#ef4444' },
    silkie:  { id: 'silkie',  name: 'ไก่ซิลกี้ปุกปุย', emoji: '🌪️', maxHp: 85,  walkSpeed: 6.2, jumpVel: 9.5,  damage: 20, knock: 9.5,  knockUp: 3.8, attackRange: 2.7, attackCos: -1.0, attackCd: 0.72, attackDur: 0.46, attackHitAt: 0.14, lungeSpeed: 0,   scale: 0.96, bodyColor: '#fef3c7', maskColor: '#0ea5e9', combColor: '#f472b6' },
    sky:     { id: 'sky',     name: 'ไก่ดงจ้าวเวหา', emoji: '🦅', maxHp: 90,  walkSpeed: 5.7, jumpVel: 11.2, damage: 24, knock: 11.0, knockUp: 4.8, attackRange: 2.9, attackCos: 0.50, attackCd: 0.70, attackDur: 0.45, attackHitAt: 0.15, lungeSpeed: 4.5, scale: 1.0,  bodyColor: '#0f766e', maskColor: '#eab308', combColor: '#f97316' },
  };
  const BREED_KEYS = Object.keys(BREEDS);
  const getBreed = (id) => BREEDS[id] || BREEDS.ninja;

  class LocalGameEngine {
    constructor() {
      this.players = new Map();
      this.items = [];
      this.itemTimer = 7;
      this.phase = 'playing'; this.winner = null; this.overT = 0; this.now = 0; this.events = [];
      this.difficulty = 'normal'; this.botMem = { strafeDir: 1, strafeT: 0 };
    }
    _createPlayer(id, name, breedId, x, z, ry) {
      const b = getBreed(breedId);
      const displayName = id === 1 && b.petName && b.petName !== b.name ? `${b.petName} (${name})` : name;
      return {
        id, name: displayName, breed: b.id, color: b.bodyColor, stats: b, x, y: 0, z, vy: 0, ry,
        ix: 0, iz: 0, kx: 0, kz: 0, onGround: true,
        hp: b.maxHp, maxHp: b.maxHp, ult: 0, buffT: 0, kills: 0, deaths: 0,
        dead: false, respawnT: 0, cd: 0, atk: null, dashCd: 0, dashT: 0, dashDx: 0, dashDz: 0,
        pendingJump: false, pendingAttack: false, pendingDash: false, pendingUlt: false,
        lastHitBy: null, lastHitAt: 0,
      };
    }
    _respawn(p) {
      const a = Math.random() * Math.PI * 2;
      const b = p.stats || getBreed(p.breed);
      Object.assign(p, { x: Math.cos(a) * 4.5, y: 0, z: Math.sin(a) * 4.5, vy: 0, kx: 0, kz: 0, onGround: true, hp: b.maxHp, maxHp: b.maxHp, dead: false, atk: null, cd: 0, dashCd: 0, dashT: 0, buffT: 0, pendingDash: false, pendingUlt: false });
    }
    setInput(id, x, z) { const p = this.players.get(id); if (!p) return; const l = Math.hypot(x, z); if (l > 1) { x /= l; z /= l; } p.ix = x; p.iz = z; }
    sendAction(id, action) {
      const p = this.players.get(id); if (!p) return;
      if (action === 'jump') p.pendingJump = true;
      else if (action === 'attack') p.pendingAttack = true;
      else if (action === 'dash') p.pendingDash = true;
      else if (action === 'ult') p.pendingUlt = true;
    }
    _killPlayer(p, killerId, cause) {
      if (p.dead) return;
      p.dead = true; p.hp = 0; p.atk = null; p.deaths++; p.respawnT = CFG.respawn;
      let by = cause === 'hit' ? killerId : null;
      if (!by && p.lastHitBy && this.now - p.lastHitAt <= CFG.creditWindow) by = p.lastHitBy;
      this.events.push({ k: 'die', id: p.id, by, cause });
      if (by && this.phase === 'playing') {
        const killer = this.players.get(by);
        if (killer) {
          killer.kills++; killer.ult = Math.min(CFG.ultMax, killer.ult + 35);
          if (killer.kills >= CFG.winKills) {
            this.phase = 'over'; this.winner = killer.name; this.overT = CFG.roundEndDelay;
            this.events.push({ k: 'win', winner: killer.name });
          }
        }
      }
    }
    _attackHits(p) {
      const b = p.stats || getBreed(p.breed);
      const fx = Math.sin(p.ry), fz = Math.cos(p.ry);
      const dmgMult = p.buffT > 0 ? 1.45 : 1;
      for (const o of this.players.values()) {
        if (o === p || o.dead) continue;
        const dx = o.x - p.x, dz = o.z - p.z, d = Math.hypot(dx, dz);
        if (d === 0 || d > b.attackRange) continue;
        if (b.attackCos > -0.99 && (dx * fx + dz * fz) / d < b.attackCos) continue;
        if (o.dashT > 0) { this.events.push({ k: 'dodge', id: o.id }); continue; }
        o.hp -= Math.round(b.damage * dmgMult);
        o.kx = (dx / d) * b.knock * dmgMult; o.kz = (dz / d) * b.knock * dmgMult;
        o.vy = b.knockUp; o.onGround = false; o.lastHitBy = p.id; o.lastHitAt = this.now;
        p.ult = Math.min(CFG.ultMax, p.ult + 18); o.ult = Math.min(CFG.ultMax, o.ult + 10);
        this.events.push({ k: 'hit', from: p.id, to: o.id });
        if (o.hp <= 0) this._killPlayer(o, p.id, 'hit');
      }
    }
    _jumpWingAttack(p) {
      const b = p.stats || getBreed(p.breed);
      const dmg = Math.max(8, Math.round(b.damage * CFG.jumpAtkDmgMul * (p.buffT > 0 ? 1.3 : 1)));
      for (const o of this.players.values()) {
        if (o === p || o.dead) continue;
        const dx = o.x - p.x, dz = o.z - p.z, d = Math.hypot(dx, dz);
        if (d === 0 || d > CFG.jumpAtkRange || Math.abs(o.y - p.y) > 2.2) continue;
        if (o.dashT > 0) { this.events.push({ k: 'dodge', id: o.id }); continue; }
        o.hp -= dmg; o.kx = (dx / d) * CFG.jumpAtkKnock; o.kz = (dz / d) * CFG.jumpAtkKnock;
        o.vy = CFG.jumpAtkUp; o.onGround = false; o.lastHitBy = p.id; o.lastHitAt = this.now;
        this.events.push({ k: 'hit', from: p.id, to: o.id, wing: true });
        if (o.hp <= 0) this._killPlayer(o, p.id, 'hit');
      }
    }
    _triggerUlt(p) {
      p.ult = 0; p.vy = 6.5; p.onGround = false;
      this.events.push({ k: 'ult', id: p.id, x: p.x, z: p.z });
      for (const o of this.players.values()) {
        if (o === p || o.dead) continue;
        const dx = o.x - p.x, dz = o.z - p.z, d = Math.hypot(dx, dz);
        if (d > CFG.ultRange) continue;
        if (o.dashT > 0) { this.events.push({ k: 'dodge', id: o.id }); continue; }
        const nx = d > 0 ? dx / d : 1, nz = d > 0 ? dz / d : 0;
        o.hp -= CFG.ultDmg; o.kx = nx * CFG.ultKnock; o.kz = nz * CFG.ultKnock;
        o.vy = CFG.ultUp; o.onGround = false; o.lastHitBy = p.id; o.lastHitAt = this.now;
        this.events.push({ k: 'hit', from: p.id, to: o.id, ult: true });
        if (o.hp <= 0) this._killPlayer(o, p.id, 'hit');
      }
    }
    _stepBot(bot, target, dt) {
      if (bot.dead || this.phase !== 'playing') { bot.ix = 0; bot.iz = 0; return; }
      const b = getBreed(bot.breed);
      const tune = { easy: { speed: 0.62, atk: 0.025, edgeR: 7.5 }, normal: { speed: 0.85, atk: 0.075, edgeR: 8.2 }, hard: { speed: 1.0, atk: 0.16, edgeR: 8.7 } }[this.difficulty];
      const distC = Math.hypot(bot.x, bot.z);
      if (distC > CFG.arenaR - 0.5) { bot.ix = (-bot.x / distC) * tune.speed; bot.iz = (-bot.z / distC) * tune.speed; return; }
      if (!target || target.dead) { bot.ix = 0; bot.iz = 0; return; }
      const dx = target.x - bot.x, dz = target.z - bot.z, d = Math.hypot(dx, dz) || 0.001;
      if (bot.ult >= CFG.ultMax && d < 3.8) { bot.pendingUlt = true; return; }
      this.botMem.strafeT -= dt;
      if (this.botMem.strafeT <= 0) { this.botMem.strafeT = 1.0; this.botMem.strafeDir = Math.random() < 0.5 ? -1 : 1; }
      let mx = d > b.attackRange * 0.72 ? dx / d + (-dz / d) * this.botMem.strafeDir * 0.3 : (dx / d) * 0.15;
      let mz = d > b.attackRange * 0.72 ? dz / d + (dx / d) * this.botMem.strafeDir * 0.3 : (dz / d) * 0.15;
      if (Math.hypot(bot.x + mx, bot.z + mz) > tune.edgeR) { mx = -bot.x / (distC || 1); mz = -bot.z / (distC || 1); }
      if (d <= b.attackRange * 0.95 && bot.cd <= 0 && Math.random() < tune.atk) { bot.ry = Math.atan2(dx, dz); bot.pendingAttack = true; }
      const l = Math.hypot(mx, mz) || 1; bot.ix = (mx / l) * tune.speed; bot.iz = (mz / l) * tune.speed;
    }
    _stepPlayer(p, dt) {
      const b = p.stats || getBreed(p.breed);
      if (p.buffT > 0) p.buffT = Math.max(0, p.buffT - dt);
      if (p.dead) { p.respawnT -= dt; if (this.phase === 'playing' && p.respawnT <= 0) this._respawn(p); return; }
      if (p.pendingUlt && this.phase === 'playing' && p.ult >= CFG.ultMax) { p.pendingUlt = false; this._triggerUlt(p); }
      p.pendingUlt = false;
      p.dashCd = Math.max(0, p.dashCd - dt);
      if (p.pendingDash && this.phase === 'playing' && p.dashCd <= 0 && p.dashT <= 0) {
        const l = Math.hypot(p.ix, p.iz);
        p.dashDx = l > 0.1 ? p.ix / l : Math.sin(p.ry); p.dashDz = l > 0.1 ? p.iz / l : Math.cos(p.ry);
        p.ry = Math.atan2(p.dashDx, p.dashDz); p.dashT = CFG.dashDur; p.dashCd = CFG.dashCd; p.atk = null;
        this.events.push({ k: 'dash', id: p.id });
      }
      p.pendingDash = false;
      if (p.dashT > 0) p.dashT = Math.max(0, p.dashT - dt);
      p.cd = Math.max(0, p.cd - dt);
      if (p.pendingAttack && this.phase === 'playing' && p.cd <= 0 && !p.atk && p.dashT <= 0) {
        p.atk = { t: 0, hit: false }; p.cd = b.attackCd;
        if (b.lungeSpeed > 0) { p.kx += Math.sin(p.ry) * b.lungeSpeed; p.kz += Math.cos(p.ry) * b.lungeSpeed; }
        this.events.push({ k: 'swing', id: p.id });
      }
      p.pendingAttack = false;
      if (p.atk) {
        p.atk.t += dt;
        if (!p.atk.hit && p.atk.t >= b.attackHitAt) { p.atk.hit = true; this._attackHits(p); }
        if (p.atk && p.atk.t >= b.attackDur) p.atk = null;
      }
      if (p.dashT > 0) {
        p.x += (p.dashDx * CFG.dashSpeed + p.kx * 0.25) * dt; p.z += (p.dashDz * CFG.dashSpeed + p.kz * 0.25) * dt;
      } else {
        if (Math.hypot(p.ix, p.iz) > 0.1) p.ry = Math.atan2(p.ix, p.iz);
        const mul = p.atk ? CFG.attackSlow : 1;
        p.x += (p.ix * b.walkSpeed * mul + p.kx) * dt; p.z += (p.iz * b.walkSpeed * mul + p.kz) * dt;
      }
      const f = Math.max(0, 1 - CFG.knockFriction * dt); p.kx *= f; p.kz *= f;
      if (p.pendingJump && p.onGround) { p.vy = b.jumpVel; p.onGround = false; this.events.push({ k: 'jump', id: p.id }); this._jumpWingAttack(p); }
      p.pendingJump = false;
      p.vy += CFG.gravity * dt; p.y += p.vy * dt;
      if (p.y <= 0 && Math.hypot(p.x, p.z) <= CFG.arenaR) { p.y = 0; p.vy = 0; p.onGround = true; } else { p.onGround = false; }
      if (p.y < CFG.fallY) this._killPlayer(p, null, 'fall');
    }
    step(dt) {
      this.now += dt; this.events = [];
      if (this.phase === 'over') { this.overT -= dt; if (this.overT <= 0) { this.phase = 'playing'; this.winner = null; for (const p of this.players.values()) { p.kills = 0; p.deaths = 0; this._respawn(p); } } }
      this.itemTimer -= dt;
      if (this.itemTimer <= 0 && this.items.length < 2) {
        this.itemTimer = 10;
        const a = Math.random() * Math.PI * 2, r = Math.random() * 5.5;
        const kinds = ['heal', 'fury'];
        this.items.push({ id: Math.random().toString(36).slice(2, 7), kind: kinds[Math.floor(Math.random() * kinds.length)], x: Math.cos(a) * r, z: Math.sin(a) * r });
      }
      for (const p of this.players.values()) {
        this._stepPlayer(p, dt);
        if (!p.dead) {
          for (let i = this.items.length - 1; i >= 0; i--) {
            const it = this.items[i];
            if (Math.hypot(p.x - it.x, p.z - it.z) < 1.5) {
              if (it.kind === 'heal') { p.hp = Math.min(p.maxHp, p.hp + 35); this.events.push({ k: 'pickup', id: p.id, text: '💚 ฟื้นเลือด +35' }); }
              else { p.buffT = 7; this.events.push({ k: 'pickup', id: p.id, text: '🔥 บัฟพลัง 7 วิ!' }); }
              this.items.splice(i, 1);
            }
          }
        }
      }
      return {
        t: 'state', ph: this.phase, winner: this.winner, overT: Math.max(0, this.overT), ev: this.events, items: this.items,
        p: [...this.players.values()].map((p) => ({
          id: p.id, name: p.name, breed: p.breed, color: p.color, x: p.x, y: p.y, z: p.z, ry: p.ry,
          hp: Math.max(0, Math.round(p.hp)), maxHp: p.maxHp, ult: p.ult, k: p.kills, d: p.deaths, dead: p.dead, dashCd: p.dashCd,
          st: p.dead ? 'dead' : p.dashT > 0 ? 'dash' : p.atk ? 'atk' : !p.onGround ? 'air' : Math.hypot(p.ix, p.iz) > 0.1 ? 'run' : 'idle',
          at: p.atk ? p.atk.t : 0,
        })),
      };
    }
  }


// ---------- ห้องออนไลน์ ----------
const rooms = new Map();
let nextId = 1;

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function createRoom() {
  const room = { code: makeCode(), engine: new LocalGameEngine(), sockets: new Set() };
  rooms.set(room.code, room);
  return room;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function handleJoin(ws, m) {
  const name = (String(m.name || '').trim().slice(0, 12)) || 'ไก่' + Math.floor(Math.random() * 100);
  const breed = BREED_KEYS.includes(m.breed) ? m.breed : 'ninja';
  const code = String(m.code || '').trim().toUpperCase();
  let room;
  if (code) {
    room = rooms.get(code);
    if (!room) return send(ws, { t: 'err', msg: 'ไม่พบห้องนี้ ตรวจรหัสอีกครั้ง' });
    if (room.engine.players.size >= MAX_PLAYERS) return send(ws, { t: 'err', msg: 'ห้องเต็มแล้ว (สูงสุด 4 คน)' });
  } else {
    room = createRoom();
  }
  const id = nextId++;
  const a = Math.random() * Math.PI * 2;
  room.engine.players.set(id, room.engine._createPlayer(id, name, breed, Math.cos(a) * 4.5, Math.sin(a) * 4.5, Math.random() * Math.PI * 2));
  room.sockets.add(ws);
  ws.room = room;
  ws.pid = id;
  send(ws, { t: 'joined', id, code: room.code });
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.engine.players.delete(ws.pid);
  room.sockets.delete(ws);
  ws.room = null;
  if (room.sockets.size === 0) rooms.delete(room.code);
}

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.sockets.size === 0) continue;
    const snap = JSON.stringify(room.engine.step(DT));
    for (const ws of room.sockets) if (ws.readyState === 1) ws.send(snap);
  }
}, DT * 1000);

// ---------- HTTP (เสิร์ฟหน้าเว็บ) ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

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

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (!ws.room) {
      if (m.t === 'join') handleJoin(ws, m);
      return;
    }
    const id = ws.pid;
    if (m.t === 'input') {
      ws.room.engine.setInput(id, Number(m.x) || 0, Number(m.z) || 0);
    } else if (m.t === 'act' && ['jump', 'attack', 'dash', 'ult'].includes(m.a)) {
      ws.room.engine.sendAction(id, m.a);
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => {});
});

server.listen(PORT, () => {
  console.log(`อารีนาไก่นินจา กำลังทำงานที่พอร์ต ${PORT}`);
});
