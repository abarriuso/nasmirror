use serde::{Deserialize, Serialize};

use super::breakdown::BreakdownSnapshot;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopyMode {
    /// Adds and updates; never deletes anything at the destination.
    Accumulate,
    /// Makes the destination identical to the source (deletes extra files).
    Mirror,
}

impl CopyMode {
    pub fn robocopy_flag(self) -> &'static str {
        match self {
            CopyMode::Accumulate => "/E",
            CopyMode::Mirror => "/MIR",
        }
    }
}

/// Which tool performs the copy, chosen per job. Robocopy is fast and simple
/// but copies whole files with no history; restic adds deduplication,
/// encryption and versioned snapshots, at the cost of speed and an external
/// binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Engine {
    #[default]
    Robocopy,
    Restic,
}

/// Restic settings for a job. Like the network password, the repository
/// password is never persisted; it is requested on every run.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ResticOptions {
    #[serde(default)]
    pub keep_daily: u32,
    #[serde(default)]
    pub keep_weekly: u32,
    #[serde(default)]
    pub keep_monthly: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub user: String,
    /// Never persisted in the profile saved to disk.
    #[serde(default)]
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WakeOnLan {
    pub mac: String,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_wol_timeout")]
    pub timeout_secs: u32,
}
fn default_wol_timeout() -> u32 {
    120
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdvancedOptions {
    #[serde(default = "default_threads")]
    pub threads: u32,
    #[serde(default)]
    pub unbuffered_io: bool,
    #[serde(default = "default_retries")]
    pub retries: u32,
    #[serde(default = "default_wait")]
    pub wait_secs: u32,
    #[serde(default)]
    pub fat_time_tolerance: bool,
    #[serde(default)]
    pub dst_adjust: bool,
    #[serde(default)]
    pub exclude_dirs: Vec<String>,
    #[serde(default)]
    pub exclude_files: Vec<String>,
    #[serde(default)]
    pub extra_flags: Vec<String>,
    /// Copy what folder links (junctions and directory symbolic links) point
    /// to. Off by default (robocopy `/XJD`): followed, they loop in user
    /// profiles ("Application Data" pointing at its parent) and fail on
    /// links Windows cannot open, such as those a Linux tool made under WSL.
    #[serde(default)]
    pub follow_links: bool,
    /// Read the source from a shadow copy (VSS), so files other programs
    /// have open are copied too. Needs NASMirror to run as administrator.
    #[serde(default)]
    pub shadow_copy: bool,
}
fn default_threads() -> u32 {
    16
}
fn default_retries() -> u32 {
    1
}
fn default_wait() -> u32 {
    2
}

impl Default for AdvancedOptions {
    fn default() -> Self {
        Self {
            threads: default_threads(),
            unbuffered_io: false,
            retries: default_retries(),
            wait_secs: default_wait(),
            fat_time_tolerance: false,
            dst_adjust: false,
            exclude_dirs: vec![],
            exclude_files: vec![],
            extra_flags: vec![],
            follow_links: false,
            shadow_copy: false,
        }
    }
}

/// A named, saved copy job.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub source: String,
    pub destination: String,
    pub mode: CopyMode,
    #[serde(default)]
    pub credentials: Option<Credentials>,
    #[serde(default)]
    pub wake_on_lan: Option<WakeOnLan>,
    #[serde(default)]
    pub advanced: AdvancedOptions,
    #[serde(default)]
    pub engine: Engine,
    #[serde(default)]
    pub restic: ResticOptions,
    /// The volume of a local destination drive, remembered when the job is
    /// saved: the copy finds the drive under whatever letter it has now,
    /// and refuses a different drive that took its letter.
    #[serde(default)]
    pub destination_volume: Option<crate::drives::VolumeId>,
    /// Eject the destination drive once a copy has gone well.
    #[serde(default)]
    pub eject_after: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobRequest {
    pub profile: Profile,
    /// Held only in memory for this request, never in the saved profile.
    #[serde(default)]
    pub password: Option<String>,
    /// Restic repository password (when `profile.engine == Restic`). Never
    /// persisted.
    #[serde(default)]
    pub restic_password: Option<String>,
    /// Scan only (robocopy /L): nothing is copied or deleted.
    #[serde(default)]
    pub dry_run: bool,
    /// What the preview just found, sent back when the user confirms it. The
    /// copy then starts at once instead of scanning the whole tree again,
    /// which on a large source over the network can take minutes.
    #[serde(default)]
    pub preview: Option<ScanTotals>,
    /// When the preview was made, and of which drive, as its `ScanResult`
    /// said: a preview that is too old, or of another disk, is refused.
    #[serde(default)]
    pub preview_stamp: Option<PreviewStamp>,
    /// What the preview found to copy, by kind, folder and size: the copy
    /// reports what it has copied in the same rows.
    #[serde(default)]
    pub planned: Option<BreakdownSnapshot>,
}

/// When a scan was made, and of which destination drive. A copy confirmed
/// from a preview skips the scan, and with it the check of what mirror mode
/// would delete: the preview must still describe the destination (see
/// `preview_problem`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviewStamp {
    /// Milliseconds since the Unix epoch, on this computer's clock.
    pub scanned_at_ms: u64,
    /// Serial number of the destination's volume, for a local drive; `None`
    /// for a network destination, or when Windows could not tell.
    #[serde(default)]
    pub volume_serial: Option<u32>,
}

