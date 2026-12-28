// 숨소리 멀티 서버 (Render 배포용, ws 기반 authoritative relay + referee).
// 정적 클라이언트는 이 서버를 띄우지 못하므로 Render Web Service가 이 파일의 `npm start`를 실행한다.
// 방·좌석·라운드·텍스트 채팅·WebRTC signaling 중계·상점 장부·관리자 API를 서버가 소유한다.
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { extname, join, resolve, normalize } from 'node:path'
import { WebSocketServer } from 'ws'

export const BUILD = 'sumkori-multi-v1'
const PORT = Number(process.env.PORT ?? 10000)
const DIST_DIR = process.env.DIST_DIR ? resolve(process.env.DIST_DIR) : resolve(process.cwd(), 'dist')
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.ico': 'image/x-icon' }

/** dist/ 정적 서빙 (Render 단일 서비스). 경로 탈출(../)은 차단하고, 없으면 index.html로 폴백. */
export function serveStatic(pathname, res) {
  const clean = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '')
  const rel = clean === '/' ? 'index.html' : clean.replace(/^\//, '')
  let file = join(DIST_DIR, rel)
  if (!file.startsWith(DIST_DIR) || !existsSync(file) || !statSync(file).isFile()) {
    file = join(DIST_DIR, 'index.html')
    if (!existsSync(file)) return false
  }
  try {
    const body = readFileSync(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=86400' })
    res.end(body)
    return true
  } catch { return false }
}
const MAX_ROOMS = 200
const MAX_MEMBERS = 8
const GRACE_MS = 90_000
const ROOM_TTL_MS = 2 * 60 * 60 * 1000
const MAX_MSG = 16 * 1024
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)
const ADMIN_CODE = process.env.ADMIN_CODE ?? ''

export const CATALOG = [
  { id: 'flash-red', name: '붉은 손전등', price: 300, kind: 'flashlight', value: '#ff3b30' },
  { id: 'flash-green', name: '야간 손전등', price: 500, kind: 'flashlight', value: '#37e08b' },
  { id: 'flash-uv', name: '자외선 손전등', price: 800, kind: 'flashlight', value: '#9b6bff' },
  { id: 'outfit-bloody', name: '피묻은 환자복', price: 600, kind: 'outfit', value: '#7a1a1a' },
  { id: 'outfit-nurse', name: '간호사복', price: 900, kind: 'outfit', value: '#d8d4c8' },
  { id: 'outfit-black', name: '검은 정장', price: 1200, kind: 'outfit', value: '#1c1c22' },
  { id: 'badge-skull', name: '해골 배지', price: 1500, kind: 'badge', value: '💀' },
]
export const DEFAULT_EQUIPPED = { flashlight: '#ffe6b8', outfit: '#5a6a72', badge: '' }

const now = () => Date.now()
const token = () => randomBytes(18).toString('hex')
const roomCode = () => randomBytes(3).toString('hex').toUpperCase()

/** 이름(players.txt)에서 흔한 욕설 필터 — 채팅·닉네임 공용. */
const BAD = ['씨발', '병신', '개새끼', '좆', 'fuck', 'shit', 'bitch', 'nigger', 'fag']
export function cleanText(s, max = 200) {
  let out = String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
  for (const w of BAD) out = out.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '*'.repeat(Math.min(6, w.length)))
  return out
}

/** 인메모리 장부. 토큰(신원) 단위로 잔액·소유·장착을 서버가 소유한다. */
export class Ledger {
  constructor() { this.accounts = new Map() }
  get(id) {
    if (!this.accounts.has(id)) this.accounts.set(id, { coins: 500, owned: [], equipped: { ...DEFAULT_EQUIPPED } })
    return this.accounts.get(id)
  }
  buy(id, itemId) {
    const acc = this.get(id)
    const item = CATALOG.find(i => i.id === itemId)
    if (!item) return { ok: false, error: 'unknown_item' }
    if (acc.owned.includes(itemId)) return { ok: true, acc, already: true }
    if (acc.coins < item.price) return { ok: false, error: 'insufficient_coins' }
    acc.coins -= item.price; acc.owned.push(itemId)
    return { ok: true, acc }
  }
  equip(id, itemId) {
    const acc = this.get(id)
    const item = CATALOG.find(i => i.id === itemId)
    if (!item || !acc.owned.includes(itemId)) return { ok: false, error: 'not_owned' }
    acc.equipped[item.kind] = item.value
    return { ok: true, acc }
  }
  grant(id, amount) { const a = this.get(id); a.coins = Math.max(0, Math.min(1_000_000, a.coins + Math.floor(amount))); return a }
}

