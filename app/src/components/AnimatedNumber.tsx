import { useEffect, useLayoutEffect, useRef } from 'react'
import { easeOutCubic, useReducedMotion } from '../motion'

interface Props {
  value: number
  format: (n: number) => string
  durationMs?: number
}

/**
 * A number that glides to each new value instead of jumping, and turns
 * from where it is when a new value arrives mid-flight. It writes the text
 * straight into its element from requestAnimationFrame, so a panel of
 * counters ticking up at 60 fps re-renders nothing in React.
 */
export function AnimatedNumber({ value, format, durationMs = 500 }: Props) {
  const ref = useRef<HTMLSpanElement>(null)
  const shown = useRef(value)
  const reduced = useReducedMotion()
  // The formatter is usually an inline arrow: read the latest one without
  // restarting the animation on every render.
  const formatRef = useRef(format)
  // React leaves the text alone (the span has no children): a re-render in
  // mid-flight writes the value in flight.
  useLayoutEffect(() => {
    formatRef.current = format
    if (ref.current) ref.current.textContent = format(shown.current)
  })

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const from = shown.current
    if (reduced || from === value) {
      shown.current = value
      el.textContent = formatRef.current(value)
      return
    }
    const start = performance.now()
    let raf = 0
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs)
      shown.current = from + (value - from) * easeOutCubic(t)
      el.textContent = formatRef.current(shown.current)
      if (t < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value, durationMs, reduced])

  return <span ref={ref} className="tabular" />
}
