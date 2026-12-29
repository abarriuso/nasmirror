import { describe, expect, it } from 'vitest'
import { STATS_WINDOW_MS, speedStats } from './speedStats'
import type { SpeedSample } from './components/speedChartRenderer'

const MB = 1024 ** 2
/** Samples every `stepMs` at the given rates (each the rate since the sample before). */
function run(rates: number[], stepMs = 500, startMs = 1_000_000): SpeedSample[] {
  return rates.map((bytesPerSec, i) => ({ tMs: startMs + i * stepMs, bytesPerSec, itemsPerSec: 0, progress: 0 }))
}

describe('speedStats', () => {
  it('needs two samples', () => {
    expect(speedStats([])).toBeNull()
    expect(speedStats(run([10 * MB]))).toBeNull()
  })

  it('gives the average of a steady copy, and the same fastest and slowest', () => {
    const s = speedStats(run(Array(61).fill(50 * MB)))!
    expect(s.average).toBeCloseTo(50 * MB)
    expect(s.fastest).toBeCloseTo(50 * MB)
    expect(s.slowest).toBeCloseTo(50 * MB)
    expect(s.windowMs).toBe(STATS_WINDOW_MS)
  })

  it('reads fastest and slowest over a stretch, not a single burst', () => {
    // 20 s at 100 MB/s, 10 s stalled, 20 s at 100 MB/s, one burst of 1 GB/s.
    const rates = [0, ...Array(40).fill(100 * MB), ...Array(20).fill(0), ...Array(40).fill(100 * MB), 1024 * MB]
    const s = speedStats(run(rates))!
    expect(s.slowest).toBeCloseTo(0)
    // The burst lasts half a second: spread over the 5 s stretch it counts a tenth.
    expect(s.fastest!).toBeLessThan(200 * MB)
    expect(s.fastest!).toBeGreaterThanOrEqual(100 * MB)
  })

  it('averages over the time spent, so bunched samples do not count twice', () => {
    // 10 s at 10 MB/s, then three samples a millisecond apart at 1 GB/s.
    const steady = run(Array(21).fill(10 * MB))
    const last = steady[steady.length - 1].tMs
    const bunched = [1, 2, 3].map((d) => ({ tMs: last + d, bytesPerSec: 1024 * MB, itemsPerSec: 0, progress: 0 }))
    const s = speedStats([...steady, ...bunched])!
    expect(s.average).toBeLessThan(11 * MB)
  })

  it('gives only the average for a copy shorter than two stretches', () => {
    const s = speedStats(run(Array(10).fill(20 * MB)))!
    expect(s.average).toBeCloseTo(20 * MB)
    expect(s.fastest).toBeNull()
    expect(s.slowest).toBeNull()
  })

  it('widens the stretch for a long copy', () => {
    // An hour, in 2 s buckets as the older history keeps it.
    const s = speedStats(run(Array(1801).fill(30 * MB), 2_000))!
    expect(s.windowMs).toBeCloseTo(3_600_000 / 500)
    expect(s.fastest).toBeCloseTo(30 * MB)
  })
})
