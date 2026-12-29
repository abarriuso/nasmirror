import { memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createRingRenderer, webglAvailable, type RingRenderer, type RingSpot } from './ring/ringRenderer'
import { BARS } from './ring/ringShader'
import {
  FPS_OPTIONS,
  QUALITY_OPTIONS,
  loadRingSettings,
  saveRingSettings,
  type RingSettings,
} from './ring/ringSettings'
import type { SpeedSample } from './speedChartRenderer'
import { formatPerSecond } from '../chartMath'
import { formatSpeed } from '../format'

/** "31 files a second": "31/s" made into words. */
const perSecond = (n: number) => `${formatPerSecond(n).replace('/s', '')} files a second`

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

/** As the ring's "now" (LAG_MS in the renderer). */
const LAG_MS = 800
const REFRESH_MS = 250
const MINUTE = 60_000

/** How much time the ring can span. */
type Span = '1m' | '5m' | 'all'

const SPANS: { id: Span; label: string; hint: string; average: string; ticks: [number, number] }[] = [
  { id: '1m', label: '1 min', hint: 'The last minute', average: 'Minute average', ticks: [12, 60] },
  { id: '5m', label: '5 min', hint: 'The last five minutes', average: '5-minute average', ticks: [10, 60] },
  { id: 'all', label: 'All', hint: 'The whole copy so far', average: 'Average so far', ticks: [10, 50] },
]
const SPAN_KEY = 'nasmirror.ringSpan'

function savedSpan(): Span {
  try {
    const v = localStorage.getItem(SPAN_KEY)
    return v === '5m' || v === 'all' ? v : '1m'
  } catch {
    return '1m'
  }
}

/** The time the ring spans, ending now: the whole copy is never under a minute. */
function spanMs(span: Span, samples: readonly SpeedSample[], nowMs: number): number {
  if (span === '1m') return MINUTE
  if (span === '5m') return 5 * MINUTE
  const first = samples[0]?.tMs ?? nowMs
  return Math.max(MINUTE, nowMs - LAG_MS - first + 1_000)
}

/** "0.4 s", "2 s", "1.5 min": how much time one bar is. */
function sliceText(ms: number): string {
  const sec = ms / 1000
  if (sec < 10) return `${sec.toFixed(1).replace(/\.0$/, '')} s`
  if (sec < 90) return `${Math.round(sec)} s`
  return `${(sec / 60).toFixed(1).replace(/\.0$/, '')} min`
}

