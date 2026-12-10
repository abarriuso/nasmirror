import { describe, expect, it } from 'vitest'
import {
  alignedAxis,
  byteAxis,
  curveAt,
  fadeTicks,
  formatByteTick,
  formatPerSecond,
  formatTick,
  hermiteControls,
  monotoneCurve,
  niceAxis,
  niceStep,
  segmentAt,
  smoothDamp,
  windowAverage,
  withAlpha,
} from './chartMath'

const MB = 1024 * 1024

describe('niceStep', () => {
  it('rounds up to 1, 2, 2.5 or 5 times a power of ten', () => {
    expect(niceStep(34)).toBe(50)
    expect(niceStep(20)).toBe(20)
    expect(niceStep(21)).toBe(25)
    expect(niceStep(0.3)).toBe(0.5)
    expect(niceStep(6)).toBe(10)
    expect(niceStep(1000)).toBe(1000)
  })

  it('falls back to 1 for nothing to scale', () => {
    expect(niceStep(0)).toBe(1)
    expect(niceStep(Number.NaN)).toBe(1)
  })
})

describe('niceAxis', () => {
  it('fits the maximum with two or three nice intervals', () => {
    expect(niceAxis(102, 0)).toEqual({ top: 150, step: 50, intervals: 3 })
    expect(niceAxis(90, 0)).toEqual({ top: 100, step: 50, intervals: 2 })
    expect(niceAxis(100, 0)).toEqual({ top: 100, step: 50, intervals: 2 })
  })

  it('never goes below its minimum top', () => {
    expect(niceAxis(0, 10).top).toBeGreaterThanOrEqual(10)
  })

  it('always has 2 or 3 intervals over a wide range', () => {
    for (let max = 0.01; max < 1e7; max *= 1.37) {
      const { top, intervals } = niceAxis(max, 0)
      expect(top).toBeGreaterThanOrEqual(max)
      expect(intervals).toBeGreaterThanOrEqual(2)
      expect(intervals).toBeLessThanOrEqual(3)
    }
  })
})

describe('alignedAxis', () => {
  it('has exactly the intervals asked for, to share gridlines', () => {
    expect(alignedAxis(58, 10, 3)).toEqual({ top: 60, step: 20, intervals: 3 })
    expect(alignedAxis(0, 10, 2)).toEqual({ top: 10, step: 5, intervals: 2 })
  })
})

describe('byteAxis', () => {
  it('steps nicely in formatBytes units', () => {
    const axis = byteAxis(102 * MB, MB)
    expect(axis.unit).toBe('MB')
    expect(axis.step).toBe(50 * MB)
    expect(axis.top).toBe(150 * MB)
    expect(formatByteTick(axis.step, axis)).toBe('50 MB/s')
  })

  it('keeps the floor for a run that has not moved data yet', () => {
    const axis = byteAxis(0, MB)
    expect(axis.top).toBe(MB)
    expect(formatByteTick(axis.step, axis)).toBe('0.5 MB/s')
  })

  it('moves up a unit past 1024', () => {
    expect(byteAxis(1.5 * 1024 * MB, MB).unit).toBe('GB')
    expect(byteAxis(500 * 1024, MB).unit).toBe('MB')
  })
})

describe('tick and rate formats', () => {
  it('drops float noise and trailing zeros', () => {
    expect(formatTick(0.1 + 0.2)).toBe('0.3')
    expect(formatTick(2.5)).toBe('2.5')
    expect(formatTick(100)).toBe('100')
  })

  it('shortens counts per second', () => {
    expect(formatPerSecond(0)).toBe('0/s')
    expect(formatPerSecond(2.46)).toBe('2.5/s')
    expect(formatPerSecond(57.6)).toBe('58/s')
    expect(formatPerSecond(1234)).toBe('1.2k/s')
  })
})

