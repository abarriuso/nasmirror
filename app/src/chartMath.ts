/**
 * The maths behind the speed chart, kept free of the DOM so all of it is
 * unit-tested: nice axis ticks, monotone curves through the samples,
 * critically damped easing and time-weighted averages.
 */

// ── Axes ──────────────────────────────────────────────────────────

const NICE_MANTISSAS = [1, 2, 2.5, 5]

/** The smallest of 1, 2, 2.5 or 5 × 10ⁿ that is at least `raw`. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  // The tolerance absorbs rounding in log10: niceStep(0.3) is 0.5, not 1.
  for (const m of NICE_MANTISSAS) if (m * magnitude >= raw * (1 - 1e-9)) return m * magnitude
  return 10 * magnitude
}

export interface Axis {
  /** The value at the top of the plot: `step × intervals`. */
  top: number
  /** The value between two gridlines. */
  step: number
  /** How many gridlines sit above the baseline. */
  intervals: number
}

/**
 * A scale from 0 up to a multiple of a nice step that fits `max` (at least
 * `minTop`). With nice steps at most 2.5× apart, 3 intervals at most means
 * 2 or 3 gridlines: 0 / 50 / 100 rather than 0 / 34 / 68 / 102.
 */
export function niceAxis(max: number, minTop: number, maxIntervals = 3): Axis {
  const span = Math.max(max, minTop)
  const step = niceStep(span / maxIntervals)
  const intervals = Math.max(1, Math.ceil(span / step - 1e-9))
  return { top: step * intervals, step, intervals }
}

/**
 * A scale with exactly `intervals` nice steps, so its gridlines fall on
 * those of another axis with the same number of intervals.
 */
export function alignedAxis(max: number, minTop: number, intervals: number): Axis {
  const step = niceStep(Math.max(max, minTop) / intervals)
  return { top: step * intervals, step, intervals }
}

/** formatBytes's units, 1024 apart. */
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

export interface ByteAxis extends Axis {
  /** The unit every label on the axis is given in, as formatBytes names it. */
  unit: string
  /** Bytes in one `unit`. */
  unitBytes: number
}

/**
 * A nice axis for bytes per second whose steps are nice in formatBytes's
 * units (1 MB = 1024² B), so the labels read "50 MB/s" and agree with
 * every other speed on screen.
 */
export function byteAxis(maxBytes: number, minTopBytes: number, maxIntervals = 3): ByteAxis {
  const span = Math.max(maxBytes, minTopBytes, 1)
  let k = 0
  while (k < BYTE_UNITS.length - 1 && span >= 1024 ** (k + 1)) k++
  const unitBytes = 1024 ** k
  const axis = niceAxis(span / unitBytes, 0, maxIntervals)
  return {
    top: axis.top * unitBytes,
    step: axis.step * unitBytes,
    intervals: axis.intervals,
    unit: BYTE_UNITS[k],
    unitBytes,
  }
}

/** A tick value without float noise or trailing zeros: 2.5, 0.25, 100. */
export function formatTick(value: number): string {
  return String(Number(value.toFixed(2)))
}

/** A tick on the data axis, in the axis's unit: "50 MB/s". */
export function formatByteTick(bytes: number, axis: ByteAxis): string {
  return `${formatTick(bytes / axis.unitBytes)} ${axis.unit}/s`
}

/** A count per second, short enough for an axis: "2.5/s", "58/s", "1.2k/s". */
export function formatPerSecond(perSec: number): string {
  if (!Number.isFinite(perSec) || perSec <= 0) return '0/s'
  if (perSec < 10) return `${Number(perSec.toFixed(1))}/s`
  if (perSec < 1000) return `${Math.round(perSec)}/s`
  return `${Number((perSec / 1000).toFixed(1))}k/s`
}

// ── Monotone curves ──────────────────────────────────────────────

