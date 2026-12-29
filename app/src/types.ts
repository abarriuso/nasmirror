// Mirrors src-tauri/src/engine/types.rs; keep in sync by hand.

export type CopyMode = 'accumulate' | 'mirror'

export interface Credentials {
  user: string
  password: string
}

export interface WakeOnLan {
  mac: string
  host: string
  timeout_secs: number
}

export interface AdvancedOptions {
  threads: number
  unbuffered_io: boolean
  retries: number
  wait_secs: number
  fat_time_tolerance: boolean
  dst_adjust: boolean
  exclude_dirs: string[]
  exclude_files: string[]
  extra_flags: string[]
  /** Copy what junctions and folder symlinks point to; skipped by default (/XJD). */
  follow_links: boolean
  /** Read the source from a shadow copy (VSS), so open files are copied too; needs administrator. */
  shadow_copy?: boolean
}

export type Engine = 'robocopy' | 'restic'

export interface ResticOptions {
  keep_daily: number
  keep_weekly: number
  keep_monthly: number
}

export interface Profile {
  id: string
  name: string
  source: string
  destination: string
  mode: CopyMode
  credentials?: Credentials | null
  wake_on_lan?: WakeOnLan | null
  advanced: AdvancedOptions
  engine: Engine
  restic: ResticOptions
  /** The volume of a local destination drive, remembered when saved: found under any letter. */
  destination_volume?: VolumeId | null
  /** Eject the destination drive once a copy has gone well. */
  eject_after?: boolean
}

/** A drive's volume, as a job remembers it. Mirrors drives.rs. */
export interface VolumeId {
  serial: number
  /** What the drive is called in Explorer; may be empty. */
  label: string
}

/** How a disk is doing, as Windows reports it. Mirrors drives.rs. */
export interface DiskHealth {
  model: string
  /** "USB", "SATA", "NVMe"... */
  bus: string
  /** "Healthy", "Warning" or "Unhealthy": the drive's own SMART verdict. */
  health: string
  /** What is wrong, when something is: "Predictive Failure"... */
  operational: string
  removable: boolean
}

/** How far a check of the backup has got. Mirrors verify.rs. */
export interface VerifyProgress {
  files_done: number
  files_total: number
  bytes_done: number
  bytes_total: number
  /** The file being read; empty while the source is listed. */
  current: string
  /** Files listed in the source so far. */
  listed: number
}

/** What a check of a direct copy found. Mirrors verify.rs. */
export interface VerifyReport {
  sampled: boolean
  files_in_source: number
  files_checked: number
  bytes_checked: number
  /** Same size and date as the source, other content: the backup's copy went bad. */
  differ: string[]
  differ_count: number
  missing: string[]
  missing_count: number
  unreadable: string[]
  unreadable_count: number
  /** Changed in the source after the copy: copied next time. */
  changed_since: number
}

export type VerifyOutcome =
  | { kind: 'files'; report: VerifyReport }
  | { kind: 'restic'; full: boolean }
  | { kind: 'cancelled' }

/** Where a job's destination drive is now (locate_destination). */
export type DriveWhereabouts =
  | { state: 'in_place' }
  | { state: 'moved'; destination: string }
  | { state: 'replaced'; found: VolumeId }
  | { state: 'missing' }

export interface JobRequest {
  profile: Profile
  password?: string | null
  restic_password?: string | null
  dry_run: boolean
  /** What the preview found: the confirmed copy starts without scanning again. */
  preview?: ScanTotals | null
  /** When the preview was made, and of which drive (from its `scan_result`). */
  preview_stamp?: PreviewStamp | null
  /** What the preview found to copy: the copy reports what it has copied in the same rows. */
  planned?: Breakdown | null
}

/** The destination's room against what a copy writes. Mirrors `SpaceCheck` in types.rs. */
export interface SpaceCheck {
  free_bytes: number
  total_bytes: number
  /** The most the copy can need: every file written in full, less what mirror mode deletes. */
  needs_bytes: number
  /** What it most likely adds: changed files replace their old version. */
  adds_bytes: number
}

