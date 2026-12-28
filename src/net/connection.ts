/** 멀티플레이 클라이언트 연결. 서버가 방·좌석·상점·관리자(referee)를 소유하고, 클라이언트는 자기 플레이어만 즉시 움직인다. */

export const BUILD = 'sumkori-multi-v1'

export type CatalogItem = { id: string; name: string; price: number; kind: 'flashlight' | 'outfit' | 'badge'; value: string }
export type Equipped = { flashlight: string; outfit: string; badge: string }
export type Member = { token: string; name: string; isHost: boolean; isSeeker: boolean; connected: boolean; equipped: Equipped }
export type RoomInfo = { code: string; name: string; private: boolean; locked: boolean; members: number; capacity: number; seeker: string | null; phase: string }
export type RoomSnapshot = {
  code: string; name: string; private: boolean; locked: boolean; phase: string; round: number
  hostToken: string; seekerToken: string | null; members: Member[]
}
export type Pose = { x: number; y: number; z: number; yaw: number; hidden: boolean; speed: number }

export type NetEvent =
  | { type: 'welcome'; token: string; coins: number; owned: string[]; equipped: Equipped; catalog: CatalogItem[] }
  | { type: 'rooms'; rooms: RoomInfo[] }
  | { type: 'joined'; code: string; token: string; resumed?: boolean }
  | { type: 'room'; room: RoomSnapshot }
  | { type: 'chat'; from: string; name: string; text: string; seq: number; at: number }
  | { type: 'pose'; from: string; seq: number; pose: Pose }
  | { type: 'signal'; from: string; kind: string; data: unknown }
  | { type: 'round_started'; round: number; seekerToken: string }
  | { type: 'round_ended'; round: number }
  | { type: 'caught'; by: string; victim: string; at: number }
  | { type: 'shop'; coins: number; owned: string[]; equipped: Equipped }
  | { type: 'error'; error: string }
  | { type: 'status'; status: NetStatus }

export type NetStatus = 'idle' | 'connecting' | 'connected' | 'disconnected'

/**
 * 배포된 멀티 서버 주소 결정.
 * 1) 페이지의 `public/multiplayer/bootstrap.json` ({ signalingUrl })
 * 2) 로컬 개발 기본값 ws://localhost:10000/ws
 * 3) 없으면 null — UI는 "서버 준비 중" 상태를 표시하고 싱글플레이는 계속 동작한다.
 */
