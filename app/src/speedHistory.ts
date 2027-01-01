import type { SpeedSample } from './components/speedChartRenderer'

/** Every sample is kept for this long; older ones are folded into buckets. */
export const FINE_MS = 5 * 60_000
/** How wide a bucket of the older speed starts. */
export const BUCKET_MS = 2_000
/** Past this many buckets, neighbours are merged in pairs. */
export const MAX_BUCKETS = 2_400

/** A bucket of the coarse history: several samples averaged into one. */
export interface Bucket extends SpeedSample {
  /** When the bucket's first sample was taken. */
  startMs: number
  /** How many samples it holds. */
  count: number
  /** How much time a bucket covered when this one was started. */
  widthMs: number
}

/** `a` and the bucket after it as one, as wide as `a`. */
function merge(a: Bucket, b: Bucket): Bucket {
  const n = a.count + b.count
  return {
    ...b,
    startMs: a.startMs,
    widthMs: a.widthMs,
    count: n,
    tMs: (a.tMs * a.count + b.tMs * b.count) / n,
    bytesPerSec: (a.bytesPerSec * a.count + b.bytesPerSec * b.count) / n,
    itemsPerSec: (a.itemsPerSec * a.count + b.itemsPerSec * b.count) / n,
    file: b.file ?? a.file,
    deleted: b.file ? b.deleted : a.deleted,
  }
}

/**
 * `s` added to the coarse history: averaged into the last bucket while that
 * is under `width` wide, else a bucket of its own. Past MAX_BUCKETS the
 * buckets are merged in pairs and grow twice as wide, so a copy of many
 * hours keeps its shape at a bounded cost.
 */
export function foldInto(coarse: readonly Bucket[], s: SpeedSample): Bucket[] {
  const last = coarse[coarse.length - 1]
  // Kept in the bucket, not read from the gap between two of them: a pause in
  // the samples would pass for a wide bucket and blur the rest of the copy.
  const width = last?.widthMs ?? BUCKET_MS
  const one: Bucket = { ...s, startMs: s.tMs, count: 1, widthMs: width }
  if (last && s.tMs - last.startMs < width) return [...coarse.slice(0, -1), merge(last, one)]
  const next = [...coarse, one]
  if (next.length <= MAX_BUCKETS) return next
  const halved: Bucket[] = []
  for (let i = 0; i < next.length; i += 2) {
    halved.push({ ...(i + 1 < next.length ? merge(next[i], next[i + 1]) : next[i]), widthMs: width * 2 })
  }
  return halved
}
