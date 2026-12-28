import type { CatalogItem, Equipped, NetConnection, NetEvent, Pose, RoomInfo, RoomSnapshot } from '../net/connection'

/**
 * 멀티플레이 로비/방/채팅/상점 UI.
 * 싱글플레이 UI(타이틀·HUD·일시정지)와 겹치지 않도록 별도 오버레이 패널로 렌더링한다.
 * 술래 선택·라운드 시작 권한은 서버가 검증하므로, 여기서는 서버 스냅샷만 그대로 보여준다.
 */
export type MultiActions = {
  onPose(pose: Pose): void
  onStartRound(): void
  onEndRound(): void
}

export class MultiplayerUi {
  private root: HTMLElement
  private net: NetConnection
  private room: RoomSnapshot | null = null
  private rooms: RoomInfo[] = []
  private coins = 0
  private owned = new Set<string>()
  private equipped: Equipped = { flashlight: '#ffe6b8', outfit: '#5a6a72', badge: '' }
  private catalog: CatalogItem[] = []
  private myToken = ''
  private chatLog: { name: string; text: string; mine: boolean }[] = []
  private voicePeers = new Map<string, RTCPeerConnection>()
  private voiceStream: MediaStream | null = null
  private micOn = false
  private lastPoseAt = 0
  private unsubscribe: (() => void) | null = null

  constructor(root: HTMLElement, net: NetConnection, private readonly actions: MultiActions) {
    this.root = root
    this.net = net
    this.unsubscribe = net.on(e => this.onNet(e))
    this.render()
  }

  destroy() { this.unsubscribe?.(); this.stopVoice() }

  private el(sel: string) { return this.root.querySelector(sel) as HTMLElement | null }
  private val(sel: string) { return (this.root.querySelector(sel) as HTMLInputElement | null)?.value ?? '' }

  show() { this.root.classList.add('is-active'); this.net.listRooms(); this.render() }
  hide() { this.root.classList.remove('is-active') }
  get visible() { return this.root.classList.contains('is-active') }

  private onNet(e: NetEvent) {
    switch (e.type) {
      case 'welcome':
        this.myToken = e.token; this.coins = e.coins; this.owned = new Set(e.owned); this.equipped = e.equipped; this.catalog = e.catalog
        this.render(); break
      case 'rooms': this.rooms = e.rooms; this.renderRooms(); break
      case 'room': this.room = e.room; this.myToken = this.net.token ?? this.myToken; this.render(); break
      case 'joined': this.chatLog.push({ name: '시스템', text: `방 ${e.code}에 입장했습니다`, mine: false }); this.render(); break
      case 'chat':
        this.chatLog.push({ name: e.name, text: e.text, mine: e.from === this.myToken })
        if (this.chatLog.length > 80) this.chatLog.splice(0, this.chatLog.length - 80)
        this.renderChat(); break
      case 'round_started':
        this.chatLog.push({ name: '시스템', text: `라운드 ${e.round} 시작 — 술래가 움직입니다`, mine: false })
        this.actions.onStartRound(); this.render(); break
      case 'round_ended':
        this.chatLog.push({ name: '시스템', text: '라운드 종료', mine: false })
        this.actions.onEndRound(); this.render(); break
      case 'shop':
        this.coins = e.coins; this.owned = new Set(e.owned); this.equipped = e.equipped; this.renderShop(); this.renderHeader(); break
      case 'pose': break // 게임 본체가 RemoteTrack으로 처리
      case 'signal': void this.onSignal(e.from, e.kind, e.data); break
      case 'error': this.chatLog.push({ name: '시스템', text: `오류: ${this.errorText(e.error)}`, mine: false }); this.render(); break
      case 'status': this.renderHeader(); break
    }
  }

  private errorText(code: string): string {
    const map: Record<string, string> = {
      wrong_password: '비밀번호가 틀렸습니다', room_not_found: '방을 찾을 수 없습니다', room_full: '방이 가득 찼습니다',
      host_only: '방장만 할 수 있습니다', insufficient_coins: '코인이 부족합니다', not_owned: '보유하지 않은 아이템입니다',
      build_mismatch: '클라이언트 버전이 서버와 다릅니다. 새로고침해주세요', rate_limited: '너무 빠르게 전송했습니다',
      server_unreachable: '멀티 서버에 연결하지 못했습니다. 서버가 실행 중인지 확인하세요 (Render 배포 필요). 방 만들기는 서버가 켜지면 자동으로 전송됩니다.',
    }
    return map[code] ?? code
  }

