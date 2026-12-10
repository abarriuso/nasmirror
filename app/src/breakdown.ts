import type { Breakdown, FileKind, FolderNode, Tally } from './types'

/**
 * How each kind of file reads (in full, and short for a one-line summary),
 * and its colour: warm and muted to sit with the orange of the app, each
 * still told apart from its neighbours on the near-black background.
 */
export const KIND: Record<FileKind, { label: string; short: string; color: string }> = {
  image: { label: 'Photos & images', short: 'Photos', color: '#ff6a2b' },
  video: { label: 'Video', short: 'Video', color: '#e3b448' },
  audio: { label: 'Audio', short: 'Audio', color: '#d77a9b' },
  document: { label: 'Documents', short: 'Documents', color: '#ece9e1' },
  code: { label: 'Code & config', short: 'Code', color: '#86b9a3' },
  archive: { label: 'Archives', short: 'Archives', color: '#b48a68' },
  disk_image: { label: 'Disk images & VMs', short: 'Disk images', color: '#7d9fc4' },
  program: { label: 'Programs', short: 'Programs', color: '#e2574c' },
  other: { label: 'Other', short: 'Other', color: '#6f6c65' },
}

export const NO_TALLY: Tally = { files: 0, bytes: 0 }

/** `part` as a fraction of `whole`, from 0 to 1. */
export function share(part: number, whole: number): number {
  return whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0
}

/** Whether there is a breakdown with any files in it to show. */
export function hasFiles(b: Breakdown | null | undefined): b is Breakdown {
  return !!b && b.folders.files > 0
}

/** A power-of-1024 size bound as a round figure: 65536 → "64 KB". */
export function formatBound(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${Number.isInteger(v) ? v : v.toFixed(1)} ${units[i]}`
}

/** The range of size class `i`: "< 64 KB", "64 KB – 1 MB", "≥ 4 GB". */
export function sizeClassLabel(bounds: readonly number[], i: number): string {
  if (i === 0) return `< ${formatBound(bounds[0])}`
  if (i >= bounds.length) return `≥ ${formatBound(bounds[bounds.length - 1])}`
  return `${formatBound(bounds[i - 1])} – ${formatBound(bounds[i])}`
}

/**
 * Files under `limit` bytes: how many, and how much data. Below about 1 MB a
 * copy over SMB is bound by the round trips each file costs, not by the
 * bandwidth, so this says why a run of small files crawls.
 */
export function smallFiles(b: Breakdown, limit = 1 << 20): Tally {
  return b.sizes.reduce(
    (sum, t, i) => (i < b.size_bounds.length && b.size_bounds[i] <= limit ? addTally(sum, t) : sum),
    NO_TALLY,
  )
}

function addTally(a: Tally, b: Tally): Tally {
  return { files: a.files + b.files, bytes: a.bytes + b.bytes }
}

/**
 * The kind of `path`, if its extension is among those the breakdown names:
 * the window does not keep a copy of the backend's table of extensions.
 */
export function kindOfFile(path: string, b: Breakdown): FileKind | null {
  const name = path.split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = name.slice(dot + 1).toLowerCase()
  return b.extensions.find((e) => e.ext === ext)?.kind ?? null
}

/** The folder at `path` (names from the source down), or `null` if the tree does not reach it. */
export function folderAt(root: FolderNode, path: readonly string[]): FolderNode | null {
  let node: FolderNode | undefined = root
  for (const name of path) {
    node = node.children.find((c) => c.name === name)
    if (!node) return null
  }
  return node
}

/** What `node` holds outside the folders it names: files right in it, and smaller folders. */
export function unnamedRest(node: FolderNode): Tally {
  const named = node.children.reduce(addTally, NO_TALLY)
  return {
    files: Math.max(0, node.files - named.files),
    bytes: Math.max(0, node.bytes - named.bytes),
  }
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Lays `items` out as a squarified treemap in `rect` (Bruls, Huizing & van
 * Wijk, 2000): each item gets an area in proportion to its value, laid in
 * rows along the shorter side, and a row grows only while that keeps its
 * worst aspect ratio from getting worse. Largest first; items with no value
 * are left out.
 */
export function squarify<T>(items: readonly { value: number; data: T }[], rect: Rect): (Rect & { data: T })[] {
  const sorted = items.filter((it) => it.value > 0).sort((a, b) => b.value - a.value)
  const total = sorted.reduce((sum, it) => sum + it.value, 0)
  if (total <= 0 || rect.w <= 0 || rect.h <= 0) return []
  const scale = (rect.w * rect.h) / total
  const areas = sorted.map((it) => it.value * scale)
  const out: (Rect & { data: T })[] = []
  let free = { ...rect }

  // The worst aspect ratio of a row of `row` areas laid along a side of `side`.
  const worst = (row: number[], side: number) => {
    const sum = row.reduce((a, b) => a + b, 0)
    const max = Math.max(...row)
    const min = Math.min(...row)
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min))
  }

  // Lays the row along the shorter side of the free space, and takes it off.
  const place = (first: number, row: number[]) => {
    const sum = row.reduce((a, b) => a + b, 0)
    if (free.w >= free.h) {
      const w = sum / free.h
      let y = free.y
      row.forEach((area, k) => {
        const h = area / w
        out.push({ x: free.x, y, w, h, data: sorted[first + k].data })
        y += h
      })
      free = { x: free.x + w, y: free.y, w: free.w - w, h: free.h }
    } else {
      const h = sum / free.w
      let x = free.x
      row.forEach((area, k) => {
        const w = area / h
        out.push({ x, y: free.y, w, h, data: sorted[first + k].data })
        x += w
      })
      free = { x: free.x, y: free.y + h, w: free.w, h: free.h - h }
    }
  }

  let first = 0
  let row: number[] = []
  for (let i = 0; i < areas.length; i++) {
    const side = Math.min(free.w, free.h)
    if (row.length === 0 || worst([...row, areas[i]], side) <= worst(row, side)) {
      row.push(areas[i])
      continue
    }
    place(first, row)
    first = i
    row = [areas[i]]
  }
  if (row.length > 0) place(first, row)
  return out
}
