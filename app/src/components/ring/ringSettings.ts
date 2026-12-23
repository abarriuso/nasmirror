/**
 * How the ring is drawn, chosen by the user and kept between runs: how
 * often (every frame the display shows, or a lower cap) and how finely
 * (the GPU it takes). The ring is a detail of the copy screen; on a
 * machine where it costs too much, these turn it down.
 */

/** 'display': every frame the screen shows (vsync), at whatever its refresh rate. */
export type RingFps = 'display' | '60' | '30'
export type RingQuality = 'high' | 'normal' | 'low'

export interface RingSettings {
  fps: RingFps
  quality: RingQuality
}

export const DEFAULT_RING_SETTINGS: RingSettings = { fps: 'display', quality: 'normal' }

export const FPS_OPTIONS: { id: RingFps; label: string; hint: string }[] = [
  { id: 'display', label: 'Display', hint: "Every frame the screen shows, at its refresh rate (vsync)" },
  { id: '60', label: '60', hint: 'Up to 60 frames a second' },
  { id: '30', label: '30', hint: 'Up to 30 frames a second: the lightest' },
]

export const QUALITY_OPTIONS: { id: RingQuality; label: string; hint: string }[] = [
  { id: 'high', label: 'High', hint: 'Drawn at twice the resolution: the smoothest edges, the most GPU' },
  { id: 'normal', label: 'Normal', hint: "At the screen's resolution, with extra rays where the bars crowd" },
  { id: 'low', label: 'Low', hint: 'Below the screen’s resolution, one ray a pixel: for a slow GPU' },
]

/**
 * What each quality draws: the buffer's size against the screen's pixels,
 * and the most rays a pixel may cast where the bars crowd.
 */
export const QUALITY_DRAW: Record<RingQuality, { scale: number; rays: number }> = {
  high: { scale: 2, rays: 4 },
  normal: { scale: 1, rays: 4 },
  low: { scale: 0.75, rays: 1 },
}

/** The most frames a second, or null for every frame the display shows. */
export function fpsCap(fps: RingFps): number | null {
  return fps === 'display' ? null : Number(fps)
}

const KEY = 'nasmirror.ringSettings'

export function loadRingSettings(): RingSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<RingSettings> | null
    return {
      fps: FPS_OPTIONS.some((o) => o.id === saved?.fps) ? saved!.fps! : DEFAULT_RING_SETTINGS.fps,
      quality: QUALITY_OPTIONS.some((o) => o.id === saved?.quality) ? saved!.quality! : DEFAULT_RING_SETTINGS.quality,
    }
  } catch {
    return DEFAULT_RING_SETTINGS
  }
}

export function saveRingSettings(settings: RingSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings))
  } catch {
    // Not kept: fine.
  }
}

/**
 * Of every how many display frames to draw one, to stay at or under `cap`
 * frames a second: whole frames, so the pace stays even (a 165 Hz screen
 * capped at 60 draws every third frame, 55 a second) rather than
 * alternating two and three and stuttering.
 */
export function framesPerDraw(cap: number | null, refreshMs: number): number {
  if (cap === null || !(refreshMs > 0)) return 1
  return Math.max(1, Math.ceil(1000 / cap / refreshMs - 0.05))
}
