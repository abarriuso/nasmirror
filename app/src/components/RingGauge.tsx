import { memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createRingRenderer, webglAvailable, type RingRenderer, type RingSpot } from './ring/ringRenderer'
import type { SpeedSample } from './speedChartRenderer'
import { formatPerSecond } from '../chartMath'

/** "31 files a second": "31/s" made into words. */
const perSecond = (n: number) => `${formatPerSecond(n).replace('/s', '')} files a second`
import { formatSpeed } from '../format'

/** What the inside of the ring reads out: the copy as a whole. */
export interface RingTotals {
  /** "60%" */
  percent: string
  /** "4.00 of 6.20 GB" */
  data: string
  /** "3,455 of 4,318 files" */
  files: string
  /** "about 2 min left", or null before there is a basis for it. */
  eta: string | null
  /** "12 of 40 deleted" in mirror mode, or null. */
  deleted: string | null
}

interface Props {
  samples: SpeedSample[]
  /** How far the copy has got, from 0 to 1. */
  progress: number
  totals: RingTotals
  /** Shown instead where WebGL is off or the ring cannot be drawn. */
  fallback: ReactNode
}

const WINDOW_MS = 60_000
/** As the ring's "now" (LAG_MS in the renderer). */
const LAG_MS = 800
/** The ring is smoothed over about 5 s: read a moment over the same span. */
const READ_SPAN_MS = 2_500
const REFRESH_MS = 250

