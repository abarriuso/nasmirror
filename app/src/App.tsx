import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { api, onJobEvent } from './api'
import type {
  Breakdown,
  DeletionGroup,
  EndpointStatus,
  HistoryEntry,
  JobEvent,
  JobPhase,
  JobResult,
  Outcome,
  PreviewStamp,
  Profile,
  ScanTotals,
  SpaceCheck,
} from './types'
import { PREVIEW_MAX_AGE_MS } from './types'
import { ProfileForm } from './components/ProfileForm'
import { JobView } from './components/JobView'
import { JobSteps, type JobStep, type ScanSnapshot, type StepEnd } from './components/JobSteps'
import { ResultsPanel } from './components/ResultsPanel'
import { HistoryPanel } from './components/HistoryPanel'
import { ChangeBreakdown } from './components/ChangeBreakdown'
import { ModeSwitch } from './components/ModeSwitch'
import { useAdvanced } from './mode'
import { hasFiles } from './breakdown'
import { OUTCOME } from './outcomes'
import { notifyFinished } from './notify'
import { askToConfirm, showError } from './dialogs'
import type { SpeedSample } from './components/SpeedChart'
import { FINE_MS, foldInto, type Bucket } from './speedHistory'
import { HomeOverview, RunStrip } from './components/HomeOverview'
import { DriveNotice, EjectButton, EndpointLine, VerifyStatus, WakeButton } from './components/Endpoints'
import { useVerifications } from './verify'
import { useEndpoints } from './endpoints'
import { jobInsights } from './insights'
import { jobHealth } from './home'
import { useNow } from './useNow'
import {
  copyProgress,
  formatBytes,
  formatCount,
  formatDuration,
  formatElapsed,
  formatWhen,
  plural,
} from './format'
import './App.css'

type View =
  | { kind: 'list' }
  | { kind: 'history' }
  | { kind: 'form'; editing?: Profile }
  | { kind: 'analyzing'; profile: Profile }
  | {
      kind: 'preview'
      profile: Profile
      password: string
      resticPassword: string
      jobId: string
      scan: ScanTotals
      warning: string | null
      deletions: DeletionGroup[]
      /** How many items at the top of the destination would be deleted; `deletions` names the largest. */
      deletionGroups: number
      /** Why the deletions need an explicit yes; `null` when routine. */
      confirmDeletions: string | null
      /** Why the copy looks like ransomware's work; `null` when it does not. */
      suspicious: string | null
      /** The destination's room against what the copy writes. */
      space: SpaceCheck | null
      /** What would be copied, by kind, folder and size. */
      breakdown: Breakdown | null
      /** When the scan was made, and of which drive: sent back with the confirmation. */
      stamp: PreviewStamp | null
      /** Why this preview was worked out again (the previous one had expired). */
      notice: string | null
    }
  | { kind: 'job'; profile: Profile; jobId: string }
  | { kind: 'result'; result: JobResult; profile: Profile }

interface JobState {
  phase: JobPhase
  /** What the job has done so far, step by step, with timings and details. */
  steps: JobStep[]
  /** How far the scan has got; `null` until it reports. */
  scan: ScanSnapshot | null
  bytesDone: number
  bytesTotal: number
  filesDone: number
  filesTotal: number
  /** Mirror mode: deleted from the destination so far, and the scan's count. */
  itemsDeleted: number
  bytesDeleted: number
  itemsToDelete: number
  currentFile: string
  /** `currentFile` was deleted from the destination, not copied from the source. */
  currentDeleted: boolean
  /** The speed over the last five minutes, every sample. */
  samples: SpeedSample[]
  /** The speed before `samples`, in buckets a few seconds wide: the rest of the copy. */
  coarse: Bucket[]
  /** What the scan found (so far) to copy, by kind, folder and size. */
  planned: Breakdown | null
  /** What the copy has copied, in the rows of `planned`. */
  copied: Breakdown | null
}

function emptyJobState(): JobState {
  return {
    phase: 'checking',
    steps: [],
    scan: null,
    bytesDone: 0,
    bytesTotal: 0,
    filesDone: 0,
    filesTotal: 0,
    itemsDeleted: 0,
    bytesDeleted: 0,
    itemsToDelete: 0,
    currentFile: '',
    currentDeleted: false,
    samples: [],
    coarse: [],
    planned: null,
    copied: null,
  }
}

/** Ends the step in progress, if any, as `ended`. */
function closeSteps(steps: JobStep[], now: number, ended: StepEnd = 'done'): JobStep[] {
  return steps.map((s) => (s.endedMs === null ? { ...s, endedMs: now, ended } : s))
}

/** How the step a job ended in went, from the job's outcome. */
function stepEndOf(outcome: Outcome): StepEnd {
  if (outcome === 'failed' || outcome === 'connection_error') return 'failed'
  return outcome === 'cancelled' ? 'stopped' : 'done'
}

