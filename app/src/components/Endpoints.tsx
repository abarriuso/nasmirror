import { useEffect, useState } from 'react'
import { api } from '../api'
import { describeEndpoint } from '../endpoints'
import { useAdvanced } from '../mode'
import { formatAgo } from '../home'
import { formatBytes, formatCount } from '../format'
import type { Verification } from '../verify'
import type { DriveWhereabouts, EndpointStatus, Profile, WakeOutcome } from '../types'

/** "Destination: nas online · 2.48 TB free of 8.00 TB". */
export function EndpointLine({ label, status }: { label: string; status: EndpointStatus | undefined }) {
  const advanced = useAdvanced()
  const { tone, text, title } = describeEndpoint(status, advanced)
  return (
    <span className={`endpoint endpoint--${tone}`} title={title}>
      <i className="endpoint__dot" aria-hidden="true" />
      <span className="endpoint__label">{label}</span> {text}
    </span>
  )
}

const WAKE_TEXT: Record<WakeOutcome, string> = {
  awake: 'Awake',
  already_awake: 'Was already on',
  sent: 'Wake-up sent',
}

/**
 * Wakes a job's device without copying: its Wake-on-LAN, then the wait for
 * it to answer, which can be stopped. Says how it went for a few seconds.
 */
export function WakeButton({
  profile,
  online,
  disabled,
  onDone,
}: {
  profile: Profile
  /** Its NAS already answers: nothing to wake, so no button (what a wake just said stays). */
  online: boolean
  disabled: boolean
  onDone: () => void
}) {
  const [wakeId, setWakeId] = useState<string | null>(null)
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null)
  useEffect(() => {
    if (!said) return
    const id = window.setTimeout(() => setSaid(null), 6000)
    return () => window.clearTimeout(id)
  }, [said])

  const wake = async () => {
    const id = crypto.randomUUID()
    setWakeId(id)
    setSaid(null)
    try {
      setSaid({ text: WAKE_TEXT[await api.wakeDevice(profile, id)], bad: false })
    } catch (e: unknown) {
      const text = e instanceof Error ? e.message : String(e)
      setSaid({ text: /cancelled/i.test(text) ? 'Stopped waiting' : text, bad: !/cancelled/i.test(text) })
    } finally {
      setWakeId(null)
      onDone()
    }
  }

  const timeout = profile.wake_on_lan?.timeout_secs ?? 120
  return (
    <span className="wake">
      {wakeId ? (
        <>
          <span className="wake__busy" role="status">
            Waking… up to {timeout} s
          </span>
          <button type="button" className="quiet" onClick={() => api.cancelWake(wakeId)}>
            Stop
          </button>
        </>
      ) : online ? null : (
        <button
          type="button"
          className="quiet"
          disabled={disabled}
          title="Send the Wake-on-LAN packet and wait for the device to answer, without copying anything"
          onClick={wake}
        >
          Wake
        </button>
      )}
      {said && (
        <span className={`wake__said${said.bad ? ' wake__said--bad' : ''}`} role="status">
          {said.text}
        </span>
      )}
    </span>
  )
}

/** "“BACKUP”", or "the backup drive" when it has no label. */
function driveName(label: string | undefined): string {
  return label?.trim() ? `“${label.trim()}”` : 'the backup drive'
}

/**
 * What the card should say about the job's destination drive beyond whether
 * it is plugged in: found under another letter, another drive at its letter
 * (with the choice to make it the backup drive), a disk that reports a
 * problem.
 */