/**
 * A monotone cubic Hermite spline through (ts[i], vs[i]), with tangents by
 * Steffen's method (1990), as d3's curveMonotoneX: the curve passes through
 * every sample and never overshoots between two of them, so a spike never
 * draws a dip below zero or a peak higher than the data.
 */
export interface MonotoneCurve {
  ts: readonly number[]
  vs: readonly number[]
  /** The curve's slope dv/dt at each sample. */
  ms: number[]
}

export function monotoneCurve(ts: readonly number[], vs: readonly number[]): MonotoneCurve {
  const n = Math.min(ts.length, vs.length)
  const ms = new Array<number>(n).fill(0)
  if (n < 2) return { ts, vs, ms }
  const secant = (i: number) => {
    const h = ts[i + 1] - ts[i]
    return h > 0 ? (vs[i + 1] - vs[i]) / h : 0
  }
  for (let i = 1; i < n - 1; i++) {
    const h0 = ts[i] - ts[i - 1]
    const h1 = ts[i + 1] - ts[i]
    const s0 = secant(i - 1)
    const s1 = secant(i)
    const p = h0 + h1 > 0 ? (s0 * h1 + s1 * h0) / (h0 + h1) : 0
    // Zero at a local extremum (secants of opposite sign), else the
    // smallest of the secants and the parabola's slope, bounded by 2×.
    ms[i] = (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p))
  }
  // One-sided at the ends; with Steffen's interior bound this stays monotone.
  ms[0] = n > 2 ? (3 * secant(0) - ms[1]) / 2 : secant(0)
  ms[n - 1] = n > 2 ? (3 * secant(n - 2) - ms[n - 2]) / 2 : secant(0)
  // Keep the end tangents' sign, or a flat end could start to sag.
  if (Math.sign(ms[0]) !== Math.sign(secant(0))) ms[0] = 0
  if (Math.sign(ms[n - 1]) !== Math.sign(secant(n - 2))) ms[n - 1] = 0
  return { ts, vs, ms }
}

/** The index i of the segment [ts[i], ts[i + 1]) that holds t, by bisection. */
export function segmentAt(ts: readonly number[], t: number): number {
  let lo = 0
  let hi = ts.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (ts[mid] <= t) lo = mid
    else hi = mid
  }
  return lo
}

export interface CurvePoint {
  value: number
  slope: number
}

/**
 * The curve's value and slope at time t. Before the first sample or after
 * the last it holds that sample's value: the chart never draws data it
 * does not have.
 */
export function curveAt(curve: MonotoneCurve, t: number): CurvePoint {
  const { ts, vs, ms } = curve
  const n = ts.length
  if (n === 0) return { value: 0, slope: 0 }
  if (t <= ts[0]) return { value: vs[0], slope: 0 }
  if (t >= ts[n - 1]) return { value: vs[n - 1], slope: 0 }
  const i = segmentAt(ts, t)
  const h = ts[i + 1] - ts[i]
  const u = (t - ts[i]) / h
  const u2 = u * u
  const u3 = u2 * u
  // Cubic Hermite basis and its derivative.
  const value =
    (2 * u3 - 3 * u2 + 1) * vs[i] +
    (u3 - 2 * u2 + u) * h * ms[i] +
    (-2 * u3 + 3 * u2) * vs[i + 1] +
    (u3 - u2) * h * ms[i + 1]
  const slope =
    ((6 * u2 - 6 * u) * vs[i] + (-6 * u2 + 6 * u) * vs[i + 1]) / h +
    (3 * u2 - 4 * u + 1) * ms[i] +
    (3 * u2 - 2 * u) * ms[i + 1]
  return { value, slope }
}

/**
 * The Bézier control points of the Hermite piece from (t0, v0) with slope
 * m0 to (t1, v1) with slope m1. Their times sit at thirds, so time runs
 * linearly along the curve and x never folds back.
 */
export function hermiteControls(
  t0: number,
  v0: number,
  m0: number,
  t1: number,
  v1: number,
  m1: number,
): [c1t: number, c1v: number, c2t: number, c2v: number] {
  const third = (t1 - t0) / 3
  return [t0 + third, v0 + third * m0, t1 - third, v1 - third * m1]
}

