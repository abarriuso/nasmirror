import {
  alignedAxis,
  byteAxis,
  curveAt,
  fadeFactor,
  fadeTicks,
  formatByteTick,
  formatPerSecond,
  hermiteControls,
  monotoneCurve,
  segmentAt,
  smoothDamp,
  windowAverage,
  withAlpha,
  type Axis,
  type Damped,
  type FadingTick,
  type MonotoneCurve,
} from '../chartMath'
import { formatSpeed } from '../format'

export interface SpeedSample {
  /**
   * When the sample was taken, on the wall clock (Date.now()): the
   * backend's own timing, mapped onto it, so events that arrive bunched
   * still sit at their real spacing.
   */
  tMs: number
  bytesPerSec: number
  /**
   * Files copied plus things deleted per second: deletions and small files
   * keep robocopy busy while moving few bytes, and the bytes line alone
   * then lay flat as if nothing happened.
   */
  itemsPerSec: number
  /** How far the copy had got, from 0 to 1 (see `copyProgress`). */
  progress: number
  /** The file robocopy named last, and whether it was deleted rather than copied. */
  file?: string
  deleted?: boolean
}

/** Where the renderer writes the current values, beside the legend keys. */
export interface LegendValues {
  bytes: HTMLElement
  items: HTMLElement
  average: HTMLElement
}

export interface SpeedChartRenderer {
  destroy(): void
}

const WINDOW_MS = 60_000
/**
 * The right edge runs this far behind the clock. Samples come every
 * 200-350 ms and a curve segment's shape depends on the sample after its
 * end, so 800 ms means the segment being drawn is always final: the line
 * never bends after it has been drawn.
 */
const LAG_MS = 800
const MIN_BYTES_PER_SEC = 1024 * 1024
const MIN_ITEMS_PER_SEC = 10
const SCALE_SMOOTH_SEC = 0.35
const TICK_FADE_MS = 180
const PULSE_PERIOD_MS = 2200
const LEGEND_EVERY_MS = 250
const MIN_AVERAGE_MS = 3000
/** Seconds before now that get a time label; those inside get a gridline too. */
const TIME_TICKS_SEC = [60, 45, 30, 15, 0]
const FONT_PX = 11
const PAD_TOP = 10
const PAD_BOTTOM = 22
const LABEL_GAP = 8
const HEAD_RADIUS = 3.5

interface Theme {
  accent: string
  success: string
  muted: string
  border: string
  panel: string
  text: string
  font: string
}