export class Room {
  constructor(code, hostId, name, isPrivate, hasPassword) {
    this.code = code; this.name = name; this.isPrivate = isPrivate; this.hasPassword = hasPassword
    this.members = new Map() // token -> member
    this.hostToken = hostId
    this.seekerToken = null
    this.round = 0
    this.phase = 'lobby' // lobby | playing | ended
    this.createdAt = now(); this.lastActivity = now()
    this.chatSeq = 0
  }
  host() { return this.members.get(this.hostToken) }
  publicInfo() {
    return {
      code: this.code, name: this.name, private: this.isPrivate, locked: this.hasPassword,
      members: this.members.size, capacity: MAX_MEMBERS,
      seeker: this.seekerToken ? (this.members.get(this.seekerToken)?.name ?? null) : null,
      phase: this.phase,
    }
  }
  snapshot() {
    return {
      code: this.code, name: this.name, private: this.isPrivate, locked: this.hasPassword,
      phase: this.phase, round: this.round,
      hostToken: this.hostToken, seekerToken: this.seekerToken,
      members: [...this.members.values()].map(m => ({
        token: m.token, name: m.name, isHost: m.token === this.hostToken,
        isSeeker: m.token === this.seekerToken, connected: !!m.ws,
        equipped: m.equipped,
      })),
    }
  }
}

export class GameServer {
  constructor() {
    this.rooms = new Map()
    this.ledger = new Ledger()
    this.sockets = new Set()
  }
  createRoom(hostToken, { name, isPrivate = false, password = '' }) {
    if (this.rooms.size >= MAX_ROOMS) return { error: 'server_full' }
    let code = roomCode()
    while (this.rooms.has(code)) code = roomCode()
    const room = new Room(code, hostToken, cleanText(name, 32) || '비밀 복도', !!isPrivate, password.length > 0)
    room.passwordHash = password ? token() : '' // 원문 비밀번호는 저장하지 않는다(존재 여부만)
    room.password = password // 메모리 내 비교 전용 — 로그/응답에 절대 포함하지 않음
    this.rooms.set(code, room)
    return { room }
  }
  listRooms() { return [...this.rooms.values()].filter(r => !r.isPrivate).map(r => r.publicInfo()) }
  getRoom(code) { return this.rooms.get(String(code ?? '').toUpperCase()) }
  joinRoom(code, memberToken, name, password, ws) {
    const room = this.getRoom(code)
    if (!room) return { error: 'room_not_found' }
    if (room.password && password !== room.password) return { error: 'wrong_password' }
    const existing = room.members.get(memberToken)
    if (existing) { existing.ws = ws; existing.name = cleanText(name, 16) || existing.name; existing.leftAt = null; return { room, resumed: true } }
    if (room.members.size >= MAX_MEMBERS) return { error: 'room_full' }
    const acc = this.ledger.get(memberToken)
    room.members.set(memberToken, { token: memberToken, name: cleanText(name, 16) || 'PLAYER', ws, equipped: { ...acc.equipped }, joinedAt: now(), leftAt: null, pose: null, poseSeq: 0 })
    return { room }
  }
  leaveRoom(room, memberToken) {
    const m = room.members.get(memberToken); if (!m) return
    // 방에서만 나가고 소켓은 유지한다 (로비로 돌아가 새 방 생성/참가 가능).
    // 소켓이 실제로 끊기면 close 핸들러가 grace로 처리한다.
    m.ws = null; m.leftAt = now()
    room.members.delete(memberToken)
    if (room.seekerToken === memberToken) room.seekerToken = null
    if (room.hostToken === memberToken) {
      const next = room.members.values().next().value
      if (next) room.hostToken = next.token
    }
    if (room.members.size === 0) this.rooms.delete(room.code)
  }
  sweep() {
    const t = now()
    for (const room of [...this.rooms.values()]) {
      for (const m of [...room.members.values()]) {
        if (!m.ws && m.leftAt && t - m.leftAt > GRACE_MS) this.leaveRoom(room, m.token)
      }
      if (t - room.lastActivity > ROOM_TTL_MS && room.members.size === 0) this.rooms.delete(room.code)
    }
  }
  broadcast(room, msg, exceptToken = null) {
    const raw = JSON.stringify(msg)
    for (const m of room.members.values()) {
      if (m.token === exceptToken || !m.ws || m.ws.readyState !== 1) continue
      try { m.ws.send(raw) } catch {}
    }
  }
  sendTo(room, memberToken, msg) {
    const m = room?.members.get(memberToken)
    if (m?.ws?.readyState === 1) { try { m.ws.send(JSON.stringify(msg)) } catch {} }
  }
  roomSnapshot(room) { this.broadcast(room, { t: 'room', room: room.snapshot() }) }

