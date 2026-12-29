import { memo, useMemo } from 'react'
import { useNow } from '../useNow'
import { useAdvanced } from '../mode'
import type { Breakdown, JobPhase } from '../types'
import { PHASE_LABEL } from '../phases'
import { SpeedChart, type SpeedSample } from './SpeedChart'
import { RingGauge } from './RingGauge'
import { speedStats } from '../speedStats'
import { webglAvailable } from './ring/ringRenderer'
import { JobSteps, type JobStep } from './JobSteps'
import { ChangeBreakdown } from './ChangeBreakdown'
import { KIND, hasFiles, share } from '../breakdown'
import type { Bucket } from '../speedHistory'
import {
  copyProgress,
  formatBytes,
  formatBytesOf,
  formatCount,
  formatElapsed,
  formatEtaRange,
  formatSpeed,
  relativePath,
  secondsLeft,
  splitSpeed,
} from '../format'

interface Props {
  /** The job's name, and where it copies from and to. */
  name: string
  source: string
  destination: string
  phase: JobPhase
  bytesDone: number
  bytesTotal: number
  filesDone: number
  filesTotal: number
  /** Mirror mode: deleted from the destination so far, and how many the scan found. */
  itemsDeleted: number
  bytesDeleted: number
  itemsToDelete: number
  currentFile: string
  /** `currentFile` was deleted from the destination, not copied from the source. */
  currentDeleted: boolean
  samples: SpeedSample[]
  /** The speed before `samples`, in coarse buckets: the rest of the copy. */
  coarse: Bucket[]
  /** What the scan found to copy, by kind, folder and size. */
  planned: Breakdown | null
  /** What the copy has copied, in the rows of `planned`. */
  copied: Breakdown | null
  /** What the job has done so far (connecting, copying...), with details. */
  steps: JobStep[]
  /** Stop was confirmed and robocopy is being ended. */
  stopping: boolean
  onCancel: () => void
}

const ETA_AFTER_MS = 10_000

/** Average speed over the samples from the last `windowMs`. */
function recentAvgSpeed(samples: SpeedSample[], windowMs: number): number {
  if (samples.length === 0) return 0
  const cutoff = Date.now() - windowMs
  const recent = samples.filter((s) => s.tMs >= cutoff)
  const pool = recent.length >= 2 ? recent : samples.slice(-2)
  if (pool.length === 0) return 0
  return pool.reduce((a, b) => a + b.bytesPerSec, 0) / pool.length
}

/** The last part of a path: the file's own name. */
function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/**
 * The copy in progress. The ring on the right is the last minute of speed,
 * with a line of light for how far it has got; the numbers on the left say
 * the same in words. Advanced adds the machinery underneath: every count,
 * files per second, the folders and sizes, and the steps with their commands.
 */