interface Plot {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

interface Curves {
  samples: readonly SpeedSample[]
  ts: number[]
  bytes: MonotoneCurve
  items: MonotoneCurve
}

/** One axis as drawn: its 1/top eased toward the target, and its gridlines. */
interface AxisState {
  invTop: Damped
  ticks: FadingTick[]
}

interface Head {
  x: number
  y: number
  value: number
}

function readTheme(el: HTMLElement): Theme {
  const style = getComputedStyle(el)
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  return {
    accent: token('--accent', '#38bdf8'),
    success: token('--success', '#34d399'),
    muted: token('--muted', '#a1afc4'),
    border: token('--border', '#30363d'),
    panel: token('--panel', '#0d1117'),
    text: token('--text', '#e2e8f0'),
    font: style.fontFamily || 'system-ui, sans-serif',
  }
}

function buildCurves(samples: readonly SpeedSample[]): Curves {
  const ts = samples.map((s) => s.tMs)
  return {
    samples,
    ts,
    bytes: monotoneCurve(ts, samples.map((s) => s.bytesPerSec)),
    items: monotoneCurve(ts, samples.map((s) => s.itemsPerSec)),
  }
}

/**
 * The axis eased toward a new top. Sitting at its floor there is nothing on
 * screen to keep steady yet, so it snaps: gliding up from 1 MB/s would pin
 * the first real speed of a copy to the top for a moment.
 */
function easeAxis(state: AxisState, target: Axis, floorTop: number, dtSec: number, instant: boolean): Damped {
  if (instant || state.invTop.value >= 1 / floorTop) return { value: 1 / target.top, velocity: 0 }
  return smoothDamp(state.invTop, 1 / target.top, SCALE_SMOOTH_SEC, dtSec)
}

/** The gridlines above the baseline, one per step. */
function axisTicks(axis: Axis, label: (value: number) => string) {
  return Array.from({ length: axis.intervals }, (_, k) => {
    const value = axis.step * (k + 1)
    return { value, label: label(value) }
  })
}

/** y of a hairline centred on a device pixel, so it stays one pixel sharp. */
function crisp(y: number, dpr: number): number {
  return (Math.round(y * dpr) + 0.5) / dpr
}

/**
 * The curve from the last sample at or before the window's start to `now`,
 * as Bézier pieces between the real samples. The last piece is the same
 * cubic cut at `now`: a cubic is fixed by its values and slopes at two
 * points, so the piece ends exactly on the curve and grows without
 * changing shape. Null before the first sample is due.
 */
function traceCurve(
  curve: MonotoneCurve,
  from: number,
  now: number,
  xOf: (t: number) => number,
  yOf: (v: number) => number,
): { path: Path2D; startX: number; head: Head } | null {
  const { ts, vs, ms } = curve
  const n = ts.length
  if (n === 0 || ts[from] > now) return null
  const path = new Path2D()
  const startX = xOf(ts[from])
  path.moveTo(startX, yOf(vs[from]))
  let i = from
  for (; i < n - 1 && ts[i + 1] <= now; i++) {
    const [c1t, c1v, c2t, c2v] = hermiteControls(ts[i], vs[i], ms[i], ts[i + 1], vs[i + 1], ms[i + 1])
    path.bezierCurveTo(xOf(c1t), yOf(c1v), xOf(c2t), yOf(c2v), xOf(ts[i + 1]), yOf(vs[i + 1]))
  }
  let value = vs[n - 1]
  if (i < n - 1) {
    const end = curveAt(curve, now)
    const [c1t, c1v, c2t, c2v] = hermiteControls(ts[i], vs[i], ms[i], now, end.value, end.slope)
    path.bezierCurveTo(xOf(c1t), yOf(c1v), xOf(c2t), yOf(c2v), xOf(now), yOf(end.value))
    value = end.value
  } else {
    // The next sample is late: hold the last one rather than guess.
    path.lineTo(xOf(now), yOf(value))
  }
  return { path, startX, head: { x: xOf(now), y: yOf(value), value } }
}

function drawHead(
  ctx: CanvasRenderingContext2D,
  head: Head,
  plot: Plot,
  color: string,
  panel: string,
  radius: number,
  pulse: number | null,
) {
  const y = Math.max(plot.top, head.y)
  const glow = ctx.createRadialGradient(head.x, y, 0, head.x, y, radius * 4)
  glow.addColorStop(0, withAlpha(color, 0.45))
  glow.addColorStop(1, withAlpha(color, 0))
  ctx.fillStyle = glow
  ctx.beginPath()
  ctx.arc(head.x, y, radius * 4, 0, Math.PI * 2)
  ctx.fill()
  if (pulse !== null) {
    // A ring that eases out from the dot and fades: easeOutCubic.
    const p = 1 - (1 - pulse) ** 3
    ctx.strokeStyle = withAlpha(color, 0.55 * (1 - pulse) ** 2)
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.arc(head.x, y, radius + p * radius * 3.5, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.fillStyle = panel
  ctx.beginPath()
  ctx.arc(head.x, y, radius + 1.5, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(head.x, y, radius, 0, Math.PI * 2)
  ctx.fill()
}

const clockTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function drawTooltip(
  ctx: CanvasRenderingContext2D,
  theme: Theme,
  anchor: { x: number; y: number },
  bounds: { width: number; height: number },
  title: string,
  rows: { color: string; label: string; value: string }[],
) {
  const pad = 8
  const rowH = 17
  const swatch = 8
  ctx.font = `${FONT_PX}px ${theme.font}`
  const titleW = ctx.measureText(title).width
  const labelW = Math.max(...rows.map((r) => ctx.measureText(r.label).width))
  ctx.font = `600 ${FONT_PX}px ${theme.font}`
  const valueW = Math.max(...rows.map((r) => ctx.measureText(r.value).width))
  const w = Math.ceil(Math.max(titleW, swatch + 6 + labelW + 16 + valueW) + pad * 2)
  const h = pad * 2 + rowH * (rows.length + 1) - 4
  // Beside the pointer, on whichever side has room.
  let x = anchor.x + 14
  if (x + w > bounds.width - 2) x = anchor.x - 14 - w
  const y = Math.min(Math.max(2, anchor.y - h / 2), bounds.height - h - 2)

  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
  ctx.shadowBlur = 12
  ctx.shadowOffsetY = 4
  ctx.fillStyle = withAlpha(theme.panel, 0.94)
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, 6)
  ctx.fill()
  ctx.restore()
  ctx.strokeStyle = theme.border
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 6)
  ctx.stroke()

  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.font = `${FONT_PX}px ${theme.font}`
  ctx.fillStyle = theme.muted
  ctx.fillText(title, x + pad, y + pad + rowH / 2 - 2)
  rows.forEach((row, i) => {
    const cy = y + pad + rowH * (i + 1) + rowH / 2 - 2
    ctx.fillStyle = row.color
    ctx.beginPath()
    ctx.roundRect(x + pad, cy - swatch / 2, swatch, swatch, 2)
    ctx.fill()
    ctx.font = `${FONT_PX}px ${theme.font}`
    ctx.fillStyle = theme.muted
    ctx.textAlign = 'left'
    ctx.fillText(row.label, x + pad + swatch + 6, cy)
    ctx.font = `600 ${FONT_PX}px ${theme.font}`
    ctx.fillStyle = theme.text
    ctx.textAlign = 'right'
    ctx.fillText(row.value, x + w - pad, cy)
  })
}

/**
 * Draws the live speed chart on `canvas` in a requestAnimationFrame loop,
 * reading the samples through `getSamples` each frame, and writes the
 * current values into `legend`. Everything is drawn in CSS pixels on a
 * canvas sized to the device's pixels, so it stays sharp on any display.
 */
export function createSpeedChartRenderer(
  canvas: HTMLCanvasElement,
  legend: LegendValues,
  getSamples: () => readonly SpeedSample[],
): SpeedChartRenderer {
  const maybeCtx = canvas.getContext('2d')
  if (!maybeCtx) return { destroy() {} }
  const ctx: CanvasRenderingContext2D = maybeCtx
  const theme = readTheme(canvas)

  // Gutters wide enough for the widest label each axis can show, so the
  // plot never shifts sideways as the labels change.
  ctx.font = `${FONT_PX}px ${theme.font}`
  const gutterLeft = Math.ceil(ctx.measureText('1000 MB/s').width) + LABEL_GAP
  const gutterRight = Math.ceil(ctx.measureText('2.5k/s').width) + LABEL_GAP + 4

  let cssWidth = canvas.clientWidth
  let cssHeight = canvas.clientHeight
  const resizeObserver = new ResizeObserver(([entry]) => {
    cssWidth = entry.contentRect.width
    cssHeight = entry.contentRect.height
  })
  resizeObserver.observe(canvas)

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  let reducedMotion = motionQuery.matches
  const onMotionChange = () => {
    reducedMotion = motionQuery.matches
  }
  motionQuery.addEventListener('change', onMotionChange)

  let pointer: { x: number; y: number } | null = null
  // From the bounding box, in the same CSS pixels as the drawing: offsetX
  // can disagree with it under a scaled viewport.
  const onPointerMove = (e: PointerEvent) => {
    const box = canvas.getBoundingClientRect()
    pointer = { x: e.clientX - box.left, y: e.clientY - box.top }
  }
  const onPointerLeave = () => {
    pointer = null
  }
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerdown', onPointerMove)
  canvas.addEventListener('pointerleave', onPointerLeave)

  let curves: Curves | null = null
  const bytesAxis: AxisState = { invTop: { value: 1 / MIN_BYTES_PER_SEC, velocity: 0 }, ticks: [] }
  const itemsAxis: AxisState = { invTop: { value: 1 / MIN_ITEMS_PER_SEC, velocity: 0 }, ticks: [] }
  const bytesFloor = byteAxis(0, MIN_BYTES_PER_SEC).top
  const itemsFloor = alignedAxis(0, MIN_ITEMS_PER_SEC, 2).top
  let lastFrameMs: number | null = null
  let lastLegendMs = -Infinity
  let raf = 0

  const setLegend = (el: HTMLElement, text: string) => {
    if (el.textContent !== text) el.textContent = text
  }

  const frame = (frameMs: number) => {
    raf = requestAnimationFrame(frame)
    const dtMs = lastFrameMs === null ? 0 : frameMs - lastFrameMs
    lastFrameMs = frameMs

    const dpr = window.devicePixelRatio || 1
    const pxWidth = Math.round(cssWidth * dpr)
    const pxHeight = Math.round(cssHeight * dpr)
    if (canvas.width !== pxWidth || canvas.height !== pxHeight) {
      canvas.width = pxWidth
      canvas.height = pxHeight
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssWidth, cssHeight)

    const plot: Plot = {
      left: gutterLeft,
      top: PAD_TOP,
      right: cssWidth - gutterRight,
      bottom: cssHeight - PAD_BOTTOM,
      width: cssWidth - gutterLeft - gutterRight,
      height: cssHeight - PAD_TOP - PAD_BOTTOM,
    }
    if (plot.width <= 0 || plot.height <= 0) return

    const samples = getSamples()
    if (curves?.samples !== samples) curves = buildCurves(samples)
    const { ts } = curves
    const n = ts.length

    // With reduced motion the chart steps once a second instead of scrolling.
    const wallNow = Date.now()
    const now = reducedMotion ? Math.floor((wallNow - LAG_MS) / 1000) * 1000 : wallNow - LAG_MS
    const windowStart = now - WINDOW_MS
    const from = n > 0 ? segmentAt(ts, windowStart) : 0

    // Samples not drawn yet count too: the scale makes room for a peak
    // before it reaches the right edge. The curve never overshoots, so the
    // samples bound it.
    let maxBytes = 0
    let maxItems = 0
    for (let i = from; i < n; i++) {
      maxBytes = Math.max(maxBytes, samples[i].bytesPerSec)
      maxItems = Math.max(maxItems, samples[i].itemsPerSec)
    }
    const bytesTarget = byteAxis(maxBytes, MIN_BYTES_PER_SEC)
    // As many intervals as the data axis, so both share its gridlines.
    const itemsTarget = alignedAxis(maxItems, MIN_ITEMS_PER_SEC, bytesTarget.intervals)
    const dtSec = dtMs / 1000
    bytesAxis.invTop = easeAxis(bytesAxis, bytesTarget, bytesFloor, dtSec, reducedMotion)
    itemsAxis.invTop = easeAxis(itemsAxis, itemsTarget, itemsFloor, dtSec, reducedMotion)
    const fade = reducedMotion ? 1 : fadeFactor(dtMs, TICK_FADE_MS)
    bytesAxis.ticks = fadeTicks(bytesAxis.ticks, axisTicks(bytesTarget, (v) => formatByteTick(v, bytesTarget)), fade)
    itemsAxis.ticks = fadeTicks(itemsAxis.ticks, axisTicks(itemsTarget, formatPerSecond), fade)

    const xOf = (t: number) => plot.left + ((t - windowStart) / WINDOW_MS) * plot.width
    const yBytes = (v: number) => plot.bottom - v * bytesAxis.invTop.value * plot.height
    const yItems = (v: number) => plot.bottom - v * itemsAxis.invTop.value * plot.height

    // ── Grid and axes ──
    ctx.lineWidth = 1 / dpr
    ctx.font = `${FONT_PX}px ${theme.font}`
    ctx.textBaseline = 'middle'
    for (const sec of TIME_TICKS_SEC) {
      if (sec === 0 || sec === WINDOW_MS / 1000) continue
      const x = crisp(plot.right - (sec / (WINDOW_MS / 1000)) * plot.width, dpr)
      ctx.strokeStyle = withAlpha(theme.border, 0.35)
      ctx.beginPath()
      ctx.moveTo(x, plot.top)
      ctx.lineTo(x, plot.bottom)
      ctx.stroke()
    }
    for (const tick of bytesAxis.ticks) {
      const y = yBytes(tick.value)
      if (y < plot.top - 0.5) continue
      ctx.strokeStyle = withAlpha(theme.border, 0.7 * tick.opacity)
      ctx.beginPath()
      ctx.moveTo(plot.left, crisp(y, dpr))
      ctx.lineTo(plot.right, crisp(y, dpr))
      ctx.stroke()
      ctx.fillStyle = withAlpha(theme.accent, 0.8 * tick.opacity)
      ctx.textAlign = 'right'
      ctx.fillText(tick.label, plot.left - LABEL_GAP, y)
    }
    for (const tick of itemsAxis.ticks) {
      const y = yItems(tick.value)
      if (y < plot.top - 0.5) continue
      ctx.fillStyle = withAlpha(theme.success, 0.8 * tick.opacity)
      ctx.textAlign = 'left'
      ctx.fillText(tick.label, plot.right + LABEL_GAP + 4, y)
    }
    ctx.strokeStyle = theme.border
    ctx.beginPath()
    ctx.moveTo(plot.left, crisp(plot.bottom, dpr))
    ctx.lineTo(plot.right, crisp(plot.bottom, dpr))
    ctx.stroke()
    ctx.fillStyle = theme.muted
    ctx.textAlign = 'right'
    ctx.fillText('0', plot.left - LABEL_GAP, plot.bottom)
    ctx.textBaseline = 'alphabetic'
    for (const sec of TIME_TICKS_SEC) {
      const x = plot.right - (sec / (WINDOW_MS / 1000)) * plot.width
      ctx.textAlign = sec === WINDOW_MS / 1000 ? 'left' : sec === 0 ? 'right' : 'center'
      ctx.fillText(sec === 0 ? 'now' : `−${sec} s`, x, cssHeight - 6)
    }

    // ── Series ──
    const bytes = curves.bytes
    const items = curves.items
    const bytesTrace = traceCurve(bytes, from, now, xOf, yBytes)
    const itemsTrace = traceCurve(items, from, now, xOf, yItems)
    // Over the last minute, or as much of it as the copy has run; a few
    // seconds is no average yet.
    const covered = windowAverage(ts, bytes.vs, windowStart, now)
    const average = covered && covered.coveredMs >= MIN_AVERAGE_MS ? covered.mean : null
    ctx.save()
    ctx.beginPath()
    // A little above the top, so a line along it keeps its full width.
    ctx.rect(plot.left, plot.top - 3, plot.width, plot.height + 3)
    ctx.clip()
    if (bytesTrace) {
      const area = new Path2D(bytesTrace.path)
      area.lineTo(bytesTrace.head.x, plot.bottom)
      area.lineTo(bytesTrace.startX, plot.bottom)
      area.closePath()
      const fill = ctx.createLinearGradient(0, plot.top, 0, plot.bottom)
      fill.addColorStop(0, withAlpha(theme.accent, 0.32))
      fill.addColorStop(1, withAlpha(theme.accent, 0.02))
      ctx.fillStyle = fill
      ctx.fill(area)
    }
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    if (itemsTrace) {
      ctx.strokeStyle = withAlpha(theme.success, 0.9)
      ctx.lineWidth = 1.5
      ctx.stroke(itemsTrace.path)
    }
    if (bytesTrace) {
      ctx.shadowColor = withAlpha(theme.accent, 0.55)
      ctx.shadowBlur = 8 * dpr
      ctx.strokeStyle = theme.accent
      ctx.lineWidth = 2
      ctx.stroke(bytesTrace.path)
      ctx.shadowBlur = 0
    }
    if (average !== null) {
      const y = crisp(yBytes(average), dpr)
      ctx.setLineDash([4, 4])
      ctx.strokeStyle = withAlpha(theme.accent, 0.6)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(plot.left, y)
      ctx.lineTo(plot.right, y)
      ctx.stroke()
      ctx.setLineDash([])
    }
    ctx.restore()

    // ── Live heads ──
    if (itemsTrace) drawHead(ctx, itemsTrace.head, plot, theme.success, theme.panel, 2.5, null)
    if (bytesTrace) {
      const pulse = reducedMotion ? null : (frameMs % PULSE_PERIOD_MS) / PULSE_PERIOD_MS
      drawHead(ctx, bytesTrace.head, plot, theme.accent, theme.panel, HEAD_RADIUS, pulse)
    }

    // ── Hover: crosshair and tooltip ──
    if (pointer && pointer.x >= plot.left && pointer.x <= plot.right) {
      const t = windowStart + ((pointer.x - plot.left) / plot.width) * WINDOW_MS
      const x = crisp(pointer.x, dpr)
      ctx.strokeStyle = withAlpha(theme.muted, 0.5)
      ctx.lineWidth = 1 / dpr
      ctx.beginPath()
      ctx.moveTo(x, plot.top)
      ctx.lineTo(x, plot.bottom)
      ctx.stroke()
      const hasData = n > 0 && t >= ts[0]
      const b = hasData ? curveAt(bytes, t).value : null
      const it = hasData ? curveAt(items, t).value : null
      if (b !== null && it !== null) {
        for (const [y, color] of [
          [yItems(it), theme.success],
          [yBytes(b), theme.accent],
        ] as const) {
          ctx.fillStyle = theme.panel
          ctx.strokeStyle = color
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.arc(pointer.x, Math.max(plot.top, y), 3.5, 0, Math.PI * 2)
          ctx.fill()
          ctx.stroke()
        }
      }
      const agoSec = (wallNow - t) / 1000
      const ago = agoSec < 10 ? agoSec.toFixed(1) : Math.round(agoSec).toString()
      drawTooltip(ctx, theme, pointer, { width: cssWidth, height: cssHeight }, `${clockTime.format(t)} · ${ago} s ago`, [
        { color: theme.accent, label: 'Data', value: b === null ? '—' : formatSpeed(b) },
        { color: theme.success, label: 'Files', value: it === null ? '—' : formatPerSecond(it) },
      ])
    }

    // ── Legend: the values at the right edge, a few times a second ──
    if (frameMs - lastLegendMs >= LEGEND_EVERY_MS) {
      lastLegendMs = frameMs
      setLegend(legend.bytes, bytesTrace ? formatSpeed(bytesTrace.head.value) : '—')
      setLegend(legend.items, itemsTrace ? formatPerSecond(itemsTrace.head.value) : '—')
      setLegend(legend.average, average === null ? '—' : formatSpeed(average))
    }
  }

  raf = requestAnimationFrame(frame)

  return {
    destroy() {
      cancelAnimationFrame(raf)
      resizeObserver.disconnect()
      motionQuery.removeEventListener('change', onMotionChange)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerdown', onPointerMove)
      canvas.removeEventListener('pointerleave', onPointerLeave)
    },
  }
}