/** "12 s ago", "3 min 20 s ago", "1 h 5 min ago". */
function agoText(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000))
  if (sec < 60) return `${sec} s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return sec % 60 ? `${min} min ${sec % 60} s ago` : `${min} min ago`
  return `${Math.floor(min / 60)} h ${min % 60} min ago`
}

interface Reading {
  label: string
  value: string
  lines: string[]
  file?: string
  /** Why this moment was slow, when it was. */
  slow?: string
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function averageOf(samples: readonly SpeedSample[], key: 'bytesPerSec' | 'itemsPerSec'): number {
  return samples.length === 0 ? 0 : samples.reduce((a, s) => a + s[key], 0) / samples.length
}

/** The file named last at or before `t`. */
function fileAt(samples: readonly SpeedSample[], t: number): SpeedSample | undefined {
  for (let i = samples.length - 1; i >= 0; i--) if (samples[i].tMs <= t && samples[i].file) return samples[i]
  return undefined
}

/** What the bar at `u` says, from 0 (the window's start) to 1 (now). */
function readMoment(samples: readonly SpeedSample[], u: number, nowMs: number, windowMs: number): Reading {
  // The bar under the pointer, and the slice of time it stands for.
  const bar = Math.round(u * BARS) / BARS
  const slice = windowMs / BARS
  const t = nowMs - LAG_MS - windowMs + bar * windowMs
  const label = agoText(nowMs - t)
  if (samples.length === 0 || t < samples[0].tMs) {
    return { label, value: '—', lines: ['Not started yet'] }
  }
  // Read over the bar's own slice and its neighbours, as it is drawn.
  const reach = Math.max(500, slice * 1.5)
  const near = samples.filter((s) => Math.abs(s.tMs - t) <= reach)
  const pool = near.length > 0 ? near : [samples.reduce((a, s) => (Math.abs(s.tMs - t) < Math.abs(a.tMs - t) ? s : a))]
  const minute = samples.filter((s) => s.tMs >= nowMs - LAG_MS - windowMs)
  const speed = averageOf(pool, 'bytesPerSec')
  const items = averageOf(pool, 'itemsPerSec')
  const avgSpeed = averageOf(minute, 'bytesPerSec')
  const avgItems = averageOf(minute, 'itemsPerSec')
  const at = pool[pool.length - 1]
  const named = fileAt(samples, t)
  const slow =
    avgSpeed > 0 && speed < avgSpeed * 0.6
      ? items > avgItems * 1.3
        ? 'Slow: many small files'
        : 'Slow: network or disk'
      : undefined
  return {
    label,
    value: formatSpeed(speed),
    lines: [`${perSecond(items)} · at ${Math.floor(at.progress * 100)}%`],
    file: named?.file ? `${named.deleted ? 'Deleted ' : ''}${baseName(named.file)}` : undefined,
    slow,
  }
}

function readNow(samples: readonly SpeedSample[], nowMs: number, windowMs: number, average: string): Reading {
  const recent = samples.filter((s) => s.tMs >= nowMs - 10_000)
  const minute = samples.filter((s) => s.tMs >= nowMs - windowMs)
  const named = fileAt(samples, Infinity)
  return {
    label: 'Now',
    value: formatSpeed(averageOf(recent, 'bytesPerSec')),
    lines: [
      perSecond(averageOf(recent, 'itemsPerSec')),
      `${average} ${formatSpeed(averageOf(minute, 'bytesPerSec'))}`,
    ],
    file: named?.file ? `${named.deleted ? 'Deleted ' : ''}${baseName(named.file)}` : undefined,
  }
}

function readInside(totals: RingTotals): Reading {
  return {
    label: 'Copied',
    value: totals.percent,
    lines: [totals.data, totals.files, ...(totals.deleted ? [totals.deleted] : []), ...(totals.eta ? [totals.eta] : [])],
  }
}

/**
 * The copy as an object: a metal ring crowned with bars, each the speed over
 * a slice of time (the last minute, five minutes or the whole copy), with a
 * line of light inside for how much is copied. Point at it to read it: any
 * bar, the slot (now), or the inside (the copy as a whole). The drawing
 * lives in ring/ringRenderer.
 */
export const RingGauge = memo(function RingGauge({ samples, progress, totals, fallback }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<RingRenderer | null>(null)
  const [drawable, setDrawable] = useState(webglAvailable)
  const [pointer, setPointer] = useState<{ x: number; y: number; cx: number; cy: number; w: number; h: number } | null>(null)
  const [spot, setSpot] = useState<RingSpot | null>(null)
  // The clock the reading is taken at: set with the pointer, not in render.
  const [nowMs, setNowMs] = useState(0)
  const [span, setSpanState] = useState<Span>(savedSpan)
  const [settings, setSettingsState] = useState<RingSettings>(loadRingSettings)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsRef = useRef<HTMLDivElement>(null)
  // From the latest settings, not this render's: two quick clicks keep both.
  const changeSettings = (patch: Partial<RingSettings>) => setSettingsState((prev) => ({ ...prev, ...patch }))
  const spanInfo = SPANS.find((x) => x.id === span)!
  const setSpan = (next: Span) => {
    setSpanState(next)
    try {
      localStorage.setItem(SPAN_KEY, next)
    } catch {
      // Not kept: fine.
    }
  }
  // Read once at start; later changes go to the running renderer.
  const settingsAtStart = useRef(settings)
  // Read every frame, so new numbers never restart the renderer.
  const inputRef = useRef({ samples: samples as readonly SpeedSample[], progress, span })
  useLayoutEffect(() => {
    inputRef.current = { samples, progress, span }
  }, [samples, progress, span])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!drawable || !canvas) return
    const renderer = createRingRenderer(
      canvas,
      () => {
        const { samples: s, progress: p, span: sp } = inputRef.current
        return {
          samples: s,
          progress: p,
          windowMs: spanMs(sp, s, Date.now()),
          ticks: SPANS.find((x) => x.id === sp)!.ticks,
        }
      },
      settingsAtStart.current,
    )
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

  useEffect(() => {
    settingsAtStart.current = settings
    rendererRef.current?.setSettings(settings)
    saveRingSettings(settings)
  }, [settings])

  // The settings close on a click elsewhere or Escape.
  useEffect(() => {
    if (!settingsOpen) return
    const onDown = (e: globalThis.PointerEvent) => {
      if (!settingsRef.current?.contains(e.target as Node)) setSettingsOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [settingsOpen])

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
  const windowMs = spanMs(span, samples, now)
  const reading =
    spot?.kind === 'moment'
      ? readMoment(samples, spot.u, now, windowMs)
      : spot?.kind === 'now'
        ? readNow(samples, now, windowMs, spanInfo.average)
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
        aria-label={`A ring of bars, each the speed over a slice of ${spanInfo.hint.toLowerCase()}, with a line of light for how much is copied`}
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        onPointerDown={() => setSpot(null)}
      />
      {reading && pointer && (
        <div
          className="ring-tip"
          style={{
            left: pointer.x,
            top: pointer.y,
            transform: `translate(${flipX ? 'calc(-100% - 18px)' : '18px'}, ${flipY ? 'calc(-100% - 18px)' : '18px'})`,
          }}
          aria-hidden="true"
        >
          <span className="ring-tip__label">{reading.label}</span>
          <span className="ring-tip__value">{reading.value}</span>
          {reading.lines.map((l) => (
            <span key={l} className="ring-tip__line">
              {l}
            </span>
          ))}
          {reading.file && <span className="ring-tip__file">{reading.file}</span>}
          {reading.slow && <span className="ring-tip__slow">{reading.slow}</span>}
        </div>
      )}
      <figcaption className="ring__caption">
        <span className="ring__key">
          <i className="ring__key-bar" aria-hidden="true" />
          Each bar {sliceText(spanMs(span, samples, (samples[samples.length - 1]?.tMs ?? 0) + LAG_MS) / BARS)}
          <i className="ring__key-avg" aria-hidden="true" />
          Average
        </span>
        <span className="ring__controls">
          <span className="ring__spans" role="radiogroup" aria-label="How much time the ring shows">
            {SPANS.map((x) => (
              <button
                key={x.id}
                type="button"
                role="radio"
                aria-checked={span === x.id}
                className="mode-switch__option"
                title={x.hint}
                onClick={() => setSpan(x.id)}
              >
                {x.label}
              </button>
            ))}
          </span>
          <div className="ring-settings" ref={settingsRef}>
            <button
              type="button"
              className="ring-settings__toggle"
              aria-expanded={settingsOpen}
              aria-haspopup="true"
              title="How the ring is drawn"
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path d="M2 4h7M13 4h1M2 12h1M7 12h7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                <circle cx="11" cy="4" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
                <circle cx="5" cy="12" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.2" />
              </svg>
              <span className="sr-only">Ring settings</span>
            </button>
            {settingsOpen && (
              <div className="ring-settings__panel" role="group" aria-label="Ring settings">
                <p className="ring-settings__note">The ring is a detail: turn it down if the computer works hard.</p>
                <SettingRow
                  label="Frame rate"
                  options={FPS_OPTIONS}
                  value={settings.fps}
                  onChange={(fps) => changeSettings({ fps })}
                />
                <SettingRow
                  label="Quality"
                  options={QUALITY_OPTIONS}
                  value={settings.quality}
                  onChange={(quality) => changeSettings({ quality })}
                />
              </div>
            )}
          </div>
        </span>
      </figcaption>
    </figure>
  )
})

/** One setting of the ring: a label and its choices, one chosen. */
function SettingRow<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: { id: T; label: string; hint: string }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div className="ring-settings__row">
      <span className="ring-settings__label">{label}</span>
      <span className="ring-settings__options" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={value === o.id}
            className="mode-switch__option"
            title={o.hint}
            onClick={() => onChange(o.id)}
          >
            {o.label}
          </button>
        ))}
      </span>
      <span className="ring-settings__hint">{options.find((o) => o.id === value)?.hint}</span>
    </div>
  )
}