export default function App() {
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [view, setView] = useState<View>({ kind: 'list' })
  const [job, setJob] = useState<JobState>(emptyJobState())
  const [busy, setBusy] = useState(false)
  const [loadingProfiles, setLoadingProfiles] = useState(true)
  /** Why the saved jobs could not be read: not the same as having none. */
  const [profilesError, setProfilesError] = useState<string | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  // Until the first read, an empty history is not "no runs yet".
  const [historyRead, setHistoryRead] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const lastBytesRef = useRef<{
    atMs: number
    tMs: number
    clockOffsetMs: number
    bytes: number
    items: number
  } | null>(null)
  const activeJobIdRef = useRef<string | null>(null)
  const mainRef = useRef<HTMLElement>(null)
  // Cancel pressed before startJob returned the job's id.
  const cancelRequestedRef = useRef(false)

  const refreshHistory = () => {
    return api
      .listHistory()
      .then((entries) => {
        setHistory(entries)
        setHistoryRead(true)
      })
      .catch(() => {})
  }

  useEffect(() => {
    const profilesRead = api
      .listProfiles()
      .then(setProfiles)
      .catch((e) => setProfilesError(errorMessage(e)))
    // Shown together: jobs without their history read as never run, and
    // everything below the overview moved when it arrived.
    void Promise.all([profilesRead, refreshHistory()]).then(() => setLoadingProfiles(false))
    const unlisten = onJobEvent(handleJobEvent)
    // Closing the window ends robocopy with it (it is tied to NASMirror):
    // with a job running, ask first, and stop the job properly so its
    // history entry says it was cancelled.
    const window = getCurrentWindow()
    const unlistenClose = window.onCloseRequested(async (event) => {
      if (!pendingContext.current) return
      event.preventDefault()
      const ok = await askToConfirm(
        'A job is running. Closing NASMirror stops it; files already copied are kept. Close anyway?',
        'Stop and close',
      )
      if (!ok) return
      const jobId = activeJobIdRef.current
      if (jobId) await api.cancelJob(jobId)
      // Wait (briefly) for the job to record how it ended.
      for (let i = 0; i < 50 && pendingContext.current; i++) {
        await new Promise((r) => setTimeout(r, 100))
      }
      await window.destroy()
    })
    return () => {
      unlisten.then((fn) => fn())
      unlistenClose.then((fn) => fn())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function handleJobEvent(event: JobEvent) {
    const activeJobId = activeJobIdRef.current
    // Filter every event by job_id so a straggling job cannot leak into
    // another job's UI.
    if ('job_id' in event && activeJobId && event.job_id !== activeJobId) return

    switch (event.type) {
      case 'phase': {
        const now = Date.now()
        setJob((j) => {
          const last = j.steps[j.steps.length - 1]
          // The same step again (restic opening, then creating, the
          // repository): only its detail changes.
          const steps =
            last && last.endedMs === null && last.phase === event.phase
              ? [...j.steps.slice(0, -1), { ...last, detail: event.detail }]
              : [
                  ...closeSteps(j.steps, now),
                  { phase: event.phase, detail: event.detail, startedMs: now, endedMs: null },
                ]
          return { ...j, phase: event.phase, steps }
        })
        break
      }
      case 'scan_progress':
        setJob((j) => ({
          ...j,
          scan: {
            dirsScanned: event.dirs_scanned,
            currentDir: event.current_dir,
            totals: {
              files_to_copy: event.files_to_copy,
              bytes_to_copy: event.bytes_to_copy,
              files_to_delete: event.files_to_delete,
              dirs_to_create: event.dirs_to_create,
              bytes_to_delete: event.bytes_to_delete,
            },
          },
          planned: event.breakdown,
        }))
        break
      case 'scan_result':
        setJob((j) => ({
          ...j,
          bytesTotal: event.bytes_to_copy,
          filesTotal: event.files_to_copy,
          itemsToDelete: event.files_to_delete,
          planned: event.breakdown,
        }))
        pendingScan.current = {
          scan: {
            files_to_copy: event.files_to_copy,
            bytes_to_copy: event.bytes_to_copy,
            files_to_delete: event.files_to_delete,
            dirs_to_create: event.dirs_to_create,
            bytes_to_delete: event.bytes_to_delete,
          },
          warning: event.warning,
          deletions: event.deletions,
          deletionGroups: event.deletion_groups,
          confirmDeletions: event.confirm_deletions,
          suspicious: event.suspicious ?? null,
          space: event.space ?? null,
          breakdown: event.breakdown,
          stamp: event.preview_stamp,
        }
        // The final numbers, folders to create included, for the step list.
        setJob((j) => ({
          ...j,
          scan: {
            dirsScanned: j.scan?.dirsScanned ?? 0,
            currentDir: '',
            totals: pendingScan.current!.scan,
          },
        }))
        break
      case 'progress': {
        // Files copied and things deleted: work that moves few or no bytes
        // (small files, deletions) still shows on the chart.
        const items = event.files_done + event.items_deleted
        // The previous sample from the same backend run: a clock that starts
        // again starts afresh.
        const last = lastBytesRef.current
        const prev = last && event.at_ms >= last.atMs ? last : null
        // Samples sit on the backend's clock, mapped onto Date.now() by the
        // shortest delay an event has arrived with. Events can arrive
        // bunched, and their arrival times squeezed two samples a few ms
        // apart: a cliff in the chart, a spike in the speed.
        const clockOffsetMs = Math.min(prev?.clockOffsetMs ?? Infinity, Date.now() - event.at_ms)
        const tMs = Math.max((prev?.tMs ?? -Infinity) + 1, event.at_ms + clockOffsetMs)
        let bytesPerSec = 0
        let itemsPerSec = 0
        if (prev && event.at_ms > prev.atMs) {
          const dtMs = event.at_ms - prev.atMs
          bytesPerSec = Math.max(0, ((event.bytes_done - prev.bytes) / dtMs) * 1000)
          itemsPerSec = Math.max(0, ((items - prev.items) / dtMs) * 1000)
        }
        lastBytesRef.current = { atMs: event.at_ms, tMs, clockOffsetMs, bytes: event.bytes_done, items }
        setJob((j) => {
          const bytesTotal = Math.max(j.bytesTotal, event.bytes_total)
          const filesTotal = Math.max(j.filesTotal, event.files_total)
          const progress = copyProgress(
            event.bytes_done,
            bytesTotal,
            event.files_done,
            filesTotal,
            event.items_deleted,
            j.itemsToDelete,
          )
          const samples = [
            ...j.samples,
            {
              tMs,
              bytesPerSec,
              itemsPerSec,
              progress,
              file: event.current_file || undefined,
              deleted: event.current_file ? event.current_deleted : undefined,
            },
          ]
          const cutoff = tMs - FINE_MS
          let coarse = j.coarse
          while (samples.length > 1 && samples[0].tMs < cutoff) coarse = foldInto(coarse, samples.shift()!)
          return {
            ...j,
            bytesDone: event.bytes_done,
            bytesTotal,
            filesDone: event.files_done,
            filesTotal,
            itemsDeleted: event.items_deleted,
            bytesDeleted: event.bytes_deleted,
            // The final sample has no file: the last one named stays.
            currentFile: event.current_file || j.currentFile,
            currentDeleted: event.current_file ? event.current_deleted : j.currentDeleted,
            samples,
            coarse,
          }
        })
        break
      }
      case 'copy_breakdown':
        setJob((j) => ({ ...j, copied: event.breakdown }))
        break
      case 'finished': {
        const now = Date.now()
        const ended = stepEndOf(event.result.outcome)
        setJob((j) => ({ ...j, steps: closeSteps(j.steps, now, ended) }))
        onJobFinished(event.result)
        break
      }
      default:
        break
    }
  }

  const pendingScan = useRef<{
    scan: ScanTotals
    warning: string | null
    deletions: DeletionGroup[]
    deletionGroups: number
    confirmDeletions: string | null
    suspicious: string | null
    space: SpaceCheck | null
    breakdown: Breakdown | null
    stamp: PreviewStamp | null
  } | null>(null)
  /** Shown on the next preview: why it was worked out again. */
  const previewNotice = useRef<string | null>(null)
  const pendingContext = useRef<{
    profile: Profile
    password: string
    resticPassword: string
    forReal: boolean
  } | null>(null)

  function onJobFinished(result: JobResult) {
    const ctx = pendingContext.current
    if (!ctx) return
    setBusy(false)
    setCancelling(false)
    if (!ctx.forReal) {
      pendingContext.current = null
      const notice = previewNotice.current
      previewNotice.current = null
      if (result.outcome === 'cancelled') {
        activeJobIdRef.current = null
        setView({ kind: 'list' })
        return
      }
      // The scan only leads to the preview if it found changes; "no changes"
      // or any error is shown directly as the result.
      if (result.outcome !== 'success') {
        setView({ kind: 'result', result, profile: ctx.profile })
        return
      }
      const found = pendingScan.current ?? {
        scan: {
          files_to_copy: 0,
          bytes_to_copy: 0,
          files_to_delete: 0,
          dirs_to_create: 0,
          bytes_to_delete: 0,
        },
        warning: null,
        deletions: [],
        deletionGroups: 0,
        confirmDeletions: null,
        suspicious: null,
        space: null,
        breakdown: null,
        stamp: null,
      }
      setView({
        kind: 'preview',
        profile: ctx.profile,
        password: ctx.password,
        resticPassword: ctx.resticPassword,
        jobId: activeJobIdRef.current ?? '',
        scan: found.scan,
        warning: found.warning,
        deletions: found.deletions,
        deletionGroups: found.deletionGroups,
        confirmDeletions: found.confirmDeletions,
        suspicious: found.suspicious,
        space: found.space,
        breakdown: found.breakdown,
        stamp: found.stamp,
        notice,
      })
      return
    }
    pendingContext.current = null
    activeJobIdRef.current = null
    void notifyFinished(ctx.profile.name, result)
    setView({ kind: 'result', result, profile: ctx.profile })
    refreshHistory()
  }

  /** `again`: called from the preview of the same run, which still reads as busy. */
  async function startPreview(profile: Profile, password: string, resticPassword: string, again = false) {
    if (busy && !again) return
    setBusy(true)
    lastBytesRef.current = null
    pendingContext.current = { profile, password, resticPassword, forReal: false }
    pendingScan.current = null
    // Until startJob returns the id, events from the new job must not be
    // filtered by the previous job's id (the backend runs one job at a time).
    activeJobIdRef.current = null
    cancelRequestedRef.current = false
    setCancelling(false)
    if (profile.engine === 'restic') {
      await confirmAndRun({ profile, password, resticPassword })
      return
    }
    // The scan can take a while (Wake-on-LAN, connecting, large trees), so
    // its steps are shown as they go and it can be cancelled.
    setJob(emptyJobState())
    setView({ kind: 'analyzing', profile })
    try {
      const jobId = await api.startJob({ profile, password: password || null, dry_run: true })
      activeJobIdRef.current = jobId
      if (cancelRequestedRef.current) await api.cancelJob(jobId)
    } catch (e: unknown) {
      setBusy(false)
      setView({ kind: 'list' })
      showError(errorMessage(e))
    }
  }

  async function cancelAnalysis() {
    setCancelling(true)
    const jobId = activeJobIdRef.current
    // Pressed before the job had an id: `startPreview` cancels it as soon
    // as it gets one.
    if (jobId) await api.cancelJob(jobId)
    else cancelRequestedRef.current = true
  }

  async function confirmAndRun(fromPreview?: { profile: Profile; password: string; resticPassword: string }) {
    let profile: Profile, password: string, resticPassword: string
    let preview: ScanTotals | null = null
    let previewStamp: PreviewStamp | null = null
    let planned: Breakdown | null = null
    if (fromPreview) {
      ;({ profile, password, resticPassword } = fromPreview)
    } else {
      if (view.kind !== 'preview') return
      ;({ profile, password, resticPassword } = view)
      // The copy trusts the preview instead of scanning again: one left on
      // screen too long may no longer be what mirror mode would delete, so
      // work it out again (the engine would refuse it anyway).
      if (!view.stamp || Date.now() - view.stamp.scanned_at_ms > PREVIEW_MAX_AGE_MS) {
        previewNotice.current =
          `This preview was more than ${PREVIEW_MAX_AGE_MS / 60_000} minutes old, so the job was ` +
          'analysed again. Check what it will do now before copying.'
        setBusy(false)
        await startPreview(profile, password, resticPassword, true)
        return
      }
      preview = view.scan
      previewStamp = view.stamp
      planned = view.breakdown
    }
    setJob({ ...emptyJobState(), planned })
    lastBytesRef.current = null
    setBusy(true)
    setCancelling(false)
    const context = { profile, password, resticPassword, forReal: true }
    pendingContext.current = context
    activeJobIdRef.current = null
    try {
      const jobId = await api.startJob({
        profile,
        password: password || null,
        restic_password: resticPassword || null,
        dry_run: false,
        preview,
        preview_stamp: previewStamp,
        planned,
      })
      // A job that fails at once (a missing source, say) can deliver
      // `finished` before startJob returns: its result is already on screen
      // and must not be replaced by a progress view that never ends.
      if (pendingContext.current !== context) return
      activeJobIdRef.current = jobId
      setView({ kind: 'job', profile, jobId })
    } catch (e: unknown) {
      setBusy(false)
      showError(errorMessage(e))
    }
  }

  /**
   * From the preview: points the job at `destination` (the folder that
   * already holds the copy, say), saves it, and works out the preview again.
   */
  async function useDestination(destination: string) {
    if (view.kind !== 'preview') return
    const { profile, password, resticPassword } = view
    const changed = { ...profile, destination }
    try {
      setProfiles(await api.saveProfile(changed))
    } catch (e: unknown) {
      showError(`Could not save the job: ${errorMessage(e)}`)
      return
    }
    setBusy(false)
    await startPreview(changed, password, resticPassword, true)
  }

  async function cancelJob() {
    if (view.kind !== 'job') return
    const { jobId } = view
    if (!(await askToConfirm('Stop the copy in progress? Files already copied are kept.', 'Stop'))) return
    setCancelling(true)
    await api.cancelJob(jobId)
  }

  async function saveProfile(profile: Profile) {
    try {
      setProfiles(await api.saveProfile(profile))
      setView({ kind: 'list' })
    } catch (e: unknown) {
      showError(`Could not save the job: ${errorMessage(e)}`)
    }
  }

  async function deleteProfile(profile: Profile) {
    if (!(await askToConfirm(`Delete the job "${profile.name}"? Copied files are not removed.`, 'Delete')))
      return
    try {
      setProfiles(await api.deleteProfile(profile.id))
    } catch (e: unknown) {
      showError(`Could not delete the job: ${errorMessage(e)}`)
    }
  }

  const goToList = () => {
    // Runs may have finished or been deleted: the job rows show the latest.
    refreshHistory()
    setView({ kind: 'list' })
  }
  const section = view.kind === 'history' ? 'history' : 'jobs'
  // The whole run's speed for its results: the older part in buckets, then the rest.
  const resultSpeed = useMemo(() => [...job.coarse, ...job.samples], [job.coarse, job.samples])
  // A new screen fades in; the same screen with new numbers does not.
  const screenKey = view.kind === 'preview' ? `preview-${view.jobId}` : view.kind
  // Each screen opens at its top, not where the last one was scrolled to.
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 })
  }, [screenKey])

  return (
    <div className="app-shell">
      <header className="app-header">
        <span className="brand">
          <i aria-hidden="true" />
          <i aria-hidden="true" />
          NASMirror
        </span>
        <nav className="app-nav" aria-label="Sections">
          <button
            type="button"
            className="app-nav__link"
            aria-current={section === 'jobs' ? 'page' : undefined}
            disabled={busy}
            onClick={goToList}
          >
            Jobs
          </button>
          <button
            type="button"
            className="app-nav__link"
            aria-current={section === 'history' ? 'page' : undefined}
            disabled={busy}
            onClick={() => setView({ kind: 'history' })}
          >
            History
          </button>
        </nav>
        <ModeSwitch />
      </header>

      <main ref={mainRef} className={`app-main app-main--${view.kind}`}>
        <div className="screen" key={screenKey}>
        {view.kind === 'history' && (
          <HistoryPanel
            initial={historyRead ? history : null}
            onChange={(entries) => {
              setHistory(entries)
              setHistoryRead(true)
            }}
          />
        )}

        {view.kind === 'list' && (
          <ProfileList
            profiles={profiles}
            history={history}
            busy={busy}
            loading={loadingProfiles}
            error={profilesError}
            onNew={() => setView({ kind: 'form' })}
            onEdit={(p) => setView({ kind: 'form', editing: p })}
            onDelete={deleteProfile}
            onRun={startPreview}
            onProfiles={setProfiles}
          />
        )}

        {view.kind === 'form' && (
          <ProfileForm
            initial={view.editing}
            onCancel={() => setView({ kind: 'list' })}
            onSave={saveProfile}
          />
        )}

        {view.kind === 'analyzing' && (
          <div className="preview-panel">
            <p className="screen-context">{view.profile.name}</p>
            <h1 className="headline">Comparing the folders</h1>
            <Route source={view.profile.source} destination={view.profile.destination} />
            <JobSteps steps={job.steps} scan={job.scan} source={view.profile.source} />
            {hasFiles(job.planned) && (
              <ChangeBreakdown planned={job.planned} title="Found to copy so far" />
            )}
            {job.phase === 'scanning' && (
              <p className="field-hint">Nothing is copied or deleted until you confirm.</p>
            )}
            <div className="form-actions">
              <button type="button" disabled={cancelling} onClick={cancelAnalysis}>
                {cancelling ? 'Cancelling…' : 'Cancel'}
              </button>
            </div>
          </div>
        )}

        {view.kind === 'preview' && (
          <PreviewPanel
            key={view.jobId}
            name={view.profile.name}
            scan={view.scan}
            warning={view.warning}
            source={view.profile.source}
            destination={view.profile.destination}
            mirror={view.profile.mode === 'mirror'}
            deletions={view.deletions}
            deletionGroups={view.deletionGroups}
            confirmDeletions={view.confirmDeletions}
            suspicious={view.suspicious}
            space={view.space}
            breakdown={view.breakdown}
            notice={view.notice}
            steps={job.steps}
            scanSnapshot={job.scan}
            onCancel={() => { setBusy(false); setView({ kind: 'list' }) }}
            onConfirm={() => confirmAndRun()}
            onUseDestination={useDestination}
          />
        )}

        {view.kind === 'job' && (
          <JobView
            name={view.profile.name}
            source={view.profile.source}
            destination={view.profile.destination}
            phase={job.phase}
            bytesDone={job.bytesDone}
            bytesTotal={job.bytesTotal}
            filesDone={job.filesDone}
            filesTotal={job.filesTotal}
            itemsDeleted={job.itemsDeleted}
            bytesDeleted={job.bytesDeleted}
            itemsToDelete={job.itemsToDelete}
            currentFile={job.currentFile}
            currentDeleted={job.currentDeleted}
            samples={job.samples}
            coarse={job.coarse}
            planned={job.planned}
            copied={job.copied}
            steps={job.steps}
            stopping={cancelling}
            onCancel={cancelJob}
          />
        )}

        {view.kind === 'result' && (
          <ResultsPanel
            result={view.result}
            profile={view.profile}
            steps={job.steps}
            planned={job.planned}
            copied={job.copied}
            speed={resultSpeed}
            onClose={goToList}
            onOpenLogDir={() => api.openLogDir()}
          />
        )}
        </div>
      </main>
    </div>
  )
}

