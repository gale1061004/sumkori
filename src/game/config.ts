/**
 * All gameplay tuning in one place.
 */
export const DEFAULT_CONFIG = {
  run: {
    seconds: 900,
    lives: 3,
    invulnerable: 1.6,
    killY: -18,
  },
  score: {
    core: 100,
    comboWindow: 3.5,
    comboMax: 5,
    timeBonus: 25,
    lifeBonus: 500,
  },
  player: {
    radius: 0.38,
    halfHeight: 0.62,
    walkSpeed: 3.4,
    sprintSpeed: 6.2,
    crouchSpeed: 1.6,
    acceleration: 60,
    airControl: 0.45,
    jumpSpeed: 5.5,
    gravity: -22,
    lowJumpGravity: -40,
    maxFall: -30,
    coyoteTime: 0.12,
    jumpBuffer: 0.14,
    dashSpeed: 10,
    dashTime: 0.16,
    dashCooldown: 0.9,
    turnSpeed: 14,
  },
  camera: {
    distance: 0.15,
    height: 1.55,
    minPitch: -1.2,
    maxPitch: 1.2,
    follow: 14,
    fov: 72,
  },
  drones: {
    speed: 3.2,
    radius: 0.7,
    rageSpeed: 5,
    rageAt: 45,
  },
} as const

type MutableConfig<T> = { -readonly [K in keyof T]: T[K] extends number ? number : T[K] extends object ? MutableConfig<T[K]> : T[K] }
export const CONFIG: MutableConfig<typeof DEFAULT_CONFIG> = structuredClone(DEFAULT_CONFIG)
