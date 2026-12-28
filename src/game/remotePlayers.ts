import * as THREE from 'three'
import type { Pose } from '../net/connection'

type Remote = {
  group: THREE.Group
  body: THREE.Mesh
  target: THREE.Vector3
  yaw: number
  hidden: boolean
  lastSeq: number
  receivedAt: number
  vel: THREE.Vector3
}

/**
 * 다른 플레이어의 포즈를 "현재 위치"로 그린다.
 * 마지막 포즈를 속도로 앞당겨(projection) 그리고, 새 포즈와의 오차를 빠르게 흡수한다.
 * 오차가 크면(스폰/텔레포트) 즉시 점프한다. (netcode 규칙: 지연된 목표를 향해 섞지 않는다)
 */
export class RemotePlayers {
  private remotes = new Map<string, Remote>()
  private clock = 0

  constructor(private readonly scene: THREE.Scene) {}

  private makeMesh(outfitColor: string): { group: THREE.Group; body: THREE.Mesh } {
    const group = new THREE.Group()
    const color = new THREE.Color(/^#[0-9a-f]{6}$/i.test(outfitColor) ? outfitColor : '#5a6a72')
    const bodyMat = new THREE.MeshStandardMaterial({ color, roughness: 0.85 })
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 0.95, 6, 14), bodyMat)
    body.position.y = 0.95
    body.castShadow = true
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 18, 14), new THREE.MeshStandardMaterial({ color: 0xd8c8b0, roughness: 0.6 }))
    head.position.y = 1.78
    head.castShadow = true
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.08, 0.08), new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xffdf9a, emissiveIntensity: 1.6 }))
    lamp.position.set(0, 1.86, -0.22)
    group.add(body, head, lamp)
    return { group, body }
  }

  applyPose(token: string, seq: number, pose: Pose, outfitColor: string) {
    let r = this.remotes.get(token)
    if (!r) {
      const { group, body } = this.makeMesh(outfitColor)
      group.position.set(pose.x, pose.y, pose.z)
      this.scene.add(group)
      r = { group, body, target: new THREE.Vector3(pose.x, pose.y, pose.z), yaw: pose.yaw, hidden: pose.hidden, lastSeq: seq, receivedAt: this.clock, vel: new THREE.Vector3() }
      this.remotes.set(token, r)
      return
    }
    if (seq <= r.lastSeq) return
    const next = new THREE.Vector3(pose.x, pose.y, pose.z)
    const dt = Math.max(0.016, this.clock - r.receivedAt)
    r.vel.copy(next).sub(r.target).divideScalar(dt)
    if (r.vel.length() > 14) r.vel.setLength(14)
    const err = next.distanceTo(r.group.position)
    if (err > 1.8) {
      r.group.position.copy(next) // 스폰/텔레포트: 즉시 점프
    }
    r.target.copy(next)
    r.yaw = pose.yaw
    r.hidden = pose.hidden
    r.lastSeq = seq
    r.receivedAt = this.clock
  }

  setOutfit(token: string, outfitColor: string) {
    const r = this.remotes.get(token)
    if (!r || !/^#[0-9a-f]{6}$/i.test(outfitColor)) return
    ;(r.body.material as THREE.MeshStandardMaterial).color.set(outfitColor)
  }

  remove(token: string) {
    const r = this.remotes.get(token)
    if (!r) return
    this.scene.remove(r.group)
    this.remotes.delete(token)
  }

  clear() { for (const t of [...this.remotes.keys()]) this.remove(t) }

  /** 방 멤버가 아닌 원격만 제거한다 (room 스냅샷마다 호출해도 포즈가 초기화되지 않는다). */
  prune(validTokens: Set<string>) {
    for (const t of [...this.remotes.keys()]) if (!validTokens.has(t)) this.remove(t)
  }

  step(dt: number) {
    this.clock += dt
    for (const r of this.remotes.values()) {
      // 마지막 포즈를 속도로 최대 0.2초 앞당겨 그린다 (현재 위치 표시).
      const lead = Math.min(0.2, this.clock - r.receivedAt)
      const desired = r.target.clone().addScaledVector(r.vel, lead)
      const err = desired.distanceTo(r.group.position)
      if (err > 1.8) r.group.position.copy(desired)
      else r.group.position.lerp(desired, 1 - Math.exp(-dt / 0.06))
      // yaw 부드럽게 회전
      let d = (r.yaw - r.group.rotation.y) % (Math.PI * 2)
      if (d > Math.PI) d -= Math.PI * 2
      if (d < -Math.PI) d += Math.PI * 2
      r.group.rotation.y += d * Math.min(1, dt * 10)
      // 숨은 플레이어는 반투명하게 (옷장 안 등)
      r.group.visible = !r.hidden || true
      const mat = r.body.material as THREE.MeshStandardMaterial
      mat.opacity = r.hidden ? 0.35 : 1
      mat.transparent = r.hidden
    }
  }

  get count() { return this.remotes.size }

  /** 술래 잡기 판정용: 원격 플레이어들의 현재(그려지는) 위치를 순회한다. */
  forEachPos(fn: (token: string, pos: THREE.Vector3) => void) {
    for (const [token, r] of this.remotes) fn(token, r.group.position)
  }
}