function ProfileList({
  profiles,
  busy,
  loading,
  error,
  onNew,
  onEdit,
  onDelete,
  onRun,
  onProfiles,
  history,
}: {
  profiles: Profile[]
  /** The jobs as saved after a change made from a card (a new backup drive). */
  onProfiles: (profiles: Profile[]) => void
  /** Newest first, for each card's last run. */
  history: HistoryEntry[]
  busy: boolean
  loading: boolean
  /** Why the saved jobs could not be read, if they could not. */
  error: string | null
  onNew: () => void
  onEdit: (p: Profile) => void
  onDelete: (p: Profile) => void
  onRun: (p: Profile, password: string, resticPassword: string) => void
}) {
  const [runningPasswordFor, setRunningPasswordFor] = useState<Profile | null>(null)
  // What the passwords are asked for: running the job, or checking its backup.
  const [passwordsTo, setPasswordsTo] = useState<'run' | 'verify' | 'verify_full'>('run')
  const { verifications, start: startVerify, stop: stopVerify } = useVerifications()
  const advanced = useAdvanced()
  const [password, setPassword] = useState('')
  const [resticPassword, setResticPassword] = useState('')
  // "2 h ago" moves on while the list is open.
  const now = useNow(true, 60_000)
  // Whether each NAS and drive is there, and the room left, while the list is open.
  const paths = useMemo(() => profiles.flatMap((p) => [p.source, p.destination]), [profiles])
  // Drives plugged in while the list is open (`plugged`): the card offers to copy to them now.
  const { endpoints, plugged, refresh: refreshEndpoints } = useEndpoints(paths, !loading)
  // Each job's runs read once per change, not on every keystroke in a password field.
  const healths = useMemo(() => new Map(profiles.map((p) => [p.id, jobHealth(p, history, now)])), [profiles, history, now])
  // What the runs say about each destination: when it fills up, whether it got slow.
  const insights = useMemo(
    () => new Map(profiles.map((p) => [p.id, jobInsights(p, history, now, endpoints.get(p.destination)?.free_bytes ?? null)])),
    [profiles, history, now, endpoints],
  )

  const closePasswords = () => {
    setRunningPasswordFor(null)
    setPassword('')
    setResticPassword('')
  }
  const runWithPasswords = (p: Profile) => {
    if (passwordsTo !== 'run') {
      startVerify(p, passwordsTo === 'verify_full', password, resticPassword)
      closePasswords()
      return
    }
    if (busy) return
    onRun(p, password, resticPassword)
    closePasswords()
  }
  /** Checks the job's backup, asking for its passwords first if it has any. */
  const verify = (p: Profile, full: boolean) => {
    if (p.credentials || p.engine === 'restic') {
      setPasswordsTo(full ? 'verify_full' : 'verify')
      setRunningPasswordFor(p)
    } else {
      startVerify(p, full, '', '')
    }
  }
  // Enter runs the job from either password field; Escape backs out.
  const passwordKeys = (p: Profile) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') runWithPasswords(p)
    else if (e.key === 'Escape') closePasswords()
  }

  // Nothing to see until it is all read, which takes milliseconds: neither "no
  // jobs" before the jobs appear, nor a part that the next one pushes down.
  if (loading) {
    return (
      <div className="profile-list" aria-busy="true" aria-live="polite">
        <span className="sr-only">Loading jobs…</span>
      </div>
    )
  }

  return (
    <div className="profile-list">
      {profiles.length > 0 && <HomeOverview profiles={profiles} history={history} now={now} />}
      <div className={`screen-head${profiles.length > 0 ? ' screen-head--section' : ''}`}>
        {profiles.length > 0 ? (
          <h2 className="section-title">
            Jobs <span>{profiles.length}</span>
          </h2>
        ) : (
          <h1 className="headline">Jobs</h1>
        )}
        <button className="primary" onClick={onNew}>
          New job
        </button>
      </div>
      {profiles.length === 0 && error !== null && (
        <div className="empty" role="alert">
          <p className="empty__title">The saved jobs could not be read.</p>
          <p className="empty__text">{error}</p>
        </div>
      )}
      {profiles.length === 0 && error === null && (
        <div className="empty">
          <p className="empty__title">Nothing to copy yet.</p>
          <p className="empty__text">
            A job copies one folder to another: to a NAS, a USB drive or another disk. Make one with
            New job; it is checked and shown to you before anything is copied.
          </p>
        </div>
      )}
      <ul className="profile-cards" role="list">
        {profiles.map((p) => {
          const health = healths.get(p.id)!
          return (
          <li key={p.id} className="profile-card">
            <div className="profile-card__main">
              <strong>
                <i className={`status-dot status-dot--${health.tone}`} aria-hidden="true" />
                {p.name}
              </strong>
              {/* One line each: on a single line a long source pushed the
                  destination out of sight. */}
              <span className="profile-card__paths" title={`${p.source} → ${p.destination}`}>
                {p.source} <span className="profile-card__arrow">→</span> {p.destination}
              </span>
              <ProfileWhere profile={p} endpoints={endpoints} />
              <div className="profile-card__meta">
              <div className="profile-card__badges">
                {/* Restic ignores the copy mode. */}
                {p.engine === 'robocopy' && (
                  <span className={`profile-card__mode profile-card__mode--${p.mode}`}>
                    {p.mode === 'mirror' ? 'Mirror' : 'Add only'}
                  </span>
                )}
                <span className={`profile-card__mode profile-card__mode--${p.engine}`}>
                  {p.engine === 'restic' ? 'Versioned' : 'Direct copy'}
                </span>
              </div>
              <LastRun entry={lastRunOf(p, history)} />
              </div>
              {/* Why, when it is not fine: the last-run line already says what and when. */}
              {(health.tone === 'error' || health.tone === 'warn') && health.detail && (
                <span className={`profile-card__health profile-card__health--${health.tone}`}>
                  {health.detail}
                </span>
              )}
              <DriveNotice profile={p} status={endpoints.get(p.destination)} onProfiles={onProfiles} />
              <VerifyStatus verification={verifications.get(p.id)} now={now} onStop={() => stopVerify(p.id)} />
              {endpoints.get(p.destination)?.reachable && now - (plugged.get(p.destination) ?? -Infinity) < 10 * 60_000 && (
                <span className="profile-card__health profile-card__health--plugged">
                  The drive was just plugged in: start the copy now?
                </span>
              )}
              {insights.get(p.id)!.map((i) => (
                <span key={i.text} className={`profile-card__health profile-card__health--${i.tone}`} title={i.text}>
                  {i.text}
                </span>
              ))}
            </div>
            <RunStrip health={health} />
            <div className="profile-card__actions">
              {runningPasswordFor?.id === p.id ? (
                <>
                  {p.credentials && (
                    <input
                      autoFocus
                      type="password"
                      placeholder="Network password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      onKeyDown={passwordKeys(p)}
                    />
                  )}
                  {p.engine === 'restic' && (
                    <input
                      autoFocus={!p.credentials}
                      type="password"
                      placeholder="Encryption password"
                      value={resticPassword}
                      onChange={(e) => setResticPassword(e.target.value)}
                      onKeyDown={passwordKeys(p)}
                    />
                  )}
                  <button
                    className="primary"
                    disabled={busy && passwordsTo === 'run'}
                    onClick={() => runWithPasswords(p)}
                  >
                    {passwordsTo !== 'run' ? 'Check' : p.engine === 'restic' ? 'Back up' : 'Preview'}
                  </button>
                  <button type="button" onClick={closePasswords}>
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (p.credentials || p.engine === 'restic') {
                      setPasswordsTo('run')
                      setRunningPasswordFor(p)
                    } else {
                      onRun(p, '', '')
                    }
                  }}
                >
                  Start
                </button>
              )}
              {verifications.get(p.id)?.state !== 'running' && runningPasswordFor?.id !== p.id && (
                <>
                  <button
                    type="button"
                    className="quiet"
                    title={
                      p.engine === 'restic'
                        ? 'Have restic read back 5% of the backup and check it against its hashes'
                        : 'Read a random sample of the backup and compare it byte for byte with the source'
                    }
                    onClick={() => verify(p, false)}
                  >
                    Verify
                  </button>
                  {advanced && (
                    <button
                      type="button"
                      className="quiet"
                      title="Read the whole backup and compare every file: on a large one this takes hours"
                      onClick={() => verify(p, true)}
                    >
                      Verify all
                    </button>
                  )}
                </>
              )}
              <EjectButton status={endpoints.get(p.destination)} disabled={busy} onDone={refreshEndpoints} />
              {p.wake_on_lan && (
                <WakeButton
                  profile={p}
                  online={[p.source, p.destination].some((x) => endpoints.get(x)?.kind === 'share' && endpoints.get(x)?.reachable)}
                  disabled={busy}
                  onDone={refreshEndpoints}
                />
              )}
              <button className="quiet" onClick={() => onEdit(p)}>
                Edit
              </button>
              <button className="quiet quiet--danger" onClick={() => onDelete(p)}>
                Delete
              </button>
            </div>
          </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * Where the job copies from and to, as it stands: the destination always,
 * the source only when it is a share or missing (a folder of this computer
 * is nearly always there, and saying so on every card is noise).
 */
function ProfileWhere({ profile, endpoints }: { profile: Profile; endpoints: Map<string, EndpointStatus> }) {
  const source = endpoints.get(profile.source)
  const destination = endpoints.get(profile.destination)
  const showSource = source !== undefined && (source.kind === 'share' || !source.reachable)
  return (
    <span className="profile-card__where">
      {showSource && <EndpointLine label="From" status={source} />}
      <EndpointLine label="To" status={destination} />
    </span>
  )
}

/**
 * The job's latest run in the history: by id, or by name for entries written
 * before the id was recorded.
 */
function lastRunOf(p: Profile, history: HistoryEntry[]): HistoryEntry | undefined {
  return history.find((e) => (e.profile_id ? e.profile_id === p.id : e.profile_name === p.name))
}

function LastRun({ entry }: { entry: HistoryEntry | undefined }) {
  if (!entry?.outcome) return <span className="profile-card__last">Never run</span>
  const badge = OUTCOME[entry.outcome]
  return (
    <span className="profile-card__last" title={entry.error ?? undefined}>
      Last run {formatWhen(entry.finished_at)} ·{' '}
      <span className={`profile-card__last-outcome profile-card__last-outcome--${badge.tone}`}>
        {badge.label}
      </span>
      {entry.outcome !== 'failed' && entry.outcome !== 'connection_error' && (
        <>
          {' '}
          · {plural(entry.files_copied, 'file')} · {formatBytes(entry.bytes_copied)} ·{' '}
          {formatDuration(entry.elapsed_secs)}
        </>
      )}
    </span>
  )
}

function Route({ source, destination }: { source: string; destination: string }) {
  return (
    <div className="preview-panel__route">
      <div>
        <span className="preview-panel__label">From</span>
        <code className="preview-panel__path">{source}</code>
      </div>
      <div>
        <span className="preview-panel__label">To</span>
        <code className="preview-panel__path">{destination}</code>
      </div>
    </div>
  )
}

/** The last folder name of a path: `C:\Photos\` → `Photos`. */
function folderName(path: string): string {
  return (
    path
      .trim()
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? ''
  )
}

function PreviewPanel({
  name,
  scan,
  warning,
  source,
  destination,
  mirror,
  deletions,
  deletionGroups,
  confirmDeletions,
  suspicious,
  space,
  breakdown,
  notice,
  steps,
  scanSnapshot,
  onCancel,
  onConfirm,
  onUseDestination,
}: {
  name: string
  scan: ScanTotals
  warning: string | null
  source: string
  destination: string
  mirror: boolean
  /** What mirror mode would delete, by item at the top of the destination. */
  deletions: DeletionGroup[]
  /** How many such items there are in all: `deletions` names the largest. */
  deletionGroups: number
  /** Why the deletions need the box ticked before copying; `null` when routine. */
  confirmDeletions: string | null
  /** Why the copy looks like ransomware's work, needing its own yes; `null` when it does not. */
  suspicious: string | null
  /** The destination's room against what the copy writes; `null` when unknown. */
  space: SpaceCheck | null
  /** What would be copied, by kind, folder and size. */
  breakdown: Breakdown | null
  /** Why this preview was worked out again, if it was. */
  notice: string | null
  /** How the preview was worked out, for its details. */
  steps: JobStep[]
  scanSnapshot: ScanSnapshot | null
  onCancel: () => void
  onConfirm: () => void
  /** Points the job at another destination and previews again. */
  onUseDestination: (destination: string) => void
}) {
  const [understood, setUnderstood] = useState(false)
  const [mine, setMine] = useState(false)
  const [overfill, setOverfill] = useState(false)
  const advanced = useAdvanced()
  const fits = space === null || space.needs_bytes <= space.free_bytes
  const surelyShort = space !== null && space.adds_bytes > space.free_bytes
  const blocked = (confirmDeletions !== null && (mirror ? scan.files_to_delete : 0) > 0 && !understood)
    || (suspicious !== null && !mine)
    || (surelyShort && !overfill)
  const filesToDelete = mirror ? scan.files_to_delete : 0
  const scanStep = steps.find((s) => s.phase === 'scanning')
  // The destination already holds a folder named like the source, and mirror
  // mode would delete it: most likely the earlier copy, one level down.
  const sourceName = folderName(source).toLowerCase()
  const sameName = deletions.find((g) => g.is_dir && g.name.toLowerCase() === sourceName)
  const intended = sameName ? `${destination.trim().replace(/[\\/]+$/, '')}\\${sameName.name}` : null
  const mustConfirm = filesToDelete > 0 && confirmDeletions !== null
  // The list names the largest items only: say what it leaves out, or it
  // reads as everything that goes.
  const unlisted = Math.max(0, deletionGroups - deletions.length)
  const unlistedBytes = Math.max(0, scan.bytes_to_delete - deletions.reduce((sum, g) => sum + g.bytes, 0))
  return (
    <div className="preview-panel">
      <p className="screen-context">{name}</p>
      {notice && (
        <p className="preview-panel__notice" role="status">
          {notice}
        </p>
      )}
      <h1 className="headline">
        {formatCount(scan.files_to_copy)} <span className="headline__unit">{scan.files_to_copy === 1 ? 'file' : 'files'} to copy</span>
      </h1>
      <p className="headline-sub">
        {formatBytes(scan.bytes_to_copy)}
        {scan.dirs_to_create > 0 && <> · {plural(scan.dirs_to_create, 'new folder')}</>}
        {filesToDelete > 0 && (
          <>
            {' '}
            · <span className="headline-sub__warn">{plural(filesToDelete, 'item', 'items')} to delete</span>
          </>
        )}
      </p>
      <Route source={source} destination={destination} />
      {suspicious && (
        <div className="preview-panel__danger preview-panel__ransom" role="alert">
          <p className="preview-panel__ransom-title">
            <strong>This copy looks like ransomware&apos;s work.</strong>
          </p>
          <p>{suspicious.charAt(0).toUpperCase() + suspicious.slice(1)}.</p>
          <p>
            If your files have been encrypted, <strong>do not copy</strong>: the destination still holds
            them as they were, and copying would replace them. Cancel, disconnect this computer from the
            network, and get help before running any backup.
          </p>
          <label className="deletions__confirm">
            <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
            <span>These changes are mine (I encrypted, renamed or edited these files myself): copy anyway.</span>
          </label>
        </div>
      )}
      {space && <SpaceLine space={space} fits={fits} surelyShort={surelyShort} advanced={advanced} />}
      {surelyShort && (
        <label className="deletions__confirm preview-panel__overfill">
          <input type="checkbox" checked={overfill} onChange={(e) => setOverfill(e.target.checked)} />
          <span>Copy anyway: it will stop when the destination is full, with what it copied kept.</span>
        </label>
      )}
      {hasFiles(breakdown) && <ChangeBreakdown planned={breakdown} title="What will be copied" />}
      {intended && (
        <div className="preview-panel__stop">
          <p>
            <strong>
              The destination already has a folder named “{sameName!.name}”, like the source.
            </strong>{' '}
            If it holds your earlier copy, the destination should be that folder. As it is,
            mirror mode would <strong>delete it</strong> ({plural(sameName!.files, 'file')},{' '}
            {formatBytes(sameName!.bytes)}) and copy everything again next to it.
          </p>
          <button type="button" className="primary" onClick={() => onUseDestination(intended)}>
            Use {intended} instead
          </button>
        </div>
      )}
      {filesToDelete > 0 && (
        <div className="preview-panel__danger">
          <p>
            Mirror mode will <strong>delete</strong>{' '}
            <strong>{plural(filesToDelete, 'file or folder', 'files or folders')}</strong> (
            {formatBytes(scan.bytes_to_delete)}) from the destination, because{' '}
            {filesToDelete === 1 ? 'it is' : 'they are'} not in the source:
          </p>
          <ul className="deletions">
            {deletions.map((g) => (
              <li key={g.name}>
                <code>
                  {g.name}
                  {g.is_dir ? '\\' : ''}
                </code>
                <span>
                  {g.is_dir ? `${plural(g.files, 'file')} · ` : ''}
                  {formatBytes(g.bytes)}
                </span>
              </li>
            ))}
            {unlisted > 0 && (
              <li className="deletions__more">
                <span>
                  and {plural(unlisted, 'more item', 'more items')} at the top of the destination
                </span>
                <span>{formatBytes(unlistedBytes)}</span>
              </li>
            )}
          </ul>
          {/* The same-name case has its own box above; the others (a root,
              a large deletion) say here why this needs a yes. */}
          {mustConfirm && !intended && <p className="deletions__why">This needs a yes: {confirmDeletions}.</p>}
          {mustConfirm && (
            <label className="deletions__confirm">
              <input
                type="checkbox"
                checked={understood}
                onChange={(e) => setUnderstood(e.target.checked)}
              />
              <span>
                Yes, permanently delete these{' '}
                {plural(filesToDelete, 'file or folder', 'files or folders')} from the destination.
              </span>
            </label>
          )}
        </div>
      )}
      {warning && <p className="preview-panel__danger">⚠ {warning}</p>}
      {scanStep?.endedMs != null && (
        <p className="field-hint">
          Compared {plural(scanSnapshot?.dirsScanned ?? 0, 'folder')} in{' '}
          {formatElapsed(scanStep.endedMs - scanStep.startedMs)}. Nothing has been copied yet.
        </p>
      )}
      {advanced && (
        <details className="details">
          <summary>How this was worked out</summary>
          <JobSteps steps={steps} scan={scanSnapshot} source={source} />
        </details>
      )}
      <div className="form-actions">
        <button onClick={onCancel}>Cancel</button>
        <button
          className={filesToDelete > 0 ? 'danger' : 'primary'}
          disabled={blocked}
          title={blocked ? 'Tick the boxes above to go ahead' : undefined}
          onClick={onConfirm}
        >
          {filesToDelete > 0 ? `Delete ${formatCount(filesToDelete)} and copy` : 'Copy now'}
        </button>
      </div>
    </div>
  )
}

/**
 * The destination's room against what the copy writes: a quiet line when it
 * fits, a warning when it may not (the most it can need is more than is
 * free), and a danger when even what it most likely adds is.
 */
function SpaceLine({
  space,
  fits,
  surelyShort,
  advanced,
}: {
  space: SpaceCheck
  fits: boolean
  surelyShort: boolean
  advanced: boolean
}) {
  const free = formatBytes(space.free_bytes)
  if (fits) {
    return (
      <p className="preview-panel__space">
        {free} free on the destination{space.adds_bytes > 0 && <> · this copy adds about {formatBytes(space.adds_bytes)}</>}
        {advanced && space.total_bytes > 0 && <> · {formatBytes(space.total_bytes)} in all</>}
      </p>
    )
  }
  return (
    <p className={surelyShort ? 'preview-panel__danger' : 'preview-panel__space preview-panel__space--warn'} role="status">
      {surelyShort ? (
        <>
          <strong>This copy does not fit.</strong> It adds about {formatBytes(space.adds_bytes)} and the
          destination has {free} free. Make room on it, or copy to a larger one.
        </>
      ) : (
        <>
          <strong>It may not fit.</strong> Changed files replace their old version, so it most likely adds{' '}
          {formatBytes(space.adds_bytes)}, but it writes up to {formatBytes(space.needs_bytes)} and the
          destination has {free} free.
        </>
      )}
    </p>
  )
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
