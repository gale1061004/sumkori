import * as THREE from 'three'
import type { World } from './world'

export type EnemyState = 'dormant' | 'patrol' | 'hunt' | 'chase' | 'search' | 'checkHide' | 'atDoor' | 'caught'
export type EnemyEvents = {
  onCaught(): void
  onChaseStart(): void
  onChaseEnd(): void
  onLearned(hideId: string): void
  onStep(volume: number): void
  onWhisper(): void
  /** She is standing at the player's hiding place, turning the knob. progress 0..1. */
  onKnob(progress: number): void
  /** She lingered at the door and is leaving without you. */
  onDoorLeave(): void
  /** Final escape chase: she grows, quickens and never gives up. */
  onFinalChase(): void
}

const PATROL_POINTS = [
  new THREE.Vector3(-13, 0, 0), new THREE.Vector3(-5, 0, 0), new THREE.Vector3(0, 0, -6),
  new THREE.Vector3(0, 0, -11), new THREE.Vector3(5, 0, 0), new THREE.Vector3(13, 0, 0),
  new THREE.Vector3(0, 0, 4), new THREE.Vector3(-6, 0, 4), new THREE.Vector3(6, 0, 4),
  new THREE.Vector3(0, 0, 11), new THREE.Vector3(-13, 0, 10), new THREE.Vector3(13, 0, 10),
]

/** BFS on a coarse grid over the hospital floor. */
export class PathGrid {
  private readonly cell = 1.1
  private readonly minX = -18
  private readonly maxX = 18
  private readonly minZ = -14
  private readonly maxZ = 14
  private readonly cols = Math.ceil((this.maxX - this.minX) / this.cell)
  private readonly rows = Math.ceil((this.maxZ - this.minZ) / this.cell)

  constructor(private readonly world: World) {}

  private idx(x: number, z: number): [number, number] {
    return [Math.floor((x - this.minX) / this.cell), Math.floor((z - this.minZ) / this.cell)]
  }
  private center(c: number, r: number): [number, number] {
    return [this.minX + (c + 0.5) * this.cell, this.minZ + (r + 0.5) * this.cell]
  }
  private free(c: number, r: number): boolean {
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return false
    const [x, z] = this.center(c, r)
    return !this.world.isBlocked(x, z, 0.42)
  }

  findPath(from: THREE.Vector3, to: THREE.Vector3): THREE.Vector3[] {
    const [sc, sr] = this.idx(from.x, from.z)
    const [tc, tr] = this.idx(to.x, to.z)
    if (sc === tc && sr === tr) return [to.clone()]
    const key = (c: number, r: number) => r * this.cols + c
    const prev = new Map<number, number>()
    const seen = new Set<number>([key(sc, sr)])
    const queue: [number, number][] = [[sc, sr]]
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
    let found = false
    while (queue.length) {
      const [c, r] = queue.shift()!
      if (c === tc && r === tr) { found = true; break }
      for (const [dc, dr] of dirs) {
        const nc = c + dc, nr = r + dr
        const k = key(nc, nr)
        if (seen.has(k) || !this.free(nc, nr)) continue
        // block diagonal corner cutting through walls
        if (dc !== 0 && dr !== 0 && (!this.free(c + dc, r) || !this.free(c, r + dr))) continue
        seen.add(k); prev.set(k, key(c, r)); queue.push([nc, nr])
      }
    }
    if (!found && !seen.has(key(tc, tr))) {
      // target cell blocked: try nearest free neighbour
      let alt: [number, number] | null = null
      outer: for (const [dc, dr] of dirs) {
        if (this.free(tc + dc, tr + dr)) { alt = [tc + dc, tr + dr]; break outer }
      }
      if (!alt) return []
      return this.reconstruct(prev, key(sc, sr), key(alt[0], alt[1]), to)
    }
    return this.reconstruct(prev, key(sc, sr), key(tc, tr), to)
  }

