/**
 * A pretend backend for `npm run dev` in a plain browser, where there is no
 * Tauri: made-up jobs, history and a copy that runs on timers, so every
 * screen can be seen and designed without touching real files. Loaded only
 * in development and in the build Lighthouse audits, outside Tauri (see
 * main.tsx); never in the app's builds.
 */
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { emit } from '@tauri-apps/api/event'
import type {
  Breakdown,
  EndpointStatus,
  FolderNode,
  HistoryEntry,
  JobEvent,
  JobRequest,
  JobResult,
  Outcome,
  Profile,
  SpaceCheck,
} from '../types'
import { emptyAdvanced, emptyRestic } from '../types'

const CHANNEL = 'nasmirror://job'
const GB = 1024 ** 3
const MB = 1024 ** 2

function profile(p: Partial<Profile> & Pick<Profile, 'id' | 'name' | 'source' | 'destination'>): Profile {
  return {
    mode: 'mirror',
    credentials: null,
    wake_on_lan: null,
    advanced: emptyAdvanced(),
    engine: 'robocopy',
    restic: emptyRestic(),
    ...p,
  }
}

/** The USB drive E:, ejected from a card and plugged back in a few seconds later. */
const BACKUP_DRIVE = { serial: 0xb0b, label: 'BACKUP' }
let usbEjectedUntil = 0
/** Checks of a backup running, by id, to stop them. */
const verifications = new Map<string, () => void>()

let profiles: Profile[] = [
  profile({
    id: 'photos',
    name: 'Photos to the NAS',
    source: 'D:\\Photos',
    destination: '\\\\nas\\backup\\Photos',
    credentials: { user: 'adrian', password: '' },
    wake_on_lan: { mac: 'AA:BB:CC:DD:EE:01', host: 'nas', timeout_secs: 120 },
  }),
  profile({
    id: 'docs',
    name: 'Documents to the USB drive',
    source: 'C:\\Users\\Public\\Documents',
    destination: 'E:\\Backup\\Documents',
    mode: 'accumulate',
    destination_volume: BACKUP_DRIVE,
    eject_after: true,
  }),
  profile({
    id: 'projects',
    name: 'Projects, with history',
    source: 'D:\\Projects',
    destination: '\\\\nas\\backup\\restic-projects',
    engine: 'restic',
  }),
  profile({
    id: 'music',
    name: 'Music to the NAS',
    source: 'D:\\Music',
    destination: '\\\\nas\\media\\Music',
  }),
]

// ── History: a few weeks of runs, newest first ─────────────────────

