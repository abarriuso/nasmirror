import { describe, expect, it } from 'vitest'
import { reportOk, summarize } from './verify'
import type { VerifyReport } from './types'

const GB = 1024 ** 3

function report(extra: Partial<VerifyReport> = {}): VerifyReport {
  return {
    sampled: true,
    files_in_source: 48_212,
    files_checked: 1_000,
    bytes_checked: 7.9 * GB,
    differ: [],
    differ_count: 0,
    missing: [],
    missing_count: 0,
    unreadable: [],
    unreadable_count: 0,
    changed_since: 3,
    ...extra,
  }
}

describe('summarize', () => {
  it('says what a sample found', () => {
    expect(summarize({ kind: 'files', report: report() })).toEqual({
      ok: true,
      summary: 'Checked 1,000 of 48,212 files (7.90 GB, a random sample): all match the source',
    })
  })

  it('names each kind of problem', () => {
    const r = report({ sampled: false, files_checked: 10, differ_count: 1, missing_count: 4, unreadable_count: 2 })
    expect(reportOk(r)).toBe(false)
    expect(summarize({ kind: 'files', report: r })).toEqual({
      ok: false,
      summary: 'Checked 10 files (7.90 GB): 1 differs from the source, 4 missing from the backup, 2 could not be read',
    })
  })

  it('restic checks and stopped checks', () => {
    expect(summarize({ kind: 'restic', full: false })?.summary).toBe('restic read back 5% of the backup: all intact')
    expect(summarize({ kind: 'cancelled' })).toBeNull()
  })
})
