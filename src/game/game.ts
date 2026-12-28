import * as THREE from 'three'
import type { Audio } from '../engine/audio'
import type { Input } from '../engine/input'
import { Physics } from '../engine/physics'
import type { Renderer } from '../engine/renderer'
import type { Quality } from '../engine/save'
import { FollowCamera } from './camera'
import { tuning } from './tuning'
import { Enemy, PathGrid } from './enemy'
import { Player, type PlayerEvent } from './player'
import { RemotePlayers } from './remotePlayers'
import { collect, createRun, markCaught, markWon, tick, type RunState } from './rules'
import { World, type HideSpot, type Interactable } from './world'

export type Mode = 'attract' | 'playing' | 'paused' | 'ended' | 'story' | 'multiplayer'
export type Hint = 'move' | 'look' | 'flashlight' | 'hide' | 'run' | 'holdbreath'
export type Compass = { angle: number; distance: number; rise: number }

export type HorrorHud = {
  battery: number
  stamina: number
  heartbeat: number
  hidden: boolean
  objectiveKey: string
  objectiveVars: Record<string, string | number>
  interactLabel: string | null
  threat: number
  diaryCount: number
  hasKeycard: boolean
  hasPower: boolean
  hasOrKey: boolean
  /** 멀티플레이 술래 여부 (true면 잡기 가능, HUD에 표시) */
  isSeeker?: boolean
}

export type GameHooks = {
  popup(text: string, screen: { x: number; y: number }, kind: 'score' | 'hurt'): void
  hurt(): void
  hint(hint: Hint | null): void
  tutorialDone(): void
  end(run: RunState): void
  story(titleKey: string, bodyKey: string, onClose: () => void): void
  subtitle(key: string): void
  banner(key: string): void
  hud(state: HorrorHud): void
  setLang(lang: 'ko' | 'en'): void
  getLang(): 'ko' | 'en'
  /** 멀티: 내 포즈를 서버로 (33ms 간격, 응답 대기 없음) */
  netPose?(pose: { x: number; y: number; z: number; yaw: number; hidden: boolean; speed: number }): void
  /** 멀티: 술래가 잡기를 주장 — 서버가 거리로 검증 */
  netCatch?(victimToken: string): void
  /** 멀티: 서버가 인정한 잡힘/잡기 통보 */
  netCaught?(by: string, victim: string): void
  /** 멀티: 서버 스냅샷에서 내 술래 여부 */
  netSeekerToken?(): string | null
  /** 멀티: 내 토큰 (술래 판정용) */
  netMyToken?(): string | null
  /** 멀티: 원격 플레이어 포즈 적용 (게임이 RemotePlayers로 그림) */
  netRemotePose?(token: string, seq: number, pose: { x: number; y: number; z: number; yaw: number; hidden: boolean; speed: number }, outfit: string): void
  /** 멀티: 방 멤버 동기화 (원격 제거·복장) */
  netMembers?(members: { token: string; name: string; equipped: { outfit: string } }[]): void
  /** 멀티: 손전등 색상 적용 */
  netFlashlight?(color: string): void
}

type Phase = 'intro' | 'keycard' | 'power' | 'diary' | 'orkey' | 'escape'

/** Ending beats after the elevator (mode stays 'playing' so the loop keeps stepping). */
type EndingStage = 'none' | 'finalChase' | 'melt' | 'mirror'

const BATTERY_SPOTS: [number, number][] = [
  [-16, -12.5], [-3, -12.5], [3, -12.5], [16, -12], [-6, 4], [6, 4], [-13, 12], [0, 12.5], [15, 10], [-11, -7], [8, -11], [-7, 7],
]

export class Game {
  mode: Mode = 'attract'
  run: RunState
  reducedMotion = false
  difficultyHard = false
  private readonly physics: Physics
  private readonly world: World
  private readonly player: Player
  private readonly cam: FollowCamera
  private readonly enemy: Enemy
  private readonly grid: PathGrid
  private simTime = 0
  private time = 0
  private battery = 100
  private stamina = 100
  private heartbeat = 62
  private flashlightOn = true
  private flashlight!: THREE.SpotLight
  private flashTarget = new THREE.Object3D()
  private ambientBoost!: THREE.PointLight
  private phase: Phase = 'intro'
  private diaryCount = 0
  private hasKeycard = false
  private hasPower = false
  private hasOrKey = false
  private hidden: HideSpot | null = null
  private hiddenId: string | null = null
  private breathHold = 0
  private sprintExhausted = false
  private stepTimer = 0
  private heartTimer = 0
  private whisperTimer = 20
  private idleTimer = 0
  private fluoroTimer = 4
  private dripTimer = 9
  private silenceTimer = 26
  private shadowTimer = 18
  private scareTimer = 14
  private sparkTimer = 7
  private safeWarned = false
  private chaseActive = false
  private tutorial: Hint | null = null
  private tutorialLook = 0
  private tutorialStart = new THREE.Vector3()
  private picked = new Set<string>()
  private pickupMeshes = new Map<string, THREE.Object3D>()
  private batteries: { pos: THREE.Vector3; mesh: THREE.Object3D; taken: boolean }[] = []
  private threatLevel = 0
  // ── ending state ──────────────────────────────────────────────────────────
  private ending: EndingStage = 'none'
  private meltTimer = 0
  private mirrorTimer = 0
  private fenceClimbDone = false
  private endingDone = false
  // ── multiplayer (싱글플레이와 분리된 경로: 원격 플레이어 + 술래 판정) ──────
  readonly remotes: RemotePlayers
  private mpPoseTimer = 0
  private mpCatchCooldown = 0
  private mpCaught = false
  flashlightColor = '#ffe6b8'

  constructor(
    private readonly renderer: Renderer,
    private readonly input: Input,
    private readonly audio: Audio,
    private readonly hooks: GameHooks,
  ) {
    this.physics = new Physics(-22)
    this.world = new World(this.physics)
    this.player = new Player(this.physics, this.world.spawn.clone())
    this.cam = new FollowCamera(this.physics)
    this.grid = new PathGrid(this.world)
    this.enemy = new Enemy(this.world, this.grid)
    this.enemy.difficultyHard = false
    this.run = createRun(3)
    this.remotes = new RemotePlayers(this.world.scene)
    this.setupLightsAndPickups()
    this.world.scene.add(this.player.root, this.enemy.group, this.flashTarget)
    this.cam.reset(this.world.spawn.clone(), 0)
    this.cam.yaw = 0
  }

