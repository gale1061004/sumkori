// End-to-end smoke test for 「숨소리: 3층 복도」 (build must exist in dist/).
// Serves dist/, boots in headless Chromium, plays the full horror flow:
// title -> intro story -> move/flashlight/pause -> keycard -> power (enemy wakes)
// -> 3 diaries -> OR key -> elevator escape (won), then a second run for
// chase + hiding + learned-hide catch, and a phone-portrait pass.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const port = 4300 + Math.floor(Math.random() * 500)
const url = `http://127.0.0.1:${port}/`
const out = process.env.SHOTS_DIR ?? 'shots'
mkdirSync(out, { recursive: true })

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { stdio: 'ignore', detached: false })
let browser
const guard = setTimeout(() => fail('timed out'), 180_000)

function cleanup() {
  clearTimeout(guard)
  try { server.kill('SIGTERM') } catch {}
}
async function fail(msg) {
  console.error(`smoke: FAIL — ${msg}`)
  await browser?.close().catch(() => {})
  cleanup()
  process.exit(1)
}

async function waitForServer() {
  for (let i = 0; i < 60; i += 1) {
    try {
      if ((await fetch(url)).ok) return
    } catch {}
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error('preview server did not start')
}

async function openGame(context, errors) {
  const page = await context.newPage()
  page.on('console', m => m.type() === 'error' && errors.push(m.text()))
  page.on('pageerror', e => errors.push(String(e)))
  page.on('response', r => r.status() >= 400 && errors.push(`HTTP ${r.status()} ${r.url()}`))
  await page.goto(url)
  await page.waitForSelector('[data-screen="title"].is-active', { timeout: 30_000 })
  await page.waitForTimeout(900)
  return page
}

const gameState = page => page.evaluate(() => {
  const g = window.__game.game
  const p = g['player'].position
  return {
    mode: g.mode,
    phase: g['phase'],
    hasKeycard: g['hasKeycard'],
    hasPower: g['hasPower'],
    hasOrKey: g['hasOrKey'],
    diaryCount: g['diaryCount'],
    flashlightOn: g['flashlightOn'],
    hidden: Boolean(g['hidden']),
    enemyState: g['enemy'].state,
    atDoorNow: Boolean(g['enemy'].atDoorNow),
    safeLevel: g['world'].safeRoomLevel,
    shadowVisible: Boolean(g['world'].shadowFigure.visible),
    flashAngle: g['flashlight'].angle,
    battery: g['battery'],
    runPhase: g.run.phase,
    elapsed: g.run.elapsed,
    pos: { x: p.x, y: p.y, z: p.z },
    fov: g['cam'].camera.fov,
  }
})

async function waitForSimulation(page, elapsed, ms) {
  await page.waitForFunction(({ elapsed, ms }) => {
    const g = window.__game.game
    return g.mode !== 'playing' || g.run.elapsed >= elapsed + ms / 1000
  }, { elapsed, ms }, { timeout: 10_000 })
}

/** Teleport the player (and optionally park the enemy far away), then settle a few steps. */
async function teleport(page, x, z, parkEnemy) {
  await page.evaluate(({ x, z, parkEnemy }) => {
    const g = window.__game.game
    const p = g['player'].position.clone()
    p.set(x, 1.1, z)
    g['player'].teleport(p)
    g['cam'].reset(p, g['cam'].yaw)
    if (parkEnemy) { g['enemy'].position.set(17, 0, -13); if (g['enemy'].state !== 'dormant' && g['enemy'].state !== 'caught') g['enemy'].state = 'patrol' }
    for (let i = 0; i < 6; i += 1) g.step(1 / 60)
  }, { x, z, parkEnemy })
}

async function pressInteract(page) {
  await page.keyboard.press('KeyE')
  await page.waitForTimeout(350)
}

async function closeStory(page, shot) {
  try { await page.waitForSelector('[data-screen="story"].is-active', { timeout: 10_000 }) }
  catch (e) {
    const st = await gameState(page).catch(() => null)
    const act = await page.evaluate(() => document.querySelector('[data-screen].is-active')?.getAttribute('data-screen')).catch(() => '?')
    throw new Error(`story modal never appeared (active=${act}, state=${JSON.stringify(st)})`)
  }
  const title = await page.locator('.story-title').innerText()
  const body = await page.locator('.story-body').innerText()
  if (!title.trim() || body.trim().length < 20) throw new Error(`story modal empty: title="${title}" body=${body.length} chars`)
  if (shot) await page.screenshot({ path: `${out}/${shot}` })
  await page.click('[data-action="story-close"]')
  await page.waitForTimeout(400)
  const s = await gameState(page)
  if (s.mode !== 'playing') throw new Error(`story close did not resume play (mode=${s.mode})`)
  return s
}

async function startAndCloseIntro(page) {
  await page.click('[data-action="play"]')
  return closeStory(page)
}

try {
  await waitForServer()
  const args = ['--ignore-gpu-blocklist', '--enable-gpu', '--enable-unsafe-swiftshader']
  browser = await chromium.launch({ args, executablePath: process.env.CHROMIUM_PATH }).catch(() => chromium.launch({ args }))
  const errors = []

  // ── Run 1: full story flow to escape ──────────────────────────────────────
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: 'ko-KR' })
  const page = await openGame(ctx, errors)
  await page.screenshot({ path: `${out}/01-title-ko.png` })

  await page.click('[data-action="play"]')
  await closeStory(page, '02-story-intro.png')
  await page.waitForSelector('[data-screen="hud"].is-active')
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${out}/03-spawn.png` })
  let s = await gameState(page)
  console.log(`smoke: intro closed, mode=${s.mode}, pos=${JSON.stringify(s.pos)}`)

  // Movement: hold W for 500ms of simulation time.
  const beforeMove = await gameState(page)
  await page.keyboard.down('KeyW')
  try { await waitForSimulation(page, beforeMove.elapsed, 500) } finally { await page.keyboard.up('KeyW') }
  await page.waitForTimeout(200)
  s = await gameState(page)
  const moved = Math.hypot(s.pos.x - beforeMove.pos.x, s.pos.z - beforeMove.pos.z)
  if (moved < 1.0) throw new Error(`W barely moved player (${moved.toFixed(2)} m)`)
  console.log(`smoke: W moved ${moved.toFixed(1)} m`)

  // Flashlight toggle.
  const flBefore = (await gameState(page)).flashlightOn
  await page.keyboard.press('KeyF')
  await page.waitForTimeout(300)
  const flAfter = (await gameState(page)).flashlightOn
  if (flAfter === flBefore) throw new Error('F did not toggle flashlight')
  await page.keyboard.press('KeyF')
  await page.waitForTimeout(300)
  console.log(`smoke: flashlight toggled ${flBefore} -> ${flAfter} -> on`)

  // Pause / resume.
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-screen="pause"].is-active', { timeout: 10_000 })
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${out}/04-pause.png` })
  await page.click('[data-screen="pause"] [data-action="resume"]')
  await page.waitForTimeout(500)
  s = await gameState(page)
  if (s.mode !== 'playing') throw new Error(`resume did not return to playing (mode=${s.mode})`)
  console.log('smoke: pause/resume ok')

  // Keycard.
  await teleport(page, -5.2, -11.2, true)
  await pressInteract(page)
  s = await closeStory(page, '05-story-keycard.png')
  if (!s.hasKeycard) throw new Error('keycard not acquired')
  console.log('smoke: keycard ok')

  // Power panel -> enemy wakes.
  await teleport(page, 15, -9, true)
  await pressInteract(page)
  s = await closeStory(page, '06-story-power.png')
  if (!s.hasPower) throw new Error('power not restored')
  if (s.enemyState === 'dormant') throw new Error('enemy did not wake after power')
  console.log(`smoke: power ok, enemy=${s.enemyState}`)

  // Flashlight cone narrows as the battery dies.
  const parkTimer = setInterval(() => { page.evaluate(() => { const g=window.__game.game; if (g.mode==='playing') { g['enemy'].position.set(17,0,-13); if (g['enemy'].state!=='dormant'&&g['enemy'].state!=='caught') g['enemy'].state='patrol'; g['enemy'].group.visible=false } }).catch(()=>{}) }, 120)
  try { await p2catchup(page) } finally { clearInterval(parkTimer) }
  async function p2catchup(pg) {
    await pg.evaluate(() => { const g=window.__game.game; g.run.timeLeft = Math.max(g.run.timeLeft, 600); g['battery']=12; g['enemy'].position.set(17,0,-13); g['enemy'].state='patrol'; g['enemy'].group.visible=false })
    await pg.waitForTimeout(900)
    await pg.evaluate(() => { const g=window.__game.game; g['enemy'].position.set(17,0,-13); g['enemy'].state='patrol'; g['enemy'].group.visible=false })
    const st = await gameState(pg)
    if (!(st.flashAngle < 0.34)) throw new Error(`flashlight cone should narrow on low battery (angle=${st.flashAngle})`)
    await pg.evaluate(() => { const g=window.__game.game; g.run.timeLeft = Math.max(g.run.timeLeft, 600); g['battery']=100; g['enemy'].position.set(17,0,-13); g['enemy'].state='patrol'; g['enemy'].group.visible=false })
    await pg.waitForTimeout(600)
    console.log(`smoke: flashlight cone narrowed on low battery (angle=${st.flashAngle.toFixed(3)})`)
  }

  // Diary 1 (ward 1).
  const preDiary = await gameState(page)
  console.log(`smoke: before diary1 mode=${preDiary.mode} run=${preDiary.runPhase} enemy=${preDiary.enemyState} pos=${JSON.stringify(preDiary.pos)}`)
  await teleport(page, -14.8, -9, true)
  await pressInteract(page)
  s = await closeStory(page, '07-story-diary1.png')
  if (s.diaryCount !== 1) throw new Error(`diary1 count=${s.diaryCount}`)
  console.log('smoke: diary1 ok')

  // Diary 2 (ward 2).
  await teleport(page, 3, -7.2, true)
  await pressInteract(page)
  s = await closeStory(page, '08-story-diary2.png')
  if (s.diaryCount !== 2) throw new Error(`diary2 count=${s.diaryCount}`)
  if (!(s.safeLevel < 0.5)) throw new Error(`safe light should be failing after diary2 (level=${s.safeLevel})`)
  console.log(`smoke: diary2 ok, safe light level=${s.safeLevel.toFixed(2)}`)

  // Diary 3 (operating room).
  await teleport(page, 0, 9.3, true)
  await pressInteract(page)
  s = await closeStory(page, '09-story-diary3.png')
  if (s.diaryCount !== 3) throw new Error(`diary3 count=${s.diaryCount}`)
  if (s.phase !== 'orkey') throw new Error(`phase after 3 diaries=${s.phase}, expected orkey`)
  console.log('smoke: diary3 ok')

  // OR key.
  await teleport(page, 6.5, 5.8, true)
  await pressInteract(page)
  s = await closeStory(page, '10-story-key.png')
  if (!s.hasOrKey) throw new Error('OR key not acquired')
  console.log('smoke: orkey ok')

  // Elevator escape -> won results.
  await teleport(page, 15.5, 0, true)
  await pressInteract(page)
  // The elevator is NOT the win: it opens onto the yard and the final chase.
  await page.waitForFunction(() => window.__game.game['ending'] === 'finalChase' && window.__game.game['enemy'].finalChase, null, { timeout: 10_000 })
  s = await gameState(page)
  if (s.mode !== 'playing' || s.runPhase !== 'playing') throw new Error(`elevator should start the final chase, not end the run (mode=${s.mode}, run=${s.runPhase})`)
  if (!(s.pos.z > 15)) throw new Error(`player should arrive in the yard (pos=${JSON.stringify(s.pos)})`)
  console.log(`smoke: final chase began — enemy=${s.enemyState} pos=${JSON.stringify(s.pos)}`)
  await page.screenshot({ path: `${out}/11-final-chase.png` })

  // Run past her to the fence and climb it (E at the gap) -> melt -> mirror -> won.
  await page.evaluate(() => {
    const g = window.__game.game
    const p = g['player'].position.clone()
    p.set(13, 1.1, 25.6)
    g['player'].teleport(p)
    g['enemy'].position.set(13, 0, 19)
    g['enemy']['finalWarmup'] = 10
  })
  await page.waitForTimeout(120)
  await pressInteract(page)
  await page.waitForFunction(() => window.__game.game['ending'] === 'melt', null, { timeout: 10_000 })
  s = await gameState(page)
  if (!(s.pos.z > 27)) throw new Error(`player should be past the fence (pos=${JSON.stringify(s.pos)})`)
  console.log(`smoke: fence climbed, melt began — pos=${JSON.stringify(s.pos)}`)
  await page.waitForTimeout(1000)
  await page.screenshot({ path: `${out}/11b-melt.png` })
  await page.waitForFunction(() => window.__game.game['ending'] === 'mirror', null, { timeout: 15_000 })
  // the camera swings toward the van's side mirror over ~2s — wait for it to settle
  await page.waitForFunction(() => {
    const g = window.__game.game
    const p = g['player'].position, mp = g['world'].mirrorPos
    let d = (Math.atan2(-(mp.x - p.x), -(mp.z - p.z)) - g['cam'].yaw) % (Math.PI * 2)
    if (d > Math.PI) d -= Math.PI * 2
    if (d < -Math.PI) d += Math.PI * 2
    return Math.abs(d) < 0.15
  }, null, { timeout: 10_000 })
  await page.waitForTimeout(1200)
  await page.screenshot({ path: `${out}/11c-mirror.png` })
  await page.waitForSelector('[data-screen="results"].is-active', { timeout: 20_000 })
  await page.waitForTimeout(1200)
  await page.screenshot({ path: `${out}/11-results-won.png` })
  s = await gameState(page)
  if (s.runPhase !== 'won') throw new Error(`expected won run after the mirror beat, got ${s.runPhase} (mode=${s.mode})`)
  console.log(`smoke: escaped — won, score=${await page.locator('.r-total').innerText()}`)
  await ctx.close()

  // ── Run 2: chase, hide, learned-hide catch ────────────────────────────────
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: 'ko-KR' })
  const p2 = await openGame(ctx2, errors)
  await startAndCloseIntro(p2)

  // Wake the enemy and place her in clear sight of the spawn.
  await p2.evaluate(() => {
    const g = window.__game.game
    const e = g['enemy']
    e.position.set(-8, 0, 11)
    e.wake()
  })
  await p2.waitForFunction(() => window.__game.game['enemy'].state === 'chase', null, { timeout: 10_000 })
  console.log('smoke: chase started')

  // Hide in the reception wardrobe (first use) immediately — at chase speed she
  // reaches the player in under a second, so no screenshot/wait before teleporting.
  await teleport(p2, -15.8, 12.5, true)
  await p2.screenshot({ path: `${out}/12-chase-hide.png` })
  await pressInteract(p2)
  s = await gameState(p2)
  if (!s.hidden) throw new Error('first hide did not register')
  await p2.evaluate(() => window.__game.game['enemy'].position.set(17, 0, -13))
  await p2.screenshot({ path: `${out}/13-hidden.png` })
  await p2.waitForTimeout(4500)
  s = await gameState(p2)
  if (s.mode !== 'playing' || s.runPhase !== 'playing') throw new Error(`first hide should survive (mode=${s.mode}, run=${s.runPhase}, enemy=${s.enemyState})`)
  console.log(`smoke: first hide survived, enemy=${s.enemyState}`)

  // Leave, then hide in a FRESH wardrobe (office). She comes to the door,
  // turns the knob and listens. Holding breath (Ctrl) lets her give up.
  await pressInteract(p2)
  s = await gameState(p2)
  if (s.hidden) throw new Error('exit hide did not register')
  await teleport(p2, -9.2, -11.6, true)
  await pressInteract(p2)
  s = await gameState(p2)
  if (!s.hidden) throw new Error('second hide did not register')
  // force timers so the door sequence starts immediately and deterministically
  await p2.evaluate(() => {
    const g = window.__game.game
    const pp = g['player'].position
    g['enemy'].position.set(pp.x + 1.2, 0, pp.z)
    g['enemy'].state = 'search'
    g['enemy'].group.visible = true
    g['enemy'].doorHideId = g['hiddenId']
    g['enemy'].doorPos.copy(pp)
    g['silenceTimer'] = 0.1; g['shadowTimer'] = 0.1; g['sparkTimer'] = 0.1
  })
  await p2.keyboard.down('ControlLeft')
  try {
    await p2.waitForFunction(() => window.__game.game['enemy'].state === 'atDoor', null, { timeout: 10_000 })
    console.log('smoke: she is at the door turning the knob')
    await p2.screenshot({ path: `${out}/13b-atdoor.png` })
    // hold breath through her whole linger (~7.5s) — she must leave, not catch
    await p2.waitForFunction(() => !window.__game.game['enemy'].atDoorNow && window.__game.game['enemy'].state !== 'atDoor', null, { timeout: 20_000 })
  } finally { await p2.keyboard.up('ControlLeft') }
  s = await gameState(p2)
  if (s.mode !== 'playing' || s.runPhase !== 'playing') throw new Error(`breath-hold should survive the door (mode=${s.mode}, run=${s.runPhase}, enemy=${s.enemyState})`)
  console.log('smoke: breath-hold survived — she left the door')
  await p2.screenshot({ path: `${out}/13c-afterdoor.png` })
  // New horror systems fired during the linger?
  const fx = await p2.evaluate(() => {
    const g = window.__game.game
    return { silenced: g['audio'].silenced, shadow: g['world'].shadowFigure.visible }
  })
  console.log(`smoke: horror fx during linger silenced=${fx.silenced} shadow=${fx.shadow}`)
  // Now: hide a third time in the same spot and DON'T hold breath — she knows it.
  await pressInteract(p2) // exit office wardrobe
  await teleport(p2, -15.8, 12.5, true) // back to reception wardrobe (used once before)
  await pressInteract(p2) // hide again (2nd use there, count>=2 -> learned)
  s = await gameState(p2)
  if (!s.hidden) throw new Error('third hide did not register')
  await p2.evaluate(() => {
    const g = window.__game.game
    const pp = g['player'].position
    g['enemy'].position.set(pp.x + 1.5, 0, pp.z)
  })
  await p2.waitForFunction(() => window.__game.game.mode === 'ended', null, { timeout: 10_000 })
  await p2.waitForSelector('[data-screen="results"].is-active', { timeout: 15_000 })
  await p2.waitForTimeout(900)
  await p2.screenshot({ path: `${out}/14-results-caught.png` })
  s = await gameState(p2)
  if (s.runPhase !== 'lost') throw new Error(`expected lost after learned-hide catch, got ${s.runPhase}`)
  console.log('smoke: learned-hide catch ok')
  await ctx2.close()

  // ── Run 3: phone portrait ─────────────────────────────────────────────────
  const ctx3 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR' })
  const p3 = await openGame(ctx3, errors)
  await p3.tap('[data-action="play"]')
  await p3.waitForSelector('[data-screen="story"].is-active', { timeout: 10_000 })
  await p3.tap('[data-action="story-close"]')
  await p3.waitForTimeout(800)
  s = await gameState(p3)
  if (s.mode !== 'playing') throw new Error(`portrait: expected playing, got ${s.mode}`)
  if (!(s.fov > 70)) throw new Error(`portrait: expected widened FOV, got ${s.fov.toFixed(1)}`)
  await p3.screenshot({ path: `${out}/15-phone-portrait.png` })
  console.log(`smoke: portrait ok, fov=${s.fov.toFixed(1)}`)
  await ctx3.close()

  if (errors.length) throw new Error(`console errors:\n  ${errors.join('\n  ')}`)
  await browser.close()
  cleanup()
  console.log(`smoke: OK — screenshots in ${out}/`)
} catch (err) {
  await fail(err?.message ?? String(err))
}
