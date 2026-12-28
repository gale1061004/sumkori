import './styles/main.css'
import { Audio } from './engine/audio'
import { I18n, resolveLocale } from './engine/i18n'
import { Input } from './engine/input'
import { GameLoop } from './engine/loop'
import { SAVE_KEY, SaveStore, type SaveData } from './engine/save'
import type { Game } from './game/game'
import { TouchControls } from './ui/touch'
import { Ui } from './ui/ui'
import { NetConnection, type RoomSnapshot } from './net/connection'
import { MultiplayerUi } from './ui/multiplayer'

async function boot(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#game')!
  const firstRun = safeGet(SAVE_KEY) === null
  const save = new SaveStore()

  const i18n = new I18n(resolveLocale(save.data.locale, navigator.languages))
  const input = new Input(canvas)
  const audio = new Audio()
  let game: Game | undefined
  let lockLostAt = 0
  // ── 멀티플레이 (싱글플레이와 분리: 서버가 방·술래·상점을 소유) ──────────────
  const net = new NetConnection()
  let mpRoom: RoomSnapshot | null = null
  let mpUi: MultiplayerUi | undefined
  let mpStarted = false
  net.on(e => {
    if (e.type === 'room') {
      mpRoom = e.room
      if (game) {
        game.remotes.prune(new Set(e.room.members.filter(m => m.token !== net.token).map(m => m.token)))
        for (const m of e.room.members) {
          if (m.token !== net.token) {
            game.remotes.setOutfit(m.token, m.equipped.outfit)
            // 아직 포즈를 못 받은 멤버는 그 멤버의 스폰 위치에 자리 잡아 바로 보이게 한다.
            const idx = e.room.members.findIndex(x => x.token === m.token)
            const ang = (idx / 8) * Math.PI * 2
            game.remotes.applyPose(m.token, 0, { x: -13 + Math.sin(ang) * 2.2, y: 1.1, z: 11 + Math.cos(ang) * 2.2, yaw: Math.atan2(-Math.sin(ang), -Math.cos(ang)), hidden: false, speed: 0 }, m.equipped.outfit)
          }
        }
      }
    } else if (e.type === 'pose') {
      const outfit = mpRoom?.members.find(m => m.token === e.from)?.equipped.outfit ?? '#5a6a72'
      game?.remotes.applyPose(e.from, e.seq, e.pose, outfit)
    } else if (e.type === 'caught') {
      game?.onNetCaught(e.by, e.victim, net.token ?? '')
    } else if (e.type === 'round_started') {
      mpStarted = true
      if (game) {
        const idx = mpRoom ? mpRoom.members.findIndex(m => m.token === net.token) : 0
        game.startMultiplayer(Math.max(0, idx))
        ui.show('hud')
        input.lockPointer()
      }
    } else if (e.type === 'shop') {
      if (game) game.flashlightColor = e.equipped.flashlight
    } else if (e.type === 'welcome') {
      if (game) game.flashlightColor = e.equipped.flashlight
    }
  })

  const applySettings = (d: SaveData) => {
    input.sensitivity = d.sensitivity
    input.invertY = d.invertY
    audio.setVolumes(d.musicVolume, d.sfxVolume, d.muted)
    if (game) game.reducedMotion = d.reducedMotion
  }

  const startRun = (tutorial: boolean) => {
    if (!game) return
    audio.unlock()
    audio.startMusic()
    ui.show('hud')
    game.setDifficulty(save.data.difficulty === 'hard')
    game.start(tutorial)
    loop.resetAccumulator()
    if (game.mode === 'playing') input.lockPointer()
  }
  const pause = () => {
    if (game?.mode !== 'playing') return
    game.pause()
    ui.show('pause')
    input.unlockPointer()
  }
  const resume = () => {
    if (game?.mode !== 'paused') return
    game.resume()
    ui.show('hud')
    loop.resetAccumulator()
    input.lockPointer()
  }

  const ui = new Ui(i18n, save, audio, input, {
    play: () => startRun(!save.data.tutorialDone),
    restart: () => startRun(false),
    resume,
    multiplayer: () => {
      audio.unlock()
      if (!mpUi) {
        const rootEl = document.getElementById('multiplayer-root')
        if (rootEl) {
          mpUi = new MultiplayerUi(rootEl, net, {
            onPose: pose => net.sendPose(pose),
            onStartRound: () => undefined,
            onEndRound: () => undefined,
          })
          mpUi.bindEvents()
        }
      }
      ui.show('multiplayer')
      mpUi?.show()
      if (net.status === 'idle' || net.status === 'disconnected') void net.connect(save.data.playerName)
      else net.listRooms()
    },
    quit: () => {
      game?.toTitle()
      ui.show('title')
      input.unlockPointer()
    },
    settings: patch => {
      const qualityChanged = patch.quality !== undefined && patch.quality !== save.data.quality
      save.update(patch)
      applySettings(save.data)
      if (patch.locale) i18n.set(patch.locale)
      if (patch.difficulty !== undefined) game?.setDifficulty(patch.difficulty === 'hard')
      if (qualityChanged) game?.setQuality(save.data.quality)
    },
  })
  ui.show('boot')
  applySettings(save.data)

  // Boot: the UI above is already on screen; three.js, Rapier (WASM) and the game load as a
  // separate chunk behind the progress bar. Preload models/textures here too (engine/assets.ts).
  let loaded = 0
  const track = <T>(p: Promise<T>): Promise<T> => p.then(v => (ui.setBootProgress(0.1 + (++loaded / 4) * 0.9), v))
  ui.setBootProgress(0.1)
  const [{ Game }, { Renderer, suggestQuality }, physics] = await Promise.all([
    track(import('./game/game')),
    track(import('./engine/renderer')),
    track(import('./engine/physics')),
    track(document.fonts.ready),
  ])
  await physics.initPhysics()
  if (firstRun) {
    save.update({ quality: suggestQuality() })
    ui.refreshSettings()
  }

  const renderer = new Renderer(canvas, save.data.quality)
  game = new Game(renderer, input, audio, {
    popup: (text, at, kind) => ui.popup(text, at, kind),
    hurt: () => ui.hurt(),
    hint: hint => ui.hint(hint),
    tutorialDone: () => save.update({ tutorialDone: true }),
    end: run => {
      input.unlockPointer()
      window.setTimeout(() => ui.showResults(run), run.phase === 'won' ? 1400 : 900)
    },
    story: (titleKey, bodyKey, onClose) => ui.showStory(titleKey, bodyKey, onClose),
    subtitle: key => ui.subtitle(key),
    banner: key => ui.banner(key),
    hud: hud => ui.updateHud(game!.run, game!.compass(), hud),
    setLang: () => undefined,
    getLang: () => i18n.locale,
    netPose: pose => { if (mpStarted) net.sendPose(pose) },
    netCatch: victim => net.catchVictim(victim),
    netCaught: () => undefined,
    netSeekerToken: () => mpRoom?.seekerToken ?? null,
    netMyToken: () => net.token,
    netRemotePose: (token, seq, pose, outfit) => game?.remotes.applyPose(token, seq, pose, outfit),
    netMembers: () => undefined,
    netFlashlight: color => { if (game) game.flashlightColor = color },
  })
  game.setDifficulty(save.data.difficulty === 'hard')
  game.reducedMotion = save.data.reducedMotion
  if (import.meta.env.DEV) {
    const [{ registerGameTuning }, { tuning }] = await Promise.all([
      import('../scripts/manus-tuning/adapter.js'), import('./game/tuning'),
    ])
    await registerGameTuning(tuning)
  }
  const g = game

  const loop = new GameLoop({
    beforeFrame: frameSeconds => input.update(frameSeconds),
    step: dt => g.step(dt),
    render: (alpha, frameSeconds) => {
      if (input.consume('pause') && performance.now() - lockLostAt > 300) {
        if (g.mode === 'playing') pause()
        else if (g.mode === 'paused' && ui.screen === 'pause') resume()
      }
      ui.frame(frameSeconds)
      loop.paused = g.mode === 'paused' || g.mode === 'story'
      g.render(alpha, frameSeconds)
      if (g.mode === 'playing' || g.mode === 'ended' || g.mode === 'story') ui.updateHud(g.run, g.compass(), null)
    },
  })
  loop.start()

  document.addEventListener('pointerlockchange', () => {
    // Browsers release pointer lock on Escape without delivering the key: treat that as pause.
    if (!document.pointerLockElement && g.mode === 'playing' && input.method === 'keyboard') {
      lockLostAt = performance.now()
      pause()
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
  })
  window.addEventListener('game:pause', pause)
  canvas.addEventListener('click', () => {
    if (g.mode === 'playing') input.lockPointer()
  })
  new TouchControls(document.getElementById('ui')!, input, () => g.mode === 'playing')

  window.setTimeout(() => ui.show('title'), 250)
  // Debug/test hook (read-only use): smoke tests inspect run state through it.
  ;(window as unknown as { __game: unknown }).__game = { game: g, ui, input, save }
}

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

boot().catch(err => {
  console.error(err)
  const el = document.getElementById('ui')
  if (el) el.innerHTML = `<div class="fatal">Failed to start: ${String((err as Error)?.message ?? err).replace(/[<>&]/g, '')}</div>`
})
