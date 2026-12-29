import { curveAt, monotoneCurve, type MonotoneCurve } from '../../chartMath'
import type { SpeedSample } from '../speedChartRenderer'
import { BARS, ringShader, VERTEX_SHADER } from './ringShader'
import { QUALITY_DRAW, fpsCap, framesPerDraw, type RingSettings } from './ringSettings'

/** What the ring shows, read afresh every frame. */
export interface RingInput {
  samples: readonly SpeedSample[]
  /** How far the copy has got, from 0 to 1. */
  progress: number
  /** How much time the ring spans, ending now. */
  windowMs: number
  /** The engraved ticks round the rim: how many long ones, how many short. */
  ticks: [number, number]
}

/** What is under the pointer: a moment of the window, the slot (now), or the inside (the copy). */
export type RingSpot = { kind: 'moment'; u: number } | { kind: 'now' } | { kind: 'inside' }

export interface RingRenderer {
  /** What is under a point of the page, in client coordinates; null off the ring. */
  pick(clientX: number, clientY: number): RingSpot | null
  /** Marks a moment on the ring (0 to 1 from the window's start to now), or nothing. */
  setHover(u: number | null): void
  /** How often and how finely to draw, from the user's settings: takes effect at once. */
  setSettings(settings: RingSettings): void
  destroy(): void
}

// The camera and ring of the shader, for picking: keep in step with ringShader.ts.
const CAM_TARGET = [0, 0.08, 0]
const CAM_DIST = 6
const CAM_PITCH = 0.62
const CAM_FOCAL = 2.3
const RING_RADIUS = 1
const RING_HALF_WIDTH = 0.2
const PICK_HEIGHT = 0.1

/**
 * The ring's "now" runs this far behind the clock, as the 2D chart's right
 * edge does: samples come every 200-350 ms, and the newest stretch of the
 * curve only settles once the sample after it is in.
 */
const LAG_MS = 800
/** Each bar is the mean of the curve over its own slice of time, taken at this many points. */
const SUBSAMPLES = 8
/**
 * Then blended with its neighbours over about this long each way: robocopy
 * reports in bursts as files finish, and a bar per burst would only flicker.
 */
const BLEND_MS = 1_500
/** Enough neighbours to cover BLEND_MS with the minute's bars (about 0.2 s each). */
const MAX_BLEND = 12
const MIN_TOP_BYTES_PER_SEC = 1024 * 1024
/** The fastest speed of the minute sits this far below the ring's tallest. */
const HEADROOM = 1.15
const SCALE_SMOOTH_SEC = 0.6
const PROGRESS_SMOOTH_SEC = 0.35
const CAMERA_SMOOTH_SEC = 0.12
const SWAY_RAD = 0.22
const SWAY_RATE = 0.12
/**
 * The buffer's size follows the quality setting (ringSettings): at normal,
 * the screen's own pixels, the shader casting extra rays only where the
 * bars crowd and at the ring's edge, which costs far less than drawing
 * every pixel four times over. The ring is a detail of the copy screen and
 * must stay light on the GPU. Never more pixels than this, whatever the setting.
 */
const MAX_BUFFER_PIXELS = 2_200_000
/** Each step down the GPU cannot keep up at, from the full size. */
const QUALITY_STEPS = [1, 0.62, 0.45]
const CALIBRATE_FRAMES = 45
const SLOW_FRAME_MS = 28
/**
 * Drawn on the frames the display shows (requestAnimationFrame follows its
 * refresh: 60, 120, 165 Hz...), every one or one in a few as the frame rate
 * setting caps it. When the system asks for less motion it settles to a few.
 */
const REDUCED_FRAME_MS = 1000 / 8

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
/** The share of the way to a target an exponential ease covers in `dt` seconds. */
const ease = (dt: number, smoothSec: number) => 1 - Math.exp(-dt / smoothSec)

let available: boolean | null = null