  /** 게임 루프가 호출: 내 포즈를 33ms 간격으로 즉시 전송 (응답 대기 없음). */
  publishPose(pose: Pose) {
    const t = performance.now()
    if (t - this.lastPoseAt < 33) return
    this.lastPoseAt = t
    this.net.sendPose(pose)
  }

  // ─── WebRTC 음성 (signaling만 서버 중계, 미디어는 P2P) ────────────────────
  async toggleMic() {
    if (this.micOn) { this.stopVoice(); this.render(); return }
    try {
      this.voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      this.micOn = true
      const room = this.room
      if (room) for (const m of room.members) if (m.token !== this.myToken) void this.offerVoice(m.token)
      this.chatLog.push({ name: '시스템', text: '마이크가 켜졌습니다 (WebRTC 음성채팅)', mine: false })
    } catch {
      this.chatLog.push({ name: '시스템', text: '마이크 권한이 거부됐습니다. 브라우저 설정에서 허용해주세요', mine: false })
    }
    this.render()
  }
  private async peerFor(token: string): Promise<RTCPeerConnection> {
    let pc = this.voicePeers.get(token)
    if (pc) return pc
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] })
    this.voiceStream?.getTracks().forEach(tr => pc!.addTrack(tr, this.voiceStream!))
    pc.ontrack = ev => {
      const audio = document.createElement('audio')
      audio.srcObject = ev.streams[0]; audio.autoplay = true
      document.body.append(audio)
    }
    pc.onicecandidate = ev => { if (ev.candidate) this.net.signal(token, 'ice', ev.candidate.toJSON()) }
    this.voicePeers.set(token, pc)
    return pc
  }
  private async offerVoice(token: string) {
    const pc = await this.peerFor(token)
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    this.net.signal(token, 'offer', pc.localDescription?.toJSON())
  }
  private async onSignal(from: string, kind: string, data: unknown) {
    if (!this.micOn && kind !== 'offer') return
    try {
      const pc = await this.peerFor(from)
      if (kind === 'offer') {
        await pc.setRemoteDescription(data as RTCSessionDescriptionInit)
        const ans = await pc.createAnswer()
        await pc.setLocalDescription(ans)
        this.net.signal(from, 'answer', pc.localDescription?.toJSON())
      } else if (kind === 'answer') {
        await pc.setRemoteDescription(data as RTCSessionDescriptionInit)
      } else if (kind === 'ice') {
        await pc.addIceCandidate(data as RTCIceCandidateInit)
      }
    } catch { /* 음성 실패해도 텍스트 채팅은 계속 동작 */ }
  }
  private stopVoice() {
    this.micOn = false
    this.voiceStream?.getTracks().forEach(t => t.stop()); this.voiceStream = null
    for (const pc of this.voicePeers.values()) { try { pc.close() } catch {} }
    this.voicePeers.clear()
    document.querySelectorAll('audio[data-voice]').forEach(a => a.remove())
  }

  // ─── 렌더링 ────────────────────────────────────────────────────────────────
  private render() {
    if (!this.root.innerHTML) this.root.innerHTML = this.template()
    this.renderHeader(); this.renderRooms(); this.renderRoom(); this.renderChat(); this.renderShop()
  }
  private template(): string {
    return `
    <div class="mp-panel" role="dialog" aria-label="멀티플레이">
      <div class="mp-head">
        <h2>멀티플레이 로비</h2>
        <span class="mp-status" data-mp="status">연결 중…</span>
        <span class="mp-coins" data-mp="coins">🪙 0</span>
        <button class="btn btn-small" data-mp-action="close">닫기</button>
      </div>
      <div class="mp-notice" data-mp="notice" hidden>
        <span data-mp="notice-text"></span>
        <button class="btn btn-small" data-mp-action="reconnect">다시 연결</button>
      </div>
      <div class="mp-grid">
        <section class="mp-col">
          <h3>방 목록</h3>
          <ul class="mp-rooms" data-mp="rooms"></ul>
          <div class="mp-join">
            <input data-mp="join-code" maxlength="8" placeholder="팀코드 (예: A1B2C3)" autocomplete="off">
            <input data-mp="join-pw" type="password" maxlength="32" placeholder="비밀번호 (선택)">
            <button class="btn btn-small" data-mp-action="join-code">팀코드로 참가</button>
          </div>
          <h3>방 만들기</h3>
          <div class="mp-create">
            <input data-mp="create-name" maxlength="32" placeholder="방 이름">
            <input data-mp="create-pw" type="password" maxlength="32" placeholder="비밀번호 (선택, 비우면 없음)">
            <label><input type="checkbox" data-mp="create-private"> 비밀 방 (목록에서 숨김)</label>
            <button class="btn btn-primary btn-small" data-mp-action="create">방 생성</button>
          </div>
        </section>
        <section class="mp-col">
          <h3 data-mp="room-title">내 방</h3>
          <div data-mp="room-body"></div>
          <h3>채팅</h3>
          <div class="mp-chat" data-mp="chat"></div>
          <div class="mp-chat-row">
            <input data-mp="chat-input" maxlength="300" placeholder="메시지 입력 후 Enter">
            <button class="btn btn-small" data-mp-action="chat-send">전송</button>
            <button class="btn btn-small" data-mp-action="mic">${''}</button>
          </div>
        </section>
        <section class="mp-col">
          <h3>상점 <span class="mp-dim">(게임 내 재화)</span></h3>
          <div data-mp="shop"></div>
          <button class="btn btn-small" data-mp-action="start">게임 시작 (방장)</button>
          <button class="btn btn-small" data-mp-action="end">라운드 종료 (방장)</button>
          <button class="btn btn-small" data-mp-action="leave">방 나가기</button>
        </section>
      </div>
    </div>`
  }
  private renderHeader() {
    const s = this.el('[data-mp="status"]'); if (!s) return
    const map: Record<string, string> = { idle: '서버 미연결', connecting: '연결 중…', connected: '● 연결됨', disconnected: '재연결 중…' }
    s.textContent = map[this.net.status] ?? this.net.status
    const c = this.el('[data-mp="coins"]'); if (c) c.textContent = `🪙 ${this.coins.toLocaleString()}`
    const mic = this.el('[data-mp-action="mic"]'); if (mic) mic.textContent = this.micOn ? '마이크 끄기' : '마이크 켜기'
    const notice = this.el('[data-mp="notice"]')
    const noticeText = this.el('[data-mp="notice-text"]')
    if (notice && noticeText) {
      if (this.net.status === 'disconnected') {
        notice.hidden = false
        noticeText.textContent = '멀티 서버에 연결하지 못했습니다. 방 만들기를 누른 상태면 서버가 켜지는 대로 자동으로 만들어집니다. 서버 배포(Render)가 필요합니다.'
      } else if (this.net.status === 'connecting') {
        notice.hidden = false
        noticeText.textContent = '서버에 연결하는 중입니다…'
      } else {
        notice.hidden = true
        noticeText.textContent = ''
      }
    }
  }
  private renderRooms() {
    const ul = this.el('[data-mp="rooms"]'); if (!ul) return
    if (!this.rooms.length) { ul.innerHTML = '<li class="mp-dim">열린 방이 없습니다. 직접 만들어보세요.</li>'; return }
    ul.innerHTML = ''
    for (const r of this.rooms) {
      const li = document.createElement('li')
      li.innerHTML = `<b></b> <span class="mp-dim"></span> <span class="mp-code"></span>`
      li.querySelector('b')!.textContent = r.name
      li.querySelector('.mp-dim')!.textContent = `${r.members}/${r.capacity}명${r.locked ? ' · 🔒' : ''} · ${r.phase === 'playing' ? '진행 중' : '대기'}`
      li.querySelector('.mp-code')!.textContent = r.code
      const btn = document.createElement('button')
      btn.className = 'btn btn-small'; btn.textContent = '참가'
      btn.onclick = () => this.net.joinRoom(r.code, this.val('[data-mp="join-pw"]'))
      li.append(btn)
      ul.append(li)
    }
  }
  private renderRoom() {
    const body = this.el('[data-mp="room-body"]'); if (!body) return
    const title = this.el('[data-mp="room-title"]')
    if (!this.room) { if (body) body.innerHTML = '<p class="mp-dim">아직 방에 없습니다. 방을 만들거나 팀코드로 참가하세요.</p>'; if (title) title.textContent = '내 방'; return }
    const r = this.room
    if (title) title.textContent = `방 ${r.code} · ${r.name}`
    const isHost = r.hostToken === this.myToken
    body.innerHTML = `
      <p class="mp-dim">팀코드 <b class="mp-code">${r.code}</b> ${r.private ? '· 비밀 방' : ''} ${r.locked ? '· 비밀번호 있음' : ''} · 라운드 ${r.round} · ${r.phase === 'playing' ? '진행 중' : '대기 중'}</p>
      <ul class="mp-members"></ul>
      ${isHost ? '<p class="mp-dim">방장은 아래에서 술래를 선택할 수 있습니다.</p>' : ''}`
    const ul = body.querySelector('.mp-members')!
    for (const m of r.members) {
      const li = document.createElement('li')
      const tag = [m.isHost ? '방장' : '', m.isSeeker ? '술래' : '', m.connected ? '' : '연결 끊김'].filter(Boolean).join(' · ')
      li.innerHTML = `<span class="mp-dot" style="background:${this.cssColor(m.equipped.outfit)}"></span><b></b><span class="mp-dim"></span>`
      li.querySelector('b')!.textContent = m.name + (m.equipped.badge ? ` ${m.equipped.badge}` : '')
      li.querySelector('.mp-dim')!.textContent = tag
      if (isHost && m.token !== this.myToken) {
        const btn = document.createElement('button')
        btn.className = 'btn btn-small'; btn.textContent = m.isSeeker ? '술래 지정됨' : '술래로 선택'
        btn.disabled = m.isSeeker
        btn.onclick = () => this.net.setSeeker(m.token)
        li.append(btn)
      }
      ul.append(li)
    }
  }
  private renderChat() {
    const box = this.el('[data-mp="chat"]'); if (!box) return
    box.innerHTML = ''
    for (const c of this.chatLog) {
      const p = document.createElement('p')
      p.className = c.mine ? 'mp-chat-mine' : ''
      const b = document.createElement('b'); b.textContent = c.name
      p.append(b, document.createTextNode(`: ${c.text}`))
      box.append(p)
    }
    box.scrollTop = box.scrollHeight
  }
  private renderShop() {
    const box = this.el('[data-mp="shop"]'); if (!box) return
    if (!this.catalog.length) { box.innerHTML = '<p class="mp-dim">상점 카탈로그를 불러오는 중… (서버 연결 후 표시)</p>'; return }
    box.innerHTML = ''
    for (const item of this.catalog) {
      const owned = this.owned.has(item.id)
      const isEquipped = this.equipped[item.kind] === item.value
      const row = document.createElement('div')
      row.className = 'mp-shop-row'
      const swatch = item.kind === 'badge' ? `<span class="mp-badge">${item.value}</span>` : `<span class="mp-swatch" style="background:${this.cssColor(item.value)}"></span>`
      row.innerHTML = `${swatch}<span class="mp-shop-name"></span><span class="mp-dim">${item.price} 🪙</span>`
      row.querySelector('.mp-shop-name')!.textContent = item.name
      const btn = document.createElement('button')
      btn.className = 'btn btn-small'
      btn.textContent = isEquipped ? '장착 중' : owned ? '장착' : '구매'
      btn.disabled = isEquipped
      btn.onclick = () => { if (owned) this.net.equip(item.id); else this.net.buy(item.id) }
      row.append(btn)
      box.append(row)
    }
  }
  private cssColor(v: string) { return /^#[0-9a-f]{6}$/i.test(v) ? v : '#888' }

  /** 이벤트 위임 (UI가 아니라 이 패널 루트에 한 번만 연결). */
  bindEvents() {
    this.root.addEventListener('click', e => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-mp-action]')
      if (!t) return
      const a = t.dataset.mpAction
      if (a === 'close') this.hide()
      else if (a === 'reconnect') {
        this.net.reconnect()
        this.chatLog.push({ name: '시스템', text: '서버에 다시 연결하는 중입니다…', mine: false })
        this.render()
      }
      else if (a === 'create') {
        this.net.createRoom(this.val('[data-mp="create-name"]') || '비밀 복도', (this.root.querySelector('[data-mp="create-private"]') as HTMLInputElement)?.checked ?? false, this.val('[data-mp="create-pw"]'))
        this.chatLog.push({ name: '시스템', text: this.net.status === 'connected' ? '방을 만들고 있습니다…' : '서버 연결 대기 중입니다. 연결되면 자동으로 방을 만듭니다…', mine: false })
        this.render()
      }
      else if (a === 'join-code') this.net.joinRoom(this.val('[data-mp="join-code"]'), this.val('[data-mp="join-pw"]'))
      else if (a === 'chat-send') this.sendChat()
      else if (a === 'mic') void this.toggleMic()
      else if (a === 'start') this.net.startRound()
      else if (a === 'end') this.net.endRound()
      else if (a === 'leave') { this.net.leaveRoom(); this.room = null; this.render() }
    })
    this.root.addEventListener('keydown', e => {
      if ((e.target as HTMLElement).matches('[data-mp="chat-input"]') && e.key === 'Enter') this.sendChat()
    })
  }
  private sendChat() {
    const input = this.root.querySelector<HTMLInputElement>('[data-mp="chat-input"]')
    const text = input?.value.trim() ?? ''
    if (!text) return
    this.net.chat(text)
    if (input) input.value = ''
  }
}