  private reconstruct(prev: Map<number, number>, start: number, end: number, finalPos: THREE.Vector3): THREE.Vector3[] {
    const path: THREE.Vector3[] = []
    let cur = end
    const guard = this.cols * this.rows + 5
    let n = 0
    while (cur !== start && n++ < guard) {
      const c = cur % this.cols, r = Math.floor(cur / this.cols)
      const [x, z] = this.center(c, r)
      path.unshift(new THREE.Vector3(x, 0, z))
      const p = prev.get(cur)
      if (p === undefined) break
      cur = p
    }
    path.push(finalPos.clone().setY(0))
    return path
  }
}

export class Enemy {
  readonly group = new THREE.Group()
  state: EnemyState = 'dormant'
  readonly position = new THREE.Vector3(0, 0, -11)
  private path: THREE.Vector3[] = []
  private pathIdx = 0
  private target: THREE.Vector3 | null = null
  private patrolIdx = 0
  private repathTimer = 0
  private loseTimer = 0
  private stepTimer = 0
  private whisperTimer = 14
  private searchTimer = 0
  private checkTimer = 0
  /** Seconds she has spent standing at the player's door, turning the knob. */
  doorTimer = 0
  /** Seconds the player has actually held their breath during this linger. */
  doorHeld = 0
  /** True while she is at the player's door (not merely passing). */
  atDoorNow = false
  private doorHideId: string | null = null
  private doorPos = new THREE.Vector3()
  private knobSoundTimer = 0
  private pendingHideId: string | null = null
  private lastKnown = new THREE.Vector3()
  /** Learning: hide spots the player used, and how often. */
  readonly hideMemory = new Map<string, number>()
  readonly escapeMemory: THREE.Vector3[] = []
  difficultyHard = false
  /** Final chase: grown huge, faster, relentless (set by the game on elevator escape). */
  finalChase = false
  /** Seconds she spends swelling/roaring at the annex door before she charges. */
  private finalWarmup = 0
  private growScale = 1
  private walkPhase = 0
  private readonly bodyParts = new THREE.Group()
  private headMesh!: THREE.Mesh
  private armL!: THREE.Group
  private armR!: THREE.Group
  private hair!: THREE.Mesh
  private readonly silhouetteMats: THREE.MeshStandardMaterial[] = []
  private t = 0

  constructor(private readonly world: World, private readonly grid: PathGrid) {
    this.buildModel()
    this.group.add(this.bodyParts)
    this.group.position.copy(this.position)
    this.group.visible = false
  }

