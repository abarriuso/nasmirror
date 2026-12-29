import { useCallback, useEffect, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { api } from './api'
import { formatBytes, formatCount } from './format'
import type { Profile, VerifyOutcome, VerifyProgress, VerifyReport } from './types'

/** A check of the backup, running or done. */
export type Verification =
  | { state: 'running'; verifyId: string; full: boolean; progress: VerifyProgress | null }
  | { state: 'done'; at: number; full: boolean; ok: boolean; summary: string; report: VerifyReport | null }
  | { state: 'failed'; at: number; full: boolean; error: string }

const STORE_KEY = 'nasmirror.verified'

type Stored = Record<string, Extract<Verification, { state: 'done' }>>

function load(): Stored {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Stored
  } catch {
    return {}
  }
}

function store(id: string, v: Extract<Verification, { state: 'done' }>) {
  try {
    // The lists of files stay out: they can be long, and the card only needs the verdict.
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...load(), [id]: { ...v, report: null } }))
  } catch {
    // Storage full or disabled: the result is still shown until the window closes.
  }
}

/** Whether a report found nothing wrong with the backup. */
export function reportOk(r: VerifyReport): boolean {
  return r.differ_count === 0 && r.missing_count === 0 && r.unreadable_count === 0
}

/** What a check found, in a line. */
export function summarize(outcome: VerifyOutcome): { ok: boolean; summary: string } | null {
  if (outcome.kind === 'cancelled') return null
  if (outcome.kind === 'restic') {
    return {
      ok: true,
      summary: outcome.full
        ? 'restic read back every snapshot: all intact'
        : 'restic read back 5% of the backup: all intact',
    }
  }
  const r = outcome.report
  const checked = r.sampled
    ? `${formatCount(r.files_checked)} of ${formatCount(r.files_in_source)} files (${formatBytes(r.bytes_checked)}, a random sample)`
    : `${formatCount(r.files_checked)} files (${formatBytes(r.bytes_checked)})`
  if (reportOk(r)) return { ok: true, summary: `Checked ${checked}: all match the source` }
  const problems = [
    r.differ_count > 0 && `${formatCount(r.differ_count)} ${r.differ_count === 1 ? 'differs' : 'differ'} from the source`,
    r.missing_count > 0 && `${formatCount(r.missing_count)} missing from the backup`,
    r.unreadable_count > 0 && `${formatCount(r.unreadable_count)} could not be read`,
  ].filter(Boolean)
  return { ok: false, summary: `Checked ${checked}: ${problems.join(', ')}` }
}

/**
 * The checks of each job's backup: started from its card, followed through
 * their progress events, and the last result of each kept between sessions.
 */
export function useVerifications(): {
  verifications: Map<string, Verification>
  start: (p: Profile, full: boolean, password: string, resticPassword: string) => void
  stop: (profileId: string) => void
} {
  const [verifications, setVerifications] = useState<Map<string, Verification>>(
    () => new Map(Object.entries(load())),
  )

  useEffect(() => {
    const unlisten = listen<VerifyProgress & { verify_id: string }>('verify-progress', (e) => {
      setVerifications((prev) => {
        for (const [id, v] of prev) {
          if (v.state === 'running' && v.verifyId === e.payload.verify_id) {
            return new Map(prev).set(id, { ...v, progress: e.payload })
          }
        }
        return prev
      })
    })
    return () => {
      void unlisten.then((f) => f())
    }
  }, [])

  const start = useCallback((p: Profile, full: boolean, password: string, resticPassword: string) => {
    const verifyId = crypto.randomUUID()
    const before = load()[p.id]
    setVerifications((prev) => new Map(prev).set(p.id, { state: 'running', verifyId, full, progress: null }))
    api
      .verifyCopy(p, password, resticPassword, full, verifyId)
      .then((outcome) => {
        const said = summarize(outcome)
        setVerifications((prev) => {
          const next = new Map(prev)
          if (!said) {
            // Stopped: back to what was known before.
            if (before) next.set(p.id, before)
            else next.delete(p.id)
            return next
          }
          const done = {
            state: 'done' as const,
            at: Date.now(),
            full,
            ...said,
            report: outcome.kind === 'files' ? outcome.report : null,
          }
          store(p.id, done)
          return next.set(p.id, done)
        })
      })
      .catch((e: unknown) => {
        const error = e instanceof Error ? e.message : String(e)
        setVerifications((prev) => new Map(prev).set(p.id, { state: 'failed', at: Date.now(), full, error }))
      })
  }, [])

  const stop = useCallback(
    (profileId: string) => {
      const v = verifications.get(profileId)
      if (v?.state === 'running') void api.cancelVerify(v.verifyId)
    },
    [verifications],
  )

  return { verifications, start, stop }
}