describe('monotoneCurve', () => {
  const ts = [0, 200, 400, 650, 900, 1100]
  const vs = [0, 10, 100, 100, 5, 30]
  const curve = monotoneCurve(ts, vs)

  it('passes through every sample', () => {
    ts.forEach((t, i) => expect(curveAt(curve, t).value).toBeCloseTo(vs[i], 9))
  })

  it('never overshoots between two samples', () => {
    for (let i = 0; i < ts.length - 1; i++) {
      const lo = Math.min(vs[i], vs[i + 1])
      const hi = Math.max(vs[i], vs[i + 1])
      for (let t = ts[i]; t <= ts[i + 1]; t += 5) {
        const { value } = curveAt(curve, t)
        expect(value).toBeGreaterThanOrEqual(lo - 1e-9)
        expect(value).toBeLessThanOrEqual(hi + 1e-9)
      }
    }
  })

  it('stays flat along a flat run and at a peak', () => {
    expect(curveAt(curve, 525).value).toBeCloseTo(100, 9)
    expect(curve.ms[2]).toBe(0)
  })

  it('holds the end values outside the samples', () => {
    expect(curveAt(curve, -50).value).toBe(0)
    expect(curveAt(curve, 5000).value).toBe(30)
  })

  it('has a slope that matches the values', () => {
    const t = 300
    const dt = 1e-3
    const numeric = (curveAt(curve, t + dt).value - curveAt(curve, t - dt).value) / (2 * dt)
    expect(curveAt(curve, t).slope).toBeCloseTo(numeric, 4)
  })

  it('draws two samples as a straight line', () => {
    const line = monotoneCurve([0, 100], [0, 50])
    expect(curveAt(line, 50).value).toBeCloseTo(25, 9)
  })
})

describe('segmentAt', () => {
  it('finds the segment holding t', () => {
    const ts = [0, 10, 20, 30]
    expect(segmentAt(ts, 0)).toBe(0)
    expect(segmentAt(ts, 15)).toBe(1)
    expect(segmentAt(ts, 29.9)).toBe(2)
  })
})

describe('hermiteControls', () => {
  it('puts the control points a third of the way along, on the tangents', () => {
    expect(hermiteControls(0, 0, 1, 30, 30, 1)).toEqual([10, 10, 20, 20])
  })
})

describe('smoothDamp', () => {
  it('reaches the target without overshooting', () => {
    let state = { value: 0, velocity: 0 }
    let peak = 0
    for (let i = 0; i < 120; i++) {
      state = smoothDamp(state, 100, 0.3, 1 / 60)
      peak = Math.max(peak, state.value)
    }
    expect(peak).toBeLessThanOrEqual(100)
    expect(state.value).toBeCloseTo(100, 1)
  })

  it('starts gently: the first frame moves less than the next', () => {
    const first = smoothDamp({ value: 0, velocity: 0 }, 100, 0.3, 1 / 60)
    const second = smoothDamp(first, 100, 0.3, 1 / 60)
    expect(second.value - first.value).toBeGreaterThan(first.value)
  })

  it('lands on the target after a long gap', () => {
    expect(smoothDamp({ value: 0, velocity: 0 }, 100, 0.3, 30).value).toBeCloseTo(100, 6)
  })
})

describe('fadeTicks', () => {
  it('fades new ticks in, old ones out, and keeps shared ones', () => {
    const before = [
      { value: 50, label: '50', opacity: 1 },
      { value: 100, label: '100', opacity: 1 },
    ]
    const after = fadeTicks(before, [{ value: 100, label: '100' }, { value: 200, label: '200' }], 0.5)
    expect(after.find((t) => t.value === 100)?.opacity).toBe(1)
    expect(after.find((t) => t.value === 200)?.opacity).toBe(0.5)
    expect(after.find((t) => t.value === 50)?.opacity).toBe(0.5)
  })

  it('drops a tick once it has faded out', () => {
    const gone = fadeTicks([{ value: 50, label: '50', opacity: 0.03 }], [], 0.5)
    expect(gone).toEqual([])
  })
})

describe('windowAverage', () => {
  it('weighs each rate by the time it covers', () => {
    // 100/s for 900 ms, then 1000/s for 100 ms: 190/s, not the 550/s mean.
    const avg = windowAverage([0, 900, 1000], [0, 100, 1000], 0, 1000)
    expect(avg?.mean).toBeCloseTo(190, 9)
    expect(avg?.coveredMs).toBe(1000)
  })

  it('counts only the part inside the window', () => {
    const avg = windowAverage([0, 1000, 2000], [0, 10, 30], 500, 1500)
    expect(avg?.mean).toBeCloseTo(20, 9)
  })

  it('is null with nothing in the window', () => {
    expect(windowAverage([0, 100], [0, 5], 200, 300)).toBeNull()
  })
})

describe('withAlpha', () => {
  it('reads hex and rgb colours', () => {
    expect(withAlpha('#38bdf8', 0.5)).toBe('rgba(56, 189, 248, 0.5)')
    expect(withAlpha('#fff', 1)).toBe('rgba(255, 255, 255, 1)')
    expect(withAlpha('rgb(1, 2, 3)', 0.2)).toBe('rgba(1, 2, 3, 0.2)')
  })

  it('leaves what it cannot read alone', () => {
    expect(withAlpha('currentColor', 0.5)).toBe('currentColor')
  })
})