/** When a scan was made, and of which destination drive. Mirrors `PreviewStamp` in types.rs. */
export interface PreviewStamp {
  /** Milliseconds since the Unix epoch (comparable with `Date.now()`). */
  scanned_at_ms: number
  /** Serial of the destination's local disk; `null` for a network destination. */
  volume_serial: number | null
}

/**
 * How long a preview may be confirmed for (PREVIEW_MAX_AGE_MS in the engine,
 * which refuses an older one). Past it the window analyses again instead.
 */
export const PREVIEW_MAX_AGE_MS = 15 * 60 * 1000

/** What a robocopy scan found to do. */
export interface ScanTotals {
  files_to_copy: number
  bytes_to_copy: number
  files_to_delete: number
  /** Folders missing from the destination, empty ones included. */
  dirs_to_create: number
  /** Size of the files `files_to_delete` counts (mirror mode). */
  bytes_to_delete: number
}

/** What a file is, judged by its extension (src-tauri/src/engine/breakdown.rs). */
export type FileKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'code'
  | 'archive'
  | 'disk_image'
  | 'program'
  | 'other'

/** A number of files and their size. */
export interface Tally {
  files: number
  bytes: number
}

export interface KindTally extends Tally {
  kind: FileKind
}

export interface ExtensionTally extends Tally {
  /** Lower case, without the dot; empty for files with no extension. */
  ext: string
  kind: FileKind
}

/** A folder and the folders below it that hold the most; its tally counts everything under it. */
export interface FolderNode extends Tally {
  /** Empty for the source itself. */
  name: string
  children: FolderNode[]
}

/** What a job copies (or has copied), by kind of file, folder and size. */
export interface Breakdown {
  /** The kinds with any files, largest first. */
  kinds: KindTally[]
  /** The largest extensions. */
  extensions: ExtensionTally[]
  /** One entry per size class: `size_bounds[i]` is the upper bound of class `i`; the last has none. */
  sizes: Tally[]
  size_bounds: number[]
  /** The source, with everything in it. */
  folders: FolderNode
}

/** What mirror mode would delete under one item at the top of the destination. */
export interface DeletionGroup {
  name: string
  is_dir: boolean
  files: number
  bytes: number
}

export type JobPhase =
  | 'checking'
  | 'connecting'
  | 'waking_target'
  | 'scanning'
  | 'copying'

export type Outcome =
  | 'no_changes'
  | 'success'
  | 'success_with_mismatches'
  /** It went to the end, but some files or folders could not be copied. */
  | 'completed_with_errors'
  | 'failed'
  | 'cancelled'
  | 'connection_error'

export interface RobocopySummary {
  exit_code: number
  dirs_copied: number
  files_copied: number
  files_failed: number
  files_extra: number
  bytes_copied: number
  bytes_failed: number
}

export interface ResticSummary {
  snapshot_id: string
  files_new: number
  files_changed: number
  files_unmodified: number
  data_added: number
  total_files_processed: number
  total_bytes_processed: number
}

export type EngineSummary =
  | ({ engine: 'robocopy' } & RobocopySummary)
  | ({ engine: 'restic' } & ResticSummary)

export interface JobResult {
  outcome: Outcome
  summary: EngineSummary | null
  error: string | null
  log_path: string
  /** Whether the run wrote a log to show (a failed restic backup has no summary, but a log). */
  has_log: boolean
  elapsed_secs: number
  /** What else the run did worth saying: the drive found under another letter, ejected after the copy. */
  notice?: string | null
}

/** Mirrors src-tauri/src/history.rs. */
export interface HistoryEntry {
  id: string
  finished_at: string
  /** The job that ran; empty for entries written before it was recorded. */
  profile_id: string
  profile_name: string
  source: string
  destination: string
  engine: Engine
  /** `null` for logs written before run history existed: only the date is known. */
  outcome: Outcome | null
  error: string | null
  elapsed_secs: number
  files_copied: number
  bytes_copied: number
  /** Whether the run wrote a log that can be shown. */
  has_log: boolean
  /** How long the copy itself took, without waking, connecting or scanning (robocopy jobs). */
  copy_secs?: number | null
  /** The destination's free and total bytes when the run ended, when they could be read. */
  free_bytes?: number | null
  total_bytes?: number | null
}