  private buildModel(): void {
    const dressMat = new THREE.MeshStandardMaterial({ color: 0xb9b3a4, roughness: 1, transparent: true })
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xcac2b2, roughness: 0.85, transparent: true })
    const hairMat = new THREE.MeshStandardMaterial({ color: 0x0d0c0c, roughness: 1, transparent: true })
    this.silhouetteMats.push(dressMat, skinMat, hairMat)
    const dress = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.52, 1.25, 14), dressMat)
    dress.position.y = 0.72
    const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.3, 0.45, 12), dressMat)
    torso.position.y = 1.45
    this.headMesh = new THREE.Mesh(new THREE.SphereGeometry(0.21, 18, 14), skinMat)
    this.headMesh.position.y = 1.82
    this.headMesh.scale.set(0.92, 1.15, 0.98)
    // black hollow eyes
    const eyeMat = new THREE.MeshBasicMaterial({ color: 0x000000 })
    for (const s of [-1, 1]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 8), eyeMat)
      eye.position.set(s * 0.075, 1.86, -0.18)
      this.bodyParts.add(eye)
    }
    // long hair veil covering face top
    this.hair = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.34, 0.85, 14, 1, true), hairMat)
    this.hair.position.set(0, 1.62, 0.02)
    const hairBack = new THREE.Mesh(new THREE.BoxGeometry(0.42, 1.0, 0.08), hairMat)
    hairBack.position.set(0, 1.25, 0.2)
    const mkArm = (side: number) => {
      const arm = new THREE.Group()
      arm.position.set(side * 0.27, 1.58, 0)
      const upper = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.62, 8), skinMat)
      upper.position.y = -0.31
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.06, 8, 8), skinMat)
      hand.position.y = -0.66
      arm.add(upper, hand)
      arm.rotation.z = side * 0.18
      return arm
    }
    this.armL = mkArm(-1); this.armR = mkArm(1)
    // ID badge
    const badge = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.2, 0.02), new THREE.MeshStandardMaterial({ color: 0xd8d4c4, roughness: 0.6 }))
    badge.position.set(0.1, 1.5, -0.26)
    this.bodyParts.add(dress, torso, this.headMesh, this.hair, hairBack, this.armL, this.armR, badge)
    this.bodyParts.traverse(o => { if (o instanceof THREE.Mesh) o.castShadow = true })
    // Fade the badge too once it is inside the silhouette set.
    const badgeMat = badge.material as THREE.MeshStandardMaterial
    badgeMat.transparent = true
    this.silhouetteMats.push(badgeMat)
  }

  wake(): void {
    if (this.state !== 'dormant') return
    this.state = 'patrol'
    this.group.visible = true
    this.setTarget(PATROL_POINTS[this.patrolIdx])
  }

  /**
   * The elevator doors opened — and she was standing right there, huge now.
   * She grows to more than double size, her stride quickens, and she will
   * not lose you again: no give-up timer, no patrol. Only the fence stops her.
   */
  beginFinalChase(events: EnemyEvents): void {
    if (this.state === 'caught' || this.finalChase) return
    this.finalChase = true
    this.finalWarmup = 1.6
    this.state = 'chase'
    this.loseTimer = 0
    this.atDoorNow = false
    this.doorHideId = null
    this.group.visible = true
    events.onFinalChase()
  }

  /** Stop her at the fence: she melts where she stands (ending beat). */
  stopAndMelt(): void {
    this.state = 'caught'
    this.speedNow = 0
    this.path = []
    this.pathIdx = 0
  }

  /**
   * Send her to stand outside the hiding place the player just entered.
   * She lingers, turns the knob slowly, and only catches the player if they
   * keep breathing (not holding breath) while she works the handle.
   */
  comeToDoor(hideId: string, hidePos: THREE.Vector3): void {
    if (this.state === 'dormant' || this.state === 'caught' || this.state === 'atDoor') return
    this.doorHideId = hideId
    this.doorPos.copy(hidePos)
    this.doorTimer = 0
    this.atDoorNow = false
    this.state = 'search'
    this.setTarget(hidePos)
  }

  /** Player made noise at `pos` with loudness 0..1 (run=1, walk=0.5). */
  hearNoise(pos: THREE.Vector3, loudness: number): void {
    if (this.state === 'dormant' || this.state === 'caught') return
    const dist = this.position.distanceTo(pos)
    const hearRange = loudness > 0.8 ? 26 : loudness > 0.4 ? 15 : 8
    if (dist > hearRange) return
    this.lastKnown.copy(pos)
    if (this.state !== 'chase' && this.state !== 'atDoor') {
      this.state = 'search'
      this.searchTimer = 0
      this.setTarget(pos)
    }
  }

  /** Player hid in spot `id` — she may remember it. */
  notePlayerHid(id: string, pos: THREE.Vector3): void {
    const count = (this.hideMemory.get(id) ?? 0) + 1
    this.hideMemory.set(id, count)
    this.escapeMemory.push(pos.clone())
    if (this.escapeMemory.length > 12) this.escapeMemory.shift()
  }

  /** Called every fixed step. */
  step(dt: number, playerPos: THREE.Vector3, playerHidden: boolean, playerHiddenId: string | null, holdingBreath: boolean, events: EnemyEvents): void {
    this.t += dt
    if (this.state === 'dormant' || this.state === 'caught') return

    const distToPlayer = Math.hypot(playerPos.x - this.position.x, playerPos.z - this.position.z)
    const los = !playerHidden && this.world.hasLineOfSight(this.position.clone().setY(1.6), playerPos.clone().setY(1.6))
    const seeRange = this.difficultyHard ? 17 : 13.5
    const canSee = los && distToPlayer < seeRange

    // --- state transitions ---
    if (canSee && this.state !== 'chase' && this.state !== 'atDoor') {
      this.state = 'chase'
      events.onChaseStart()
      this.loseTimer = 0
    }
    if (this.state === 'chase') {
      this.lastKnown.copy(playerPos)
      if (!canSee && !this.finalChase) {
        this.loseTimer += dt
        if (this.loseTimer > (this.difficultyHard ? 4.5 : 3.2)) {
          // lost sight: check where the player likes to hide
          const remembered = this.mostUsedHide()
          if (remembered && Math.random() < 0.65) {
            this.state = 'checkHide'
            this.pendingHideId = remembered.id
            this.checkTimer = 0
            this.setTarget(remembered.pos)
          } else {
            this.state = 'search'
            this.searchTimer = 0
            this.setTarget(this.lastKnown)
          }
          events.onChaseEnd()
        }
      } else this.loseTimer = 0
    }

    // catch check
    if (!playerHidden && distToPlayer < 0.95) {
      this.state = 'caught'
      events.onCaught()
      return
    }
    // hiding but she knows this spot (used twice before) -> pull out,
    // unless the door sequence below is already playing out at this spot
    if (playerHidden && playerHiddenId && this.doorHideId !== playerHiddenId && (this.hideMemory.get(playerHiddenId) ?? 0) >= 2 && distToPlayer < 2.4) {
      this.state = 'caught'
      events.onCaught()
      return
    }
    // --- at the player's door: linger, turn the knob, listen for breathing ---
    if (playerHidden && playerHiddenId && this.doorHideId === playerHiddenId && !this.atDoorNow) {
      const d = Math.hypot(this.doorPos.x - this.position.x, this.doorPos.z - this.position.z)
      if (d < 2.6) { this.atDoorNow = true; this.state = 'atDoor'; this.doorTimer = 0; this.doorHeld = 0; this.knobSoundTimer = 0; this.path = []; this.pathIdx = 0; this.speedNow = 0 }
    }
    if (this.state === 'atDoor' && playerHidden && playerHiddenId === this.doorHideId) {
      // Holding breath pauses her progress; breathing lets it creep forward fast.
      if (holdingBreath) this.doorHeld += dt
      else this.doorTimer += dt * 2.2
      // Face the wardrobe and stay put — the terror is that she does not leave.
      const faceYaw = Math.atan2(-(this.doorPos.x - this.position.x), -(this.doorPos.z - this.position.z))
      let fd = (faceYaw - this.group.rotation.y) % (Math.PI * 2)
      if (fd > Math.PI) fd -= Math.PI * 2
      if (fd < -Math.PI) fd += Math.PI * 2
      this.group.rotation.y += fd * Math.min(1, dt * 3)
      this.speedNow = 0
      // The knob turns in slow stages; each stage she listens.
      const progress = Math.min(1, Math.max(this.doorTimer, this.doorHeld * 0.8) / 5.2)
      events.onKnob(progress)
      this.knobSoundTimer -= dt
      if (this.knobSoundTimer <= 0) { this.knobSoundTimer = 1.1; events.onWhisper() }
      // Breathing gives you away; holding through most of the linger makes her leave.
      // A learned spot never lets her leave — only slipping out saves you there.
      const learnedSpot = (this.hideMemory.get(playerHiddenId ?? '') ?? 0) >= 2
      if (this.doorTimer > 5.2) { this.state = 'caught'; this.atDoorNow = false; events.onCaught(); return }
      if (!learnedSpot && this.doorHeld > 4.0) {
        this.atDoorNow = false; this.doorHideId = null; this.state = 'search'; this.searchTimer = 0
        this.setTarget(this.lastKnown)
        events.onDoorLeave()
      }
      return
    }
    if (this.state === 'atDoor') {
      // Player left the hiding place while she was at the door.
      this.atDoorNow = false; this.doorHideId = null; this.state = 'search'; this.searchTimer = 0
      this.setTarget(this.lastKnown)
    }
    // checkHide arrival: she inspects the wardrobe (only when she does NOT know you are inside)
    if (this.state === 'checkHide' && this.pendingHideId) {
      const spot = this.world.hideSpots.find(h => h.id === this.pendingHideId)
      if (spot && Math.hypot(spot.pos.x - this.position.x, spot.pos.z - this.position.z) < 1.6) {
        this.checkTimer += dt
        if (this.checkTimer > 2.2) {
          this.state = 'search'; this.searchTimer = 0; this.pendingHideId = null
          this.setTarget(this.lastKnown)
        }
      }
    }

    // --- movement ---
    const speedBase = this.difficultyHard ? 1 : 0
    // Final chase: she is quicker than a fresh sprinter — only stamina
    // management, corners and the fence line can save you.
    const speed = this.finalChase && this.state === 'chase'
      ? 7.1 + speedBase * 0.4
      : this.state === 'chase' ? 5.4 + speedBase * 0.5 : this.state === 'search' || this.state === 'checkHide' ? 3.1 : 1.85
    this.repathTimer -= dt
    const goal = this.state === 'chase' ? playerPos : this.target
    if (goal && this.repathTimer <= 0 && (this.state === 'chase' || this.state === 'search' || this.state === 'checkHide')) {
      this.path = this.grid.findPath(this.position, goal)
      this.pathIdx = 0
      this.repathTimer = this.state === 'chase' ? 0.35 : 1.2
    }
    if (this.finalChase && this.finalWarmup > 0) {
      // Emergence beat: she swells and screams at the annex door — the player
      // gets one breath of head start before the charge.
      this.finalWarmup -= dt
      this.speedNow = 0
    } else if (this.finalChase && this.state === 'chase') {
      // The yard is outside the hospital path grid — steer straight at the
      // player (open ground, no walls between the annex door and the fence).
      const dx = playerPos.x - this.position.x, dz = playerPos.z - this.position.z
      const d = Math.hypot(dx, dz)
      if (d > 0.05) {
        const stepLen = Math.min(d, speed * dt)
        this.position.x += (dx / d) * stepLen
        this.position.z += (dz / d) * stepLen
        this.speedNow = speed
        this.walkPhase += dt * speed * 2.2
        const targetYaw = Math.atan2(-dx, -dz)
        let delta = (targetYaw - this.group.rotation.y) % (Math.PI * 2)
        if (delta > Math.PI) delta -= Math.PI * 2
        if (delta < -Math.PI) delta += Math.PI * 2
        this.group.rotation.y += delta * Math.min(1, dt * 6)
      } else this.speedNow = 0
    } else {
      this.moveAlong(dt, speed, events)
    }

    // patrol advance
    if (this.state === 'patrol' && (!this.target || this.position.distanceTo(this.target) < 0.8)) {
      this.patrolIdx = (this.patrolIdx + 1) % PATROL_POINTS.length
      this.setTarget(PATROL_POINTS[this.patrolIdx])
    }
    if (this.state === 'search') {
      this.searchTimer += dt
      if (this.searchTimer > 9 || (!this.target || this.position.distanceTo(this.target) < 0.7)) {
        this.state = 'patrol'
        this.setTarget(PATROL_POINTS[this.patrolIdx])
      }
    }

    // whispers when close but not chasing
    this.whisperTimer -= dt
    if (this.whisperTimer <= 0) {
      this.whisperTimer = 11 + Math.random() * 10
      if (distToPlayer < 12 && this.state !== 'chase') events.onWhisper()
    }
    // footsteps volume by distance
    this.stepTimer -= dt
    if (this.stepTimer <= 0 && this.speedNow > 0.2) {
      this.stepTimer = this.state === 'chase' ? 0.34 : 0.62
      const vol = THREE.MathUtils.clamp(1 - distToPlayer / 22, 0, 1)
      if (vol > 0.02) events.onStep(vol)
    }
  }

  private speedNow = 0

  private mostUsedHide(): { id: string; pos: THREE.Vector3 } | null {
    let best: { id: string; pos: THREE.Vector3 } | null = null
    let bestCount = 0
    for (const [id, count] of this.hideMemory) {
      if (count > bestCount) {
        const spot = this.world.hideSpots.find(h => h.id === id)
        if (spot) { best = { id, pos: spot.pos }; bestCount = count }
      }
    }
    return bestCount >= 2 ? best : null
  }

  private setTarget(p: THREE.Vector3): void {
    this.target = p.clone()
    this.path = this.grid.findPath(this.position, p)
    this.pathIdx = 0
    this.repathTimer = 0.5
  }

  private moveAlong(dt: number, speed: number, _events: EnemyEvents): void {
    if (this.pathIdx >= this.path.length) { this.speedNow = 0; return }
    const wp = this.path[this.pathIdx]
    const dx = wp.x - this.position.x, dz = wp.z - this.position.z
    const d = Math.hypot(dx, dz)
    if (d < 0.35) { this.pathIdx++; return }
    const step = Math.min(d, speed * dt)
    this.position.x += (dx / d) * step
    this.position.z += (dz / d) * step
    this.speedNow = speed
    this.walkPhase += dt * speed * 2.2
    const targetYaw = Math.atan2(-dx, -dz)
    let delta = (targetYaw - this.group.rotation.y) % (Math.PI * 2)
    if (delta > Math.PI) delta -= Math.PI * 2
    if (delta < -Math.PI) delta += Math.PI * 2
    this.group.rotation.y += delta * Math.min(1, dt * 6)
  }

  /** Render-side animation: sway, head tilt, arm reach in chase. */
  animate(frameSeconds: number, playerPos?: THREE.Vector3): void {
    this.group.position.copy(this.position)
    // Growth during the final chase: she swells to well over twice her size,
    // head tilting further, arms dragging lower — wrong in every proportion.
    const targetScale = this.finalChase ? 2.3 : 1
    this.growScale += (targetScale - this.growScale) * Math.min(1, frameSeconds * 0.9)
    this.bodyParts.scale.setScalar(this.growScale)
    const moving = this.speedNow > 0.2
    const sway = moving ? Math.sin(this.walkPhase) * 0.045 : Math.sin(this.t * 0.7) * 0.02
    this.bodyParts.rotation.z = sway
    this.bodyParts.position.y = moving ? Math.abs(Math.sin(this.walkPhase)) * 0.05 : Math.sin(this.t * 0.9) * 0.015
    // head tilts unnaturally
    const rage = this.finalChase ? 0.55 : 0
    this.headMesh.rotation.z = Math.sin(this.t * 0.45) * 0.22 + (this.state === 'chase' ? 0.35 : 0) + rage
    this.headMesh.rotation.x = this.state === 'chase' ? 0.25 : Math.sin(this.t * 0.3) * 0.08
    this.hair.rotation.z = this.headMesh.rotation.z * 0.8
    const reach = this.finalChase ? -1.5 : this.state === 'chase' ? -1.15 : moving ? -0.25 + Math.sin(this.walkPhase) * 0.18 : -0.1 + Math.sin(this.t * 0.8) * 0.06
    this.armL.rotation.x += (reach - this.armL.rotation.x) * Math.min(1, frameSeconds * 5)
    this.armR.rotation.x += ((reach * 0.9) - this.armR.rotation.x) * Math.min(1, frameSeconds * 5)
    // At the door she raises one hand to the knob.
    if (this.state === 'atDoor') {
      const p = Math.min(1, this.doorTimer / 5.2)
      this.armR.rotation.x += ((-0.55 - p * 0.5) - this.armR.rotation.x) * Math.min(1, frameSeconds * 4)
    }
    // Silhouette rule: from far away she is only a dark shape in the fog.
    // Her face and dress resolve only when she is close or chasing.
    if (playerPos) {
      const d = Math.hypot(playerPos.x - this.position.x, playerPos.z - this.position.z)
      const resolve = this.state === 'chase' || this.state === 'atDoor' || this.state === 'caught' || this.finalChase
        ? 1
        : THREE.MathUtils.clamp((10 - d) / 6, 0.12, 1)
      for (const m of this.silhouetteMats) m.opacity = resolve
    }
    this.group.visible = this.state !== 'dormant'
  }

  get distanceToPlayerHint(): number { return 0 }
}