export async function resolveServerUrl(): Promise<string | null> {
  const override = (import.meta.env.VITE_MULTIPLAYER_URL as string | undefined)?.trim()
  if (override) return override
  try {
    const base = import.meta.env.BASE_URL || './'
    const res = await fetch(new URL('multiplayer/bootstrap.json', base.startsWith('http') ? base : new URL(base, location.href)).toString(), { cache: 'no-store' })
    if (res.ok) {
      const cfg = (await res.json()) as { signalingUrl?: string }
      if (cfg.signalingUrl) return cfg.signalingUrl
    }
  } catch { /* 싱글플레이 폴백 */ }
  // bootstrap의 signalingUrl이 비어 있으면 같은 오리진의 /ws (Render 단일 서비스 배포 형태).
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}/ws`
}

export class NetConnection {
  status: NetStatus = 'idle'
  token: string | null = null
  private ws: WebSocket | null = null
  private listeners = new Set<(e: NetEvent) => void>()
  private poseSeq = 0
  private reconnectTimer: number | undefined
  private connectTimer: number | undefined
  private closedByUser = false
  private url: string | null = null
  private name = 'PLAYER'
  private welcomed = false
  private pending: unknown[] = []
  private failedAttempts = 0
  private unreachableNotified = false
  private connectPromise: Promise<void> | null = null

  on(fn: (e: NetEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  private emit(e: NetEvent) { for (const fn of this.listeners) { try { fn(e) } catch {} } }
  private setStatus(s: NetStatus) { this.status = s; this.emit({ type: 'status', status: s }) }

  /** tab-scoped 토큰: 새로고침해도 같은 좌석을 되돌려받고, 다른 탭과 좌석을 공유하지 않는다. */
  private storageToken(): string {
    try {
      const k = 'sumkori.multi.token'
      let t = sessionStorage.getItem(k)
      if (!t) { t = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`; sessionStorage.setItem(k, t) }
      return t
    } catch { return crypto.randomUUID?.() ?? `${Date.now()}` }
  }

  connect(name: string): Promise<void> {
    // resolveServerUrl()가 비동기라, 로비 표시(listRooms)와 방 생성 등이 동시에 connect()를 부르면
    // 소켓이 여러 개 생기고 먼저 만든 소켓의 close가 건강한 소켓을 끊어 방 생성이 유실됐다.
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = (async () => {
      this.name = name || this.name || 'PLAYER'
      this.closedByUser = false
      this.failedAttempts = 0
      this.unreachableNotified = false
      this.url = await resolveServerUrl()
      if (!this.url) { this.setStatus('disconnected'); return }
      this.open()
    })().finally(() => { this.connectPromise = null })
    return this.connectPromise
  }

  /** 실패 횟수를 초기화하고 즉시 다시 연결한다 (UI의 다시 연결 버튼용). */
  reconnect(name?: string): void {
    if (name) this.name = name
    this.closedByUser = false
    this.failedAttempts = 0
    this.unreachableNotified = false
    this.welcomed = false
    window.clearTimeout(this.reconnectTimer)
    if (this.connectPromise) return
    if (!this.url) { void this.connect(this.name); return }
    this.open()
  }

  private open() {
    if (!this.url) return
    this.setStatus('connecting')
    try { this.ws?.close() } catch {}
    const ws = new WebSocket(this.url)
    this.ws = ws
    this.welcomed = false
    window.clearTimeout(this.connectTimer)
    this.connectTimer = window.setTimeout(() => {
      if (this.ws === ws && !this.welcomed) { try { ws.close() } catch {} }
    }, 8000)
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.setStatus('connected')
      this.sendRaw({ t: 'hello', build: BUILD, token: this.storageToken(), name: this.name })
    }
    ws.onmessage = ev => {
      if (this.ws !== ws) return
      let msg: Record<string, unknown>
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      this.dispatch(msg)
    }
    ws.onclose = () => {
      // 오래된(대체된) 소켓의 종료는 현재 연결에 영향을 주면 안 된다.
      if (this.ws !== ws) return
      this.ws = null
      this.welcomed = false
      window.clearTimeout(this.connectTimer)
      if (this.closedByUser) { this.setStatus('idle'); return }
      this.setStatus('disconnected')
      this.failedAttempts += 1
      if (this.failedAttempts >= 3 && !this.unreachableNotified) {
        this.unreachableNotified = true
        this.emit({ type: 'error', error: 'server_unreachable' })
      }
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = window.setTimeout(() => { if (!this.closedByUser && this.status === 'disconnected') this.open() }, 2500)
    }
    ws.onerror = () => { if (this.ws === ws) { try { ws.close() } catch {} } }
  }

  private dispatch(m: Record<string, unknown>) {
    switch (m.t) {
      case 'welcome':
        this.token = String(m.token ?? '')
        this.welcomed = true
        this.failedAttempts = 0
        this.unreachableNotified = false
        window.clearTimeout(this.connectTimer)
        this.emit({ type: 'welcome', token: this.token, coins: Number(m.coins ?? 0), owned: (m.owned as string[]) ?? [], equipped: (m.equipped as Equipped) ?? { flashlight: '#ffe6b8', outfit: '#5a6a72', badge: '' }, catalog: (m.catalog as CatalogItem[]) ?? [] })
        this.flushPending()
        break
      case 'rooms': this.emit({ type: 'rooms', rooms: (m.rooms as RoomInfo[]) ?? [] }); break
      case 'joined': this.emit({ type: 'joined', code: String(m.code ?? ''), token: String(m.token ?? ''), resumed: !!m.resumed }); break
      case 'room': this.emit({ type: 'room', room: m.room as RoomSnapshot }); break
      case 'chat': this.emit({ type: 'chat', from: String(m.from ?? ''), name: String(m.name ?? ''), text: String(m.text ?? ''), seq: Number(m.seq ?? 0), at: Number(m.at ?? 0) }); break
      case 'pose': this.emit({ type: 'pose', from: String(m.from ?? ''), seq: Number(m.seq ?? 0), pose: m.pose as Pose }); break
      case 'signal': this.emit({ type: 'signal', from: String(m.from ?? ''), kind: String(m.kind ?? ''), data: m.data }); break
      case 'round_started': this.emit({ type: 'round_started', round: Number(m.round ?? 0), seekerToken: String(m.seekerToken ?? '') }); break
      case 'round_ended': this.emit({ type: 'round_ended', round: Number(m.round ?? 0) }); break
      case 'caught': this.emit({ type: 'caught', by: String(m.by ?? ''), victim: String(m.victim ?? ''), at: Number(m.at ?? 0) }); break
      case 'shop': this.emit({ type: 'shop', coins: Number(m.coins ?? 0), owned: (m.owned as string[]) ?? [], equipped: (m.equipped as Equipped) ?? { flashlight: '#ffe6b8', outfit: '#5a6a72', badge: '' } }); break
      case 'error': this.emit({ type: 'error', error: String(m.error ?? 'unknown') }); break
      case 'pong': break
      default: break
    }
  }

  private flushPending() {
    const q = this.pending.splice(0)
    for (const obj of q) this.sendRaw(obj)
  }

  /**
   * 연결(welcome) 전이면 요청을 버리지 않고 큐에 쌓았다가 연결 즉시 전송한다.
   * 방 생성 버튼을 빨리 눌러도 사라지지 않게 하기 위함이다.
   */
  private sendQueued(obj: unknown) {
    if (this.welcomed && this.ws?.readyState === WebSocket.OPEN) { this.sendRaw(obj); return }
    this.pending.push(obj)
    if (this.pending.length > 20) this.pending.splice(0, this.pending.length - 20)
    if (!this.url && !this.closedByUser) void this.connect(this.name)
    else if (!this.closedByUser && this.status !== 'connecting' && this.status !== 'connected') this.open()
  }

  private sendRaw(obj: unknown) { if (this.ws?.readyState === WebSocket.OPEN) { try { this.ws.send(JSON.stringify(obj)) } catch {} } }

  listRooms() { this.sendQueued({ t: 'list_rooms' }) }
  createRoom(name: string, isPrivate: boolean, password = '') { this.sendQueued({ t: 'create_room', name, private: isPrivate, password }) }
  joinRoom(code: string, password = '') { this.sendQueued({ t: 'join_room', code: code.toUpperCase(), password }) }
  leaveRoom() { this.pending = this.pending.filter(o => (o as { t?: unknown })?.t !== 'create_room' && (o as { t?: unknown })?.t !== 'join_room'); this.sendQueued({ t: 'leave_room' }) }
  setSeeker(memberToken: string) { this.sendQueued({ t: 'set_seeker', memberToken }) }
  startRound() { this.sendQueued({ t: 'start_round' }) }
  endRound() { this.sendQueued({ t: 'end_round' }) }
  chat(text: string) { this.sendQueued({ t: 'chat', text }) }
  /** 술래가 잡기를 주장 — 서버가 마지막 포즈 거리(2.6m 이내)로 검증한다. */
  catchVictim(victimToken: string) { this.sendQueued({ t: 'catch', victimToken }) }
  signal(to: string, kind: string, data: unknown) { this.sendQueued({ t: 'signal', to, kind, data }) }
  buy(itemId: string) { this.sendQueued({ t: 'shop_buy', itemId }) }
  equip(itemId: string) { this.sendQueued({ t: 'shop_equip', itemId }) }
  ping() { this.sendRaw({ t: 'ping', at: Date.now() }) }

  /** 내 플레이어 포즈를 즉시(서버 왕복 없이) 전송. 서버는 경계·속도·순번만 검증해 중계한다. */
  sendPose(pose: Pose) {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    this.poseSeq += 1
    this.sendRaw({ t: 'pose', seq: this.poseSeq, pose })
  }

  disconnect() {
    this.closedByUser = true
    window.clearTimeout(this.reconnectTimer)
    window.clearTimeout(this.connectTimer)
    this.pending = []
    this.welcomed = false
    try { this.ws?.close() } catch {}
    this.ws = null
    this.setStatus('idle')
  }
}