export interface ProgressSample {
  job_id: string
  at_ms: number
  bytes_done: number
  bytes_total: number
  files_done: number
  files_total: number
  current_file: string
  /** `current_file` was deleted from the destination (mirror mode), not copied from the source. */
  current_deleted: boolean
  /** Files and folders deleted from the destination so far (mirror mode). */
  items_deleted: number
  bytes_deleted: number
}

export type JobEvent =
  | {
      type: 'phase'
      job_id: string
      phase: JobPhase
      /** What exactly the step does: the paths, the share and user, the command run. */
      detail: string | null
    }
  | ({
      type: 'scan_progress'
      job_id: string
      dirs_scanned: number
      /** Empty once the scan has finished. */
      current_dir: string
      /** What it has found to copy so far. */
      breakdown: Breakdown
    } & ScanTotals)
  | ({
      type: 'scan_result'
      job_id: string
      /** A problem robocopy reported while scanning; what it could read can still be copied. */
      warning: string | null
      /** What mirror mode would delete, by item at the top of the destination, largest first. */
      deletions: DeletionGroup[]
      /** How many items at the top of the destination would be deleted in all; `deletions` names the largest. */
      deletion_groups: number
      /** Why these deletions need an explicit yes before copying; `null` when routine. */
      confirm_deletions: string | null
      /** Why what would be copied looks like ransomware's work (needs a yes); `null` when it does not. */
      suspicious: string | null
      /** The destination's room against what the copy writes; `null` when it could not be read. */
      space: SpaceCheck | null
      /** What would be copied, by kind, folder and size. */
      breakdown: Breakdown
      /** Sent back when the preview is confirmed: a stale one is refused. */
      preview_stamp: PreviewStamp
    } & ScanTotals)
  | ({ type: 'progress' } & ProgressSample)
  /** What the copy has copied so far, in the rows of the scan's breakdown, about once a second. */
  | { type: 'copy_breakdown'; job_id: string; breakdown: Breakdown }
  | { type: 'finished'; job_id: string; result: JobResult }

export function emptyAdvanced(): AdvancedOptions {
  return {
    threads: 16,
    unbuffered_io: false,
    retries: 1,
    wait_secs: 2,
    fat_time_tolerance: false,
    dst_adjust: false,
    exclude_dirs: [],
    exclude_files: [],
    extra_flags: [],
    follow_links: false,
    shadow_copy: false,
  }
}

export function emptyRestic(): ResticOptions {
  return { keep_daily: 7, keep_weekly: 4, keep_monthly: 6 }
}

export function newProfile(): Profile {
  return {
    id: crypto.randomUUID(),
    name: '',
    source: '',
    destination: '',
    mode: 'accumulate',
    credentials: null,
    wake_on_lan: null,
    advanced: emptyAdvanced(),
    engine: 'robocopy',
    restic: emptyRestic(),
  }
}

/** Where a job copies from or to, as it stands now (endpoint_status). */
export interface EndpointStatus {
  path: string
  /** A network share, or a drive of this computer. */
  kind: 'share' | 'local'
  /** The server of a share. */
  host: string | null
  /** The NAS answers on its SMB port, or the drive is plugged in. */
  reachable: boolean
  latency_ms: number | null
  free_bytes: number | null
  total_bytes: number | null
  /** The volume at a local drive's letter now. */
  volume?: VolumeId | null
  /** How the disk of a local drive is doing, and whether it is removable. */
  disk?: DiskHealth | null
}

/** How a Wake-on-LAN sent on its own went (wake_device). */
export type WakeOutcome = 'awake' | 'already_awake' | 'sent'
