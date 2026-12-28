// 멀티 E2E: 서버 + 두 브라우저. 방 생성→팀코드 참가→채팅→술래 선택→라운드 시작→포즈 동기화.
import { chromium } from 'playwright'
import { createMultiplayerServer } from '../server/authoritative_server.mjs'

const exe = process.env.CHROMIUM_PATH
const srv = createMultiplayerServer()
const port = await srv.listen(0)
const base = `http://127.0.0.1:${port}`
console.log('multi smoke server on', base)

const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] })
async function page(name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const p = await ctx.newPage()
  p.on('pageerror', e => console.log(`[${name}] pageerror:`, e.message))
  await p.goto(base, { waitUntil: 'domcontentloaded' })
  await p.waitForSelector('[data-screen="title"].is-active', { timeout: 30000 })
  return p
}
const fails = []
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) fails.push(name) }

try {
  const a = await page('A')
  const b = await page('B')
  await a.click('[data-action="multiplayer"]')
  await b.click('[data-action="multiplayer"]')
  await a.waitForSelector('.mp-panel', { timeout: 10000 })
  await a.waitForSelector('[data-mp="status"]', { timeout: 10000 })
  await a.waitForTimeout(1500)
  const statusA = await a.textContent('[data-mp="status"]')
  check('A connected to server', /연결됨/.test(statusA ?? ''), statusA ?? '')

  // A 방 생성
  await a.fill('[data-mp="create-name"]', '멀티 테스트 방')
  await a.click('[data-mp-action="create"]')
  await a.waitForSelector('[data-mp="room-body"] .mp-code', { timeout: 10000 })
  const code = (await a.textContent('[data-mp="room-body"] .mp-code'))?.trim() ?? ''
  check('A created room code', /^[0-9A-F]{6}$/.test(code), code)

  // B 팀코드로 참가
  await b.fill('[data-mp="join-code"]', code)
  await b.click('[data-mp-action="join-code"]')
  await b.waitForFunction(() => document.querySelectorAll('.mp-members li').length >= 2, null, { timeout: 10000 })
  check('B joined by team code', true)

  // 텍스트 채팅
  await a.fill('[data-mp="chat-input"]', '안녕 밥!')
  await a.press('[data-mp="chat-input"]', 'Enter')
  await b.waitForFunction(() => document.body.innerText.includes('안녕 밥'), null, { timeout: 10000 })
  check('text chat A->B', true)

  // 방장(A)이 B를 술래로 선택 — B 멤버 행의 버튼
  const seekerBtns = a.locator('.mp-members li button')
  const n = await seekerBtns.count()
  check('host sees seeker button', n >= 1, `buttons=${n}`)
  if (n >= 1) await seekerBtns.first().click()
  await b.waitForFunction(() => document.body.innerText.includes('술래'), null, { timeout: 10000 })
  check('host set seeker visible to B', true)

  // 라운드 시작 → 두 브라우저 모두 HUD로 전환 + 포즈 동기화
  await a.click('[data-mp-action="start"]')
  await a.waitForSelector('[data-screen="hud"].is-active', { timeout: 15000 })
  await b.waitForSelector('[data-screen="hud"].is-active', { timeout: 15000 })
  check('both entered round HUD', true)
  await a.waitForTimeout(1200)
  const remoteCount = await a.evaluate(() => (window).__game?.game?.remotes?.count ?? -1)
  const remoteCountB = await b.evaluate(() => (window).__game?.game?.remotes?.count ?? -1)
  check('remote players rendered', remoteCount >= 1 && remoteCountB >= 1, `A=${remoteCount} B=${remoteCountB}`)

  await a.screenshot({ path: 'shots/multi-a.png' })
  await b.screenshot({ path: 'shots/multi-b.png' })
  await a.close(); await b.close()
} catch (e) {
  console.error('FAIL exception', e.message)
  fails.push('exception')
} finally {
  await browser.close().catch(() => {})
  await srv.close()
}
console.log(fails.length ? `\n${fails.length} FAILURES` : '\nmulti smoke: OK')
process.exit(fails.length ? 1 : 0)
