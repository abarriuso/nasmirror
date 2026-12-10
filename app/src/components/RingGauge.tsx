import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createRingRenderer, webglAvailable } from './ring/ringRenderer'
import type { SpeedSample } from './speedChartRenderer'

interface Props {
  samples: SpeedSample[]
  /** How far the copy has got, from 0 to 1. */
  progress: number
  /** Shown instead where WebGL is off or the ring cannot be drawn. */
  fallback: ReactNode
}

/**
 * The copy as an object: a metal ring whose height is the last minute of
 * speed, with a line of light inside for how much is copied. The drawing
 * lives in ring/ringRenderer; this mounts it and hands it the numbers.
 */
export const RingGauge = memo(function RingGauge({ samples, progress, fallback }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [drawable, setDrawable] = useState(webglAvailable)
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
    return () => renderer.destroy()
  }, [drawable])

  if (!drawable) return <>{fallback}</>
  return (
    <figure className="ring">
      <canvas
        ref={canvasRef}
        className="ring__canvas"
        role="img"
        aria-label="A ring whose height is the speed over the last minute, with a line of light for how much is copied"
      />
      <figcaption className="ring__hint" aria-hidden="true">
        drag to turn · double-click to reset
      </figcaption>
    </figure>
  )
})