/// What a robocopy scan (`/L`) found to do.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct ScanTotals {
    pub files_to_copy: u64,
    pub bytes_to_copy: u64,
    pub files_to_delete: u64,
    /// Folders missing from the destination, empty ones included: with no
    /// file inside them they show up nowhere else.
    #[serde(default)]
    pub dirs_to_create: u64,
    /// Size of the files `files_to_delete` counts (mirror mode).
    #[serde(default)]
    pub bytes_to_delete: u64,
}

/// What mirror mode would delete under one item at the top of the
/// destination: "Photos old\ — 210,000 files, 20 GB" says what a bare count
/// of deletions hides.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeletionGroup {
    pub name: String,
    pub is_dir: bool,
    pub files: u64,
    pub bytes: u64,
}

impl ScanTotals {
    pub fn is_empty(&self) -> bool {
        self.files_to_copy == 0 && self.files_to_delete == 0 && self.dirs_to_create == 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobPhase {
    /// Validating the source and destination paths.
    Checking,
    Connecting,
    WakingTarget,
    Scanning,
    Copying,
}

/// Why the job ended. For robocopy it is derived from the real exit code
/// (0-7 = success with varying detail, 8 = some items failed, 16 = fatal;
/// see the robocopy docs), never inferred from the progress reaching 100%.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    NoChanges,
    Success,
    SuccessWithMismatches,
    /// The run went to the end, but some files or folders could not be
    /// copied or read (robocopy exit code 8, a restic snapshot missing
    /// unreadable files). Everything else is in the copy: one unreadable
    /// folder in a 50 GB copy is not the same as a copy that did not happen.
    CompletedWithErrors,
    Failed,
    Cancelled,
    ConnectionError,
}

/// The destination's room against what a copy writes to it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct SpaceCheck {
    pub free_bytes: u64,
    pub total_bytes: u64,
    /// The most the copy can need: every file to copy written in full, less
    /// what mirror mode deletes.
    pub needs_bytes: u64,
    /// What it most likely adds: changed files replace their old version,
    /// so only new files take room (estimated from a sample).
    pub adds_bytes: u64,
}

