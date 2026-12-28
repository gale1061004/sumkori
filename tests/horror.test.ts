import { describe, expect, it } from 'vitest'
import { collect, createRun, formatClock, markCaught, markWon, stars, tick } from '../src/game/rules'
import { detectLocale, resolveLocale } from '../src/engine/i18n'
import { defaultSave, parseSave } from '../src/engine/save'
import en from '../src/i18n/en.json'
import ko from '../src/i18n/ko.json'

describe('horror rules', () => {
  it('win via markWon awards bonuses', () => {
    const s = markWon(createRun(3))
    expect(s.phase).toBe('won')
    expect(s.score).toBeGreaterThan(0)
    expect(stars(s)).toBeGreaterThanOrEqual(1)
  })
  it('caught loses with reason', () => {
    const s = markCaught(createRun(3))
    expect(s.phase).toBe('lost')
    expect(s.loseReason).toBe('caught')
  })
  it('diary collect does not auto-win before markWon', () => {
    let s = createRun(3)
    s = collect(s).state; s = collect(s).state; s = collect(s).state
    expect(s.collected).toBe(3)
    expect(s.phase).toBe('playing')
  })
  it('tick expires to lost/time', () => {
    const s0 = createRun(3); const s = tick({ ...s0, timeLeft: 0.01 }, 1)
    expect(s.phase).toBe('lost'); expect(s.loseReason).toBe('time')
  })
  it('clock formats', () => { expect(formatClock(65)).toBe('1:05') })
})

describe('locales ko/en', () => {
  it('detects korean', () => {
    expect(detectLocale(['ko-KR'])).toBe('ko')
    expect(detectLocale(['en-US'])).toBe('en')
    expect(resolveLocale('en', ['ko-KR'])).toBe('en')
    expect(resolveLocale('', ['ko-KR'])).toBe('ko')
  })
  it('dictionaries share keys', () => {
    expect(Object.keys(ko).sort()).toEqual(Object.keys(en).sort())
  })
})

describe('save', () => {
  it('defaults and difficulty parse', () => {
    expect(defaultSave().difficulty).toBe('normal')
    const p = parseSave(JSON.stringify({ version: 1, locale: 'ko', difficulty: 'hard' }))
    expect(p.locale).toBe('ko'); expect(p.difficulty).toBe('hard')
  })
})