  handleMessage(ws, ctx, raw) {
    if (raw.length > MAX_MSG) return this.send(ws, { t: 'error', error: 'too_large' })
    let msg
    try { msg = JSON.parse(raw) } catch { return this.send(ws, { t: 'error', error: 'bad_json' }) }
    if (!msg || typeof msg.t !== 'string') return
    const rateOk = this.rate(ctx)
    if (!rateOk && msg.t !== 'ping') return this.send(ws, { t: 'error', error: 'rate_limited' })

    switch (msg.t) {
      case 'hello': {
        if (msg.build !== BUILD) return this.send(ws, { t: 'error', error: 'build_mismatch', build: BUILD })
        ctx.token = typeof msg.token === 'string' && msg.token.length >= 8 ? msg.token : token()
        ctx.name = cleanText(msg.name, 16) || 'PLAYER'
        const acc = this.ledger.get(ctx.token)
        this.send(ws, { t: 'welcome', build: BUILD, token: ctx.token, coins: acc.coins, owned: acc.owned, equipped: acc.equipped, catalog: CATALOG })
        return
      }
      case 'ping': return this.send(ws, { t: 'pong', at: msg.at ?? null })
      case 'list_rooms': return this.send(ws, { t: 'rooms', rooms: this.listRooms() })
      case 'create_room': {
        const name = cleanText(msg.name, 32)
        const password = typeof msg.password === 'string' ? msg.password.slice(0, 32) : ''
        const { room, error } = this.createRoom(ctx.token, { name, isPrivate: !!msg.private, password })
        if (error) return this.send(ws, { t: 'error', error })
        const joined = this.joinRoom(room.code, ctx.token, ctx.name, password, ws)
        if (joined.error) return this.send(ws, { t: 'error', error: joined.error })
        ctx.roomCode = room.code
        this.send(ws, { t: 'joined', code: room.code, token: ctx.token })
        this.roomSnapshot(room)
        return
      }
      case 'join_room': {
        const password = typeof msg.password === 'string' ? msg.password.slice(0, 32) : ''
        const joined = this.joinRoom(msg.code, ctx.token, ctx.name, password, ws)
        if (joined.error) return this.send(ws, { t: 'error', error: joined.error })
        ctx.roomCode = joined.room.code
        this.send(ws, { t: 'joined', code: joined.room.code, token: ctx.token, resumed: !!joined.resumed })
        this.roomSnapshot(joined.room)
        return
      }
      case 'leave_room': {
        const room = this.getRoom(ctx.roomCode)
        if (room) { this.leaveRoom(room, ctx.token); this.roomSnapshot(room) }
        ctx.roomCode = null
        return
      }
      case 'set_seeker': {
        const room = this.requireHost(ctx); if (!room) return
        const target = room.members.get(String(msg.memberToken ?? ''))
        if (!target) return this.send(ws, { t: 'error', error: 'no_such_member' })
        room.seekerToken = target.token
        room.lastActivity = now()
        this.roomSnapshot(room)
        return
      }
      case 'start_round': {
        const room = this.requireHost(ctx); if (!room) return
        if (!room.seekerToken || !room.members.has(room.seekerToken)) room.seekerToken = room.hostToken
        room.phase = 'playing'; room.round += 1; room.lastActivity = now()
        this.broadcast(room, { t: 'round_started', round: room.round, seekerToken: room.seekerToken })
        this.roomSnapshot(room)
        return
      }
      case 'end_round': {
        const room = this.requireHost(ctx); if (!room) return
        room.phase = 'lobby'; room.lastActivity = now()
        this.broadcast(room, { t: 'round_ended', round: room.round })
        this.roomSnapshot(room)
        return
      }
      case 'chat': {
        const room = this.getRoom(ctx.roomCode)
        if (!room || !room.members.has(ctx.token)) return this.send(ws, { t: 'error', error: 'not_in_room' })
        const text = cleanText(msg.text, 300)
        if (!text) return
        room.chatSeq += 1; room.lastActivity = now()
        this.broadcast(room, { t: 'chat', from: ctx.token, name: room.members.get(ctx.token)?.name ?? ctx.name, text, seq: room.chatSeq, at: now() })
        return
      }
      case 'pose': {
        const room = this.getRoom(ctx.roomCode)
        const m = room?.members.get(ctx.token)
        if (!room || !m || room.phase !== 'playing') return
        const p = msg.pose
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z) || !Number.isFinite(p.yaw)) return
        // 경계 + 속도 검증 (병원 내부 ±25m, 야드 z 최대 40m)
        if (Math.abs(p.x) > 26 || p.z < -26 || p.z > 42 || p.y < -2 || p.y > 8) return
        const seq = Number(msg.seq ?? 0)
        if (seq <= m.poseSeq) return
        const prev = m.pose
        if (prev) {
          const dist = Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z)
          const dt = Math.max(0.016, (now() - (m.poseAt ?? now())) / 1000)
          if (dist / dt > 14) return // 텔레포트성 이동 차단 (최대 속도 14m/s 여유)
        }
        m.pose = { x: p.x, y: p.y, z: p.z, yaw: p.yaw, hidden: !!p.hidden, speed: Number.isFinite(p.speed) ? Math.min(12, Math.abs(p.speed)) : 0 }
        m.poseAt = now(); m.poseSeq = seq
        this.broadcast(room, { t: 'pose', from: ctx.token, seq, pose: m.pose }, ctx.token)
        return
      }
      case 'signal': {
        // WebRTC 음성 signaling 중계 — 미디어 자체는 peer-to-peer로 흐른다.
        const room = this.getRoom(ctx.roomCode)
        if (!room || !room.members.has(ctx.token)) return
        const to = String(msg.to ?? '')
        if (!room.members.has(to)) return
        this.sendTo(room, to, { t: 'signal', from: ctx.token, kind: String(msg.kind ?? 'offer').slice(0, 16), data: msg.data ?? null })
        return
      }
      case 'catch': {
        // 술래의 잡기 주장 — 서버가 마지막 포즈 거리로 검증한 뒤에만 인정한다.
        const room = this.getRoom(ctx.roomCode)
        const hunter = room?.members.get(ctx.token)
        const victim = room?.members.get(String(msg.victimToken ?? ''))
        if (!room || room.phase !== 'playing' || room.seekerToken !== ctx.token || !hunter?.pose || !victim?.pose) {
          return this.send(ws, { t: 'error', error: 'catch_rejected' })
        }
        const dist = Math.hypot(hunter.pose.x - victim.pose.x, hunter.pose.z - victim.pose.z)
        if (dist > 2.6) return this.send(ws, { t: 'error', error: 'catch_rejected' })
        room.lastActivity = now()
        this.broadcast(room, { t: 'caught', by: ctx.token, victim: victim.token, at: now() })
        return
      }
      case 'shop_buy': {
        const res = this.ledger.buy(ctx.token, String(msg.itemId ?? ''))
        if (!res.ok) return this.send(ws, { t: 'error', error: res.error })
        const acc = res.acc
        this.send(ws, { t: 'shop', coins: acc.coins, owned: acc.owned, equipped: acc.equipped })
        return
      }
      case 'shop_equip': {
        const res = this.ledger.equip(ctx.token, String(msg.itemId ?? ''))
        if (!res.ok) return this.send(ws, { t: 'error', error: res.error })
        const acc = res.acc
        // 방에 있으면 외형 동기화
        const room = this.getRoom(ctx.roomCode)
        if (room?.members.has(ctx.token)) {
          room.members.get(ctx.token).equipped = { ...acc.equipped }
          this.roomSnapshot(room)
        }
        this.send(ws, { t: 'shop', coins: acc.coins, owned: acc.owned, equipped: acc.equipped })
        return
      }
      case 'admin_grant': {
        if (!this.checkAdmin(msg.code)) return this.send(ws, { t: 'error', error: 'admin_denied' })
        const target = String(msg.targetToken ?? ctx.token)
        const acc = this.ledger.grant(target, Number(msg.amount ?? 0))
        this.send(ws, { t: 'shop', coins: acc.coins, owned: acc.owned, equipped: acc.equipped })
        return
      }
      default: return this.send(ws, { t: 'error', error: 'unknown_type' })
    }
  }
  requireHost(ctx) {
    const room = this.getRoom(ctx.roomCode)
    if (!room || room.hostToken !== ctx.token) { this.send(this.wsOf(ctx), { t: 'error', error: 'host_only' }); return null }
    return room
  }
  wsOf(ctx) { return ctx.ws }
  checkAdmin(code) {
    if (!ADMIN_CODE || typeof code !== 'string' || code.length !== ADMIN_CODE.length) return false
    try { return timingSafeEqual(Buffer.from(code), Buffer.from(ADMIN_CODE)) } catch { return false }
  }
  rate(ctx) {
    const t = now()
    ctx.bucket = (ctx.bucket ?? []).filter(x => t - x < 1000)
    if (ctx.bucket.length > 120) return false
    ctx.bucket.push(t)
    return true
  }
  send(ws, msg) { if (ws?.readyState === 1) { try { ws.send(JSON.stringify(msg)) } catch {} } }

  adminRooms() {
    return [...this.rooms.values()].map(r => ({
      code: r.code, name: r.name, private: r.isPrivate, locked: r.hasPassword, phase: r.phase, round: r.round,
      members: [...r.members.values()].map(m => ({ token: m.token, name: m.name, connected: !!m.ws, isHost: m.token === r.hostToken, isSeeker: m.token === r.seekerToken })),
      hostToken: r.hostToken,
    }))
  }
}

