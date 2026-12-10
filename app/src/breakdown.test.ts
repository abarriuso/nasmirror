import { describe, expect, it } from 'vitest'
import {
  folderAt,
  formatBound,
  hasFiles,
  kindOfFile,
  share,
  sizeClassLabel,
  smallFiles,
  squarify,
  unnamedRest,
} from './breakdown'
import type { Breakdown, FolderNode } from './types'

const BOUNDS = [64 << 10, 1 << 20, 16 << 20, 256 << 20, 4 * 2 ** 30]

function folder(name: string, files: number, bytes: number, children: FolderNode[] = []): FolderNode {
  return { name, files, bytes, children }
}

const TREE = folder('', 10, 1000, [
  folder('Trips', 6, 800, [folder('2015', 4, 500), folder('2016', 2, 300)]),
  folder('Work', 3, 150),
])

function breakdown(sizes: [number, number][]): Breakdown {
  return {
    kinds: [],
    extensions: [],
    sizes: sizes.map(([files, bytes]) => ({ files, bytes })),
    size_bounds: BOUNDS,
    folders: TREE,
  }
}

describe('size classes', () => {
  it('read as round figures', () => {
    expect(formatBound(64 << 10)).toBe('64 KB')
    expect(formatBound(4 * 2 ** 30)).toBe('4 GB')
    expect(formatBound(1536)).toBe('1.5 KB')
  })

  it('label the open ends', () => {
    expect(sizeClassLabel(BOUNDS, 0)).toBe('< 64 KB')
    expect(sizeClassLabel(BOUNDS, 1)).toBe('64 KB – 1 MB')
    expect(sizeClassLabel(BOUNDS, 5)).toBe('≥ 4 GB')
  })

  it('add up the files under 1 MB', () => {
    const b = breakdown([[900, 9_000], [80, 20_000], [15, 90_000], [4, 0], [1, 0], [0, 0]])
    expect(smallFiles(b)).toEqual({ files: 980, bytes: 29_000 })
  })
})

describe('folders', () => {
  it('are found by their path', () => {
    expect(folderAt(TREE, [])).toBe(TREE)
    expect(folderAt(TREE, ['Trips', '2016'])?.bytes).toBe(300)
    expect(folderAt(TREE, ['Trips', '2017'])).toBeNull()
  })

  it('leave out of their children what the tree does not name', () => {
    expect(unnamedRest(TREE)).toEqual({ files: 1, bytes: 50 })
    expect(unnamedRest(folder('x', 1, 10))).toEqual({ files: 1, bytes: 10 })
  })

  it('count as a breakdown only with files in them', () => {
    expect(hasFiles(breakdown([]))).toBe(true)
    expect(hasFiles(null)).toBe(false)
    expect(hasFiles({ ...breakdown([]), folders: folder('', 0, 0) })).toBe(false)
  })
})

describe('the kind of a file', () => {
  const b: Breakdown = {
    ...breakdown([]),
    extensions: [
      { ext: 'jpg', kind: 'image', files: 1, bytes: 1 },
      { ext: 'ts', kind: 'video', files: 1, bytes: 1 },
    ],
  }

  it('comes from the extensions the breakdown names', () => {
    expect(kindOfFile(String.raw`C:\Photos\2015\IMG_0001.JPG`, b)).toBe('image')
    expect(kindOfFile('D:/rec/show.ts', b)).toBe('video')
  })

  it('is unknown for other extensions and names without one', () => {
    expect(kindOfFile(String.raw`C:\a\b.pdf`, b)).toBeNull()
    expect(kindOfFile(String.raw`C:\a\.gitignore`, b)).toBeNull()
    expect(kindOfFile(String.raw`C:\a\README`, b)).toBeNull()
  })
})

describe('share', () => {
  it('stays between 0 and 1', () => {
    expect(share(1, 4)).toBe(0.25)
    expect(share(5, 4)).toBe(1)
    expect(share(1, 0)).toBe(0)
  })
})

describe('squarify', () => {
  const rect = { x: 10, y: 20, w: 600, h: 400 }
  const items = [6, 6, 4, 3, 2, 2, 1].map((value, i) => ({ value, data: `item${i}` }))
  const tiles = squarify(items, rect)

  it('gives each item an area in proportion to its value', () => {
    const area = rect.w * rect.h
    const total = items.reduce((s, it) => s + it.value, 0)
    tiles.forEach((t) => {
      const value = items.find((it) => it.data === t.data)!.value
      expect(t.w * t.h).toBeCloseTo((value / total) * area, 6)
    })
  })

  it('fills the rectangle without leaving it', () => {
    const sum = tiles.reduce((s, t) => s + t.w * t.h, 0)
    expect(sum).toBeCloseTo(rect.w * rect.h, 6)
    for (const t of tiles) {
      expect(t.x).toBeGreaterThanOrEqual(rect.x - 1e-9)
      expect(t.y).toBeGreaterThanOrEqual(rect.y - 1e-9)
      expect(t.x + t.w).toBeLessThanOrEqual(rect.x + rect.w + 1e-9)
      expect(t.y + t.h).toBeLessThanOrEqual(rect.y + rect.h + 1e-9)
    }
  })

  it('keeps the tiles close to square', () => {
    // The paper's example: no tile worse than 3:1 for these values.
    for (const t of tiles) expect(Math.max(t.w / t.h, t.h / t.w)).toBeLessThan(3)
  })

  it('leaves out items with no value, and lays out nothing in no space', () => {
    expect(squarify([{ value: 0, data: 'a' }, { value: 1, data: 'b' }], rect).map((t) => t.data)).toEqual(['b'])
    expect(squarify(items, { x: 0, y: 0, w: 0, h: 100 })).toEqual([])
    expect(squarify([], rect)).toEqual([])
  })
})
