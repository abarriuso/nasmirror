import { memo, useEffect, useLayoutEffect, useRef } from 'react'
import { createSpeedChartRenderer, type SpeedSample } from './speedChartRenderer'

export type { SpeedSample } from './speedChartRenderer'

interface Props {
  samples: SpeedSample[]
}

const HEIGHT_PX = 196

/**
 * Live speed chart: data and files per second over the last minute, with
 * the current values and the minute's average in the legend. The drawing
 * lives in speedChartRenderer; this only mounts it and hands it samples.
 */
export const SpeedChart = memo(function SpeedChart({ samples }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const bytesRef = useRef<HTMLElement>(null)
  const itemsRef = useRef<HTMLElement>(null)
  const averageRef = useRef<HTMLElement>(null)
  // The renderer reads the latest samples each frame, so a new sample
  // never restarts it.
  const samplesRef = useRef(samples)
  useLayoutEffect(() => {
    samplesRef.current = samples
  }, [samples])

  useEffect(() => {
    const canvas = canvasRef.current
    const bytes = bytesRef.current
    const items = itemsRef.current
    const average = averageRef.current
    if (!canvas || !bytes || !items || !average) return
    const renderer = createSpeedChartRenderer(canvas, { bytes, items, average }, () => samplesRef.current)
    return () => renderer.destroy()
  }, [])

  return (
    <div className="speed-chart">
      <canvas
        ref={canvasRef}
        className="speed-chart__canvas"
        style={{ height: HEIGHT_PX }}
        role="img"
        aria-label="Data and files per second over the last minute"
      />
      {/* Values written by the renderer a few times a second: kept from
          screen readers, which have the same numbers in the stat tiles. */}
      <div className="speed-chart__legend" aria-hidden="true">
        <span className="speed-chart__key speed-chart__key--bytes">
          Data <b ref={bytesRef} className="speed-chart__value">—</b>
        </span>
        <span className="speed-chart__key speed-chart__key--items">
          Files copied or deleted <b ref={itemsRef} className="speed-chart__value">—</b>
        </span>
        <span className="speed-chart__key speed-chart__key--average">
          Average, last minute <b ref={averageRef} className="speed-chart__value">—</b>
        </span>
      </div>
    </div>
  )
})