export const JobView = memo(function JobView({
  name,
  source,
  destination,
  phase,
  bytesDone,
  bytesTotal,
  filesDone,
  filesTotal,
  itemsDeleted,
  bytesDeleted,
  itemsToDelete,
  currentFile,
  currentDeleted,
  samples,
  coarse,
  planned,
  copied,
  steps,
  stopping,
  onCancel,
}: Props) {
  const advanced = useAdvanced()
  const startedMs = steps[0]?.startedMs
  const now = useNow(true, 1000)
  const copying = phase === 'copying'
  // Bytes, files and deletions together: a run that is deleting, or copying
  // small files, moves few bytes but is still getting on.
  const progress = copyProgress(bytesDone, bytesTotal, filesDone, filesTotal, itemsDeleted, itemsToDelete)
  const pct = Math.floor(progress * 100)
  const speed10s = recentAvgSpeed(samples, 10_000)
  const [speedValue, speedUnit] = splitSpeed(speed10s)
  const [doneText, totalText] = formatBytesOf(bytesDone, bytesTotal)
  // From the pace of files and bytes together, over the last 10 s and 60 s:
  // estimated from bytes alone, a run of small files once read "313 h left".
  const etas = [secondsLeft(samples, 10_000), secondsLeft(samples, 60_000)].filter((s) => s > 0)
  // The first seconds are still no basis for an estimate.
  const copyingForMs = samples.length > 1 ? samples[samples.length - 1].tMs - samples[0].tMs : 0
  const showEta = copying && copyingForMs >= ETA_AFTER_MS && etas.length > 0
  const eta = showEta ? formatEtaRange(Math.min(...etas), Math.max(...etas)) : null
  const elapsed = startedMs !== undefined ? formatElapsed(now - startedMs) : null
  // The ring has its own 2D twin underneath in advanced mode; without WebGL
  // the 2D chart takes the ring's place instead.
  const ringDrawn = webglAvailable()
  // The whole copy for the ring, which can show more than the last minute.
  const history = useMemo(() => (coarse.length > 0 ? [...coarse, ...samples] : samples), [coarse, samples])
  const stats = useMemo(() => (advanced ? speedStats(history) : null), [advanced, history])

  return (
    <div className="job-view">
      <div className="job-view__stage">
        <div className="job-view__read">
          <h1 className="job-view__name">{name}</h1>
          <p className="job-view__route" title={`${source} → ${destination}`}>
            {source} <span aria-hidden="true">→</span>
            <span className="sr-only">to</span> {destination}
          </p>

          <div
            className={`job-view__pct${copying ? '' : ' job-view__pct--waiting'}`}
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Copy progress"
          >
            {pct}
            <span>%</span>
          </div>

          {copying ? (
            <p className="job-view__line">
              <b>{doneText}</b> of {totalText}
              {eta && (
                <>
                  {' '}
                  · {eta.startsWith('less') ? '' : 'about '}
                  <b>{eta}</b> left
                </>
              )}
              {!eta && elapsed && <> · {elapsed} so far</>}
              {itemsToDelete > 0 && (
                <>
                  {' '}
                  · {formatCount(itemsDeleted)} of {formatCount(itemsToDelete)} deleted
                </>
              )}
            </p>
          ) : (
            <p className="job-view__line job-view__line--phase" aria-live="polite">
              {PHASE_LABEL[phase]}
            </p>
          )}

          <p className="job-view__speed" aria-label={`Speed ${formatSpeed(speed10s)}`}>
            <b>{copying ? speedValue : '—'}</b>
            <span>{speedUnit}</span>
          </p>

        </div>

        <RingGauge
          samples={history}
          progress={copying ? progress : 0}
          totals={{
            percent: `${pct}%`,
            data: `${doneText} of ${totalText}`,
            files: `${formatCount(filesDone)} of ${formatCount(filesTotal)} files`,
            eta: eta ? `${eta.startsWith('less') ? '' : 'about '}${eta} left` : null,
            deleted: itemsToDelete > 0 ? `${formatCount(itemsDeleted)} of ${formatCount(itemsToDelete)} deleted` : null,
          }}
          fallback={<SpeedChart samples={samples} />}
        />
      </div>


      {advanced && (
        <section className="job-view__more" aria-label="Details">
          <div className="job-view__stats" aria-live="polite">
            <Stat label="Transferred" value={formatBytes(bytesDone)} />
            <Stat label="Total" value={formatBytes(bytesTotal)} />
            <Stat label="Speed, last 10 s" value={formatSpeed(speed10s)} />
            {stats && <Stat label="Average so far" value={formatSpeed(stats.average)} />}
            {stats?.fastest != null && <Stat label="Fastest" value={formatSpeed(stats.fastest)} />}
            {stats?.slowest != null && <Stat label="Slowest" value={formatSpeed(stats.slowest)} />}
            <Stat label="Files" value={`${formatCount(filesDone)} / ${formatCount(filesTotal)}`} />
            {itemsToDelete > 0 && (
              <Stat
                label={`Deleted (${formatBytes(bytesDeleted)})`}
                value={`${formatCount(itemsDeleted)} / ${formatCount(itemsToDelete)}`}
              />
            )}
            {elapsed && <Stat label="Elapsed" value={elapsed} />}
          </div>

          {ringDrawn && <SpeedChart samples={samples} />}

          {hasFiles(planned) && (
            <ChangeBreakdown
              planned={planned}
              copied={copied}
              currentFile={currentDeleted ? undefined : currentFile}
              title="Being copied"
            />
          )}

          <JobSteps steps={steps} scan={null} source={source} />
        </section>
      )}

      {/* Last, and stuck to the bottom: Stop stays in reach while the
          details scroll past. */}
      <footer className="job-view__foot">
        {/* Robocopy names a file as it finishes it (or, with /MT, as it
            starts): "latest" fits both. */}
        <span className="job-view__file" title={currentFile || undefined}>
          {currentFile ? (
            <>
              {currentDeleted ? 'Deleted ' : 'Copying '}
              <em>{advanced && !currentDeleted ? relativePath(source, currentFile) : baseName(currentFile)}</em>
            </>
          ) : (
            PHASE_LABEL[phase]
          )}
        </span>
        {hasFiles(planned) && <KindsLine planned={planned} />}
        <button type="button" className="job-view__stop" disabled={stopping} onClick={onCancel}>
          {stopping ? 'Stopping…' : 'Stop'}
        </button>
      </footer>
    </div>
  )
})

/** What the copy is made of, by data: "Photos 84% · Video 16%". */
function KindsLine({ planned }: { planned: Breakdown }) {
  const total = planned.folders.bytes
  // Named kinds only: "Other 46%" says nothing about what is being copied.
  const top = planned.kinds.filter((k) => k.kind !== 'other').slice(0, 3)
  return (
    <span className="kinds-line" aria-label="What is being copied, by type">
      {top.map((k) => (
        <span key={k.kind} className="kinds-line__item">
          <i style={{ background: KIND[k.kind].color }} aria-hidden="true" />
          {KIND[k.kind].short} {Math.round(share(k.bytes, total) * 100)}%
        </span>
      ))}
    </span>
  )
}

const Stat = memo(function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat__label">{label}</span>
      <span className="stat__value">{value}</span>
    </div>
  )
})
