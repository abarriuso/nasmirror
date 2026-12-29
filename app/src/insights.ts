import { formatSpeed } from './format'
import { parseStamp, runsOf } from './home'
import type { HistoryEntry, Profile } from './types'

const DAY_MS = 86_400_000

/** Runs looked at for how fast the destination fills: about the last three months. */
const FILL_WINDOW_MS = 90 * DAY_MS
/** Fewer points, or a shorter span, and the trend is noise. */
const FILL_MIN_POINTS = 3
const FILL_MIN_SPAN_MS = 3 * DAY_MS
/** Further off than this, a forecast is not worth a line on the card. */
const FILL_SHOWN_DAYS = 365
/** Sooner than this, it is a warning. */
const FILL_WARN_DAYS = 60

/** Only copies large and long enough say how fast the disk is. */
const SPEED_MIN_BYTES = 512 * 1024 ** 2
const SPEED_MIN_SECS = 20
/** The latest copies against the ones before them. */
const SPEED_RECENT = 3
const SPEED_BEFORE = 10
/** Under this share of its usual speed, the destination has become slow. */
const SPEED_SLOW = 0.5

export interface FillForecast {
  /** Days until the destination is full, at the rate it has been filling. */
  daysLeft: number
  /** Bytes a day it has been filling. */
  perDay: number
  warn: boolean
}

export interface SpeedTrend {
  /** Bytes a second of the latest copies, and of the ones before (medians). */
  recent: number
  before: number
}

export interface Insight {
  tone: 'info' | 'warn'
  text: string
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * When the destination will be full, from its free space at the end of each
 * run (a least-squares line through them), or null while there is too
 * little to go on or it is not filling. `now` and `freeNow` add the space
 * free at this moment, when known.
 */
export function fillForecast(
  p: Profile,
  history: readonly HistoryEntry[],
  now: number,
  freeNow: number | null = null,
): FillForecast | null {
  const points = runsOf(p, history)
    .filter((e) => e.free_bytes != null && e.destination === p.destination)
    .map((e) => ({ t: parseStamp(e.finished_at), free: e.free_bytes! }))
    .filter((pt) => Number.isFinite(pt.t) && now - pt.t <= FILL_WINDOW_MS)
  if (freeNow !== null) points.push({ t: now, free: freeNow })
  if (points.length < FILL_MIN_POINTS) return null
  const first = Math.min(...points.map((pt) => pt.t))
  const last = Math.max(...points.map((pt) => pt.t))
  if (last - first < FILL_MIN_SPAN_MS) return null
  const meanT = points.reduce((s, pt) => s + pt.t, 0) / points.length
  const meanF = points.reduce((s, pt) => s + pt.free, 0) / points.length
  let num = 0
  let den = 0
  for (const pt of points) {
    num += (pt.t - meanT) * (pt.free - meanF)
    den += (pt.t - meanT) ** 2
  }
  const perMs = num / den
  if (!(perMs < 0)) return null
  // From the latest point: the room left now, not the line's average.
  const latest = points.reduce((a, b) => (b.t > a.t ? b : a))
  const daysLeft = latest.free / -perMs / DAY_MS
  return { daysLeft, perDay: -perMs * DAY_MS, warn: daysLeft < FILL_WARN_DAYS }
}

/**
 * Whether copies to the destination have become much slower than they were:
 * a disk starting to fail, a cable or port that dropped to a slower speed,
 * a network link gone bad. Null when they have not, or there are not enough
 * large copies to tell.
 */
export function speedTrend(p: Profile, history: readonly HistoryEntry[]): SpeedTrend | null {
  const speeds = runsOf(p, history)
    .filter(
      (e) =>
        e.destination === p.destination &&
        (e.outcome === 'success' || e.outcome === 'success_with_mismatches') &&
        e.copy_secs != null &&
        e.copy_secs >= SPEED_MIN_SECS &&
        e.bytes_copied >= SPEED_MIN_BYTES,
    )
    .map((e) => e.bytes_copied / e.copy_secs!)
  if (speeds.length < SPEED_RECENT + 2) return null
  const recent = median(speeds.slice(0, SPEED_RECENT))
  const before = median(speeds.slice(SPEED_RECENT, SPEED_RECENT + SPEED_BEFORE))
  return recent < before * SPEED_SLOW ? { recent, before } : null
}

function inTime(days: number): string {
  if (days < 1.5) return 'within a day'
  if (days < 14) return `in about ${Math.round(days)} days`
  if (days < 60) return `in about ${Math.round(days / 7)} weeks`
  return `in about ${Math.round(days / 30)} months`
}

/** What the job's history says about its destination, for its card. */
export function jobInsights(
  p: Profile,
  history: readonly HistoryEntry[],
  now: number,
  freeNow: number | null,
): Insight[] {
  const out: Insight[] = []
  const fill = fillForecast(p, history, now, freeNow)
  if (fill && fill.daysLeft <= FILL_SHOWN_DAYS) {
    out.push({
      tone: fill.warn ? 'warn' : 'info',
      text: `At this rate the destination is full ${inTime(fill.daysLeft)}`,
    })
  }
  const slow = speedTrend(p, history)
  if (slow) {
    out.push({
      tone: 'warn',
      text: `Copies have slowed to ${formatSpeed(slow.recent)} from ${formatSpeed(slow.before)}: the disk or its connection may be failing`,
    })
  }
  return out
}
