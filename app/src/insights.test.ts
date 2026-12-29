import { describe, expect, it } from 'vitest'
import { fillForecast, jobInsights, speedTrend } from './insights'
import type { HistoryEntry, Outcome, Profile } from './types'
import { emptyAdvanced, emptyRestic } from './types'

const NOW = new Date(2026, 11, 18, 12, 0, 0).getTime()
const D = 86_400_000
const GB = 1024 ** 3
const MB = 1024 ** 2

const job: Profile = {
  id: 'p',
  name: 'Photos',
  source: 'C:\\photos',
  destination: 'E:\\backup',
  mode: 'mirror',
  credentials: null,
  wake_on_lan: null,
  advanced: emptyAdvanced(),
  engine: 'robocopy',
  restic: emptyRestic(),
}

function stamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function run(
  agoDays: number,
  extra: Partial<HistoryEntry> = {},
  outcome: Outcome = 'success',
): HistoryEntry {
  return {
    id: `r-${agoDays}`,
    finished_at: stamp(NOW - agoDays * D),
    profile_id: 'p',
    profile_name: 'Photos',
    source: job.source,
    destination: job.destination,
    engine: 'robocopy',
    outcome,
    error: null,
    elapsed_secs: 100,
    files_copied: 10,
    bytes_copied: 0,
    has_log: true,
    copy_secs: null,
    free_bytes: null,
    total_bytes: null,
    ...extra,
  }
}

describe('fillForecast', () => {
  it('draws the line through the free space after each run', () => {
    // 10 GB a day less, 100 GB left: 10 days.
    const history = [0, 1, 2, 3].map((d) => run(d, { free_bytes: (100 + 10 * d) * GB }))
    const f = fillForecast(job, history, NOW)!
    expect(f.daysLeft).toBeCloseTo(10, 5)
    expect(f.perDay).toBeCloseTo(10 * GB, -3)
    expect(f.warn).toBe(true)
  })

  it('needs enough runs over enough days, and a disk that is filling', () => {
    expect(fillForecast(job, [run(0, { free_bytes: GB }), run(1, { free_bytes: 2 * GB })], NOW)).toBeNull()
    // Three runs within a day: noise.
    const sameDay = [0, 0.1, 0.2].map((d, i) => run(d, { free_bytes: (10 + i) * GB }))
    expect(fillForecast(job, sameDay, NOW)).toBeNull()
    // Getting emptier (old copies deleted): no forecast.
    const freeing = [0, 5, 10].map((d) => run(d, { free_bytes: (100 - d) * GB }))
    expect(fillForecast(job, freeing, NOW)).toBeNull()
  })

  it('ignores runs to another destination and long-gone ones', () => {
    const history = [
      run(0, { free_bytes: 100 * GB }),
      run(5, { free_bytes: 150 * GB }),
      run(10, { free_bytes: 999 * GB, destination: 'F:\\old' }),
      run(200, { free_bytes: 999 * GB }),
    ]
    // Two points left, plus the space free now: three.
    expect(fillForecast(job, history, NOW)).toBeNull()
    expect(fillForecast(job, history, NOW, 90 * GB)).not.toBeNull()
  })
})

describe('speedTrend', () => {
  function copy(agoDays: number, mbPerSec: number): HistoryEntry {
    return run(agoDays, { bytes_copied: 6 * GB, copy_secs: (6 * GB) / (mbPerSec * MB) })
  }

  it('flags copies that became much slower', () => {
    const history = [copy(0, 40), copy(1, 45), copy(2, 38), copy(3, 120), copy(4, 110), copy(5, 125)]
    const t = speedTrend(job, history)!
    expect(t.recent / MB).toBeCloseTo(40, 5)
    expect(t.before / MB).toBeCloseTo(120, 5)
  })

  it('says nothing for steady speeds, small copies or too few runs', () => {
    expect(speedTrend(job, [copy(0, 100), copy(1, 90), copy(2, 110), copy(3, 105), copy(4, 95)])).toBeNull()
    expect(speedTrend(job, [copy(0, 10), copy(1, 10), copy(2, 10), copy(3, 120)])).toBeNull()
    const small = [0, 1, 2].map((d) => run(d, { bytes_copied: 10 * MB, copy_secs: 100 }))
    expect(speedTrend(job, [...small, copy(3, 120), copy(4, 120), copy(5, 120)])).toBeNull()
  })
})

describe('jobInsights', () => {
  it('puts both into words', () => {
    const fill = [0, 10, 20].map((d) => run(d, { free_bytes: (100 + 2 * d) * GB }))
    const [line] = jobInsights(job, fill, NOW, null)
    expect(line).toEqual({ tone: 'warn', text: 'At this rate the destination is full in about 7 weeks' })
    expect(jobInsights(job, [], NOW, null)).toEqual([])
  })
})
