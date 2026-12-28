// 두 WebSocket 클라이언트로 방 생성·팀코드 참가·채팅·술래 선택·상점·잡기 검증.
import { createMultiplayerServer, BUILD } from './authoritative_server.mjs'
import WebSocket from 'ws'

function client(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    const c = { ws, msgs: [], waiters: [] }
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString())
      c.msgs.push(m)
      c.waiters = c.waiters.filter(w => { if (w.pred(m)) { w.resolve(m); return false } return true })
    })
    ws.on('open', () => resolve(c))
    ws.on('error', reject)
  })
}
const waitFor = (c, pred, timeout = 4000, from = 0) => new Promise((resolve, reject) => {
  const found = c.msgs.slice(from).find(pred)
  if (found) return resolve(found)
  const w = { pred, resolve }
  c.waiters.push(w)
  setTimeout(() => reject(new Error('timeout waiting for message')), timeout)
})
const send = (c, obj) => c.ws.send(JSON.stringify(obj))

async function main() {
  const srv = createMultiplayerServer()
  const port = await srv.listen(0)
  const failures = []
  const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!cond) failures.push(name) }
  try {
    const a = await client(port)
    const b = await client(port)
    send(a, { t: 'hello', build: BUILD, token: 'tok-alice-123456', name: '앨리스' })
    send(b, { t: 'hello', build: BUILD, token: 'tok-bob-1234567', name: '밥' })
    const wa = await waitFor(a, m => m.t === 'welcome')
    const wb = await waitFor(b, m => m.t === 'welcome')
    check('welcome', wa.token === 'tok-alice-123456' && wb.token === 'tok-bob-1234567')

    // 방 생성 (앨리스=방장)
    send(a, { t: 'create_room', name: '비밀 복도', private: false, password: '' })
    const joined = await waitFor(a, m => m.t === 'joined')
    const code = joined.code
    check('create_room code', /^[0-9A-F]{6}$/.test(code), code)
    await waitFor(a, m => m.t === 'room' && m.room.code === code)

    // 팀코드로 참가 (밥)
    send(b, { t: 'join_room', code, password: '' })
    const jb = await waitFor(b, m => m.t === 'joined')
    check('join by team code', jb.code === code)
    const roomMsg = await waitFor(b, m => m.t === 'room' && m.room.members.length === 2)
    check('room snapshot 2 members', roomMsg.room.members.length === 2)

    // 방 목록
    send(b, { t: 'list_rooms' })
    const list = await waitFor(b, m => m.t === 'rooms')
    check('list_rooms', list.rooms.some(r => r.code === code))

    // 텍스트 채팅
    send(a, { t: 'chat', text: '안녕 밥!' })
    const chat = await waitFor(b, m => m.t === 'chat' && m.text.includes('안녕'))
    check('text chat relay', !!chat)

    // 방장이 아닌 밥은 술래를 못 바꾼다
    send(b, { t: 'set_seeker', memberToken: 'tok-bob-1234567' })
    await waitFor(b, m => m.t === 'error' && m.error === 'host_only')
    check('non-host set_seeker rejected', true)

    // 방장이 밥을 술래로 선택
    send(a, { t: 'set_seeker', memberToken: 'tok-bob-1234567' })
    const seekerRoom = await waitFor(b, m => m.t === 'room' && m.room.seekerToken === 'tok-bob-1234567')
    check('host sets seeker', !!seekerRoom)

    // 상점: 구매 + 장착 (서버 장부)
    send(a, { t: 'shop_buy', itemId: 'flash-red' })
    const shop = await waitFor(a, m => m.t === 'shop' && m.owned.includes('flash-red'))
    check('shop buy', shop.coins === 200 && shop.owned.includes('flash-red'), `coins=${shop.coins}`)
    send(a, { t: 'shop_equip', itemId: 'flash-red' })
    const eq = await waitFor(a, m => m.t === 'shop' && m.equipped.flashlight === '#ff3b30')
    check('shop equip', !!eq)

    // 라운드 시작 + 포즈 중계 + 잡기 검증
    send(a, { t: 'start_round' })
    await waitFor(b, m => m.t === 'round_started')
    send(a, { t: 'pose', seq: 1, pose: { x: 0, y: 1, z: 0, yaw: 0, hidden: false, speed: 0 } })
    send(b, { t: 'pose', seq: 1, pose: { x: 1, y: 1, z: 0, yaw: 0, hidden: false, speed: 0 } })
    const poseSeen = await waitFor(b, m => m.t === 'pose' && m.from === 'tok-alice-123456')
    check('pose relay', !!poseSeen)
    // 술래(밥)가 앨리스를 잡기 주장 — 거리 1m라 서버가 인정해야 한다
    send(b, { t: 'catch', victimToken: 'tok-alice-123456' })
    const caught = await waitFor(a, m => m.t === 'caught' && m.victim === 'tok-alice-123456')
    check('catch validated by server', !!caught)
    // 먼 거리 잡기는 거부
    // 속도를 통과하는 단계 이동으로 앨리스를 멀리 보낸 뒤 잡기 주장
    for (let i = 1; i <= 10; i++) {
      send(a, { t: 'pose', seq: 1 + i, pose: { x: i * 2, y: 1, z: i * 2, yaw: 0, hidden: false, speed: 0 } })
      await new Promise(r => setTimeout(r, 260))
    }
    send(b, { t: 'catch', victimToken: 'tok-alice-123456' })
    await waitFor(b, m => m.t === 'error' && m.error === 'catch_rejected')
    check('far catch rejected', true)

    // 잘못된 빌드는 거부
    const c = await client(port)
    send(c, { t: 'hello', build: 'wrong', token: 'tok-carol-12345', name: '캐럴' })
    const err = await waitFor(c, m => m.t === 'error' && m.error === 'build_mismatch')
    check('build mismatch rejected', !!err)
    c.ws.close()

    // 비밀번호 방: 틀린 비밀번호 거부
    send(a, { t: 'leave_room' })
    await new Promise(r => setTimeout(r, 120))
    const markA = a.msgs.length
    send(a, { t: 'create_room', name: '잠긴 방', private: true, password: '1234' })
    const locked = await waitFor(a, m => m.t === 'joined', 4000, markA)
    send(b, { t: 'leave_room' })
    await new Promise(r => setTimeout(r, 120))
    const markB = b.msgs.length
    send(b, { t: 'join_room', code: locked.code, password: '0000' })
    await waitFor(b, m => m.t === 'error' && m.error === 'wrong_password', 4000, markB)
    check('wrong password rejected', true)
    const markB2 = b.msgs.length
    send(b, { t: 'join_room', code: locked.code, password: '1234' })
    await waitFor(b, m => m.t === 'joined', 4000, markB2)
    check('correct password joins', true)

    a.ws.close(); b.ws.close()
  } catch (e) {
    console.error('FAIL exception', e)
    failures.push('exception')
  } finally {
    await srv.close()
  }
  console.log(failures.length ? `\n${failures.length} FAILURES` : '\nALL PASS')
  process.exit(failures.length ? 1 : 0)
}
main()