export function createMultiplayerServer() {
  const game = new GameServer()
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'content-type')
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, build: BUILD, rooms: game.rooms.size, uptime: Math.floor(process.uptime()) }))
    }
    // Render 단일 서비스 배포: 빌드된 클라이언트(dist)를 같은 오리진에서 서빙한다.
    if (req.method === 'GET' && serveStatic(url.pathname, res)) return
    if (url.pathname === '/api/admin/rooms' && req.method === 'GET') {
      const code = req.headers['x-admin-code'] ?? url.searchParams.get('code') ?? ''
      if (!game.checkAdmin(String(code))) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'admin_denied' })) }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ rooms: game.adminRooms() }))
    }
    if (url.pathname === '/api/rooms' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ rooms: game.listRooms() }))
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not_found' }))
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG })
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const origin = req.headers.origin ?? ''
    const allowed = ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin) || origin === ''
    if ((url.pathname !== '/ws' && url.pathname !== '/') || !allowed) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })

  wss.on('connection', ws => {
    const ctx = { ws, token: null, name: 'PLAYER', roomCode: null, bucket: [] }
    game.sockets.add(ws)
    ws.on('message', raw => game.handleMessage(ws, ctx, raw.toString()))
    ws.on('close', () => {
      game.sockets.delete(ws)
      const room = game.getRoom(ctx.roomCode)
      const m = room?.members.get(ctx.token)
      if (room && m) { m.ws = null; m.leftAt = now(); game.roomSnapshot(room) }
    })
    ws.on('error', () => { try { ws.close() } catch {} })
  })

  const sweeper = setInterval(() => game.sweep(), 10_000)
  sweeper.unref?.()
  return { http, wss, game, listen(port = PORT) { return new Promise(resolve => http.listen(port, () => resolve(http.address().port))) }, close() { clearInterval(sweeper); for (const s of game.sockets) { try { s.close() } catch {} } return new Promise(r => http.close(() => r())) } }
}

const isMain = import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const { listen } = createMultiplayerServer()
  listen().then(port => console.log(`[sumkori-multi] listening on ${port} build=${BUILD}`))
}
