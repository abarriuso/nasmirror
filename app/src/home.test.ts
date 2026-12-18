import { describe, expect, it } from 'vitest'
import { activity, formatAgo, jobHealth, overview, parseStamp } from './home'
import type { HistoryEntry, Outcome, Profile } from './types'
import { emptyAdvanced, emptyRestic } from './types'

const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime()
const H = 3_600_000
const D = 24 * H

function profile(id: string): Profile {
  return {
    id,
    name: `Job ${id}`,
    source: 'C:\\a',
    destination: 'D:\\b',
    mode: 'mirror',
    credentials: null,
    wake_on_lan: null,
    advanced: emptyAdvanced(),
    engine: 'robocopy',
    restic: emptyRestic(),
  }
}

function stamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function run(id: string, agoMs: number, outcome: Outcome, bytes = 1000): HistoryEntry {
  return {
    id: `${id}-${agoMs}`,
    finished_at: stamp(NOW - agoMs),
    profile_id: id,
    profile_name: `Job ${id}`,
    source: '',
    destination: '',
    engine: 'robocopy',
    outcome,
    error: outcome === 'failed' ? 'No network' : null,
    elapsed_secs: 10,
    files_copied: 3,
    bytes_copied: bytes,
    has_log: true,
  }
}

describe('parseStamp and formatAgo', () => {
  it('reads the history stamp in local time', () => {
    expect(parseStamp('2026-12-18 12:00:00')).toBe(NOW)
    expect(parseStamp('nope')).toBeNaN()
  })
  it('says how long ago in words', () => {
    expect(formatAgo(10_000)).toBe('just now')
    expect(formatAgo(5 * 60_000)).toBe('5 min ago')
    expect(formatAgo(3 * H)).toBe('3 h ago')
    expect(formatAgo(30 * H)).toBe('yesterday')
    expect(formatAgo(5 * D)).toBe('5 days ago')
    expect(formatAgo(30 * D)).toBe('4 weeks ago')
  })
})

describe('jobHealth', () => {
  it('is idle when the job never ran', () => {
    expect(jobHealth(profile('a'), [], NOW).tone).toBe('idle')
  })
  it('is ok after a recent good run', () => {
    const h = jobHealth(profile('a'), [run('a', 2 * H, 'success')], NOW)
    expect(h.tone).toBe('ok')
    expect(h.status).toBe('Backed up 2 h ago')
  })
  it('is an error when the last run failed, with the reason', () => {
    const h = jobHealth(profile('a'), [run('a', H, 'failed'), run('a', D, 'success')], NOW)
    expect(h.tone).toBe('error')
    expect(h.detail).toBe('No network')
  })
  it('is overdue past twice its usual gap', () => {
    const daily = [5, 6, 7, 8, 9].map((d) => run('a', d * D, 'success'))
    const h = jobHealth(profile('a'), daily, NOW)
    expect(h.stale).toBe(true)
    expect(h.tone).toBe('warn')
  })
  it('is not overdue when it runs weekly and ran 6 days ago', () => {
    const weekly = [6, 13, 20, 27].map((d) => run('a', d * D, 'success'))
    expect(jobHealth(profile('a'), weekly, NOW).stale).toBe(false)
  })
  it('keeps the strip oldest to newest', () => {
    const h = jobHealth(profile('a'), [run('a', H, 'success'), run('a', D, 'failed')], NOW)
    expect(h.strip.map((e) => e.outcome)).toEqual(['failed', 'success'])
  })
})

describe('activity and overview', () => {
  it('buckets runs into days ending today', () => {
    const days = activity([run('a', H, 'success', 500), run('a', 2 * D, 'failed', 0)], NOW, 7)
    expect(days).toHaveLength(7)
    expect(days[6].bytes).toBe(500)
    expect(days[4].failed).toBe(1)
    expect(days[4].tone).toBe('error')
  })
  it('names the one job that failed', () => {
    const ps = [profile('a'), profile('b')]
    const o = overview(ps, [run('a', H, 'failed'), run('b', H, 'success')], NOW)
    expect(o.tone).toBe('error')
    expect(o.headline).toBe('Job a needs attention')
  })
  it('says all is well when it is', () => {
    const o = overview([profile('a')], [run('a', H, 'success', 2048)], NOW)
    expect(o.headline).toBe('Everything is backed up')
    expect(o.bytesWeek).toBe(2048)
  })
})