export function DriveNotice({
  profile,
  status,
  onProfiles,
}: {
  profile: Profile
  status: EndpointStatus | undefined
  onProfiles: (profiles: Profile[]) => void
}) {
  const remembered = profile.destination_volume
  const here = status?.volume?.serial ?? null
  // Only when the drive at the letter is not the remembered one.
  const astray = !!remembered && status?.kind === 'local' && here !== remembered.serial
  const [where, setWhere] = useState<DriveWhereabouts | null>(null)
  const [adopting, setAdopting] = useState(false)
  useEffect(() => {
    if (!astray) return
    let live = true
    api
      .locateDestination(profile)
      .then((w) => live && setWhere(w))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [astray, here, status?.reachable, profile])

  const disk = status?.reachable ? status.disk : null
  const failing = disk && disk.health && disk.health.toLowerCase() !== 'healthy'
  const name = driveName(remembered?.label)
  return (
    <>
      {astray && where?.state === 'moved' && (
        <span className="profile-card__health profile-card__health--info" title={where.destination}>
          {name} is now at {where.destination.slice(0, 2)}: copies go there
        </span>
      )}
      {astray && where?.state === 'replaced' && (
        <span className="drive-notice">
          <span className="profile-card__health profile-card__health--warn">
            {profile.destination.slice(0, 2)} is now another drive ({driveName(where.found.label)}), not {name}: the
            job will not copy onto it
          </span>
          <button
            type="button"
            className="quiet"
            disabled={adopting}
            title={`Make ${driveName(where.found.label)} this job's backup drive from now on`}
            onClick={async () => {
              setAdopting(true)
              try {
                onProfiles(await api.adoptDestinationDrive(profile.id))
              } finally {
                setAdopting(false)
              }
            }}
          >
            Use this drive
          </button>
        </span>
      )}
      {failing && (
        <span className="profile-card__health profile-card__health--error" title={`${disk.model} · ${disk.health}`}>
          The destination disk reports a problem{disk.operational && disk.operational !== 'OK' ? ` (${disk.operational})` : ''}:
          copy its data to another drive soon
        </span>
      )}
    </>
  )
}

/** Ejects a removable destination drive, as Explorer's "Eject" does. */
export function EjectButton({
  status,
  disabled,
  onDone,
}: {
  status: EndpointStatus | undefined
  disabled: boolean
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null)
  useEffect(() => {
    if (!said) return
    const id = window.setTimeout(() => setSaid(null), 8000)
    return () => window.clearTimeout(id)
  }, [said])
  const removable = status?.kind === 'local' && status.reachable && status.disk?.removable
  if (!removable && !said) return null
  return (
    <span className="wake">
      {removable && (
        <button
          type="button"
          className="quiet"
          disabled={disabled || busy}
          title="Eject the destination drive, so it can be unplugged safely"
          onClick={async () => {
            setBusy(true)
            try {
              await api.ejectDrive(status!.path)
              setSaid({ text: 'Ejected: safe to unplug', bad: false })
            } catch (e: unknown) {
              setSaid({ text: e instanceof Error ? e.message : String(e), bad: true })
            } finally {
              setBusy(false)
              onDone()
            }
          }}
        >
          {busy ? 'Ejecting…' : 'Eject'}
        </button>
      )}
      {said && (
        <span className={`wake__said${said.bad ? ' wake__said--bad' : ''}`} role="status">
          {said.text}
        </span>
      )}
    </span>
  )
}

/**
 * The job's last check of its backup, or the one running: how far it has
 * got, or what it found, with the files that differ in the details.
 */
export function VerifyStatus({
  verification,
  now,
  onStop,
}: {
  verification: Verification | undefined
  now: number
  onStop: () => void
}) {
  const advanced = useAdvanced()
  if (!verification) return null
  if (verification.state === 'running') {
    const p = verification.progress
    const text = !p
      ? 'Starting the check…'
      : p.files_total === 0
        ? `Listing the source… ${formatCount(p.listed)} files`
        : `Checking ${formatCount(p.files_done)} of ${formatCount(p.files_total)} files · ${formatBytes(p.bytes_done)} of ${formatBytes(p.bytes_total)}`
    return (
      <span className="verify verify--running" role="status">
        <span className="profile-card__health profile-card__health--info" title={p?.current || undefined}>
          {text}
        </span>
        <button type="button" className="quiet" onClick={onStop}>
          Stop
        </button>
      </span>
    )
  }
  const ago = formatAgo(now - verification.at)
  if (verification.state === 'failed') {
    return (
      <span className="profile-card__health profile-card__health--error" title={verification.error}>
        The check could not run: {verification.error}
      </span>
    )
  }
  const r = verification.report
  const lists = r && (r.differ.length > 0 || r.missing.length > 0 || r.unreadable.length > 0)
  return (
    <span className="verify">
      <span
        className={`profile-card__health profile-card__health--${verification.ok ? 'info' : 'error'}`}
        title={verification.summary}
      >
        Verified {ago}: {verification.ok ? (advanced ? verification.summary.replace(/^Checked /, '') : 'the backup matches the source') : verification.summary.replace(/^Checked [^:]*: /, '')}
      </span>
      {lists && (
        <details className="verify__details">
          <summary>Which files</summary>
          <FileList title="Differ from the source (the backup's copy is damaged or was changed)" files={r.differ} count={r.differ_count} />
          <FileList title="Missing from the backup" files={r.missing} count={r.missing_count} />
          <FileList title="Could not be read" files={r.unreadable} count={r.unreadable_count} />
          {r.differ_count > 0 && (
            <p className="verify__hint">
              The copy does not replace these by itself, as their size and date match the source. To repair
              them, check that the source&apos;s files open well, delete the damaged ones from the backup, and run
              the job: it copies them again.
            </p>
          )}
        </details>
      )}
    </span>
  )
}

function FileList({ title, files, count }: { title: string; files: string[]; count: number }) {
  if (count === 0) return null
  return (
    <div className="verify__list">
      <p>{title}</p>
      <ul>
        {files.map((f) => (
          <li key={f}>
            <code>{f}</code>
          </li>
        ))}
        {count > files.length && <li>and {formatCount(count - files.length)} more</li>}
      </ul>
    </div>
  )
}