/** Whether this browser can draw the ring (WebGL 1); checked once. */
export function webglAvailable(): boolean {
  if (available !== null) return available
  try {
    const gl = document.createElement('canvas').getContext('webgl')
    available = !!gl
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    available = false
  }
  return available
}

interface Gpu {
  gl: WebGLRenderingContext
  program: WebGLProgram
  shaders: WebGLShader[]
  buffer: WebGLBuffer
  texture: WebGLTexture
  uRes: WebGLUniformLocation | null
  uCam: WebGLUniformLocation | null
  uProg: WebGLUniformLocation | null
  uNow: WebGLUniformLocation | null
  uHover: WebGLUniformLocation | null
  uTime: WebGLUniformLocation | null
  uRays: WebGLUniformLocation | null
  uAvg: WebGLUniformLocation | null
  uTicks: WebGLUniformLocation | null
}

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    console.error('Ring shader:', gl.getShaderInfoLog(shader))
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function setUp(gl: WebGLRenderingContext): Gpu | null {
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER)
  // Screen-space derivatives let the shader cast more rays where the bars
  // crowd; nearly every GPU has them, and without them it casts one ray.
  const derivatives = !!gl.getExtension('OES_standard_derivatives')
  const fs = compile(gl, gl.FRAGMENT_SHADER, ringShader(derivatives))
  const program = gl.createProgram()
  const buffer = gl.createBuffer()
  const texture = gl.createTexture()
  if (!vs || !fs || !program || !buffer || !texture) return null
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error('Ring program:', gl.getProgramInfoLog(program))
    return null
  }
  gl.useProgram(program)
  // One quad over the whole canvas: the shader does the rest.
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(program, 'p')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  // One texel a bar, read as it is.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  const U = (name: string) => gl.getUniformLocation(program, name)
  gl.uniform1i(U('uData'), 0)
  return {
    gl,
    program,
    shaders: [vs, fs],
    buffer,
    texture,
    uRes: U('uRes'),
    uCam: U('uCam'),
    uProg: U('uProg'),
    uNow: U('uNow'),
    uHover: U('uHover'),
    uTime: U('uTime'),
    uRays: U('uRays'),
    uAvg: U('uAvg'),
    uTicks: U('uTicks'),
  }
}

function tearDown(gpu: Gpu) {
  const { gl } = gpu
  if (gl.isContextLost()) return
  gl.deleteTexture(gpu.texture)
  gl.deleteBuffer(gpu.buffer)
  for (const s of gpu.shaders) {
    gl.detachShader(gpu.program, s)
    gl.deleteShader(s)
  }
  gl.deleteProgram(gpu.program)
}

/**
 * Draws the ring into `canvas` until destroyed: drag to turn it, double-click
 * to put it back. Pauses while the canvas is off screen; without sway when
 * the system asks for less motion. Null when WebGL or the shader fails, for
 * the caller to show something else.
 */
