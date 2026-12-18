import { useMemo, useState } from 'react'
import { api } from '../api'
import type { Breakdown, JobResult, Profile } from '../types'
import { formatBytes, formatCount, formatDuration, formatSpeed } from '../format'
import { speedStats, type SpeedStats } from '../speedStats'
import type { SpeedSample } from './speedChartRenderer'
import { OUTCOME } from '../outcomes'
import { JobSteps, type JobStep } from './JobSteps'
import { ChangeBreakdown } from './ChangeBreakdown'
import { hasFiles } from '../breakdown'
import { useAdvanced } from '../mode'

interface Props {
  result: JobResult
  /** The job that ran. In mirror mode the destination's extra files are deleted. */
  profile: Profile
  /** What the run did, step by step, for its details. */
  steps: JobStep[]
  /** What the scan found to copy, and what the copy copied in its rows. */
  planned: Breakdown | null
  copied: Breakdown | null
  /** The copy's speed over the whole run, oldest first. */
  speed: SpeedSample[]
  onClose: () => void
  onOpenLogDir: () => void
}

/** The history id of a run: its log's file name without the extension. */
function logId(logPath: string): string {
  return (logPath.split(/[\\/]/).pop() ?? '').replace(/\.log$/i, '')
}

/** Turns robocopy's exit-code bitmask into plain language. */
function explainRobocopyExit(code: number, mirror: boolean): string {
  const bits: string[] = []
  if (code & 1) bits.push('files copied')
  if (code & 2) bits.push(mirror ? 'extra files deleted from the destination' : 'extra files in the destination')
  // Not attributes: a name that is a file on one side and a folder on the other.
  if (code & 4) bits.push('mismatched files or folders not copied')
  if (code & 8) bits.push('some files failed')
  if (code & 16) bits.push('fatal error')
  if (bits.length === 0) return 'no changes'
  return bits.join(', ')
}

/** "5 s", "1 min": how long the stretch the fastest and slowest are read over. */
function stretchText(ms: number): string {
  const sec = Math.round(ms / 1000)
  return sec < 90 ? `${sec} s` : `${Math.round(sec / 60)} min`
}

/** The copy's speed: on average while copying, and its fastest and slowest stretch. */
function SpeedRows({ stats }: { stats: SpeedStats | null }) {
  if (!stats) return null
  const over = stretchText(stats.windowMs)
  return (
    <>
      <tr>
        <td>Average speed</td>
        <td>{formatSpeed(stats.average)}</td>
      </tr>
      {stats.fastest !== null && stats.slowest !== null && (
        <>
          <tr>
            <td title={`The fastest ${over} of the copy`}>Fastest ({over})</td>
            <td>{formatSpeed(stats.fastest)}</td>
          </tr>
          <tr>
            <td title={`The slowest ${over} of the copy`}>Slowest ({over})</td>
            <td>{formatSpeed(stats.slowest)}</td>
          </tr>
        </>
      )}
    </>
  )
}

