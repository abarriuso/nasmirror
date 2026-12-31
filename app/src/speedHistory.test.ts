import { describe, expect, it } from 'vitest'
import { BUCKET_MS, MAX_BUCKETS, foldInto, type Bucket } from './speedHistory'

const sample = (tMs: number, bytesPerSec: number) => ({ tMs, bytesPerSec, itemsPerSec: 1, progress: 0 })

describe('foldInto', () => {
  it('averages samples that fall in one bucket', () => {
    let coarse: Bucket[] = []
    coarse = foldInto(coarse, sample(0, 100))
    coarse = foldInto(coarse, sample(500, 300))
    expect(coarse).toHaveLength(1)
    expect(coarse[0].bytesPerSec).toBe(200)
    expect(coarse[0].count).toBe(2)
  })

  it('starts a new bucket once the last is full', () => {
    let coarse: Bucket[] = []
    coarse = foldInto(coarse, sample(0, 100))
    coarse = foldInto(coarse, sample(BUCKET_MS, 300))
    expect(coarse).toHaveLength(2)
  })

  it('keeps its detail after a pause in the samples', () => {
    let coarse: Bucket[] = []
    coarse = foldInto(coarse, sample(0, 100))
    // A minute with nothing, then a steady copy again.
    for (let i = 0; i < 10; i++) coarse = foldInto(coarse, sample(60_000 + i * BUCKET_MS, 100 + i))
    expect(coarse).toHaveLength(11)
    expect(coarse.at(-1)!.bytesPerSec).toBe(109)
  })

  it('halves past the limit, keeping the average', () => {
    let coarse: Bucket[] = []
    for (let i = 0; i <= MAX_BUCKETS; i++) coarse = foldInto(coarse, sample(i * BUCKET_MS, 100))
    expect(coarse.length).toBeLessThanOrEqual(MAX_BUCKETS / 2 + 1)
    expect(coarse.every((b) => b.bytesPerSec === 100)).toBe(true)
    // Later samples land in buckets twice as wide.
    const before = coarse.length
    coarse = foldInto(coarse, sample((MAX_BUCKETS + 1) * BUCKET_MS, 100))
    coarse = foldInto(coarse, sample((MAX_BUCKETS + 1.5) * BUCKET_MS, 100))
    expect(coarse.length).toBeLessThanOrEqual(before + 1)
  })
})
