import * as THREE from 'three'
import { RAPIER, type Physics } from '../engine/physics'
import { CONFIG } from './config'

export type PlayerIntent = { moveX: number; moveY: number; sprint: boolean; crouch: boolean; jumpPressed: boolean; jumpHeld: boolean; dashPressed: boolean }
export type PlayerEvent = { type: 'jump' } | { type: 'land'; impact: number } | { type: 'dash' }

const P = CONFIG.player
const UP = new THREE.Vector3(0, 1, 0)

/**
 * First-person character on Rapier's KinematicCharacterController.
 * No weapons, no dash: walk / sprint / crouch only (jump kept tiny for stepping, unused by design).
 */
export class Player {
  readonly root = new THREE.Group()
  readonly body: RAPIER.RigidBody
  readonly collider: RAPIER.Collider
  readonly velocity = new THREE.Vector3()
  grounded = false
  facing = 0
  speed = 0
  sprinting = false
  crouching = false
  private readonly controller: RAPIER.KinematicCharacterController
  private coyote = 0
  private jumpBuffer = 0
  private jumping = false
  readonly safe = new THREE.Vector3()
  private safeTimer = 0
  /** Last grounded position (respawn safety). */
  private readonly model = new THREE.Group()

  constructor(private readonly physics: Physics, spawn: THREE.Vector3) {
    const world = physics.world
    this.body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(spawn.x, spawn.y, spawn.z))
    this.collider = world.createCollider(RAPIER.ColliderDesc.capsule(P.halfHeight, P.radius).setFriction(0), this.body)
    this.controller = world.createCharacterController(0.02)
    this.controller.enableAutostep(0.45, 0.2, false)
    this.controller.enableSnapToGround(0.4)
    this.controller.setMaxSlopeClimbAngle(THREE.MathUtils.degToRad(50))
    this.controller.setMinSlopeSlideAngle(THREE.MathUtils.degToRad(35))
    this.controller.setApplyImpulsesToDynamicBodies(true)
    this.safe.copy(spawn)
    this.root.position.copy(spawn)
    this.root.add(this.model)
    physics.bind(this.body, this.root)
  }

  get shadowMesh(): THREE.Mesh { return this.model as unknown as THREE.Mesh }

  get position(): THREE.Vector3 {
    const t = this.body.translation()
    return new THREE.Vector3(t.x, t.y, t.z)
  }

  /** One fixed step. `cameraYaw` makes WASD movement camera-relative. */
  step(dt: number, intent: PlayerIntent, cameraYaw: number, events: PlayerEvent[]): void {
    const forward = new THREE.Vector3(-Math.sin(cameraYaw), 0, -Math.cos(cameraYaw))
    const right = new THREE.Vector3().crossVectors(forward, UP)
    const wish = new THREE.Vector3().addScaledVector(right, intent.moveX).addScaledVector(forward, intent.moveY)
    const wishLen = Math.min(1, wish.length())
    if (wishLen > 0.01) wish.normalize()

    this.crouching = intent.crouch
    this.sprinting = intent.sprint && !intent.crouch && wishLen > 0.1
    const maxSpeed = intent.crouch ? P.crouchSpeed : this.sprinting ? P.sprintSpeed : P.walkSpeed

    this.coyote = this.grounded ? P.coyoteTime : Math.max(0, this.coyote - dt)
    this.jumpBuffer = intent.jumpPressed ? P.jumpBuffer : Math.max(0, this.jumpBuffer - dt)

    const control = this.grounded ? 1 : P.airControl
    const target = wish.clone().multiplyScalar(maxSpeed * wishLen)
    const horizontal = new THREE.Vector3(this.velocity.x, 0, this.velocity.z)
    horizontal.lerp(target, 1 - Math.exp(-(P.acceleration / 6) * control * dt))
    this.velocity.x = horizontal.x
    this.velocity.z = horizontal.z

    const jumpReady = this.jumpBuffer > 0 && this.coyote > 0 && !intent.crouch
    if (jumpReady) {
      this.velocity.y = P.jumpSpeed * 0.55
      this.jumping = true
      this.jumpBuffer = 0
      this.coyote = 0
      this.grounded = false
      events.push({ type: 'jump' })
    }
    const rising = this.velocity.y > 0
    const gravity = rising && this.jumping && !intent.jumpHeld ? P.lowJumpGravity : P.gravity
    this.velocity.y = Math.max(P.maxFall, this.velocity.y + gravity * dt)

    if (wishLen > 0.1) {
      const targetYaw = Math.atan2(-wish.x, -wish.z)
      let delta = (targetYaw - this.facing) % (Math.PI * 2)
      if (delta > Math.PI) delta -= Math.PI * 2
      if (delta < -Math.PI) delta += Math.PI * 2
      this.facing += delta * (1 - Math.exp(-P.turnSpeed * dt))
    }

    const desired = this.velocity.clone().multiplyScalar(dt)
    this.controller.computeColliderMovement(this.collider, desired)
    const moved = this.controller.computedMovement()
    const wasGrounded = this.grounded
    this.grounded = this.controller.computedGrounded()

    if (this.velocity.y > 0 && moved.y < desired.y - 1e-3) this.velocity.y = 0
    if (this.grounded) {
      if (!wasGrounded && this.velocity.y < -6) events.push({ type: 'land', impact: Math.min(1, -this.velocity.y / 30) })
      if (this.velocity.y < 0) this.velocity.y = -1
      this.jumping = false
    }

    const cur = this.body.translation()
    const next = { x: cur.x + moved.x, y: cur.y + moved.y, z: cur.z + moved.z }
    this.body.setNextKinematicTranslation(next)
    this.speed = Math.hypot(this.velocity.x, this.velocity.z)

    if (this.grounded) {
      this.safeTimer += dt
      if (this.safeTimer > 0.4) this.safe.set(next.x, next.y + 0.2, next.z)
    } else this.safeTimer = 0
  }

  teleport(to: THREE.Vector3): void {
    this.body.setTranslation(to, true)
    this.body.setNextKinematicTranslation(to)
    this.velocity.set(0, 0, 0)
    this.root.position.copy(to)
    this.physics.snap(this.body)
  }

  knockback(from: THREE.Vector3): void {
    const away = this.position.sub(from).setY(0)
    if (away.lengthSq() < 1e-4) away.set(1, 0, 0)
    away.normalize().multiplyScalar(6)
    this.velocity.set(away.x, 3, away.z)
    this.grounded = false
  }

  /** Visual-only; first person, so nothing to animate except root sync handled by physics. */
  animate(_frameSeconds: number, _time: number, _invulnerable: boolean, _ground: number | null): void {
    this.root.position.copy(this.position)
  }

  get dashing(): boolean { return false }
}
