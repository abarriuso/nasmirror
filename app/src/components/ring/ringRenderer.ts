import { curveAt, monotoneCurve, type MonotoneCurve } from '../../chartMath'
import type { SpeedSample } from '../speedChartRenderer'
import { RING_SHADER, VERTEX_SHADER } from './ringShader'

/** What the ring shows, read afresh every frame. */
export interface RingInput {
  samples: readonly SpeedSample[]
  /** How far the copy has got, from 0 to 1. */
  progress: number
}

/** What is under the pointer: a moment of the minute, the slot (now), or the inside (the copy). */
export type RingSpot = { kind: 'moment'; u: number } | { kind: 'now' } | { kind: 'inside' }

export interface RingRenderer {
  /** What is under a point of the page, in client coordinates; null off the ring. */
  pick(clientX: number, clientY: number): RingSpot | null
  /** Marks a moment on the ring (0 to 1 from a minute ago to now), or nothing. */
  setHover(u: number | null): void
  destroy(): void
}

// The camera and ring of the shader, for picking: keep in step with ringShader.ts.
const CAM_TARGET = [0, 0.05, 0]
const CAM_DIST = 6
const CAM_PITCH = 0.62
const CAM_FOCAL = 2.3
const RING_RADIUS = 1
const RING_HALF_WIDTH = 0.2
const PICK_HEIGHT = 0.12

const WINDOW_MS = 60_000
/**
 * The ring's "now" runs this far behind the clock, as the 2D chart's right
 * edge does: samples come every 200-350 ms, and the newest stretch of the
 * curve only settles once the sample after it is in.
 */
const LAG_MS = 800
/** Values across the minute; the texture's width. */
const COLUMNS = 256
/**
 * A triangular window about 10 s wide smooths the minute into a shape you can
 * read: robocopy reports in bursts as files finish, and every burst left a
 * facet on the ring's top face.
 */