/** As the backend writes it: local time, `2026-12-10 14:03:11`. */
function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function seeded(seed: number) {
  let s = seed
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

let history: HistoryEntry[] = (() => {
  const rnd = seeded(42)
  const out: HistoryEntry[] = []
  const now = Date.now()
  const plan: [Profile, number, number][] = [
    [profiles[0], 1, 2.1 * GB],
    [profiles[1], 2, 46 * MB],
    [profiles[2], 1, 1.2 * GB],
    [profiles[3], 7, 0.4 * GB],
  ]
  for (const [p, everyDays, typical] of plan) {
    for (let day = 0; day < 34; day += everyDays) {
      const r = rnd()
      const outcome: Outcome =
        r < 0.06 ? 'failed' : r < 0.12 ? 'completed_with_errors' : r < 0.3 ? 'no_changes' : 'success'
      const bytes = outcome === 'no_changes' || outcome === 'failed' ? 0 : typical * (0.2 + rnd() * 1.6)
      const finished = new Date(now - day * 86_400_000 - (2 + rnd() * 6) * 3_600_000)
      out.push({
        id: `${p.id}-${day}`,
        finished_at: stamp(finished),
        profile_id: p.id,
        profile_name: p.name,
        source: p.source,
        destination: p.destination,
        engine: p.engine,
        outcome,
        error:
          outcome === 'failed'
            ? 'Could not connect to \\\\nas\\backup: the network path was not found.'
            : outcome === 'completed_with_errors'
              ? '2 files could not be copied: open in another program.'
              : null,
        elapsed_secs: Math.round(bytes / (95 * MB)) + 4,
        files_copied: Math.round(bytes / (1.4 * MB)),
        bytes_copied: Math.round(bytes),
        has_log: true,
        // The NAS has got slower these last days; the USB drive fills by
        // about 3.4 GB a day (full in some six weeks).
        copy_secs: bytes > 0 ? bytes / ((p.id === 'photos' && day < 4 ? 35 : 110) * MB) : null,
        free_bytes:
          outcome === 'failed'
            ? null
            : p.id === 'docs'
              ? Math.round(143.4 * GB + day * 3.4 * GB)
              : Math.round(8 * 1024 ** 4 * 0.31),
        total_bytes: outcome === 'failed' ? null : (p.destination.startsWith('\\\\') ? 8 : 2) * 1024 ** 4,
      })
    }
  }
  return out.sort((a, b) => b.finished_at.localeCompare(a.finished_at))
})()

// ── What the pretend scan finds ────────────────────────────────────

const PLAN = {
  kinds: [
    { kind: 'image', files: 3960, bytes: 4.9 * GB },
    { kind: 'video', files: 64, bytes: 1.2 * GB },
    { kind: 'document', files: 180, bytes: 62 * MB },
    { kind: 'other', files: 114, bytes: 41 * MB },
  ],
  extensions: [
    { ext: 'jpg', kind: 'image', files: 3100, bytes: 3.6 * GB },
    { ext: 'heic', kind: 'image', files: 520, bytes: 0.9 * GB },
    { ext: 'png', kind: 'image', files: 340, bytes: 0.4 * GB },
    { ext: 'mp4', kind: 'video', files: 50, bytes: 1.0 * GB },
    { ext: 'mov', kind: 'video', files: 14, bytes: 0.2 * GB },
    { ext: 'pdf', kind: 'document', files: 120, bytes: 52 * MB },
    { ext: 'docx', kind: 'document', files: 60, bytes: 10 * MB },
    { ext: 'db', kind: 'other', files: 114, bytes: 41 * MB },
  ],
  sizes: [
    { files: 620, bytes: 18 * MB },
    { files: 410, bytes: 210 * MB },
    { files: 3180, bytes: 4.6 * GB },
    { files: 104, bytes: 1.1 * GB },
    { files: 4, bytes: 0.3 * GB },
    { files: 0, bytes: 0 },
  ],
} as const

function folders(f: number): FolderNode {
  const year = (name: string, share: number): FolderNode => {
    // Months of uneven size that still add up to the plan's totals.
    const fileWeights = [0.6, 0.9, 1.2, 0.6, 0.9, 1.2, 0.6, 0.9]
    const byteWeights = [0.5, 0.75, 1, 1.25, 0.5, 0.75, 1, 1.25]
    const sum = (ws: number[]) => ws.reduce((a, w) => a + w, 0)
    const months = ['01', '03', '05', '06', '08', '09', '11', '12'].map((m, i) => ({
      name: `${name}-${m}`,
      files: Math.round(4318 * share * f * (fileWeights[i] / sum(fileWeights))),
      bytes: Math.round(6.2 * GB * share * f * (byteWeights[i] / sum(byteWeights))),
      children: [],
    }))
    return {
      name,
      files: months.reduce((a, m) => a + m.files, 0),
      bytes: months.reduce((a, m) => a + m.bytes, 0),
      children: months,
    }
  }
  const children = [year('2025', 0.5), year('2024', 0.3), year('2023', 0.2)]
  return {
    name: 'Photos',
    files: children.reduce((a, c) => a + c.files, 0),
    bytes: children.reduce((a, c) => a + c.bytes, 0),
    children,
  }
}

/** The plan scaled by `f`; `skew` makes kinds fill at different rates. */
function breakdown(f: number, skew = false): Breakdown {
  const by = (i: number) => (skew ? Math.min(1, f * [1.05, 0.7, 1.3, 1.4][i % 4]) : f)
  return {
    kinds: PLAN.kinds.map((k, i) => ({
      kind: k.kind,
      files: Math.round(k.files * by(i)),
      bytes: Math.round(k.bytes * by(i)),
    })),
    extensions: PLAN.extensions.map((e) => ({
      ext: e.ext,
      kind: e.kind,
      files: Math.round(e.files * f),
      bytes: Math.round(e.bytes * f),
    })),
    sizes: PLAN.sizes.map((s) => ({ files: Math.round(s.files * f), bytes: Math.round(s.bytes * f) })),
    size_bounds: [64 << 10, 1 << 20, 16 << 20, 256 << 20, 4 * GB],
    folders: folders(f),
  }
}

const TOTAL_FILES = PLAN.kinds.reduce((a, k) => a + k.files, 0)
const TOTAL_BYTES = PLAN.kinds.reduce((a, k) => a + k.bytes, 0)
const FILES_TO_DELETE = 212
const BYTES_TO_DELETE = 803 * MB

// ── The pretend job ────────────────────────────────────────────────

let timers: number[] = []
let jobCounter = 0
let running: { id: string; profile: Profile; dryRun: boolean; startedMs: number } | null = null

function send(event: JobEvent) {
  void emit(CHANNEL, event)
}

function later(ms: number, fn: () => void) {
  timers.push(window.setTimeout(fn, ms))
}

function finish(id: string, result: Omit<JobResult, 'log_path' | 'has_log'>) {
  timers.forEach(clearTimeout)
  timers = []
  const job = running
  running = null
  send({ type: 'finished', job_id: id, result: { ...result, log_path: 'C:\\logs\\demo.log', has_log: true } })
  if (job && !job.dryRun && result.outcome !== 'cancelled') {
    history = [
      {
        id: `run-${id}`,
        finished_at: stamp(new Date()),
        profile_id: job.profile.id,
        profile_name: job.profile.name,
        source: job.profile.source,
        destination: job.profile.destination,
        engine: job.profile.engine,
        outcome: result.outcome,
        error: result.error,
        elapsed_secs: result.elapsed_secs,
        files_copied: result.summary?.engine === 'robocopy' ? result.summary.files_copied : 0,
        bytes_copied: result.summary?.engine === 'robocopy' ? result.summary.bytes_copied : 0,
        has_log: true,
      },
      ...history,
    ]
  }
}

function startScan(id: string, p: Profile) {
  const phase = (at: number, ph: Extract<JobEvent, { type: 'phase' }>['phase'], detail: string | null) =>
    later(at, () => send({ type: 'phase', job_id: id, phase: ph, detail }))
  phase(50, 'checking', `${p.source} → ${p.destination}`)
  let t = 350
  if (p.wake_on_lan) {
    phase(t, 'waking_target', `magic packet to ${p.wake_on_lan.mac}, then up to ${p.wake_on_lan.timeout_secs} s for ${p.wake_on_lan.host} to answer on port 445 (SMB)`)
    t += 900
  }
  if (p.destination.startsWith('\\\\')) {
    phase(t, 'connecting', p.credentials ? `as ${p.credentials.user}` : null)
    t += 600
  }
  phase(t, 'scanning', `robocopy "${p.source}" "${p.destination}" /MIR /L /BYTES /NP /FP /NDL /MT:16`)
  const steps = 24
  for (let i = 1; i <= steps; i++) {
    const f = i / steps
    later(t + i * 140, () =>
      send({
        type: 'scan_progress',
        job_id: id,
        dirs_scanned: Math.round(412 * f),
        current_dir: `${p.source}\\2025\\2025-${String(1 + (i % 12)).padStart(2, '0')}`,
        files_to_copy: Math.round(TOTAL_FILES * f),
        bytes_to_copy: Math.round(TOTAL_BYTES * f),
        files_to_delete: Math.round(FILES_TO_DELETE * f),
        dirs_to_create: Math.round(37 * f),
        bytes_to_delete: Math.round(BYTES_TO_DELETE * f),
        breakdown: breakdown(f),
      }),
    )
  }
  t += steps * 140 + 200
  later(t, () =>
    send({
      type: 'scan_result',
      job_id: id,
      files_to_copy: TOTAL_FILES,
      bytes_to_copy: TOTAL_BYTES,
      files_to_delete: p.mode === 'mirror' ? FILES_TO_DELETE : 0,
      dirs_to_create: 37,
      bytes_to_delete: p.mode === 'mirror' ? BYTES_TO_DELETE : 0,
      warning: null,
      deletions:
        p.mode === 'mirror'
          ? [
              { name: '2024 drafts', is_dir: true, files: 198, bytes: 764 * MB },
              { name: 'Old exports', is_dir: true, files: 13, bytes: 38.7 * MB },
              { name: 'Thumbs.db', is_dir: false, files: 1, bytes: 0.4 * MB },
            ]
          : [],
      deletion_groups: p.mode === 'mirror' ? 3 : 0,
      confirm_deletions: null,
      // Two demonstrations: the music job's copy looks like ransomware's
      // work, and the USB drive is almost full.
      suspicious:
        p.id === 'music'
          ? '1,284 files have an extension ransomware gives encrypted files (.locked); what look like ransom notes ("HOW_TO_DECRYPT.txt") are in 37 folders'
          : null,
      space: mockSpace(p),
      breakdown: breakdown(1),
      preview_stamp: { scanned_at_ms: Date.now(), volume_serial: null },
    }),
  )
  later(t + 60, () => finish(id, { outcome: 'success', summary: null, error: null, elapsed_secs: Math.round(t / 1000) }))
}

function startCopy(id: string, p: Profile) {
  send({ type: 'phase', job_id: id, phase: 'checking', detail: `${p.source} → ${p.destination}` })
  later(200, () =>
    send({
      type: 'phase',
      job_id: id,
      phase: 'copying',
      detail: `robocopy "${p.source}" "${p.destination}" /MIR /BYTES /NP /FP /R:1 /W:2 /XJD /NDL /MT:16`,
    }),
  )
  const rnd = seeded(7)
  const tickMs = 250
  const startMs = performance.now()
  let bytes = 0
  let files = 0
  let reportedBytes = 0
  let reportedFiles = 0
  let deleted = 0
  let tick = 0
  const names = ['IMG_4364.JPG', 'IMG_4365.HEIC', 'DSC01882.JPG', 'VID_20250812.MP4', 'IMG_4371.JPG', 'PXL_0921.jpg']
  const step = () => {
    tick++
    // Deletions first, as robocopy /MIR does them along the way.
    if (deleted < FILES_TO_DELETE && p.mode === 'mirror') deleted = Math.min(FILES_TO_DELETE, deleted + 18)
    // Speed: about 105 MB/s, with stretches of small files at a crawl.
    const smallFiles = tick % 90 > 64 && tick % 90 < 78
    const mbps = smallFiles ? 14 + rnd() * 10 : 96 + rnd() * 18 + Math.sin(tick / 9) * 6
    bytes = Math.min(TOTAL_BYTES, bytes + mbps * MB * (tickMs / 1000))
    // Files keep pace with the bytes, running ahead through the small ones.
    files = Math.min(TOTAL_FILES, Math.max(files + (smallFiles ? 40 : 2), Math.round((bytes / TOTAL_BYTES) * TOTAL_FILES)))
    const done = bytes >= TOTAL_BYTES
    if (done) files = TOTAL_FILES
    // As the real thing reports: with /MT, files finish (and are counted) in
    // bursts, so the bytes arrive in steps rather than a smooth stream.
    if (done || rnd() < 0.3) {
      reportedBytes = bytes
      reportedFiles = files
    }
    const f = reportedBytes / TOTAL_BYTES
    const deleting = deleted < FILES_TO_DELETE && p.mode === 'mirror'
    send({
      type: 'progress',
      job_id: id,
      at_ms: Math.round(performance.now() - startMs),
      bytes_done: Math.round(reportedBytes),
      bytes_total: TOTAL_BYTES,
      files_done: reportedFiles,
      files_total: TOTAL_FILES,
      current_file: done
        ? ''
        : deleting
          ? `${p.destination}\\2024 drafts\\scan_${String(deleted).padStart(4, '0')}.tif`
          : `${p.source}\\2025\\2025-08 Lisbon\\${names[tick % names.length]}`,
      current_deleted: deleting && !done,
      items_deleted: deleted,
      bytes_deleted: Math.round((deleted / FILES_TO_DELETE) * BYTES_TO_DELETE),
    })
    if (tick % 2 === 0 || done) send({ type: 'copy_breakdown', job_id: id, breakdown: breakdown(f, !done) })
    if (done) {
      later(400, () =>
        finish(id, {
          outcome: 'success',
          error: null,
          elapsed_secs: Math.round((performance.now() - startMs) / 1000) + 3,
          summary: {
            engine: 'robocopy',
            exit_code: 3,
            dirs_copied: 37,
            files_copied: TOTAL_FILES,
            files_failed: 0,
            files_extra: p.mode === 'mirror' ? FILES_TO_DELETE : 0,
            bytes_copied: TOTAL_BYTES,
            bytes_failed: 0,
          },
        }),
      )
      return
    }
    later(tickMs, step)
  }
  later(600, step)
}

/** The made-up NAS sleeps until woken; the USB drive is plugged in. */
let nasAwake = false
const wakes = new Map<string, () => void>()

function mockSpace(p: Profile): SpaceCheck | null {
  const at = mockEndpoint(p.destination)
  if (at.free_bytes === null || at.total_bytes === null) return null
  const released = p.mode === 'mirror' ? BYTES_TO_DELETE : 0
  const free = p.id === 'docs' ? Math.round(TOTAL_BYTES * 0.4) : at.free_bytes
  return {
    free_bytes: free,
    total_bytes: at.total_bytes,
    needs_bytes: Math.max(0, TOTAL_BYTES - released),
    adds_bytes: Math.max(0, Math.round(TOTAL_BYTES * 0.7) - released),
  }
}

function mockEndpoint(path: string): EndpointStatus {
  const share = path.startsWith('\\\\')
  const host = share ? path.slice(2).split('\\')[0] : null
  const usb = path.startsWith('E:')
  const reachable = share ? nasAwake : !path.startsWith('F:') && !(usb && Date.now() < usbEjectedUntil)
  const total = share ? 8 * 1024 ** 4 : 2 * 1024 ** 4
  return {
    volume: !share && reachable ? (usb ? BACKUP_DRIVE : { serial: 0x5157, label: 'Data' }) : null,
    disk:
      !share && reachable
        ? usb
          ? { model: 'WD Elements 25A3', bus: 'USB', health: 'Healthy', operational: 'OK', removable: true }
          : { model: 'Samsung SSD 870 EVO 2TB', bus: 'SATA', health: 'Healthy', operational: 'OK', removable: false }
        : null,
    path,
    kind: share ? 'share' : 'local',
    host,
    reachable,
    latency_ms: share && reachable ? 4 : null,
    free_bytes: reachable ? Math.round(total * (share ? 0.31 : 0.07)) : null,
    total_bytes: reachable ? total : null,
  }
}

export function installMockBackend() {
  mockWindows('main')
  mockIPC(
    (cmd, args) => {
      const a = (args ?? {}) as Record<string, unknown>
      switch (cmd) {
        case 'list_profiles':
          return profiles
        case 'save_profile': {
          const p = a.profile as Profile
          profiles = profiles.some((x) => x.id === p.id) ? profiles.map((x) => (x.id === p.id ? p : x)) : [...profiles, p]
          return profiles
        }
        case 'delete_profile':
          profiles = profiles.filter((x) => x.id !== a.id)
          return profiles
        case 'list_history':
          return history
        case 'delete_history_entry':
          history = history.filter((h) => h.id !== a.id)
          return history
        case 'read_log':
          return [
            '-------------------------------------------------------------------------------',
            '   ROBOCOPY     ::     Robust File Copy for Windows',
            '-------------------------------------------------------------------------------',
            '  Source : D:\\Photos\\',
            '    Dest : \\\\nas\\backup\\Photos\\',
            '   Files : *.*',
            ' Options : *.* /FP /NDL /S /E /DCOPY:DA /COPY:DAT /PURGE /MIR /MT:16 /R:1 /W:2',
            '',
            '\t    New File  \t\t   4.1 m\tD:\\Photos\\2025\\2025-08 Lisbon\\IMG_4364.JPG',
            '\t    New File  \t\t   3.8 m\tD:\\Photos\\2025\\2025-08 Lisbon\\IMG_4365.HEIC',
          ].join('\n')
        case 'open_log_dir':
          return null
        case 'start_job': {
          const req = a.request as JobRequest
          const id = `demo-${++jobCounter}`
          running = { id, profile: req.profile, dryRun: req.dry_run, startedMs: Date.now() }
          if (req.dry_run) startScan(id, req.profile)
          else startCopy(id, req.profile)
          return id
        }
        case 'cancel_job':
          if (running && running.id === a.jobId) {
            const id = running.id
            setTimeout(() => finish(id, { outcome: 'cancelled', summary: null, error: null, elapsed_secs: 3 }), 300)
            return true
          }
          return false
        case 'endpoint_status':
          return new Promise((r) => setTimeout(() => r(mockEndpoint(String(a.path))), 150))
        case 'wake_device': {
          if (nasAwake) return 'already_awake'
          const id = String(a.wakeId)
          return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
              wakes.delete(id)
              nasAwake = true
              resolve('awake')
            }, 6000)
            wakes.set(id, () => {
              window.clearTimeout(timer)
              reject('Wake-on-LAN cancelled')
            })
          })
        }
        case 'verify_copy': {
          const p = a.profile as Profile
          const id = String(a.verifyId)
          const full = Boolean(a.full)
          if (p.destination.startsWith('\\\\') && !nasAwake) return Promise.reject(new Error('the NAS did not answer'))
          if (p.engine === 'restic') return new Promise((r) => setTimeout(() => r({ kind: 'restic', full }), 2500))
          const files = full ? 4318 : 1000
          const bytes = full ? TOTAL_BYTES : 1.9 * GB
          return new Promise((resolve) => {
            let step = 0
            const stop = () => {
              window.clearInterval(timer)
              resolve({ kind: 'cancelled' })
            }
            verifications.set(id, stop)
            const timer = window.setInterval(() => {
              step++
              const f = Math.min(1, step / 25)
              void emit('verify-progress', {
                verify_id: id,
                files_done: Math.round(files * f),
                files_total: step < 3 ? 0 : files,
                bytes_done: Math.round(bytes * f),
                bytes_total: step < 3 ? 0 : bytes,
                current: `2025\\IMG_${1000 + step}.jpg`,
                listed: step < 3 ? step * 1500 : 4318,
              })
              if (f < 1) return
              window.clearInterval(timer)
              verifications.delete(id)
              // The music job's backup has gone bad in places.
              const bad = p.id === 'music'
              resolve({
                kind: 'files',
                report: {
                  sampled: !full,
                  files_in_source: 4318,
                  files_checked: files - (bad ? 1 : 0),
                  bytes_checked: Math.round(bytes),
                  differ: bad ? ['Albums\\Live 1998\\03 Intro.flac', 'Albums\\Blue\\07.flac'] : [],
                  differ_count: bad ? 2 : 0,
                  missing: bad ? ['Singles\\2021\\Summer.mp3'] : [],
                  missing_count: bad ? 1 : 0,
                  unreadable: [],
                  unreadable_count: 0,
                  changed_since: 12,
                },
              })
            }, 160)
          })
        }
        case 'cancel_verify': {
          const stop = verifications.get(String(a.verifyId))
          verifications.delete(String(a.verifyId))
          stop?.()
          return !!stop
        }
        case 'locate_destination':
          return { state: mockEndpoint(String((a.profile as Profile).destination)).reachable ? 'in_place' : 'missing' }
        case 'adopt_destination_drive':
          return profiles
        case 'eject_drive':
          return new Promise((r) =>
            setTimeout(() => {
              usbEjectedUntil = Date.now() + 9000
              r(null)
            }, 1200),
          )
        case 'cancel_wake': {
          const stop = wakes.get(String(a.wakeId))
          wakes.delete(String(a.wakeId))
          stop?.()
          return !!stop
        }
        case 'plugin:dialog|confirm':
        case 'plugin:dialog|ask':
          // The browser's own dialogs stand in for the native ones.
          // oxlint-disable-next-line no-alert
          return window.confirm(String(a.message ?? ''))
        case 'plugin:dialog|message':
          // oxlint-disable-next-line no-alert
          window.alert(String(a.message ?? ''))
          return null
        case 'plugin:notification|is_permission_granted':
          return false
        case 'plugin:window|is_focused':
          return true
        default:
          return null
      }
    },
    { shouldMockEvents: true },
  )
}
