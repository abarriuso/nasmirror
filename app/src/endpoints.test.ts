import { describe, expect, it } from 'vitest'
import { describeEndpoint } from './endpoints'
import type { EndpointStatus } from './types'

const TB = 1024 ** 4

function share(over: Partial<EndpointStatus> = {}): EndpointStatus {
  return {
    path: '\\\\nas\\backup\\Photos',
    kind: 'share',
    host: 'nas',
    reachable: true,
    latency_ms: 4,
    free_bytes: 2 * TB,
    total_bytes: 8 * TB,
    ...over,
  }
}

function drive(over: Partial<EndpointStatus> = {}): EndpointStatus {
  return { ...share(), path: 'E:\\Backup', kind: 'local', host: null, latency_ms: null, ...over }
}

describe('describeEndpoint', () => {
  it('says it is checking before the first answer', () => {
    expect(describeEndpoint(undefined, false).tone).toBe('checking')
  })

  it('names the NAS that answers and the room left', () => {
    const d = describeEndpoint(share(), false)
    expect(d.tone).toBe('good')
    expect(d.text).toBe('nas online · 2.00 TB free of 8.00 TB')
  })

  it('adds the response time in advanced mode only', () => {
    expect(describeEndpoint(share(), true).text).toContain('nas online · 4 ms')
    expect(describeEndpoint(share(), false).text).not.toContain('ms')
  })

  it('tells a NAS that does not answer from a drive that is not plugged in', () => {
    const nas = describeEndpoint(share({ reachable: false, latency_ms: null, free_bytes: null, total_bytes: null }), false)
    expect(nas.tone).toBe('off')
    expect(nas.text).toBe('nas is not answering')
    expect(nas.title).toMatch(/asleep/i)
    const usb = describeEndpoint(drive({ reachable: false, free_bytes: null, total_bytes: null }), false)
    expect(usb.text).toBe('Drive not connected')
  })

  it('warns when under a tenth of the drive is free', () => {
    const d = describeEndpoint(drive({ free_bytes: 0.05 * TB, total_bytes: 2 * TB }), false)
    expect(d.tone).toBe('warn')
    expect(d.text).toMatch(/^Drive connected · only .* free of 2\.00 TB$/)
  })

  it('still says it is there when its size could not be read', () => {
    const d = describeEndpoint(share({ free_bytes: null, total_bytes: null }), false)
    expect(d.tone).toBe('good')
    expect(d.text).toBe('nas online')
  })
})
