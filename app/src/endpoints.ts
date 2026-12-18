import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from './api'
import { formatBytes } from './format'
import type { EndpointStatus } from './types'

/** How often the home screen asks again whether each NAS and drive is there. */
const REFRESH_MS = 30_000
/** Under this share of its size free, a drive is shown as nearly full. */
const LOW_SPACE = 0.1

export type Endpoints = Map<string, EndpointStatus>

/**
 * Whether each of `paths` can be reached, and the room left on it: asked
 * at once, every 30 s while `active`, and whenever the window comes back to
 * the front (a drive plugged in meanwhile, a NAS woken from elsewhere).
 */
export function useEndpoints(paths: readonly string[], active: boolean): { endpoints: Endpoints; refresh: () => void } {
  const [endpoints, setEndpoints] = useState<Endpoints>(() => new Map())
  const key = [...new Set(paths)].sort().join('\n')
  const keyRef = useRef(key)
  useLayoutEffect(() => {
    keyRef.current = key
  }, [key])

  const refresh = useCallback(() => {
    const asked = keyRef.current
    for (const path of asked ? asked.split('\n') : []) {
      api
        .endpointStatus(path)
        .then((status) => {
          // A job edited or deleted meanwhile: its old path is no longer wanted.
          if (!keyRef.current.split('\n').includes(path)) return
          setEndpoints((prev) => new Map(prev).set(path, status))
        })
        .catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (!active) return
    refresh()
    const id = window.setInterval(refresh, REFRESH_MS)
    window.addEventListener('focus', refresh)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('focus', refresh)
    }
  }, [active, key, refresh])

  return { endpoints, refresh }
}

/** good: there and room to spare; warn: nearly full; off: not reachable. */
export type EndpointTone = 'good' | 'warn' | 'off' | 'checking'

export function describeEndpoint(status: EndpointStatus | undefined, advanced: boolean): { tone: EndpointTone; text: string; title: string } {
  if (!status) return { tone: 'checking', text: 'Checking…', title: 'Checking whether it can be reached' }
  const share = status.kind === 'share'
  if (!status.reachable) {
    return share
      ? {
          tone: 'off',
          text: `${status.host ?? 'The NAS'} is not answering`,
          title: 'Asleep, switched off, or not on this network. Wake it, or check that it is on.',
        }
      : { tone: 'off', text: 'Drive not connected', title: 'Plug in the drive this job copies to or from.' }
  }
  const where = share ? `${status.host ?? 'NAS'} online` : 'Drive connected'
  const latency = share && advanced && status.latency_ms !== null ? ` · ${status.latency_ms} ms` : ''
  if (status.free_bytes === null || status.total_bytes === null || status.total_bytes === 0) {
    return { tone: 'good', text: `${where}${latency}`, title: status.path }
  }
  const low = status.free_bytes / status.total_bytes < LOW_SPACE
  return {
    tone: low ? 'warn' : 'good',
    text: `${where}${latency} · ${low ? 'only ' : ''}${formatBytes(status.free_bytes)} free of ${formatBytes(status.total_bytes)}`,
    title: low ? 'Nearly full: a large copy may not fit.' : status.path,
  }
}