export function createRingRenderer(
  canvas: HTMLCanvasElement,
  read: () => RingInput,
  initial: RingSettings,
): RingRenderer | null {
  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'default',
  })
  if (!gl) return null
  let gpu = setUp(gl)
  if (!gpu) return null

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  // Bars either side of the window, for the blend at its ends.
  const mean = new Float32Array(BARS + 1 + 2 * MAX_BLEND)
  const smooth = new Float32Array(BARS + 1)
  const data = new Uint8Array(BARS)

  // The curve through the samples, built again only when they change.
  let curveOf: readonly SpeedSample[] | null = null
  let curve: MonotoneCurve = monotoneCurve([], [])
  let firstMs = Infinity

  let top = MIN_TOP_BYTES_PER_SEC
  let topSettled = false
  let progress = 0
  const cam = { yaw: 0, pitch: 0, toYaw: 0, toPitch: 0 }

  let settings = initial
  let cssW = 0
  let cssH = 0
  // Steps down from the chosen quality when the GPU cannot keep up.
  let quality = 0
  let calibrating = true
  // The frame times of the current try, judged by their median: the first
  // frames wait for the GPU to finish building the shader, and one such
  // pause is not a GPU that cannot keep up.
  let calibration: number[] = []

  // The camera as last drawn, and the moment marked.
  let drawnYaw = 0
  let drawnPitch = 0
  let hover = -1

  let raf = 0
  let visible = true
  let dragging = false
  let lastFrame = 0
  let lastDraw = 0
  // The display's frame time, learnt from the frames it gives, and the count
  // of frames since the last one drawn, for the frame rate cap.
  let refreshMs = 0
  let sinceDraw = 0
  let lastX = 0
  let lastY = 0

  function size() {
    if (cssW === 0 || cssH === 0) return
    const fit = Math.sqrt(MAX_BUFFER_PIXELS / (cssW * cssH))
    const s = Math.min((window.devicePixelRatio || 1) * QUALITY_DRAW[settings.quality].scale, fit) * QUALITY_STEPS[quality]
    const w = Math.max(1, Math.round(cssW * s))
    const h = Math.max(1, Math.round(cssH * s))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    gl!.viewport(0, 0, w, h)
  }

  function upload(nowMs: number, dt: number) {
    const { samples, progress: target, windowMs, ticks } = read()
    if (samples !== curveOf) {
      curveOf = samples
      curve = monotoneCurve(
        samples.map((s) => s.tMs),
        samples.map((s) => s.bytesPerSec),
      )
      firstMs = samples.length > 0 ? samples[0].tMs : Infinity
    }
    const end = nowMs - LAG_MS
    const start = end - windowMs
    const slice = windowMs / BARS
    // Bar c stands at u = c / BARS and covers the slice centred there; bar 0
    // is the slot, and the slot at u = 1 is now.
    for (let j = 0; j < mean.length; j++) {
      const centre = start + (j - MAX_BLEND) * slice
      let sum = 0
      let n = 0
      for (let k = 0; k < SUBSAMPLES; k++) {
        const t = centre + ((k + 0.5) / SUBSAMPLES - 0.5) * slice
        // Before the copy began the bars lie low: the window fills in.
        if (t < firstMs || t > end) continue
        sum += Math.max(0, curveAt(curve, t).value)
        n++
      }
      mean[j] = n > 0 ? sum / SUBSAMPLES : 0
    }
    // Scaled to the bars as drawn, not to the raw samples: a burst's peak is
    // several times the level around it, which left the bars nearly flat.
    const blend = clamp(Math.round(BLEND_MS / slice), 0, MAX_BLEND)
    let peak = 0
    let total = 0
    let counted = 0
    for (let c = 0; c <= BARS; c++) {
      let sum = 0
      let weight = 0
      for (let k = -blend; k <= blend; k++) {
        const w = blend + 1 - Math.abs(k)
        sum += mean[c + MAX_BLEND + k] * w
        weight += w
      }
      smooth[c] = sum / weight
      peak = Math.max(peak, smooth[c])
      if (c > 0 && c < BARS && start + c * slice >= firstMs) {
        total += smooth[c]
        counted++
      }
    }
    // The scale eases to the minute's fastest, so the ring breathes rather than jumps.
    const wanted = Math.max(MIN_TOP_BYTES_PER_SEC, peak * HEADROOM)
    if (!topSettled || top <= MIN_TOP_BYTES_PER_SEC) {
      top = wanted
      topSettled = peak > 0
    } else {
      top += (wanted - top) * ease(dt, SCALE_SMOOTH_SEC)
    }
    for (let c = 0; c < BARS; c++) data[c] = clamp(Math.round((smooth[c] / top) * 255), 0, 255)
    // The slot's glow follows the level at now, not the last burst.
    const now = smooth[BARS]
    // A new job starts from nothing: no easing back down.
    progress = target < progress - 0.02 ? target : progress + (target - progress) * ease(dt, PROGRESS_SMOOTH_SEC)

    gl!.bindTexture(gl!.TEXTURE_2D, gpu!.texture)
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.LUMINANCE, BARS, 1, 0, gl!.LUMINANCE, gl!.UNSIGNED_BYTE, data)
    gl!.uniform1f(gpu!.uProg, clamp(progress, 0, 1))
    gl!.uniform1f(gpu!.uNow, clamp(now / top, 0, 1))
    gl!.uniform1f(gpu!.uAvg, counted > 0 ? clamp(total / counted / top, 0, 1) : 0)
    gl!.uniform2f(gpu!.uTicks, ticks[0], ticks[1])
  }

  function frame(t: number) {
    raf = requestAnimationFrame(frame)
    const dt = lastFrame ? Math.min(0.1, (t - lastFrame) / 1000) : 1 / 60
    if (calibrating && lastFrame) {
      // Drawn every frame for a moment: if the GPU cannot keep up, draw smaller.
      calibration.push(t - lastFrame)
      if (calibration.length === CALIBRATE_FRAMES) {
        const sorted = [...calibration].sort((a, b) => a - b)
        const slow = sorted[sorted.length >> 1] > SLOW_FRAME_MS
        if (slow && quality < QUALITY_STEPS.length - 1) {
          quality++
          size()
        } else {
          calibrating = false
        }
        calibration = []
      }
    }
    if (lastFrame) {
      // The shortest frames are the display's own; a late one (a busy
      // moment, a frame dropped) does not count.
      const gap = t - lastFrame
      if (refreshMs === 0 || gap < refreshMs * 1.5) refreshMs = refreshMs === 0 ? gap : refreshMs + (gap - refreshMs) * 0.05
    }
    lastFrame = t
    const still = reduced?.matches ?? false
    const settling = Math.abs(cam.toYaw - cam.yaw) + Math.abs(cam.toPitch - cam.pitch) > 0.0005
    const every = still && !(calibrating || dragging || settling || hover >= 0) ? REDUCED_FRAME_MS : 0
    if (every > 0 && t - lastDraw < every - 1) return
    // While calibrating every frame is drawn, to time the GPU at full pace.
    if (!calibrating && ++sinceDraw < framesPerDraw(fpsCap(settings.fps), refreshMs)) return
    sinceDraw = 0
    const drawDt = lastDraw ? Math.min(0.25, (t - lastDraw) / 1000) : dt
    lastDraw = t
    if (gl!.isContextLost() || !gpu) return
    const k = ease(drawDt, CAMERA_SMOOTH_SEC)
    cam.yaw += (cam.toYaw - cam.yaw) * k
    cam.pitch += (cam.toPitch - cam.pitch) * k
    upload(Date.now(), drawDt)
    const sway = still ? 0 : Math.sin((t / 1000) * SWAY_RATE) * SWAY_RAD
    gl!.uniform2f(gpu.uRes, canvas.width, canvas.height)
    drawnYaw = sway + cam.yaw
    drawnPitch = cam.pitch
    gl!.uniform2f(gpu.uCam, drawnYaw, drawnPitch)
    gl!.uniform1f(gpu.uHover, dragging ? -1 : hover)
    gl!.uniform1f(gpu.uTime, (t / 1000) % 1000)
    gl!.uniform1f(gpu.uRays, QUALITY_DRAW[settings.quality].rays)
    gl!.drawArrays(gl!.TRIANGLES, 0, 6)
  }

  function run() {
    if (raf || !visible || document.hidden || !gpu) return
    lastFrame = 0
    raf = requestAnimationFrame(frame)
  }
  function stop() {
    cancelAnimationFrame(raf)
    raf = 0
  }

  const resizeObserver = new ResizeObserver(([entry]) => {
    cssW = entry.contentRect.width
    cssH = entry.contentRect.height
    size()
  })
  resizeObserver.observe(canvas)
  const intersectionObserver = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    if (visible) run()
    else stop()
  })
  intersectionObserver.observe(canvas)
  const onVisibility = () => (document.hidden ? stop() : run())
  document.addEventListener('visibilitychange', onVisibility)

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    dragging = true
    lastX = e.clientX
    lastY = e.clientY
    canvas.setPointerCapture(e.pointerId)
  }
  const onMove = (e: PointerEvent) => {
    if (!dragging) return
    cam.toYaw -= (e.clientX - lastX) * 0.006
    cam.toPitch = clamp(cam.toPitch + (e.clientY - lastY) * 0.004, -0.25, 0.22)
    lastX = e.clientX
    lastY = e.clientY
  }
  const onUp = () => {
    dragging = false
  }
  const onReset = () => {
    // Back the short way round.
    cam.yaw = Math.atan2(Math.sin(cam.yaw), Math.cos(cam.yaw))
    cam.toYaw = 0
    cam.toPitch = 0
  }
  const onLost = (e: Event) => {
    e.preventDefault()
    stop()
  }
  const onRestored = () => {
    gpu = setUp(gl)
    calibrating = true
    size()
    run()
  }
  canvas.addEventListener('pointerdown', onDown)
  canvas.addEventListener('pointermove', onMove)
  canvas.addEventListener('pointerup', onUp)
  canvas.addEventListener('pointercancel', onUp)
  canvas.addEventListener('dblclick', onReset)
  canvas.addEventListener('webglcontextlost', onLost)
  canvas.addEventListener('webglcontextrestored', onRestored)

  run()

  /** The ray through a point of the canvas, as the shader casts it, onto the ring's mid-height. */
  function pick(clientX: number, clientY: number): RingSpot | null {
    if (dragging) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    const ux = ((clientX - rect.left) / rect.width - 0.5) * (rect.width / rect.height)
    const uy = 0.5 - (clientY - rect.top) / rect.height
    const pitch = CAM_PITCH + drawnPitch
    const ro = [
      CAM_TARGET[0] + CAM_DIST * Math.cos(pitch) * Math.sin(drawnYaw),
      CAM_TARGET[1] + CAM_DIST * Math.sin(pitch),
      CAM_TARGET[2] + CAM_DIST * Math.cos(pitch) * Math.cos(drawnYaw),
    ]
    const norm = (v: number[]) => {
      const l = Math.hypot(v[0], v[1], v[2])
      return v.map((c) => c / l)
    }
    const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    const f = norm(CAM_TARGET.map((c, i) => c - ro[i]))
    const r = norm(cross(f, [0, 1, 0]))
    const up = cross(r, f)
    const rd = norm([0, 1, 2].map((i) => f[i] * CAM_FOCAL + r[i] * ux + up[i] * uy))
    if (rd[1] >= 0) return null
    const t = (PICK_HEIGHT - ro[1]) / rd[1]
    const x = ro[0] + rd[0] * t
    const z = ro[2] + rd[2] * t
    const radius = Math.hypot(x, z)
    if (radius < RING_RADIUS - RING_HALF_WIDTH - 0.04) return { kind: 'inside' }
    if (radius > RING_RADIUS + RING_HALF_WIDTH + 0.1) return null
    const u = (((Math.atan2(x, -z) / (2 * Math.PI)) % 1) + 1) % 1
    if (u < 0.5 / BARS || u > 1 - 0.5 / BARS) return { kind: 'now' }
    return { kind: 'moment', u }
  }

  return {
    pick,
    setSettings(next) {
      const resize = next.quality !== settings.quality
      settings = next
      sinceDraw = 0
      if (resize) {
        // A new size, timed afresh: what the GPU managed before says nothing.
        quality = 0
        calibrating = true
        calibration = []
        size()
      }
    },
    setHover(u) {
      hover = u === null ? -1 : clamp(u, 0, 1)
    },
    destroy() {
      stop()
      resizeObserver.disconnect()
      intersectionObserver.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      canvas.removeEventListener('dblclick', onReset)
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      if (gpu) tearDown(gpu)
      gpu = null
    },
  }
}
