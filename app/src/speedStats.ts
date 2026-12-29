import type { SpeedSample } from './components/speedChartRenderer'

/** The copy's speed as a whole: on average, and at its fastest and slowest. */
export interface SpeedStats {
  /** Bytes moved over the time spent copying (not waking, connecting or comparing). */
  average: number
  /** The fastest and slowest stretch of `windowMs`; null for a copy too short to tell. */
  fastest: number | null
  slowest: number | null
  /** How long each stretch was. */
  windowMs: number
}

/** The stretch the fastest and slowest are read over: one sample is a burst, not a speed. */
export const STATS_WINDOW_MS = 5_000
/** For a long copy, whose older speed is kept in wider buckets, the stretch widens to this share of it. */
const WINDOW_SHARE = 1 / 500

/**
 * Average, fastest and slowest speed of a copy from its samples (each the
 * mean rate since the one before). Weighted by time, so samples that came
 * bunched do not count twice. Null before there are two samples.
 */
export function speedStats(samples: readonly SpeedSample[]): SpeedStats | null {
  const n = samples.length
  if (n < 2) return null
  const ts = samples.map((s) => s.tMs)
  // The amount moved by each sample's time: a(t) is linear between them.
  const amount = new Float64Array(n)
  for (let i = 1; i < n; i++) amount[i] = amount[i - 1] + samples[i].bytesPerSec * Math.max(0, ts[i] - ts[i - 1])
  const span = ts[n - 1] - ts[0]
  if (!(span > 0)) return null
  const windowMs = Math.max(STATS_WINDOW_MS, span * WINDOW_SHARE)
  const stats: SpeedStats = { average: amount[n - 1] / span, fastest: null, slowest: null, windowMs }
  // Too short for two stretches: the average says it all.
  if (span < 2 * windowMs) return stats

  // a(t) for any t, walking forward with the windows.
  let j = 0
  const amountAt = (t: number) => {
    while (j < n - 1 && ts[j + 1] < t) j++
    const k = Math.min(j + 1, n - 1)
    const dt = ts[k] - ts[j]
    return dt > 0 ? amount[j] + ((amount[k] - amount[j]) * (t - ts[j])) / dt : amount[j]
  }
  let fastest = -Infinity
  let slowest = Infinity
  // A stretch starting at each sample: every burst and every stall is seen.
  for (let i = 0; i < n && ts[i] + windowMs <= ts[n - 1]; i++) {
    const rate = (amountAt(ts[i] + windowMs) - amount[i]) / windowMs
    fastest = Math.max(fastest, rate)
    slowest = Math.min(slowest, rate)
  }
  stats.fastest = fastest
  stats.slowest = slowest
  return stats
}
