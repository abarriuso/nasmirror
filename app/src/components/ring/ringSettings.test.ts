import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_RING_SETTINGS, fpsCap, framesPerDraw, loadRingSettings, saveRingSettings } from './ringSettings'

describe('framesPerDraw', () => {
  const at = (hz: number) => 1000 / hz

  it('draws every frame the display shows when not capped', () => {
    expect(framesPerDraw(fpsCap('display'), at(165))).toBe(1)
    expect(framesPerDraw(fpsCap('display'), at(60))).toBe(1)
  })

  it('skips whole frames to stay at or under the cap', () => {
    // 165 Hz capped at 60: every third frame, 55 a second.
    expect(framesPerDraw(60, at(165))).toBe(3)
    expect(framesPerDraw(60, at(144))).toBe(3)
    expect(framesPerDraw(60, at(120))).toBe(2)
    expect(framesPerDraw(30, at(165))).toBe(6)
    expect(framesPerDraw(30, at(60))).toBe(2)
  })

  it('does not halve a display that runs at the cap, give or take its timing', () => {
    expect(framesPerDraw(60, at(60))).toBe(1)
    expect(framesPerDraw(60, 16.9)).toBe(1)
    expect(framesPerDraw(60, at(59.94))).toBe(1)
  })

  it('draws every frame before the display has been timed', () => {
    expect(framesPerDraw(60, 0)).toBe(1)
    expect(framesPerDraw(60, Number.NaN)).toBe(1)
  })
})

describe('ring settings storage', () => {
  const store = new Map<string, string>()
  const stub = () =>
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    })

  afterEach(() => {
    store.clear()
    vi.unstubAllGlobals()
  })

  it('defaults to every display frame at normal quality', () => {
    stub()
    expect(loadRingSettings()).toEqual({ fps: 'display', quality: 'normal' })
    expect(DEFAULT_RING_SETTINGS).toEqual({ fps: 'display', quality: 'normal' })
  })

  it('keeps what was chosen', () => {
    stub()
    saveRingSettings({ fps: '30', quality: 'low' })
    expect(loadRingSettings()).toEqual({ fps: '30', quality: 'low' })
  })

  it('falls back field by field on unknown or broken values', () => {
    stub()
    store.set('nasmirror.ringSettings', JSON.stringify({ fps: '240', quality: 'high' }))
    expect(loadRingSettings()).toEqual({ fps: 'display', quality: 'high' })
    store.set('nasmirror.ringSettings', '{not json')
    expect(loadRingSettings()).toEqual(DEFAULT_RING_SETTINGS)
  })

  it('works where storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(loadRingSettings()).toEqual(DEFAULT_RING_SETTINGS)
    expect(() => saveRingSettings({ fps: '60', quality: 'normal' })).not.toThrow()
  })
})
