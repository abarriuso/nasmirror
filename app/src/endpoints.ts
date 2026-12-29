import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from './api'
import { formatBytes } from './format'
import type { EndpointStatus } from './types'

/** How often the home screen asks again whether each NAS and drive is there. */
const REFRESH_MS = 30_000
/** How often a local drive that is not plugged in is looked for: cheap, and plugging it in should show at once. */
const PLUG_MS = 3_000
/** Under this share of its size free, a drive is shown as nearly full. */
const LOW_SPACE = 0.1

export type Endpoints = Map<string, EndpointStatus>

/**
 * Whether each of `paths` can be reached, and the room left on it: asked
 * at once, every 30 s while `active`, and whenever the window comes back to
 * the front (a drive plugged in meanwhile, a NAS woken from elsewhere).
 */
export function useEndpoints(
  paths: readonly string[],
  active: boolean,
): {
  endpoints: Endpoints
  /** When each local drive was seen plugged in, having been seen unplugged. */
  plugged: Map<string, number>
  refresh: (only?: (path: string) => boolean) => void
} {
  const [endpoints, setEndpoints] = useState<Endpoints>(() => new Map())
  const [plugged, setPlugged] = useState<Map<string, number>>(() => new Map())
  const key = [...new Set(paths)].sort().join('\n')
  const keyRef = useRef(key)
  useLayoutEffect(() => {
    keyRef.current = key
  }, [key])

  const latest = useRef<Endpoints>(endpoints)
  useLayoutEffect(() => {
    latest.current = endpoints
  }, [endpoints])

  const refresh = useCallback((only?: (path: string) => boolean) => {
    const asked = keyRef.current
    for (const path of asked ? asked.split('\n') : []) {
      if (only && !only(path)) continue
      api
        .endpointStatus(path)
        .then((status) => {
          // A job edited or deleted meanwhile: its old path is no longer wanted.
          if (!keyRef.current.split('\n').includes(path)) return
          const before = latest.current.get(path)
          if (before?.kind === 'local' && !before.reachable && status.reachable) {
            setPlugged((prev) => new Map(prev).set(path, Date.now()))
          }
          latest.current = new Map(latest.current).set(path, status)
          setEndpoints((prev) => new Map(prev).set(path, status))
        })
        .catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const all = () => refresh()
    all()
    const id = window.setInterval(all, REFRESH_MS)
    // Drives not plugged in: looked for often, so plugging one in shows at once.
    const unplugged = window.setInterval(
      () => refresh((path) => {
        const s = latest.current.get(path)
        return s !== undefined && s.kind === 'local' && !s.reachable
      }),
      PLUG_MS,
    )
    window.addEventListener('focus', all)
    return () => {
      window.clearInterval(id)
      window.clearInterval(unplugged)
      window.removeEventListener('focus', all)
    }
  }, [active, key, refresh])

  return { endpoints, plugged, refresh }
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
  const disk = !share && advanced && status.disk?.model ? ` (${status.disk.model}${status.disk.bus ? `, ${status.disk.bus}` : ''})` : ''
  const where = share ? `${status.host ?? 'NAS'} online` : `Drive connected${disk}`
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