interface Reading {
  eyebrow: string
  value: string
  lines: string[]
  file?: string
  note?: string
  tone?: 'slow' | 'fast'
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function average(samples: readonly SpeedSample[], key: 'bytesPerSec' | 'itemsPerSec'): number {
  return samples.length === 0 ? 0 : samples.reduce((a, s) => a + s[key], 0) / samples.length
}

/** The file named last at or before `t`. */
function fileAt(samples: readonly SpeedSample[], t: number): SpeedSample | undefined {
  for (let i = samples.length - 1; i >= 0; i--) if (samples[i].tMs <= t && samples[i].file) return samples[i]
  return undefined
}

/** What the ring says at a moment of the minute, `u` from 0 (a minute ago) to 1 (now). */
function readMoment(samples: readonly SpeedSample[], u: number, nowMs: number): Reading {
  const t = nowMs - LAG_MS - WINDOW_MS + u * WINDOW_MS
  const ago = Math.max(1, Math.round((nowMs - t) / 1000))
  const eyebrow = `${ago} s ago`
  if (samples.length === 0 || t < samples[0].tMs) {
    return { eyebrow, value: '—', lines: ['The copy had not started yet.'] }
  }
  const near = samples.filter((s) => Math.abs(s.tMs - t) <= READ_SPAN_MS)
  const pool = near.length > 0 ? near : [samples.reduce((a, s) => (Math.abs(s.tMs - t) < Math.abs(a.tMs - t) ? s : a))]
  const minute = samples.filter((s) => s.tMs >= nowMs - LAG_MS - WINDOW_MS)
  const speed = average(pool, 'bytesPerSec')
  const items = average(pool, 'itemsPerSec')
  const avgSpeed = average(minute, 'bytesPerSec')
  const avgItems = average(minute, 'itemsPerSec')
  const peak = minute.reduce((a, s) => Math.max(a, s.bytesPerSec), 0)
  const at = pool[pool.length - 1]
  const named = fileAt(samples, t)
  let note: string | undefined
  let tone: Reading['tone']
  if (avgSpeed > 0 && speed < avgSpeed * 0.6) {
    tone = 'slow'
    note =
      items > avgItems * 1.3
        ? 'Slower here: many small files, and each one costs a round trip to the destination.'
        : 'Slower here than the rest of the minute: the network or the disk held it back.'
  } else if (peak > 0 && speed >= peak * 0.97) {
    tone = 'fast'
    note = 'The fastest moment of the minute.'
  }
  return {
    eyebrow,
    value: formatSpeed(speed),
    lines: [`${perSecond(items)} · at ${Math.floor(at.progress * 100)}%`],
    file: named?.file ? `${named.deleted ? 'Deleted ' : ''}${baseName(named.file)}` : undefined,
    note,
    tone,
  }
}

function readNow(samples: readonly SpeedSample[], nowMs: number): Reading {
  const recent = samples.filter((s) => s.tMs >= nowMs - 10_000)
  const minute = samples.filter((s) => s.tMs >= nowMs - WINDOW_MS)
  const named = fileAt(samples, Infinity)
  return {
    eyebrow: 'Now · the slot at twelve',
    value: formatSpeed(average(recent, 'bytesPerSec')),
    lines: [
      perSecond(average(recent, 'itemsPerSec')),
      `Last minute: ${formatSpeed(average(minute, 'bytesPerSec'))} on average, ${formatSpeed(
        minute.reduce((a, s) => Math.max(a, s.bytesPerSec), 0),
      )} at best`,
    ],
    file: named?.file ? `${named.deleted ? 'Deleted ' : ''}${baseName(named.file)}` : undefined,
  }
}

function readInside(totals: RingTotals): Reading {
  return {
    eyebrow: 'Copied so far · the light inside',
    value: totals.percent,
    lines: [totals.data, totals.files, ...(totals.deleted ? [totals.deleted] : []), totals.eta ?? 'Working out the time left…'],
  }
}

/**
 * The copy as an object: a metal ring whose height is the last minute of
 * speed, with a line of light inside for how much is copied. Point at it to
 * read it: any moment of the minute, the slot (now), or the inside (the
 * copy as a whole). The drawing lives in ring/ringRenderer.
 */
export const RingGauge = memo(function RingGauge({ samples, progress, totals, fallback }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<RingRenderer | null>(null)
  const [drawable, setDrawable] = useState(webglAvailable)
  const [pointer, setPointer] = useState<{ x: number; y: number; cx: number; cy: number; w: number; h: number } | null>(null)
  const [spot, setSpot] = useState<RingSpot | null>(null)
  // The clock the reading is taken at: set with the pointer, not in render.
  const [nowMs, setNowMs] = useState(0)
  // Read every frame, so new numbers never restart the renderer.
  const inputRef = useRef({ samples: samples as readonly SpeedSample[], progress })
  useLayoutEffect(() => {
    inputRef.current = { samples, progress }
  }, [samples, progress])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!drawable || !canvas) return
    const renderer = createRingRenderer(canvas, () => inputRef.current)
    if (!renderer) {
      setDrawable(false)
      return
    }
    rendererRef.current = renderer
    return () => {
      rendererRef.current = null
      renderer.destroy()
    }
  }, [drawable])

  // The minute moves under a still pointer: read it again a few times a second.
  useEffect(() => {
    if (!pointer) return
    const id = window.setInterval(() => {
      const next = rendererRef.current?.pick(pointer.cx, pointer.cy) ?? null
      setSpot(next)
      rendererRef.current?.setHover(next?.kind === 'moment' ? next.u : null)
      setNowMs(Date.now())
    }, REFRESH_MS)
    return () => window.clearInterval(id)
  }, [pointer])

  if (!drawable) return <>{fallback}</>

  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    setPointer({
      x: e.clientX - box.left,
      y: e.clientY - box.top,
      cx: e.clientX,
      cy: e.clientY,
      w: box.width,
      h: box.height,
    })
    const next = rendererRef.current?.pick(e.clientX, e.clientY) ?? null
    setSpot(next)
    setNowMs(Date.now())
    rendererRef.current?.setHover(next?.kind === 'moment' ? next.u : null)
  }
  const onLeave = () => {
    setPointer(null)
    setSpot(null)
    rendererRef.current?.setHover(null)
  }

  const now = nowMs
  const reading =
    spot?.kind === 'moment'
      ? readMoment(samples, spot.u, now)
      : spot?.kind === 'now'
        ? readNow(samples, now)
        : spot?.kind === 'inside'
          ? readInside(totals)
          : null
  // Kept inside the ring's box: to the left of, or above, the pointer near the edges.
  const flipX = pointer ? pointer.x > pointer.w - 300 : false
  const flipY = pointer ? pointer.y > pointer.h - 190 : false

  return (
    <figure className="ring">
      <canvas
        ref={canvasRef}
        className={`ring__canvas${spot ? ' ring__canvas--reading' : ''}`}
        role="img"
        aria-label="A ring whose height is the speed over the last minute, with a line of light for how much is copied"
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        onPointerDown={() => setSpot(null)}
      />
      {reading && pointer && (
        <div
          className={`ring-tip${reading.tone ? ` ring-tip--${reading.tone}` : ''}`}
          style={{
            left: pointer.x,
            top: pointer.y,
            transform: `translate(${flipX ? 'calc(-100% - 18px)' : '18px'}, ${flipY ? 'calc(-100% - 18px)' : '18px'})`,
          }}
          aria-hidden="true"
        >
          <span className="ring-tip__eyebrow">{reading.eyebrow}</span>
          <span className="ring-tip__value">{reading.value}</span>
          {reading.lines.map((l) => (
            <span key={l} className="ring-tip__line">
              {l}
            </span>
          ))}
          {reading.file && <span className="ring-tip__file">{reading.file}</span>}
          {reading.note && <span className="ring-tip__note">{reading.note}</span>}
        </div>
      )}
      <figcaption className="ring__hint" aria-hidden="true">
        point to read · drag to turn · double-click to reset
      </figcaption>
    </figure>
  )
})