impl SpaceCheck {
    /// Even the most it can need fits.
    pub fn fits(&self) -> bool {
        self.needs_bytes <= self.free_bytes
    }
    /// Even what it most likely adds does not fit: it would stop halfway.
    pub fn surely_short(&self) -> bool {
        self.adds_bytes > self.free_bytes
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RobocopySummary {
    pub exit_code: i32,
    pub dirs_copied: u64,
    pub files_copied: u64,
    pub files_failed: u64,
    pub files_extra: u64,
    pub bytes_copied: u64,
    pub bytes_failed: u64,
}

/// From the `summary` message of `restic backup --json` (message_type: "summary").
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResticSummary {
    pub snapshot_id: String,
    pub files_new: u64,
    pub files_changed: u64,
    pub files_unmodified: u64,
    pub data_added: u64,
    pub total_files_processed: u64,
    pub total_bytes_processed: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
pub enum EngineSummary {
    Robocopy(RobocopySummary),
    Restic(ResticSummary),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobResult {
    pub outcome: Outcome,
    pub summary: Option<EngineSummary>,
    pub error: Option<String>,
    pub log_path: String,
    /// Whether the run wrote a log to show. Not only a run with a summary:
    /// a restic backup that fails has none, and its log is where restic
    /// says why.
    #[serde(default)]
    pub has_log: bool,
    pub elapsed_secs: f64,
    /// What else the run did that is worth saying: the drive found under
    /// another letter, ejected after the copy (or not).
    #[serde(default)]
    pub notice: Option<String>,
}

/// A single progress sample. The engine sends raw counters rather than
/// pre-averaged values; smoothing and charting are left to the frontend.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgressSample {
    pub job_id: String,
    pub at_ms: u64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub files_done: u64,
    pub files_total: u64,
    pub current_file: String,
    /// `current_file` was deleted from the destination (mirror mode), not
    /// copied from the source. Robocopy's line says which; the path alone
    /// does not (`D:/Photos` as typed, `D:\Photos backup` next to it).
    #[serde(default)]
    pub current_deleted: bool,
    /// Files and folders deleted from the destination so far (mirror mode).
    /// A copy can spend minutes deleting and moving no bytes at all.
    #[serde(default)]
    pub items_deleted: u64,
    #[serde(default)]
    pub bytes_deleted: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum JobEvent {
    Phase {
        job_id: String,
        phase: JobPhase,
        /// What exactly this step does, for the window to show: the paths,
        /// the share and user, the command line run.
        #[serde(default)]
        detail: Option<String>,
    },
    /// The scan so far, a few times a second: with no changes to list,
    /// robocopy prints nothing for minutes on a large tree.
    ScanProgress {
        job_id: String,
        dirs_scanned: u64,
        current_dir: String,
        #[serde(flatten)]
        totals: ScanTotals,
        /// What it has found to copy so far, by kind, folder and size.
        #[serde(default)]
        breakdown: BreakdownSnapshot,
    },
    ScanResult {
        job_id: String,
        #[serde(flatten)]
        totals: ScanTotals,
        /// A problem robocopy reported while scanning (part of the tree it
        /// could not read, a destination it could not reach): what it could
        /// read can still be copied.
        warning: Option<String>,
        /// What mirror mode would delete, by item at the top of the
        /// destination, largest first.
        #[serde(default)]
        deletions: Vec<DeletionGroup>,
        /// How many items at the top of the destination mirror mode would
        /// delete in all: `deletions` names only the largest.
        #[serde(default)]
        deletion_groups: u64,
        /// Why these deletions need an explicit yes before copying (see
        /// `deletion_guard`); `None` when they are routine.
        #[serde(default)]
        confirm_deletions: Option<String>,
        /// Why what would be copied looks like ransomware's work, needing an
        /// explicit yes (see `guard`); `None` when it does not.
        #[serde(default)]
        suspicious: Option<String>,
        /// The room left on the destination against what the copy writes,
        /// when it could be read.
        #[serde(default)]
        space: Option<SpaceCheck>,
        /// What would be copied, by kind, folder and size.
        #[serde(default)]
        breakdown: BreakdownSnapshot,
        /// Sent back with the confirmation, so a stale preview is refused.
        #[serde(default)]
        preview_stamp: PreviewStamp,
    },
    Progress(ProgressSample),
    /// What the copy has copied so far, in the rows of the scan's
    /// breakdown, about once a second and once more at the end.
    CopyBreakdown {
        job_id: String,
        breakdown: BreakdownSnapshot,
    },
    Finished {
        job_id: String,
        result: JobResult,
    },
}