  private setupLightsAndPickups(): void {
    // Flashlight spotlight attached ahead of camera
    this.flashlight = new THREE.SpotLight(0xffe6b8, 60, 26, 0.42, 0.55, 1.4)
    this.flashlight.castShadow = true
    this.flashlight.shadow.mapSize.set(1024, 1024)
    this.flashlight.shadow.bias = -0.0004
    this.world.scene.add(this.flashlight, this.flashlight.target)
    this.ambientBoost = new THREE.PointLight(0x8899aa, 0.35, 7, 1.8)
    this.world.scene.add(this.ambientBoost)

    const mkPickup = (pos: THREE.Vector3, color: string, emissive: string, kind: string): THREE.Object3D => {
      const g = new THREE.Group()
      let mesh: THREE.Mesh
      if (kind === 'keycard') {
        mesh = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.22, 0.03), new THREE.MeshStandardMaterial({ color: 0xd8d4c4, roughness: 0.4, emissive: 0x333322 }))
      } else if (kind === 'orkey') {
        mesh = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.03, 8, 16), new THREE.MeshStandardMaterial({ color: 0xc9a86a, metalness: 0.8, roughness: 0.3, emissive: 0x332200 }))
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.3), new THREE.MeshStandardMaterial({ color: 0xc9a86a, metalness: 0.8, roughness: 0.3 }))
        shaft.position.y = -0.18
        g.add(shaft)
      } else if (kind === 'battery') {
        mesh = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.22, 12), new THREE.MeshStandardMaterial({ color: 0x3a7d44, roughness: 0.4, emissive: 0x113311 }))
        const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.05), new THREE.MeshStandardMaterial({ color: 0xc0c0c0, metalness: 0.8 }))
        tip.position.y = 0.13
        g.add(tip)
      } else {
        mesh = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.05, 0.26), new THREE.MeshStandardMaterial({ color: 0xb8b0a0, roughness: 0.9, emissive: 0x222211 }))
      }
      void color; void emissive
      g.add(mesh)
      g.position.copy(pos)
      this.world.scene.add(g)
      return g
    }
    for (const it of this.world.interactables) {
      if (it.kind === 'power' || it.kind === 'elevator') {
        const panel = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.7, 0.15), new THREE.MeshStandardMaterial({ color: it.kind === 'power' ? 0x5a3a2a : 0x4a5a5c, roughness: 0.5, metalness: 0.4, emissive: it.kind === 'power' ? 0x220a00 : 0x001111 }))
        panel.position.copy(it.pos).setY(1.4)
        panel.rotation.y = it.kind === 'power' ? -Math.PI / 2 : -Math.PI / 2
        this.world.scene.add(panel)
        this.pickupMeshes.set(it.id, panel)
      } else {
        const m = mkPickup(it.pos.clone().setY(1.0), '#ffffff', '#ffffff', it.kind)
        this.pickupMeshes.set(it.id, m)
      }
    }
    for (const [x, z] of BATTERY_SPOTS) {
      const pos = new THREE.Vector3(x, 1.0, z)
      const mesh = mkPickup(pos, '#3a7d44', '#113311', 'battery')
      this.batteries.push({ pos, mesh, taken: false })
    }
  }

  get camera(): THREE.PerspectiveCamera { return this.cam.camera }

  setDifficulty(hard: boolean): void {
    this.difficultyHard = hard
    this.enemy.difficultyHard = hard
  }

  // ─── multiplayer ───────────────────────────────────────────────────────────
  /** 멀티 라운드 시작: 같은 병원, 스폰 위치에서 시작. 술래는 서버가 지정한다. */
  startMultiplayer(spawnIndex = 0): void {
    this.remotes.clear()
    this.mpCaught = false
    this.mpPoseTimer = 0
    this.mpCatchCooldown = 0
    this.battery = 100; this.stamina = 100; this.heartbeat = 62
    this.flashlightOn = true
    // 멤버 순서대로 스폰을 어긋나게 배치해 서로 겹치지 않게 한다.
    const base = this.world.spawn
    // 반경 2.2m 원 위에 배치하고 중심을 보게 해 서로를 볼 수 있게 한다.
    const ang = (spawnIndex / 8) * Math.PI * 2
    const spawnPos = new THREE.Vector3(base.x + Math.sin(ang) * 2.2, base.y, base.z + Math.cos(ang) * 2.2)
    this.player.teleport(spawnPos)
    this.player.velocity.set(0, 0, 0)
    const faceYaw = Math.atan2(-(base.x - spawnPos.x), -(base.z - spawnPos.z))
    this.player.facing = faceYaw
    this.cam.reset(spawnPos.clone(), faceYaw)
    this.cam.yaw = faceYaw; this.cam.pitch = 0
    this.enemy.state = 'dormant'
    this.enemy.group.visible = false
    this.hidden = null; this.hiddenId = null
    this.world.setYardVisible(false)
    this.ending = 'none'
    this.mode = 'multiplayer'
    this.audio.setScore(0.25, false)
  }

  /** 서버가 인정한 잡힘 — 로컬에서는 연출만, 승패는 서버 이벤트로만 확정된다. */
  onNetCaught(by: string, victim: string, myToken: string): void {
    if (victim === myToken) {
      this.mpCaught = true
      this.audio.play('caught'); this.audio.play('scream')
      this.cam.addShake(1)
      this.hooks.hurt()
      this.hooks.banner('banner.caught')
      this.hooks.subtitle('subtitle.enemyNear')
    } else if (by === myToken) {
      this.audio.play('stinger')
      this.hooks.subtitle('subtitle.giggle')
    }
  }

  /** 술래가 가장 가까운 원격 플레이어를 잡으려 시도 (서버가 거리로 검증). */
  private tryMultiplayerCatch(myToken: string | null, seekerToken: string | null): void {
    if (!myToken || myToken !== seekerToken || this.mpCaught) return
    this.mpCatchCooldown -= 1 / 60
    if (this.mpCatchCooldown > 0) return
    // 원격 포즈는 RemotePlayers가 보유 — 여기서는 거리 2.6m 이내 가장 가까운 상대를 찾는다
    const p = this.player.position
    let bestToken: string | null = null; let bestD = 2.6
    this.remotes.forEachPos((token, pos) => {
      const d = Math.hypot(pos.x - p.x, pos.z - p.z)
      if (d < bestD) { bestD = d; bestToken = token }
    })
    if (bestToken) {
      this.mpCatchCooldown = 1.2
      this.hooks.netCatch?.(bestToken)
    }
  }

  private stepMultiplayer(dt: number): void {
    // 로컬 플레이어는 서버 왕복 없이 즉시 움직인다 (client-owned).
    const crouchHeld = this.input.held('crouch')
    const sprintHeld = this.input.held('sprint')
    const moveLen = Math.hypot(this.input.move.x, this.input.move.y)
    const sprinting = sprintHeld && !crouchHeld && !this.sprintExhausted && moveLen > 0.1 && !this.hidden
    if (sprinting) { this.stamina = Math.max(0, this.stamina - dt * 22); if (this.stamina <= 0) this.sprintExhausted = true }
    else { this.stamina = Math.min(100, this.stamina + dt * 14); if (this.stamina > 25) this.sprintExhausted = false }
    const effectiveSprint = sprinting && this.stamina > 0
    if (!this.hidden && !this.mpCaught) {
      this.player.step(dt, { moveX: this.input.move.x, moveY: this.input.move.y, sprint: effectiveSprint, crouch: crouchHeld, jumpPressed: false, jumpHeld: false, dashPressed: false }, this.cam.yaw, [])
    }
    this.physics.step(dt)
    if (this.flashlightOn && this.battery > 0) {
      this.battery = Math.max(0, this.battery - dt * 0.85)
      if (this.battery <= 0) this.flashlightOn = false
    }
    // 포즈 전송 33ms 간격 (응답 대기 없음)
    this.mpPoseTimer -= dt
    if (this.mpPoseTimer <= 0) {
      this.mpPoseTimer = 0.033
      const p = this.player.position
      this.hooks.netPose?.({ x: p.x, y: p.y, z: p.z, yaw: this.cam.yaw, hidden: !!this.hidden, speed: this.player.speed })
    }
    this.remotes.step(dt)
    // 술래 잡기 시도 (상호작용 키 재활용: E를 누르면 서버에 catch 주장)
    if (this.input.consume('interact')) {
      const seeker = this.hooks.netSeekerToken?.() ?? null
      const mine = this.hooks.netMyToken?.() ?? null
      this.tryMultiplayerCatch(mine, seeker)
    }
    this.pushHudMultiplayer()
  }

  private pushHudMultiplayer(): void {
    const seeker = this.hooks.netSeekerToken?.() ?? null
    const mine = this.hooks.netMyToken?.() ?? null
    this.hooks.hud({
      battery: this.battery, stamina: this.stamina, heartbeat: this.heartbeat,
      hidden: !!this.hidden,
      objectiveKey: seeker && seeker === mine ? 'objective.seeker' : 'objective.runner',
      objectiveVars: {},
      interactLabel: seeker && seeker === mine ? 'interact.catch' : null,
      threat: 0, diaryCount: 0, hasKeycard: false, hasPower: false, hasOrKey: false,
      isSeeker: !!seeker && seeker === mine,
    })
  }

  start(tutorial: boolean): void {
    tuning.activate('run')
    this.battery = this.difficultyHard ? 70 : 100
    this.stamina = 100
    this.heartbeat = 62
    this.flashlightOn = true
    this.phase = 'intro'
    this.diaryCount = 0
    this.hasKeycard = false; this.hasPower = false; this.hasOrKey = false
    this.hidden = null; this.hiddenId = null
    this.breathHold = 0; this.sprintExhausted = false
    this.chaseActive = false; this.threatLevel = 0
    this.fluoroTimer = 4; this.dripTimer = 9
    this.silenceTimer = 26; this.shadowTimer = 18; this.scareTimer = 14; this.sparkTimer = 7; this.safeWarned = false
    this.ending = 'none'; this.meltTimer = 0; this.mirrorTimer = 0; this.fenceClimbDone = false; this.endingDone = false
    this.audio.setFinalChase(false)
    this.world.setYardVisible(false)
    this.world.safeRoomLevel = 1
    this.world.hideShadowNow()
    this.world.resetKnobs()
    this.enemy.atDoorNow = false
    this.enemy.finalChase = false
    this.enemy.group.scale.set(1, 1, 1)
    this.enemy.group.position.y = 0
    // the ending lifted the fog for the dawn yard — restore the hospital gloom
    this.world.scene.fog = new THREE.FogExp2(0x050506, 0.05)
    this.world.scene.background = new THREE.Color(0x030304)
    this.picked.clear()
    for (const b of this.batteries) { b.taken = false; b.mesh.visible = true }
    for (const [, m] of this.pickupMeshes) m.visible = true
    this.enemy.state = 'dormant'
    this.enemy.group.visible = false
    this.enemy.hideMemory.clear()
    this.player.teleport(this.world.spawn.clone())
    this.player.facing = 0
    this.cam.reset(this.world.spawn, 0)
    this.cam.yaw = 0; this.cam.pitch = 0
    this.run = { ...createRun(3), unranked: tuning.unranked }
    if (this.difficultyHard) this.run.timeLeft = Math.max(300, this.run.timeLeft - 180)
    this.mode = 'playing'
    this.input.endFrame(); this.input.takeLook()
    this.tutorial = tutorial ? 'move' : null
    this.tutorialLook = 0
    this.tutorialStart.copy(this.world.spawn)
    this.hooks.hint(this.tutorial)
    this.audio.setScore(0.3, false)
    // intro story pauses gameplay briefly
    this.mode = 'story'
    this.hooks.story('story.intro.title', 'story.intro.body', () => {
      this.mode = 'playing'
      this.input.lockPointer()
    })
  }

  pause(): void { if (this.mode === 'playing') this.mode = 'paused' }
  resume(): void {
    if (this.mode !== 'paused') return
    this.mode = 'playing'
    this.input.endFrame(); this.input.takeLook()
  }
  toTitle(): void { this.mode = 'attract'; this.hooks.hint(null); this.audio.setDrone(0.15) }

  setQuality(quality: Quality): void {
    this.renderer.applyQuality(quality)
    const size = this.renderer.shadowMapSize
    this.flashlight.shadow.mapSize.set(size, size)
    if (this.flashlight.shadow.map) { this.flashlight.shadow.map.dispose(); this.flashlight.shadow.map = null }
    this.world.scene.traverse(obj => {
      const material = (obj as THREE.Mesh).material
      for (const m of Array.isArray(material) ? material : material ? [material] : []) m.needsUpdate = true
    })
  }

  private currentObjective(): { key: string; vars: Record<string, string | number> } {
    switch (this.phase) {
      case 'intro': return { key: 'objective.intro', vars: {} }
      case 'keycard': return { key: 'objective.keycard', vars: {} }
      case 'power': return { key: 'objective.power', vars: {} }
      case 'diary': return { key: 'objective.diary1', vars: { n: this.diaryCount } }
      case 'orkey': return { key: 'objective.key', vars: {} }
      case 'escape': return { key: 'objective.escape', vars: {} }
    }
  }

  /** Objective text for the ending beats (shown through the same HUD slot). */
  private endingObjective(): { key: string; vars: Record<string, string | number> } | null {
    if (this.ending === 'finalChase') return { key: 'objective.fence', vars: {} }
    if (this.ending === 'melt') return { key: 'objective.melt', vars: {} }
    if (this.ending === 'mirror') return { key: 'objective.mirror', vars: {} }
    return null
  }

  private nearestInteract(): Interactable | null {
    const pos = this.player.position
    let best: Interactable | null = null; let bestD = Infinity
    for (const it of this.world.interactables) {
      if (this.picked.has(it.id)) continue
      const d = Math.hypot(pos.x - it.pos.x, pos.z - it.pos.z)
      if (d < it.radius && d < bestD) { best = it; bestD = d }
    }
    return best
  }

  private nearestHide(): HideSpot | null {
    const pos = this.player.position
    let best: HideSpot | null = null; let bestD = Infinity
    for (const h of this.world.hideSpots) {
      const d = Math.hypot(pos.x - h.pos.x, pos.z - h.pos.z)
      if (d < 1.9 && d < bestD) { best = h; bestD = d }
    }
    return best
  }

  private nearestBattery(): { pos: THREE.Vector3; mesh: THREE.Object3D; taken: boolean } | null {
    const pos = this.player.position
    for (const b of this.batteries) {
      if (!b.taken && Math.hypot(pos.x - b.pos.x, pos.z - b.pos.z) < 1.6) return b
    }
    return null
  }

  /** Near the climbable fence gap during the final chase? */
  private nearFence(): boolean {
    if (this.ending !== 'finalChase' || this.fenceClimbDone) return false
    const p = this.player.position
    return p.x > this.world.fenceGap.minX - 0.6 && p.x < this.world.fenceGap.maxX + 0.6 && Math.abs(p.z - this.world.fenceZ) < 2.2
  }

  private showStory(titleKey: string, bodyKey: string, after?: () => void): void {
    this.mode = 'story'
    this.input.unlockPointer()
    this.hooks.story(titleKey, bodyKey, () => {
      this.mode = 'playing'
      this.input.lockPointer()
      after?.()
    })
  }

  private collectDiary(kind: string): void {
    const res = collect(this.run)
    this.run = { ...res.state, phase: 'playing' }
    this.diaryCount++
    this.audio.play('paper')
    this.world.safeRoomLevel = Math.max(0, 1 - this.diaryCount * 0.34)
    if (this.diaryCount === 2 && !this.safeWarned) {
      this.safeWarned = true
      this.hooks.subtitle('subtitle.safeLight')
      this.audio.play('fluoroBuzz')
    }
    // reading a diary rattles the flashlight
    this.sparkTimer = Math.min(this.sparkTimer, 0.8)
    const titleKey = kind === 'diary1' ? 'story.diary1.title' : kind === 'diary2' ? 'story.diary2.title' : 'story.diary3.title'
    const bodyKey = kind === 'diary1' ? 'story.diary1.body' : kind === 'diary2' ? 'story.diary2.body' : 'story.diary3.body'
    this.showStory(titleKey, bodyKey, () => {
      if (this.diaryCount >= 3 && this.phase === 'diary') this.phase = 'orkey'
    })
  }

  private doInteract(): void {
    if (this.hidden) {
      const spot = this.hidden
      this.hidden = null; this.hiddenId = null
      // Step out in front of the hiding place so the player is not stuck inside its collider.
      const fwdX = -Math.sin(spot.yaw), fwdZ = -Math.cos(spot.yaw)
      this.player.teleport(new THREE.Vector3(spot.pos.x - fwdX * 1.1, 1.05, spot.pos.z - fwdZ * 1.1))
      this.audio.play('door')
      return
    }
    // batteries first (silent-ish)
    const bat = this.nearestBattery()
    if (bat) {
      bat.taken = true; bat.mesh.visible = false
      this.battery = Math.min(100, this.battery + 55)
      this.audio.play('battery')
      return
    }
    // fence climb during the final chase — she cannot follow past the line
    if (this.nearFence()) {
      this.fenceClimbDone = true
      this.audio.play('fenceClimb')
      this.world.openFenceGap()
      const p = this.player.position
      this.player.teleport(new THREE.Vector3(p.x, 1.1, this.world.fenceZ + 1.6))
      this.player.velocity.set(0, 0, 0)
      this.cam.addShake(0.35)
      this.beginMelt()
      return
    }
    const hide = this.nearestHide()
    const it = this.nearestInteract()
    // prefer hide spots when very close and no story item nearer
    if (hide && (!it || Math.hypot(this.player.position.x - hide.pos.x, this.player.position.z - hide.pos.z) < 1.2)) {
      this.hidden = hide; this.hiddenId = hide.id
      this.player.teleport(new THREE.Vector3(hide.pos.x, 1.05, hide.pos.z))
      this.cam.yaw = hide.yaw
      this.enemy.notePlayerHid(hide.id, hide.pos)
      this.audio.play('door')
      this.hooks.subtitle('subtitle.door')
      if (this.enemy.state !== 'dormant' && this.enemy.state !== 'caught') {
        this.enemy.comeToDoor(hide.id, hide.pos)
      }
      if (this.enemy.hideMemory.get(hide.id)! >= 2) {
        this.hooks.banner('banner.learned')
      }
      return
    }
    if (!it) return
    if (this.picked.has(it.id)) return
    this.picked.add(it.id)
    const mesh = this.pickupMeshes.get(it.id)
    if (mesh && it.kind !== 'power' && it.kind !== 'elevator') mesh.visible = false

    switch (it.kind) {
      case 'keycard':
        this.hasKeycard = true; this.phase = 'power'
        this.audio.play('key')
        this.showStory('story.keycard.title', 'story.keycard.body')
        break
      case 'power':
        if (!this.hasKeycard) { this.audio.play('locked'); this.picked.delete(it.id); return }
        this.hasPower = true; this.phase = 'diary'
        this.audio.play('power')
        this.enemy.wake()
        this.hooks.banner('banner.power')
        this.showStory('story.power.title', 'story.power.body', () => {
          this.audio.play('stinger')
          this.cam.addShake(0.5)
        })
        break
      case 'diary1': case 'diary2': case 'diary3':
        this.collectDiary(it.kind)
        break
      case 'orkey':
        this.hasOrKey = true; this.phase = 'escape'
        this.audio.play('key')
        this.showStory('story.key.title', 'story.key.body', () => {
          this.audio.play('whisper')
          this.hooks.subtitle('subtitle.whisper')
        })
        break
      case 'elevator':
        if (!this.hasOrKey) { this.audio.play('locked'); this.picked.delete(it.id); return }
        // NOT won yet. The elevator opens onto the yard — and she is already
        // there, grown huge. The final chase decides everything.
        this.beginEscapeSequence()
        break
    }
  }

  /**
   * Elevator ride → yard arrival → final chase. The player spawns in the
   * hospital yard facing the fence; she bursts out behind them, enormous.
   */
  private beginEscapeSequence(): void {
    this.audio.play('elevator')
    this.audio.silence(1.4)
    this.world.setYardVisible(true)
    // dawn breaks over the yard: lift the fog so the outside reads as outside
    this.world.scene.fog = new THREE.FogExp2(0x1a2129, 0.028)
    this.world.scene.background = new THREE.Color(0x1a2129)
    // arrive in the yard, facing the fence (south, +z)
    this.player.teleport(this.world.yardSpawn.clone())
    this.player.velocity.set(0, 0, 0)
    this.cam.reset(this.world.yardSpawn.clone(), Math.PI)
    this.cam.yaw = Math.PI; this.cam.pitch = 0
    this.phase = 'escape'
    this.ending = 'finalChase'
    this.stamina = 100; this.sprintExhausted = false
    this.battery = Math.max(this.battery, 45)
    // she comes out of the annex door behind the player — huge, furious, fast
    this.enemy.position.set(13, 0, 17.5)
    this.enemy.group.visible = true
    this.enemy.beginFinalChase({
      onCaught: () => this.onCaught(),
      onChaseStart: () => undefined,
      onChaseEnd: () => undefined,
      onLearned: () => undefined,
      onStep: (vol) => { if (vol > 0.08) this.audio.play('enemyStep') },
      onWhisper: () => this.audio.play('whisper'),
      onKnob: () => undefined,
      onDoorLeave: () => undefined,
      onFinalChase: () => {
        this.audio.play('shriek')
        this.audio.play('stinger')
        this.audio.setFinalChase(true)
        this.hooks.banner('banner.finalChase')
        this.hooks.subtitle('subtitle.finalChase')
        this.cam.addShake(0.8)
        this.chaseActive = true
      },
    })
    this.audio.setScore(1, true)
    this.hooks.hint('run')
  }

  /** She reaches the fence line and cannot cross into the dawn: she melts. */
  private beginMelt(): void {
    this.ending = 'melt'
    this.meltTimer = 0
    this.enemy.stopAndMelt()
    this.enemy.position.set(this.world.meltSpot.x, 0, this.world.meltSpot.z)
    // she is behind the player — turn them around so the melt is witnessed
    // step the player a little further past the fence first, so the grown
    // silhouette fits the frame instead of filling it
    const p0 = this.player.position
    if (p0.z < this.world.fenceZ + 3.4) {
      this.player.teleport(new THREE.Vector3(p0.x, 1.1, this.world.fenceZ + 3.4))
    }
    const p = this.player.position
    this.cam.yaw = Math.atan2(-(this.world.meltSpot.x - p.x), -(this.world.meltSpot.z - p.z))
    this.cam.pitch = 0.18
    this.audio.setFinalChase(false)
    this.audio.play('melt')
    this.audio.play('shriek')
    this.hooks.subtitle('subtitle.melt')
    this.hooks.banner('banner.melt')
    this.cam.addShake(0.5)
  }

  /** Final beat: the van's side mirror shows the hospital, alive. */
  private beginMirror(): void {
    this.ending = 'mirror'
    this.mirrorTimer = 0
    // step right up to the glass so the living mirror fills the frame
    const mp = this.world.mirrorPos
    const cur = this.player.position
    let dx = cur.x - mp.x, dz = cur.z - mp.z
    const len = Math.hypot(dx, dz) || 1
    dx /= len; dz /= len
    this.player.teleport(new THREE.Vector3(mp.x + dx * 1.9, 1.1, mp.z + dz * 1.9))
    this.player.velocity.set(0, 0, 0)
    const p = this.player.position
    this.cam.yaw = Math.atan2(-(mp.x - p.x), -(mp.z - p.z))
    this.cam.pitch = 0.04
    this.world.aimMirrorAt(p)
    this.audio.stopMusic()
    this.hooks.subtitle('subtitle.mirror')
  }

  /** The run is truly won only after the mirror beat. */
  private finishEscape(): void {
    if (this.endingDone) return
    this.endingDone = true
    this.ending = 'none'
    this.run = markWon(this.run)
    this.mode = 'ended'
    this.audio.play('win')
    this.audio.setDrone(0.1)
    this.hooks.end(this.run)
  }

  /** Per-step ending logic: fence climb → melt → mirror → results. */
  private stepEnding(dt: number): void {
    const p = this.player.position
    if (this.ending === 'finalChase') {
      const inGapX = p.x > this.world.fenceGap.minX - 0.4 && p.x < this.world.fenceGap.maxX + 0.4
      if (inGapX && p.z > this.world.fenceZ) {
        this.fenceClimbDone = true
        this.beginMelt()
      }
      return
    }
    if (this.ending === 'melt') {
      this.meltTimer += dt
      const t = Math.min(1, this.meltTimer / 3.4)
      this.world.setMeltProgress(t)
      // tilt up as she towers, then down to the spreading puddle as she slumps
      const targetPitch = 0.22 - t * 0.3
      this.cam.pitch += (targetPitch - this.cam.pitch) * Math.min(1, dt * 1.6)
      if (this.meltTimer > 3.4) this.beginMirror()
      return
    }
    if (this.ending === 'mirror') {
      this.mirrorTimer += dt
      const mp = this.world.mirrorPos
      const yawToMirror = Math.atan2(-(mp.x - p.x), -(mp.z - p.z))
      let d = (yawToMirror - this.cam.yaw) % (Math.PI * 2)
      if (d > Math.PI) d -= Math.PI * 2
      if (d < -Math.PI) d += Math.PI * 2
      this.cam.yaw += d * Math.min(1, dt * 0.7)
      this.cam.pitch += (0.05 - this.cam.pitch) * Math.min(1, dt * 0.7)
      this.world.aimMirrorAt(p)
      if (this.mirrorTimer > 6.5) this.finishEscape()
    }
  }

  private onCaught(): void {
    this.run = markCaught(this.run)
    this.mode = 'ended'
    this.audio.play('caught')
    this.audio.play('scream')
    this.audio.stopMusic()
    this.cam.addShake(1)
    this.hooks.hurt()
    this.hooks.banner('banner.caught')
    window.setTimeout(() => this.hooks.end(this.run), 700)
  }

  step(dt: number): void {
    this.simTime += dt
    if (this.mode === 'multiplayer') { this.stepMultiplayer(dt); return }
    const playing = this.mode === 'playing'
    // consume presses always so menus don't leak
    const interactPressed = this.input.consume('interact')
    const flashPressed = this.input.consume('flashlight')
    if (!playing) return

    this.run = tick(this.run, dt)
    if (this.run.phase !== 'playing') {
      this.mode = 'ended'
      this.audio.play('lose')
      this.hooks.end(this.run)
      return
    }

    // flashlight toggle (blocked when battery empty)
    if (flashPressed) {
      if (this.battery > 0) {
        this.flashlightOn = !this.flashlightOn
        this.audio.play('flashlight')
      } else {
        this.audio.play('locked')
        this.flashlightOn = false
      }
    }
    if (this.flashlightOn && this.battery > 0) {
      this.battery = Math.max(0, this.battery - dt * (this.difficultyHard ? 1.15 : 0.85))
      if (this.battery <= 0) this.flashlightOn = false
    }

    const crouchHeld = this.input.held('crouch')
    const sprintHeld = this.input.held('sprint')
    const moveLen = Math.hypot(this.input.move.x, this.input.move.y)
    const sprinting = sprintHeld && !crouchHeld && !this.sprintExhausted && moveLen > 0.1 && !this.hidden
    if (sprinting) {
      this.stamina = Math.max(0, this.stamina - dt * 22)
      if (this.stamina <= 0) this.sprintExhausted = true
    } else {
      this.stamina = Math.min(100, this.stamina + dt * 14)
      if (this.stamina > 25) this.sprintExhausted = false
    }
    const effectiveSprint = sprinting && this.stamina > 0

    // breath holding while hidden + crouch
    if (this.hidden && crouchHeld) {
      this.breathHold = Math.min(6, this.breathHold + dt)
    } else {
      this.breathHold = Math.max(0, this.breathHold - dt * 1.5)
    }
    const holdingBreath = this.hidden && crouchHeld && this.breathHold < 5.5

    const events: PlayerEvent[] = []
    if (!this.hidden) {
      this.player.step(dt, {
        moveX: this.input.move.x, moveY: this.input.move.y,
        sprint: effectiveSprint, crouch: crouchHeld,
        jumpPressed: false, jumpHeld: false, dashPressed: false,
      }, this.cam.yaw, events)
    } else {
      // hidden: frozen in place, only look around
      this.player.velocity.set(0, 0, 0)
    }
    this.physics.step(dt)

    // player footstep sounds + noise to enemy
    const speed = this.hidden ? 0 : this.player.speed
    this.stepTimer -= dt
    if (speed > 0.4 && this.stepTimer <= 0) {
      const running = effectiveSprint
      this.stepTimer = running ? 0.34 : crouchHeld ? 0.55 : 0.46
      this.audio.play(running ? 'stepRun' : 'stepWalk')
      const loud = running ? 1 : crouchHeld ? 0.18 : 0.5
      this.enemy.hearNoise(this.player.position, loud)
    }

    // heartbeat / breathing by threat
    const enemyPos = this.enemy.position
    const distE = this.enemy.state === 'dormant' ? 99 : Math.hypot(this.player.position.x - enemyPos.x, this.player.position.z - enemyPos.z)
    const chase = this.enemy.state === 'chase'
    this.threatLevel = THREE.MathUtils.clamp(1 - distE / 18, 0, 1)
    if (chase) this.threatLevel = Math.max(this.threatLevel, 0.85)
    if (this.hidden) this.threatLevel = Math.max(this.threatLevel, distE < 4 ? 0.9 : 0.3)
    const targetHeart = 58 + this.threatLevel * 95 + (this.breathHold > 3 ? 18 : 0)
    this.heartbeat += (targetHeart - this.heartbeat) * Math.min(1, dt * 2.5)
    this.heartTimer -= dt
    if (this.heartTimer <= 0 && this.threatLevel > 0.25) {
      this.heartTimer = 60 / this.heartbeat
      this.audio.play('heartbeat')
    }
    // breathing sounds when not holding breath
    this.idleTimer -= dt
    if (this.idleTimer <= 0) {
      this.idleTimer = holdingBreath ? 2.5 : 1.8
      if (!holdingBreath) this.audio.play(this.threatLevel > 0.5 ? 'breathOut' : 'breathIn')
    }
    const droneLevel = this.audio.silenced ? 0 : 0.08 + this.threatLevel * 0.5 + (chase ? 0.2 : 0)
    this.audio.setScore(droneLevel, chase)
    this.fluoroTimer -= dt
    if (this.fluoroTimer <= 0) { this.fluoroTimer = 5 + Math.random() * 7; this.audio.play('fluoroBuzz') }
    this.dripTimer -= dt
    if (this.dripTimer <= 0) { this.dripTimer = 3 + Math.random() * 6; this.audio.play('drip') }

    // enemy
    this.enemy.step(dt, this.player.position, !!this.hidden, this.hiddenId, Boolean(holdingBreath), {
      onCaught: () => this.onCaught(),
      onChaseStart: () => {
        if (!this.chaseActive) {
          this.chaseActive = true
          this.audio.play('stinger')
          this.audio.play('shriek')
          this.hooks.banner('banner.chase')
          this.hooks.subtitle('subtitle.footsteps')
          this.cam.addShake(0.4)
          if (this.tutorial) { this.hooks.hint('run') }
        }
      },
      onChaseEnd: () => { this.chaseActive = false; if (this.tutorial === 'run') this.hooks.hint(null) },
      onLearned: (id) => { void id },
      onStep: (vol) => {
        if (vol > 0.08) this.audio.play('enemyStep')
        if (vol > 0.55 && Math.random() < 0.3) this.hooks.subtitle('subtitle.footsteps')
        if (vol > 0.8) this.hooks.subtitle('subtitle.enemyNear')
      },
      onWhisper: () => { this.audio.play('whisper'); this.hooks.subtitle('subtitle.whisper') },
      onKnob: (progress) => {
        if (this.hiddenId) this.world.turnKnob(this.hiddenId, progress)
        if (progress > 0.15 && progress < 0.17) this.audio.play('doorKnob')
        if (progress > 0.55 && progress < 0.57) this.audio.play('doorScratch')
        if (progress > 0.38 && progress < 0.4) this.audio.play('voice')
      },
      onDoorLeave: () => {
        if (this.hiddenId) this.world.resetKnobs()
        this.hooks.subtitle('subtitle.doorLeave')
      },
      onFinalChase: () => undefined,
    })
    if (this.mode === 'ended') return

    // ending beats (fence → melt → mirror → results) run inside 'playing'
    if (this.ending !== 'none') {
      this.stepEnding(dt)
      if ((this.mode as Mode) === 'ended') return
    }

    // The held breath: everything cuts to silence.
    this.silenceTimer -= dt
    if (this.silenceTimer <= 0 && this.enemy.state !== 'dormant' && this.enemy.state !== 'chase') {
      this.silenceTimer = 24 + Math.random() * 22
      this.audio.silence(2.6)
      this.hooks.subtitle('subtitle.silence')
      this.cam.addShake(0.12)
    }
    this.shadowTimer -= dt
    if (this.shadowTimer <= 0 && this.enemy.state !== 'dormant' && !this.hidden) {
      this.shadowTimer = 20 + Math.random() * 26
      this.showCorridorShadow()
    }
    // Sudden scares: light dies, a slam, a laugh too close.
    this.scareTimer -= dt
    if (this.scareTimer <= 0 && this.enemy.state !== 'dormant') {
      this.scareTimer = 18 + Math.random() * 24
      this.doScare()
    }
    // Flashlight sputters and sparks when it is weak or she is near.
    this.sparkTimer -= dt
    if (this.sparkTimer <= 0 && this.flashlightOn) {
      this.sparkTimer = this.battery < 30 || this.threatLevel > 0.5 ? 2.5 + Math.random() * 4 : 8 + Math.random() * 10
      this.audio.play('spark')
      this.audio.play('static')
      this.cam.addShake(0.18)
      this.hooks.subtitle('subtitle.spark')
    }

    // ambient random events (pacing: quiet then dread)
    this.whisperTimer -= dt
    if (this.whisperTimer <= 0) {
      this.whisperTimer = 16 + Math.random() * 18
      const roll = Math.random()
      if (roll < 0.4) { this.audio.play('radio'); this.hooks.subtitle('subtitle.radio') }
      else if (roll < 0.7) { this.audio.play('whisper'); this.hooks.subtitle('subtitle.whisper') }
      else { this.audio.play('door'); this.hooks.subtitle('subtitle.door') }
    }

    // interactions
    if (interactPressed) this.doInteract()

    // tutorial progression
    this.updateTutorial()

    // intro -> keycard objective once player moves a bit
    if (this.phase === 'intro' && this.player.position.distanceTo(this.tutorialStart) > 1) this.phase = 'keycard'

    // HUD push (throttled by render loop reading hudState)
    this.pushHud()
  }

  private showCorridorShadow(): void {
    const p = this.player.position
    const fx = -Math.sin(this.cam.yaw), fz = -Math.cos(this.cam.yaw)
    const dist = 13 + Math.random() * 4
    let x = p.x + fx * dist
    let z = p.z + fz * dist
    x = THREE.MathUtils.clamp(x, -17.4, 17.4)
    z = THREE.MathUtils.clamp(z, -13.4, 13.4)
    if (this.world.isBlocked(x, z, 0.6)) return
    this.world.showShadow(x, z, this.cam.yaw + Math.PI, 2.6 + Math.random() * 1.4)
  }

  private doScare(): void {
    const roll = Math.random()
    if (roll < 0.34) {
      // flashlight dies for a beat, then sputters back
      this.flashlightOn = false
      this.audio.play('spark')
      window.setTimeout(() => { if (this.mode === 'playing' && this.battery > 0) { this.flashlightOn = true; this.audio.play('flashlight') } }, 900 + Math.random() * 700)
      this.hooks.subtitle('subtitle.spark')
    } else if (roll < 0.67) {
      this.audio.play('doorSlam')
      this.cam.addShake(0.55)
      this.hooks.subtitle('subtitle.slam')
    } else {
      this.audio.play('giggle')
      this.audio.play('whisper')
      this.cam.addShake(0.3)
      this.hooks.subtitle('subtitle.giggle')
      this.showCorridorShadow()
    }
  }

  private updateTutorial(): void {
    if (!this.tutorial) return
    const pos = this.player.position
    if (this.tutorial === 'move' && pos.distanceTo(this.tutorialStart) > 2.5) {
      this.tutorial = this.input.method === 'touch' ? 'flashlight' : 'look'
      this.tutorialLook = 0
      this.hooks.hint(this.tutorial)
    } else if (this.tutorial === 'look') {
      // look measured in render via takeLook accumulation — handled in render()
    } else if (this.tutorial === 'flashlight') {
      this.tutorial = 'hide'
      this.hooks.hint(this.tutorial)
      this.hooks.tutorialDone()
    }
  }

  private pushHud(): void {
    const obj = this.endingObjective() ?? this.currentObjective()
    let interactLabel: string | null = null
    if (this.hidden) interactLabel = 'interact.exit'
    else if (this.nearestBattery()) interactLabel = 'interact.battery'
    else if (this.nearFence()) interactLabel = 'interact.fence'
    else {
      const it = this.nearestInteract()
      if (it) interactLabel = it.labelKey
      else if (this.nearestHide()) interactLabel = 'interact.hide'
    }
    this.hooks.hud({
      battery: this.battery,
      stamina: this.stamina,
      heartbeat: this.heartbeat,
      hidden: !!this.hidden,
      objectiveKey: obj.key,
      objectiveVars: obj.vars,
      interactLabel,
      threat: this.threatLevel,
      diaryCount: this.diaryCount,
      hasKeycard: this.hasKeycard,
      hasPower: this.hasPower,
      hasOrKey: this.hasOrKey,
    })
  }

  render(alpha: number, frameSeconds: number): void {
    this.time += frameSeconds
    this.physics.sync(alpha)
    const target = this.player.position

    if (this.mode === 'attract') {
      // slow dread pan across the dark corridor for the title backdrop
      const t = this.time * 0.06
      this.cam.camera.position.set(-13 + Math.sin(t) * 1.2, 1.6, 9 + Math.cos(t * 0.7) * 1.5)
      this.cam.camera.lookAt(-6 + Math.sin(t + 1) * 4, 1.4, -2)
      this.cam.camera.fov = 68
      this.cam.camera.updateProjectionMatrix()
    } else {
      const look = (this.mode === 'playing' || this.mode === 'multiplayer') ? this.input.takeLook() : { x: 0, y: 0 }
      if (this.mode === 'playing' && this.tutorial === 'look') {
        this.tutorialLook += Math.abs(look.x) + Math.abs(look.y)
        if (this.tutorialLook > 0.06) {
          this.tutorial = 'flashlight'
          this.hooks.hint(this.tutorial)
        }
      }
      const speed = (this.mode === 'playing' || this.mode === 'multiplayer') ? this.player.speed : 0
      const crouching = (this.mode === 'playing' || this.mode === 'multiplayer') && this.input.held('crouch')
      this.cam.update(target, look, frameSeconds, false, this.reducedMotion, speed, crouching || !!this.hidden, this.mode === 'playing' ? this.threatLevel : 0)
    }

    // flashlight follows camera
    const critical = this.battery < 18 && this.flashlightOn
    const lowBattery = this.battery < 35 && this.flashlightOn
    const nearHer = this.threatLevel > 0.55 && this.flashlightOn
    let flicker = 1
    if (critical) flicker = Math.random() < 0.22 ? 0.08 : Math.random() < 0.3 ? 0.45 : 1
    else if (lowBattery) flicker = Math.random() < 0.08 ? 0.3 : 1
    else if (nearHer) flicker = Math.random() < 0.1 ? 0.35 : 1
    const cone = this.battery >= 50 ? 1 : THREE.MathUtils.clamp(0.45 + this.battery / 100, 0.45, 1)
    // Inside a hiding place the beam only leaks through the door gap — never a full blast.
    const hiddenDim = this.hidden ? 0.08 : 1
    const intensity = this.flashlightOn && this.battery > 0 ? 34 * flicker * hiddenDim : 0
    // 상점에서 장착한 손전등 색상
    if (/^#[0-9a-f]{6}$/i.test(this.flashlightColor)) this.flashlight.color.set(this.flashlightColor)
    this.flashlight.angle += (0.42 * cone - this.flashlight.angle) * Math.min(1, frameSeconds * 3)
    this.flashlight.intensity += (intensity - this.flashlight.intensity) * Math.min(1, frameSeconds * 14)
    const camPos = this.cam.camera.position
    const dir = new THREE.Vector3()
    this.cam.camera.getWorldDirection(dir)
    this.flashlight.position.copy(camPos).addScaledVector(dir, 0.25)
    this.flashlight.position.y -= 0.12
    this.flashTarget.position.copy(camPos).addScaledVector(dir, 12)
    this.flashlight.target = this.flashTarget
    this.ambientBoost.position.copy(target).setY(1.8)
    this.ambientBoost.intensity = this.hidden ? 0.04 : this.flashlightOn ? 0.22 : 0.5

    // pickup bob/spin
    for (const [, m] of this.pickupMeshes) {
      if (m.visible) { m.rotation.y += frameSeconds * 0.8; m.position.y += Math.sin(this.time * 2 + m.position.x) * 0.0006 }
    }
    for (const b of this.batteries) if (!b.taken) b.mesh.rotation.y += frameSeconds * 1.2

    this.enemy.animate(frameSeconds, this.mode === 'playing' ? this.player.position : undefined)
    // 멀티: 적은 그리지 않고(술래가 대신), 원격 플레이어는 RemotePlayers가 그린다
    if (this.mode === 'multiplayer') {
      this.enemy.group.visible = false
      this.remotes.step(frameSeconds)
    }
    // melt: she slumps into the puddle while the world tracks the progress
    if (this.ending === 'melt') {
      const t = Math.min(1, this.meltTimer / 3.4)
      this.enemy.group.scale.y = 1 - t * 0.72
      this.enemy.group.position.y = -t * 0.4
    } else if (this.ending === 'mirror') {
      this.enemy.group.visible = false
      this.world.paintMirror(this.time, 1)
    }
    this.world.tickShadow(frameSeconds)
    this.world.update(frameSeconds)
    this.renderer.render(this.world.scene, this.cam.camera)
  }

  compass(): Compass | null {
    if (this.mode === 'multiplayer') return null
    const obj = this.endingObjective() ?? this.currentObjective()
    const targetPos = this.objectivePos(obj.key)
    if (!targetPos) return null
    const pos = this.player.position
    const toObj = Math.atan2(-(targetPos.x - pos.x), -(targetPos.z - pos.z))
    let angle = toObj - this.cam.yaw
    angle = Math.atan2(Math.sin(angle), Math.cos(angle))
    return { angle, distance: Math.hypot(targetPos.x - pos.x, targetPos.z - pos.z), rise: 0 }
  }

  private objectivePos(key: string): THREE.Vector3 | null {
    const byKind = (kind: string) => this.world.interactables.find(i => i.kind === kind && !this.picked.has(i.id))?.pos ?? null
    switch (key) {
      case 'objective.intro': return new THREE.Vector3(-6, 1, -12.8)
      case 'objective.keycard': return byKind('keycard')
      case 'objective.power': return byKind('power')
      case 'objective.diary1': return byKind('diary1') ?? byKind('diary2') ?? byKind('diary3')
      case 'objective.key': return byKind('orkey')
      case 'objective.escape': return this.world.interactables.find(i => i.kind === 'elevator')?.pos ?? null
      case 'objective.fence': return new THREE.Vector3(13, 1.2, this.world.fenceZ)
      case 'objective.melt': return this.world.meltSpot.clone()
      case 'objective.mirror': return this.world.mirrorPos.clone()
      default: return null
    }
  }

  project(world: THREE.Vector3): { x: number; y: number } {
    const v = world.clone().project(this.cam.camera)
    const canvas = this.renderer.canvas
    return { x: ((v.x + 1) / 2) * canvas.clientWidth, y: ((1 - v.y) / 2) * canvas.clientHeight }
  }
}
