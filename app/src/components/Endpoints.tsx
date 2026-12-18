import { useEffect, useState } from 'react'
import { api } from '../api'
import { describeEndpoint } from '../endpoints'
import { useAdvanced } from '../mode'
import type { EndpointStatus, Profile, WakeOutcome } from '../types'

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
