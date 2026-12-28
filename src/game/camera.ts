import * as THREE from 'three'
import { CONFIG } from './config'

const C = CONFIG.camera

/** Preserve horizontal visibility on portrait viewports without changing landscape or square FOV. */
export function effectiveFov(baseFov: number, aspect: number): number {
  if (!(aspect > 0) || aspect >= 1) return baseFov
  const vertical = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(baseFov * 0.5)) / aspect))
  const ceiling = baseFov >= 100 ? baseFov : baseFov + (100 - baseFov) * 0.8
  return Math.max(baseFov, Math.min(vertical, ceiling))
}

/**
 * First-person camera: yaw/pitch from mouse, right stick or touch drag.
 * Position follows the player head with subtle bob and shake.
 */
export class FollowCamera {
  readonly camera = new THREE.PerspectiveCamera(C.fov, 1, 0.08, 200)
  yaw = 0
  pitch = 0
  private shake = 0
  private bobPhase = 0
  constructor(_physics?: unknown) { void _physics }
  private readonly head = new THREE.Vector3()

  addShake(amount: number): void {
    this.shake = Math.min(1, this.shake + amount)
  }

  /** Snap without smoothing (spawn, respawn). */
  reset(target: THREE.Vector3, yaw = this.yaw): void {
    this.yaw = yaw
    this.pitch = 0
    this.head.copy(target)
    this.update(target, { x: 0, y: 0 }, 1, true)
  }

  update(target: THREE.Vector3, look: { x: number; y: number }, frameSeconds: number, snap = false, reducedMotion = false, speed = 0, crouching = false, threat = 0): void {
    const targetFov = Math.max(48, effectiveFov(C.fov, this.camera.aspect) - threat * 14)
    if (Math.abs(this.camera.fov - targetFov) > 1e-3) {
      this.camera.fov = targetFov
      this.camera.updateProjectionMatrix()
    }
    this.yaw -= look.x
    this.pitch = THREE.MathUtils.clamp(this.pitch + look.y, C.minPitch, C.maxPitch)

    if (snap) this.head.copy(target)
    else {
      const k = 1 - Math.exp(-C.follow * frameSeconds)
      this.head.lerp(target, k)
    }

    if (speed > 0.3 && !reducedMotion) this.bobPhase += frameSeconds * speed * 1.9
    const bobY = reducedMotion ? 0 : Math.sin(this.bobPhase * 2) * 0.02 * Math.min(1, speed / 4)
    const bobX = reducedMotion ? 0 : Math.cos(this.bobPhase) * 0.012 * Math.min(1, speed / 4)
    const eyeHeight = crouching ? 0.45 : 0.62

    const fwd = new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), -Math.cos(this.yaw) * Math.cos(this.pitch))
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw))
    this.camera.position.copy(this.head)
    this.camera.position.y += eyeHeight + bobY
    this.camera.position.addScaledVector(right, bobX)
    this.camera.lookAt(this.camera.position.clone().add(fwd))

    if (this.shake > 0 && !reducedMotion) {
      const s = this.shake * this.shake * 0.06
      this.camera.position.add(new THREE.Vector3((Math.random() - 0.5) * s, (Math.random() - 0.5) * s, (Math.random() - 0.5) * s))
      this.camera.rotation.z += (Math.random() - 0.5) * s * 0.4
    }
    this.shake = Math.max(0, this.shake - frameSeconds * 2.2)
  }
}