const TAPS = 41
const MIN_TOP_BYTES_PER_SEC = 1024 * 1024
/** The fastest speed of the minute sits this far below the ring's tallest. */
const HEADROOM = 1.15
const SCALE_SMOOTH_SEC = 0.6
const PROGRESS_SMOOTH_SEC = 0.35
const CAMERA_SMOOTH_SEC = 0.12
const SWAY_RAD = 0.22
const SWAY_RATE = 0.12
/** Drawn at up to twice the CSS size, scaled down by the browser for clean edges. */
const MAX_SUPERSAMPLE = 2
const MAX_BUFFER_PIXELS = 2_200_000
/** Each step down the GPU cannot keep up at, from the full size. */
const QUALITY_STEPS = [1, 0.62, 0.45]
const CALIBRATE_FRAMES = 45
const SLOW_FRAME_MS = 28
/** Once settled, the ring moves slowly: 30 frames a second, all of them while dragged. */
const IDLE_FRAME_MS = 1000 / 30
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
  const fs = compile(gl, gl.FRAGMENT_SHADER, RING_SHADER)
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
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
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
export function createRingRenderer(canvas: HTMLCanvasElement, read: () => RingInput): RingRenderer | null {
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
  const raw = new Float32Array(COLUMNS + TAPS - 1)
  const smooth = new Float32Array(COLUMNS)
  const data = new Uint8Array(COLUMNS)

  // The curve through the samples, built again only when they change.
  let curveOf: readonly SpeedSample[] | null = null
  let curve: MonotoneCurve = monotoneCurve([], [])
  let firstMs = Infinity

  let top = MIN_TOP_BYTES_PER_SEC
  let topSettled = false
  let progress = 0
  const cam = { yaw: 0, pitch: 0, toYaw: 0, toPitch: 0 }

  let cssW = 0
  let cssH = 0
  let quality = 0
  let calibrating = true
  let calibratedFrames = 0
  let calibratedMs = 0

  // The camera as last drawn, and the moment marked.
  let drawnYaw = 0
  let drawnPitch = 0
  let hover = -1

  let raf = 0
  let visible = true
  let dragging = false
  let lastFrame = 0
  let lastDraw = 0
  let lastX = 0
  let lastY = 0

  function size() {
    if (cssW === 0 || cssH === 0) return
    const fit = Math.sqrt(MAX_BUFFER_PIXELS / (cssW * cssH))
    const s = Math.min(MAX_SUPERSAMPLE, fit) * QUALITY_STEPS[quality]
    const w = Math.max(1, Math.round(cssW * s))
    const h = Math.max(1, Math.round(cssH * s))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    gl!.viewport(0, 0, w, h)
  }

  function upload(nowMs: number, dt: number) {
    const { samples, progress: target } = read()
    if (samples !== curveOf) {
      curveOf = samples
      curve = monotoneCurve(
        samples.map((s) => s.tMs),
        samples.map((s) => s.bytesPerSec),
      )
      firstMs = samples.length > 0 ? samples[0].tMs : Infinity
    }
    const end = nowMs - LAG_MS
    const start = end - WINDOW_MS
    const half = (TAPS - 1) / 2
    for (let i = 0; i < raw.length; i++) {
      const t = start + ((i - half) * WINDOW_MS) / (COLUMNS - 1)
      // Before the copy began the ring lies flat: the minute fills in.
      raw[i] = t < firstMs || t > end ? 0 : Math.max(0, curveAt(curve, t).value)
    }
    // Scaled to the curve as drawn, not to the raw samples: robocopy reports
    // in bursts (with /MT, many files finish at once), and a burst's peak is
    // several times the smoothed level, which left the ring nearly flat.
    let peak = 0
    for (let i = 0; i < COLUMNS; i++) {
      let sum = 0
      for (let k = 0; k < TAPS; k++) sum += raw[i + k] * (1 - Math.abs(k - half) / (half + 1))
      smooth[i] = sum / (half + 1)
      peak = Math.max(peak, smooth[i])
    }
    // The scale eases to the minute's fastest, so the ring breathes rather than jumps.
    const wanted = Math.max(MIN_TOP_BYTES_PER_SEC, peak * HEADROOM)
    if (!topSettled || top <= MIN_TOP_BYTES_PER_SEC) {
      top = wanted
      topSettled = peak > 0
    } else {
      top += (wanted - top) * ease(dt, SCALE_SMOOTH_SEC)
    }
    for (let i = 0; i < COLUMNS; i++) data[i] = clamp(Math.round((smooth[i] / top) * 255), 0, 255)
    // The slot's glow follows the drawn level at now, not the last burst.
    const now = smooth[COLUMNS - 1]
    // A new job starts from nothing: no easing back down.
    progress = target < progress - 0.02 ? target : progress + (target - progress) * ease(dt, PROGRESS_SMOOTH_SEC)

    gl!.bindTexture(gl!.TEXTURE_2D, gpu!.texture)
    gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.LUMINANCE, COLUMNS, 1, 0, gl!.LUMINANCE, gl!.UNSIGNED_BYTE, data)
    gl!.uniform1f(gpu!.uProg, clamp(progress, 0, 1))
    gl!.uniform1f(gpu!.uNow, clamp(now / top, 0, 1))
  }

  function frame(t: number) {
    raf = requestAnimationFrame(frame)
    const dt = lastFrame ? Math.min(0.1, (t - lastFrame) / 1000) : 1 / 60
    if (calibrating && lastFrame) {
      // Drawn every frame for a moment: if the GPU cannot keep up, draw smaller.
      calibratedMs += t - lastFrame
      if (++calibratedFrames === CALIBRATE_FRAMES) {
        const slow = calibratedMs / calibratedFrames > SLOW_FRAME_MS
        if (slow && quality < QUALITY_STEPS.length - 1) {
          quality++
          size()
        } else {
          calibrating = false
        }
        calibratedFrames = 0
        calibratedMs = 0
      }
    }
    lastFrame = t
    const still = reduced?.matches ?? false
    const settling = Math.abs(cam.toYaw - cam.yaw) + Math.abs(cam.toPitch - cam.pitch) > 0.0005
    const every = calibrating || dragging || settling || hover >= 0 ? 0 : still ? REDUCED_FRAME_MS : IDLE_FRAME_MS
    if (t - lastDraw < every - 1) return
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
    if (u < 0.012 || u > 0.988) return { kind: 'now' }
    return { kind: 'moment', u }
  }

  return {
    pick,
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