// ── Easing ────────────────────────────────────────────────────────

export interface Damped {
  value: number
  velocity: number
}

/**
 * One step of a critically damped spring toward `target`, solved exactly:
 * x(t) = (c + (v₀ + ωc)·t)·e^(−ωt) with c the distance left. It starts and
 * settles with zero velocity, so a scale change eases in and out instead
 * of lurching, and it is stable for any step: after a long one (a hidden
 * window) it has simply arrived.
 */
export function smoothDamp(state: Damped, target: number, smoothTimeSec: number, dtSec: number): Damped {
  if (dtSec <= 0) return state
  const omega = 2 / Math.max(1e-4, smoothTimeSec)
  const change = state.value - target
  const k = state.velocity + omega * change
  const decay = Math.exp(-omega * dtSec)
  const value = target + (change + k * dtSec) * decay
  const velocity = (state.velocity - omega * k * dtSec) * decay
  // Thrown past the target by a velocity left from an earlier one: stop there.
  if (change !== 0 && Math.sign(value - target) !== Math.sign(change)) return { value: target, velocity: 0 }
  return { value, velocity }
}

/** How far to move toward a target this frame for an exponential fade. */
export function fadeFactor(dtMs: number, timeConstantMs: number): number {
  return dtMs <= 0 ? 0 : 1 - Math.exp(-dtMs / timeConstantMs)
}

export interface FadingTick {
  value: number
  label: string
  /** 0 to 1. */
  opacity: number
}

/**
 * Gridlines that fade in and out as the axis's step changes, keyed by
 * value: a line the new step keeps (100 going from steps of 50 to 100)
 * stays put, the others cross-fade instead of popping.
 */
export function fadeTicks(
  ticks: readonly FadingTick[],
  wanted: readonly { value: number; label: string }[],
  factor: number,
): FadingTick[] {
  const next: FadingTick[] = []
  const kept = new Set<number>()
  for (const w of wanted) {
    const old = ticks.find((t) => t.value === w.value)
    kept.add(w.value)
    next.push({ value: w.value, label: w.label, opacity: (old?.opacity ?? 0) + (1 - (old?.opacity ?? 0)) * factor })
  }
  for (const t of ticks) {
    if (kept.has(t.value)) continue
    const opacity = t.opacity * (1 - factor)
    if (opacity > 0.02) next.push({ ...t, opacity })
  }
  return next
}

// ── Averages ──────────────────────────────────────────────────────

/**
 * The time-weighted mean of a rate over [from, to]. Each sample's rate is
 * its average over (ts[i - 1], ts[i]], so this is the amount moved divided
 * by the time covered, not a mean of samples that bunched-up events would
 * skew. Null when the samples cover none of the span.
 */
export function windowAverage(
  ts: readonly number[],
  vs: readonly number[],
  from: number,
  to: number,
): { mean: number; coveredMs: number } | null {
  let amount = 0
  let covered = 0
  for (let i = 1; i < ts.length; i++) {
    const overlap = Math.min(ts[i], to) - Math.max(ts[i - 1], from)
    if (overlap > 0) {
      amount += vs[i] * overlap
      covered += overlap
    }
  }
  return covered > 0 ? { mean: amount / covered, coveredMs: covered } : null
}

// ── Colour ────────────────────────────────────────────────────────

/** `color` (#rgb, #rrggbb, rgb() or rgba()) at the given opacity, as rgba(). */
export function withAlpha(color: string, alpha: number): string {
  const c = color.trim()
  let rgb: number[] | null = null
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c)
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join('') : hex[1]
    rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
  } else {
    const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(c)
    if (fn) rgb = [Number(fn[1]), Number(fn[2]), Number(fn[3])]
  }
  if (!rgb) return c
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.min(1, Math.max(0, alpha))})`
}
