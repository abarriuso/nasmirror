import type { HistoryEntry, Profile } from './types'
import { OUTCOME } from './outcomes'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** A job not backed up for this long is stale, whatever its rhythm. */
const STALE_MIN_MS = 3 * DAY
/** Unless it usually runs less often: then twice its usual gap. */
const STALE_DEFAULT_MS = 7 * DAY
/** Runs shown on each job's strip. */
export const STRIP_RUNS = 14
/** Days on the activity chart. */
export const ACTIVITY_DAYS = 30

export type Tone = 'ok' | 'warn' | 'error' | 'idle'

/** "2026-12-17 14:05:09" (local time) as ms; NaN when it is not one. */
export function parseStamp(stamp: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(stamp)
  if (!m) return NaN
  const [, y, mo, d, h, mi, s] = m
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0)).getTime()
}

/** "just now", "12 min ago", "3 h ago", "yesterday", "5 days ago", "6 weeks ago". */
export function formatAgo(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return 'just now'
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min} min ago`
  const h = Math.floor(ms / HOUR)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(ms / DAY)
  if (d === 1) return 'yesterday'
  if (d < 14) return `${d} days ago`
  return `${Math.floor(d / 7)} weeks ago`
}

/** The tone of a run: a run with no outcome (an old log) says nothing. */
export function toneOf(e: HistoryEntry | undefined): Tone {
  return e?.outcome ? OUTCOME[e.outcome].tone : 'idle'
}

/** The runs of a job, newest first: by id, or by name for entries written before ids. */
export function runsOf(p: Profile, history: readonly HistoryEntry[]): HistoryEntry[] {
  return history.filter((e) => (e.profile_id ? e.profile_id === p.id : e.profile_name === p.name))
}

export interface JobHealth {
  /** ok: backed up and on time; warn: the last run had trouble, or it is overdue; error: the last run failed. */
  tone: Tone
  /** One line on where the job stands: "Backed up 2 h ago", "Failed 3 h ago". */
  status: string
  /** Why, when it is not ok. */
  detail: string | null
  /** The last run that copied (or found nothing to copy). */
  lastGood: HistoryEntry | undefined
  last: HistoryEntry | undefined
  /** Oldest to newest, at most STRIP_RUNS. */
  strip: HistoryEntry[]
  /** Overdue: no good run for longer than the job's rhythm allows. */
  stale: boolean
}

function medianGap(times: number[]): number | null {
  if (times.length < 3) return null
  const gaps = times
    .slice(1)
    .map((t, i) => times[i] - t)
    .filter((g) => g > 0)
    .sort((a, b) => a - b)
  return gaps.length ? gaps[Math.floor(gaps.length / 2)] : null
}

export function jobHealth(p: Profile, history: readonly HistoryEntry[], now: number): JobHealth {
  const runs = runsOf(p, history).filter((e) => e.outcome)
  const last = runs[0]
  const lastGood = runs.find((e) => toneOf(e) === 'ok' || e.outcome === 'completed_with_errors')
  const strip = runs.slice(0, STRIP_RUNS).reverse()
  if (!last) {
    return { tone: 'idle', status: 'Never run', detail: null, lastGood, last, strip, stale: false }
  }
  const gap = medianGap(runs.map((e) => parseStamp(e.finished_at)))
  const allowed = gap ? Math.max(STALE_MIN_MS, gap * 2) : STALE_DEFAULT_MS
  const sinceGood = lastGood ? now - parseStamp(lastGood.finished_at) : Infinity
  const stale = sinceGood > allowed
  const lastTone = toneOf(last)
  const ago = formatAgo(now - parseStamp(last.finished_at))
  if (lastTone === 'error') {
    return {
      tone: 'error',
      status: `${OUTCOME[last.outcome!].label} ${ago}`,
      detail: last.error ?? (lastGood ? `Last backed up ${formatAgo(sinceGood)}` : 'Never backed up'),
      lastGood,
      last,
      strip,
      stale,
    }
  }
  if (lastTone === 'warn') {
    return {
      tone: 'warn',
      status: `${OUTCOME[last.outcome!].label} ${ago}`,
      detail: last.error,
      lastGood,
      last,
      strip,
      stale,
    }
  }
  if (stale) {
    return {
      tone: 'warn',
      status: `Backed up ${formatAgo(sinceGood)}`,
      detail: 'Overdue: it usually runs more often',
      lastGood,
      last,
      strip,
      stale,
    }
  }
  return { tone: 'ok', status: `Backed up ${ago}`, detail: null, lastGood, last, strip, stale }
}

export interface DayActivity {
  /** Midnight of the day, local time. */
  start: number
  bytes: number
  runs: number
  failed: number
  /** The worst tone of the day's runs. */
  tone: Tone
}

const RANK: Record<Tone, number> = { idle: 0, ok: 1, warn: 2, error: 3 }

/** What was copied each day, oldest first, ending today. */
export function activity(history: readonly HistoryEntry[], now: number, days = ACTIVITY_DAYS): DayActivity[] {
  const today = new Date(now)
  const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const out: DayActivity[] = []
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(midnight)
    d.setDate(d.getDate() - i)
    out.push({ start: d.getTime(), bytes: 0, runs: 0, failed: 0, tone: 'idle' })
  }
  const first = out[0].start
  for (const e of history) {
    const t = parseStamp(e.finished_at)
    if (!(t >= first) || !e.outcome) continue
    let i = out.length - 1
    while (i > 0 && out[i].start > t) i--
    const day = out[i]
    const tone = toneOf(e)
    day.bytes += e.bytes_copied
    day.runs++
    if (tone === 'error') day.failed++
    if (RANK[tone] > RANK[day.tone]) day.tone = tone
  }
  return out
}

export interface Overview {
  tone: Tone
  headline: string
  /** Jobs that need a look, worst first. */
  attention: { profile: Profile; health: JobHealth }[]
  lastBackup: HistoryEntry | undefined
  bytesWeek: number
  runsMonth: number
  goodMonth: number
}

export function overview(profiles: readonly Profile[], history: readonly HistoryEntry[], now: number): Overview {
  const healths = profiles.map((profile) => ({ profile, health: jobHealth(profile, history, now) }))
  const attention = healths
    .filter((h) => h.health.tone === 'error' || h.health.tone === 'warn')
    .sort((a, b) => RANK[b.health.tone] - RANK[a.health.tone])
  const ran = healths.filter((h) => h.health.last)
  const lastBackup = history.find((e) => toneOf(e) === 'ok' || e.outcome === 'completed_with_errors')
  const weekAgo = now - 7 * DAY
  const monthAgo = now - ACTIVITY_DAYS * DAY
  let bytesWeek = 0
  let runsMonth = 0
  let goodMonth = 0
  for (const e of history) {
    const t = parseStamp(e.finished_at)
    if (t >= weekAgo) bytesWeek += e.bytes_copied
    if (t >= monthAgo && e.outcome) {
      runsMonth++
      if (toneOf(e) === 'ok') goodMonth++
    }
  }
  const failing = attention.filter((a) => a.health.tone === 'error')
  let tone: Tone
  let headline: string
  if (ran.length === 0) {
    tone = 'idle'
    headline = profiles.length === 1 ? 'Ready for its first backup' : 'Ready for the first backups'
  } else if (failing.length > 0) {
    tone = 'error'
    headline =
      failing.length === 1
        ? `${failing[0].profile.name} needs attention`
        : `${failing.length} jobs need attention`
  } else if (attention.length > 0) {
    tone = 'warn'
    headline =
      attention.length === 1 ? `${attention[0].profile.name} needs a look` : `${attention.length} jobs need a look`
  } else {
    tone = 'ok'
    headline = ran.length === profiles.length ? 'Everything is backed up' : 'Backed up, but some jobs never ran'
  }
  return { tone, headline, attention, lastBackup, bytesWeek, runsMonth, goodMonth }
}