export function ResultsPanel({ result, profile, steps, planned, copied, speed, onClose, onOpenLogDir }: Props) {
  const info = OUTCOME[result.outcome]
  const stats = useMemo(() => speedStats(speed), [speed])
  const advanced = useAdvanced()
  const mirror = profile.mode === 'mirror'
  const [log, setLog] = useState<string | null>(null)
  const toggleLog = async () => {
    if (log !== null) return setLog(null)
    try {
      setLog(await api.readLog(logId(result.log_path)))
    } catch (e: unknown) {
      setLog(e instanceof Error ? e.message : String(e))
    }
  }
  // A stopped robocopy prints no summary: the backend counts the files it saw
  // finish, but the folders and an exit code of its own are not known.
  const stopped = result.outcome === 'cancelled'
  return (
    <div className={`results-panel results-panel--${info.tone}`}>
      <h2>{info.title}</h2>
      <p className="results-panel__job">
        <strong>{profile.name}</strong>
        <span className="results-panel__route" title={`${profile.source} → ${profile.destination}`}>
          {profile.source} → {profile.destination}
        </span>
      </p>
      {/* Robocopy's meaning of "warnings"; restic explains its own in `error`. */}
      {result.outcome === 'success_with_mismatches' && result.summary?.engine !== 'restic' && (
        <p className="results-panel__hint">
          Robocopy found a name that is a file in the source and a folder in the destination, or
          the reverse. It cannot copy one over the other, so those files are not in the copy.
          Rename or remove one of the two and run the job again.
        </p>
      )}
      {result.outcome === 'completed_with_errors' && (
        <p className="results-panel__hint">
          {result.summary?.engine === 'restic'
            ? 'The new version was saved without the files that could not be read.'
            : 'Everything else was copied.'}{' '}
          What is named below could not be read or written: open in another program, no
          permission, or a link Windows cannot open. Close or fix it, or exclude it in the
          job&apos;s advanced options, and run the job again.
        </p>
      )}
      {result.error && <p className="results-panel__error">{result.error}</p>}
      {result.notice && <p className="results-panel__notice">{result.notice}</p>}
      {result.summary?.engine === 'robocopy' && (
        <table className="results-table">
          <tbody>
            {!stopped && (
              <tr>
                <td>Folders created or updated</td>
                <td>{formatCount(result.summary.dirs_copied)}</td>
              </tr>
            )}
            <tr>
              <td>{stopped ? 'Files copied before stopping' : 'Files copied'}</td>
              <td>{formatCount(result.summary.files_copied)}</td>
            </tr>
            {result.summary.files_failed > 0 && (
              <tr className="results-table__bad">
                <td>Files that failed</td>
                <td>{formatCount(result.summary.files_failed)}</td>
              </tr>
            )}
            {result.summary.files_extra > 0 && (
              <tr>
                <td>{mirror ? 'Deleted from the destination' : 'Files only in the destination'}</td>
                <td>{formatCount(result.summary.files_extra)}</td>
              </tr>
            )}
            <tr>
              <td>Data transferred</td>
              <td>{formatBytes(result.summary.bytes_copied)}</td>
            </tr>
            <tr>
              <td>Duration</td>
              <td>{formatDuration(result.elapsed_secs)}</td>
            </tr>
            <SpeedRows stats={stats} />
            {!stopped && advanced && (
              <tr>
                <td>Result</td>
                <td>
                  {explainRobocopyExit(result.summary.exit_code, mirror)}{' '}
                  <span className="results-table__code">(exit code {result.summary.exit_code})</span>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      {result.summary?.engine === 'restic' && (
        <table className="results-table">
          <tbody>
            <tr>
              <td>New files</td>
              <td>{formatCount(result.summary.files_new)}</td>
            </tr>
            <tr>
              <td>Changed files</td>
              <td>{formatCount(result.summary.files_changed)}</td>
            </tr>
            <tr>
              <td>Unchanged</td>
              <td>{formatCount(result.summary.files_unmodified)}</td>
            </tr>
            <tr>
              <td>New space used</td>
              <td>{formatBytes(result.summary.data_added)}</td>
            </tr>
            <tr>
              <td>Duration</td>
              <td>{formatDuration(result.elapsed_secs)}</td>
            </tr>
            <SpeedRows stats={stats} />
            <tr>
              <td>Version id</td>
              <td className="mono">{result.summary.snapshot_id.slice(0, 12)}</td>
            </tr>
          </tbody>
        </table>
      )}
      {hasFiles(planned) && result.summary?.engine === 'robocopy' && (
        <ChangeBreakdown planned={planned} copied={copied} title={stopped ? 'Copied before stopping' : 'What was copied'} />
      )}
      {advanced && steps.length > 0 && (
        <details className="details results-panel__details">
          <summary>Steps and commands</summary>
          <JobSteps steps={steps} scan={null} source={profile.source} />
        </details>
      )}
      {log !== null && (
        <pre className="history__log results-panel__log" aria-label="Log of this run">
          {log}
        </pre>
      )}
      <div className="results-panel__actions">
        {advanced && result.has_log && (
          <button type="button" aria-expanded={log !== null} onClick={toggleLog}>
            {log === null ? 'View log' : 'Hide log'}
          </button>
        )}
        {advanced && (
          <button type="button" onClick={onOpenLogDir}>
            Open logs folder
          </button>
        )}
        <button type="button" className="primary" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  )
}
