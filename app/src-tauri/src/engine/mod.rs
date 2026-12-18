pub mod breakdown;
pub mod children;
pub mod console;
pub mod guard;
pub mod netuse;
pub mod restic;
pub mod robocopy;
pub mod types;
pub mod wol;

use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tokio::io::{AsyncBufReadExt, BufReader};

use breakdown::Breakdown;
use types::{
    CopyMode, DeletionGroup, Engine, EngineSummary, JobEvent, JobPhase, JobRequest, JobResult,
    Outcome, PreviewStamp, Profile, ProgressSample, ResticSummary, RobocopySummary, ScanTotals,
    SpaceCheck,
};

#[derive(Debug, thiserror::Error)]
pub enum PathError {
    #[error("the source folder does not exist: {0}")]
    SourceMissing(String),
    #[error("choose a destination folder")]
    DestinationEmpty,
    #[error("\"{0}\" is not a full path: write it with its drive (D:\\Backups) or as a network share (\\\\nas\\share)")]
    NotAbsolute(String),
    #[error("source and destination are the same folder")]
    SameSourceAndDestination,
    #[error("the destination is inside the source folder: that would copy forever")]
    DestinationInsideSource,
    #[error("the source is inside the destination folder: mirror mode would delete it")]
    SourceInsideDestination,
}

fn normalize(p: &str) -> String {
    p.trim()
        .trim_end_matches(['\\', '/'])
        .to_lowercase()
        .replace('/', "\\")
}

/// Resolves `.` and `..` without touching the disk. `PathBuf::pop` at the root
/// returns false, so an extra `..` stays at the root instead of escaping it.
fn lexical_normalize(path: &str) -> String {
    let raw = path.trim().replace('/', "\\");
    let mut out = PathBuf::new();
    for comp in Path::new(&raw).components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.display().to_string()
}

/// Strips the verbatim prefix (`\\?\`) that `canonicalize` adds on Windows,
/// so the result is still a regular, comparable path.
fn strip_verbatim(path: &Path) -> String {
    let s = path.display().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s
    }
}

/// Puts a path in canonical form so it can be compared with another: resolves
/// `.` and `..`, then canonicalizes the part that already exists on disk
/// (resolving symlinks, junctions and 8.3 short names). Without this,
/// `C:\source\sub\..\..\source` would not be recognised as the source itself
/// and would slip past the checks in `validate_paths`.
fn resolve_for_compare(path: &str) -> String {
    let lex = lexical_normalize(path);
    // Network paths intentionally get lexical normalization only:
    // `validate_paths` runs before Wake-on-LAN, and touching a NAS that is
    // still asleep would block until SMB hits its own timeout.
    if lex.starts_with(r"\\") {
        return normalize(&lex);
    }
    let mut head = PathBuf::from(&lex);
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(canon) = head.canonicalize() {
            let mut out = PathBuf::from(strip_verbatim(&canon));
            for part in tail.iter().rev() {
                out.push(part);
            }
            return normalize(&out.display().to_string());
        }
        // `lex` has no `..` components left, so `file_name` only fails at the
        // root or drive prefix: stop there.
        let Some(name) = head.file_name().map(|n| n.to_os_string()) else {
            break;
        };
        let Some(parent) = head.parent().map(Path::to_path_buf) else {
            break;
        };
        tail.push(name);
        head = parent;
    }
    normalize(&lex)
}

/// Sanity checks before starting a potentially destructive copy: identical
/// source and destination, or one folder nested inside the other. If the
/// source lives inside the destination, `/MIR` sees the source folder as an
/// "extra" in the destination and deletes it.
///
/// A network source is not checked for existence here: this runs before
/// Wake-on-LAN and before the share is connected with the job's credentials,
/// so touching it could block on a sleeping NAS or fail for lack of a login.
/// `run_job` checks it once the share is reachable.
pub fn validate_paths(source: &str, destination: &str) -> Result<(), PathError> {
    if destination.trim().is_empty() {
        return Err(PathError::DestinationEmpty);
    }
    for path in [source, destination] {
        if !is_absolute(path) {
            return Err(PathError::NotAbsolute(path.trim().to_string()));
        }
    }
    if !is_network_path(source) && !Path::new(source).is_dir() {
        return Err(PathError::SourceMissing(source.to_string()));
    }
    let src_n = resolve_for_compare(source);
    let dst_n = resolve_for_compare(destination);
    if src_n == dst_n {
        return Err(PathError::SameSourceAndDestination);
    }
    if dst_n.starts_with(&format!("{src_n}\\")) {
        return Err(PathError::DestinationInsideSource);
    }
    if src_n.starts_with(&format!("{dst_n}\\")) {
        return Err(PathError::SourceInsideDestination);
    }
    Ok(())
}

fn is_network_path(path: &str) -> bool {
    let p = path.trim_start();
    p.starts_with(r"\\") || p.starts_with("//")
}

/// `D:\folder` or `\\host\share\folder`. Anything else is resolved by Windows
/// against something the user never typed: `\nas\share` (one backslash short)
/// against the root of the current drive, `backup` or `D:backup` against the
/// app's working folder. In mirror mode that is a copy, and deletions, in an
/// unexpected place.
fn is_absolute(path: &str) -> bool {
    if is_network_path(path) {
        return share_root(path).is_some();
    }
    let p = path.trim().as_bytes();
    p.len() >= 3 && p[0].is_ascii_alphabetic() && p[1] == b':' && matches!(p[2], b'\\' | b'/')
}

/// `\\host\share` of a network path. Accepts the same spellings as
/// `is_network_path` (`//host/share`, surrounding spaces), so every path it
/// treats as network also gets its share connected and its host woken.
pub fn share_root(path: &str) -> Option<String> {
    let path = path.trim().replace('/', "\\");
    let rest = path.strip_prefix(r"\\")?;
    let mut parts = rest.splitn(3, '\\');
    let host = parts.next()?;
    let share = parts.next()?;
    if host.is_empty() || share.is_empty() {
        return None;
    }
    Some(format!("\\\\{host}\\{share}"))
}

/// The host to wait for after Wake-on-LAN when the job does not name one: the
/// server of the network share, whichever side it is on (a NAS backed up to a
/// USB drive is the source). Empty if neither path is a share, which makes
/// `wake_and_wait` fall back to a fixed grace period.
fn wol_host_guess(profile: &Profile) -> String {
    share_root(&profile.destination)
        .or_else(|| share_root(&profile.source))
        .and_then(|s| wol::guess_host_from_share(&s))
        .unwrap_or_default()
}

/// The host that answers once the job's Wake-on-LAN has worked: the one the
/// job names, else the server of its share (see `wol_host_guess`).
pub fn wake_host(profile: &Profile, wol: &types::WakeOnLan) -> String {
    if wol.host.trim().is_empty() {
        wol_host_guess(profile)
    } else {
        wol.host.trim().to_string()
    }
}

/// The root of a drive (`D:\`) or of a network share (`\\nas\share`):
/// mirroring into one deletes everything else stored there.
fn is_root(path: &str) -> bool {
    let normal = normalize(&lexical_normalize(path));
    if let Some(share) = share_root(path) {
        return normal == normalize(&share);
    }
    normal.len() == 2 && normal.ends_with(':')
}

/// `bytes` as the window writes them (`formatBytes`): "9.16 MB", "20.0 GB".
fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    match unit {
        0 => format!("{bytes} B"),
        _ if value < 10.0 => format!("{value:.2} {}", UNITS[unit]),
        _ => format!("{value:.1} {}", UNITS[unit]),
    }
}

/// A count as the window writes it (`formatCount`): "12,345".
fn human_count(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// "1 file", "12,345 files", as the window's `plural` writes them.
fn plural(n: u64, one: &str, many: &str) -> String {
    format!("{} {}", human_count(n), if n == 1 { one } else { many })
}

/// The last folder of `path` (`D:\Photos\` → `Photos`); `None` for a drive
/// or share root, which has no name of its own.
fn folder_name(path: &str) -> Option<String> {
    let path = path.trim().replace('/', "\\");
    Path::new(path.trim_end_matches('\\'))
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
}

/// Ejects the destination drive after a copy that went well, when the job
/// asks for it: what to tell about it, or None when there was nothing to do.
async fn eject_after(profile: &Profile, outcome: Outcome, dry_run: bool) -> Option<String> {
    let done = matches!(
        outcome,
        Outcome::Success
            | Outcome::SuccessWithMismatches
            | Outcome::NoChanges
            | Outcome::CompletedWithErrors
    );
    if !profile.eject_after || dry_run || !done {
        return None;
    }
    let letter = crate::drives::letter_of(&profile.destination)?;
    let ejected = tokio::task::spawn_blocking(move || crate::drives::eject(letter)).await;
    Some(match ejected {
        Ok(Ok(())) => format!("{letter}: was ejected: it is safe to unplug."),
        Ok(Err(why)) => format!("{letter}: could not be ejected: {why}."),
        Err(_) => format!("{letter}: could not be ejected."),
    })
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn join_notices(a: Option<String>, b: Option<String>) -> Option<String> {
    match (a, b) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (a, b) => a.or(b),
    }
}

/// Files the job's recent good runs copied, newest first, for `guard` to
/// know what is usual for it.
fn recent_runs(profile: &Profile) -> Vec<u64> {
    crate::history::list(&crate::profiles::log_dir())
        .into_iter()
        .filter(|e| e.profile_id == profile.id)
        .filter(|e| {
            matches!(
                e.outcome,
                Some(
                    Outcome::Success
                        | Outcome::SuccessWithMismatches
                        | Outcome::CompletedWithErrors
                )
            )
        })
        .take(10)
        .map(|e| e.files_copied)
        .collect()
}

/// After a scan: whether what it found looks like ransomware's work, and
/// the destination's room against what the copy would write. Both ask the
/// disk (a few hundred lookups, its free space), off the async threads and
/// with a time limit: neither is worth a scan that hangs.
async fn judge_scan(
    profile: &Profile,
    scan: &robocopy::ScanOutcome,
) -> (Option<String>, Option<SpaceCheck>) {
    if scan.totals.files_to_copy == 0 {
        return (None, None);
    }
    let destination = PathBuf::from(profile.destination.trim());
    let sample = scan.signals.sample_paths();
    let existing = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        tokio::task::spawn_blocking(move || guard::Signals::existing_of(&sample, &destination)),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default();
    let usual = guard::usual_files(&recent_runs(profile));
    let suspicious = scan.signals.verdict(&existing, usual);

    let at = profile.destination.clone();
    let space = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::task::spawn_blocking(move || crate::endpoints::space_of(&at)),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten()
    .map(|(free_bytes, total_bytes)| {
        let released = match profile.mode {
            CopyMode::Mirror => scan.totals.bytes_to_delete,
            _ => 0,
        };
        let adds = (scan.totals.bytes_to_copy as f64 * existing.new_bytes_share()) as u64;
        SpaceCheck {
            free_bytes,
            total_bytes,
            needs_bytes: scan.totals.bytes_to_copy.saturating_sub(released),
            adds_bytes: adds.saturating_sub(released),
        }
    });
    (suspicious, space)
}

/// Deletions above these need an explicit yes (see `deletion_guard`).
pub const CONFIRM_DELETIONS_FROM_ITEMS: u64 = 1_000;
pub const CONFIRM_DELETIONS_FROM_BYTES: u64 = 1 << 30;

/// Why the deletions a mirror run would make need an explicit yes, or
/// `None` when they are routine (what was removed from the source since the
/// last run). Mirror mode deletes whatever the destination holds that the
/// source does not: pointed one level too high, at a share's root instead of
/// the folder with the previous copy, it deletes that copy and everything
/// else stored there. The window asks before copying; an unattended run,
/// with nobody to ask, refuses.
pub fn deletion_guard(
    source: &str,
    destination: &str,
    totals: &ScanTotals,
    deletions: &[DeletionGroup],
) -> Option<String> {
    if totals.files_to_delete == 0 {
        return None;
    }
    let source_name = folder_name(source).map(|n| n.to_lowercase());
    if let Some(same) = deletions
        .iter()
        .find(|g| g.is_dir && Some(g.name.to_lowercase()) == source_name)
    {
        return Some(format!(
            "the destination already has a folder named \"{}\", like the source, and mirror mode \
             would delete it ({}, {}). If it holds an earlier copy, the destination should \
             be that folder: {}\\{}",
            same.name,
            plural(same.files, "file", "files"),
            human_bytes(same.bytes),
            destination.trim().trim_end_matches(['\\', '/']),
            same.name
        ));
    }
    if is_root(destination) {
        return Some(format!(
            "the destination is the root of {}: mirror mode would delete everything else stored \
             there ({}, {})",
            destination.trim(),
            plural(totals.files_to_delete, "file or folder", "files or folders"),
            human_bytes(totals.bytes_to_delete)
        ));
    }
    if totals.files_to_delete >= CONFIRM_DELETIONS_FROM_ITEMS
        || totals.bytes_to_delete >= CONFIRM_DELETIONS_FROM_BYTES
    {
        return Some(format!(
            "mirror mode would delete {} ({}) from the destination",
            plural(totals.files_to_delete, "file or folder", "files or folders"),
            human_bytes(totals.bytes_to_delete)
        ));
    }
    None
}

/// How long a preview may be confirmed for. A copy confirmed from a preview
/// does not scan again, so what mirror mode deletes is what the preview
/// showed only while the destination is still as it was.
pub const PREVIEW_MAX_AGE_MS: u64 = 15 * 60 * 1000;

/// Milliseconds since the Unix epoch: the clock `PreviewStamp` is on.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Why a preview can no longer stand in for a scan, or `None` when it can:
/// it is recent, and the destination is still on the disk that was analysed
/// (`current_serial` is that drive's serial now).
pub fn preview_problem(
    stamp: Option<&PreviewStamp>,
    now_ms: u64,
    current_serial: Option<u32>,
) -> Option<String> {
    let Some(stamp) = stamp else {
        return Some("the preview cannot be checked against the destination".into());
    };
    let age_ms = now_ms.saturating_sub(stamp.scanned_at_ms);
    if age_ms > PREVIEW_MAX_AGE_MS {
        return Some(format!(
            "the preview is {} minutes old, and the destination may have changed since",
            age_ms / 60_000
        ));
    }
    match (stamp.volume_serial, current_serial) {
        (Some(then), Some(now)) if then != now => Some(
            "the destination drive is not the disk the preview analysed: another disk has \
             its letter now"
                .into(),
        ),
        (Some(_), None) => Some("the destination drive the preview analysed is no longer there".into()),
        _ => None,
    }
}

/// Serial number of the local volume `path` is on (`E:\Backup` → the disk in
/// E:). `None` for a network share or a mapped network drive, whose serial
/// is whatever the server reports, and when Windows cannot tell.
#[cfg(windows)]
pub fn local_volume_serial(path: &str) -> Option<u32> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumeInformationW};
    /// `GetDriveTypeW` for a network drive.
    const DRIVE_REMOTE: u32 = 4;

    if is_network_path(path) {
        return None;
    }
    let p = path.trim().as_bytes();
    if p.len() < 2 || !p[0].is_ascii_alphabetic() || p[1] != b':' {
        return None;
    }
    let root: Vec<u16> = format!("{}:\\", p[0] as char)
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut serial = 0u32;
    unsafe {
        if GetDriveTypeW(PCWSTR(root.as_ptr())) == DRIVE_REMOTE {
            return None;
        }
        GetVolumeInformationW(PCWSTR(root.as_ptr()), None, Some(&mut serial), None, None, None).ok()?;
    }
    Some(serial)
}

#[cfg(not(windows))]
pub fn local_volume_serial(_path: &str) -> Option<u32> {
    None
}

/// A job is running in another NASMirror process.
struct AnotherRun;

/// One job at a time across processes, not only within the window: a
/// scheduled `--job` starting while the window copies to the same
/// destination ran a second robocopy next to the first, competing for the
/// NAS and, in mirror mode, deleting what the other was copying. Held as a
/// file in `log_dir` opened with no sharing, which Windows releases when the
/// process ends, however it ends. Best effort: if the file cannot be created
/// at all, the job runs without it rather than not at all.
fn lock_runs(log_dir: &Path) -> Result<Option<std::fs::File>, AnotherRun> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 0);
    /// `ERROR_SHARING_VIOLATION`: another process has it open.
    const SHARING_VIOLATION: i32 = 32;
    match options.open(log_dir.join("running.lock")) {
        Ok(file) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == Some(SHARING_VIOLATION) => Err(AnotherRun),
        Err(_) => Ok(None),
    }
}

pub struct JobContext {
    pub job_id: String,
    pub cancel: Arc<AtomicBool>,
}

impl JobContext {
    pub fn new(job_id: String) -> Self {
        Self {
            job_id,
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }
}

/// Runs a job end to end, reporting typed events through `emit`. Callable
/// both from a Tauri command (GUI) and from the unattended `--job` mode used
/// by scheduled tasks.
pub async fn run_job(
    ctx: &JobContext,
    req: JobRequest,
    log_dir: &Path,
    emit: impl Fn(JobEvent) + Send + Sync + 'static,
) -> JobResult {
    let started = Instant::now();
    let job_id = ctx.job_id.clone();
    let mut profile = req.profile;
    // Paths come as typed in the form: stray spaces around them would make a
    // local folder "not exist" and hide a network share from `share_root`.
    profile.source = profile.source.trim().to_string();
    profile.destination = profile.destination.trim().to_string();
    let dry_run = req.dry_run;

    // When the copy itself started, to measure its speed apart from the scan.
    let mut copy_started: Option<Instant> = None;
    // What to tell besides the outcome (see `JobResult::notice`).
    let mut notice: Option<String> = None;
    macro_rules! finish {
        ($outcome:expr, $summary:expr, $error:expr, $log_path:expr) => {{
            let log_path: String = $log_path;
            let outcome: Outcome = $outcome;
            let ejected = eject_after(&profile, outcome, dry_run).await;
            let result = JobResult {
                outcome,
                summary: $summary,
                error: $error,
                has_log: Path::new(&log_path).is_file(),
                log_path,
                elapsed_secs: started.elapsed().as_secs_f64(),
                notice: join_notices(notice.take(), ejected),
            };
            // Dry runs copy nothing, so they are not recorded in history.
            if !dry_run {
                let copy_secs = copy_started.map(|t| t.elapsed().as_secs_f64());
                crate::history::record(Path::new(&result.log_path), &profile, &result, copy_secs);
            }
            emit(JobEvent::Finished {
                job_id: job_id.clone(),
                result: result.clone(),
            });
            return result;
        }};
    }

    // The log path is picked before validating, so a run rejected here still
    // leaves a history entry: in unattended mode that is the only place the
    // reason shows up.
    let log_path = robocopy::default_log_path(log_dir);
    let _ = std::fs::create_dir_all(log_dir);

    // Held until the job ends, however it ends.
    let _running = match lock_runs(log_dir) {
        Ok(lock) => lock,
        Err(AnotherRun) => {
            finish!(
                Outcome::Failed,
                None,
                Some(
                    "another NASMirror (the window or a scheduled task) is already running a \
                     job, so nothing was copied or deleted. Run this one when it has finished."
                        .into()
                ),
                log_path.display().to_string()
            );
        }
    };

    let phase = |phase: JobPhase, detail: String| {
        emit(JobEvent::Phase {
            job_id: job_id.clone(),
            phase,
            detail: Some(detail),
        })
    };

    phase(
        JobPhase::Checking,
        format!("{} → {}", profile.source, profile.destination),
    );
    if let Err(e) = validate_paths(&profile.source, &profile.destination) {
        finish!(
            Outcome::Failed,
            None,
            Some(e.to_string()),
            log_path.display().to_string()
        );
    }

    // A USB drive is found by its volume, whatever letter it has today.
    match crate::drives::locate(&profile.destination, profile.destination_volume.as_ref()) {
        crate::drives::Whereabouts::InPlace => {}
        crate::drives::Whereabouts::Moved { destination } => {
            let name = crate::drives::describe(profile.destination_volume.as_ref().unwrap());
            notice = Some(format!(
                "{name} is now {}: the copy went to {destination}.",
                destination.get(..2).unwrap_or("")
            ));
            phase(JobPhase::Checking, format!("{name} found at {destination}"));
            profile.destination = destination;
        }
        crate::drives::Whereabouts::Replaced { found } => {
            let name = crate::drives::describe(profile.destination_volume.as_ref().unwrap());
            let letter = profile.destination.get(..2).unwrap_or("").to_string();
            finish!(
                Outcome::ConnectionError,
                None,
                Some(format!(
                    "{letter} is a different drive ({}), not {name}: nothing was copied or deleted. \
                     Plug in {name}, or, if this is the new backup drive, choose \"Use this drive\" \
                     on the job's card.",
                    crate::drives::describe(&found)
                )),
                log_path.display().to_string()
            );
        }
        crate::drives::Whereabouts::Missing => {
            let name = crate::drives::describe(profile.destination_volume.as_ref().unwrap());
            finish!(
                Outcome::ConnectionError,
                None,
                Some(format!(
                    "{name} is not plugged in: nothing was copied. Plug it in and run the job again."
                )),
                log_path.display().to_string()
            );
        }
    }

    // ── Wake-on-LAN ──────────────────────────────────────────────
    if let Some(wol) = &profile.wake_on_lan {
        let host = wake_host(&profile, wol);
        phase(
            JobPhase::WakingTarget,
            if host.is_empty() {
                format!("magic packet to {}; no host to check, so a fixed 12 s wait", wol.mac)
            } else {
                format!(
                    "magic packet to {}, then up to {} s for {host} to answer on port 445 (SMB)",
                    wol.mac, wol.timeout_secs
                )
            },
        );
        if let Err(e) = wol::wake_and_wait(&wol.mac, &host, wol.timeout_secs, ctx.cancel.clone()).await {
            let outcome = if matches!(e, wol::WolError::Cancelled) {
                Outcome::Cancelled
            } else {
                Outcome::ConnectionError
            };
            finish!(
                outcome,
                None,
                Some(e.to_string()),
                log_path.display().to_string()
            );
        }
    }

    // ── Network share connection (if needed) ────────────────────
    let share = if profile.credentials.is_some() {
        share_root(&profile.destination).or_else(|| share_root(&profile.source))
    } else {
        None
    };
    if let (Some(share), Some(creds)) = (&share, &profile.credentials) {
        phase(JobPhase::Connecting, format!("{share} as {}", creds.user));
        let share_for_msg = share.clone();
        let share = share.clone();
        let user = creds.user.clone();
        let password = req.password.clone().unwrap_or_default();
        let connect_task =
            tokio::task::spawn_blocking(move || netuse::connect(&share, &user, &password));
        // WNetAddConnection2W has no timeout of its own: if the NAS does not
        // respond (powered off, network down, stuck SMB negotiation) it can
        // block indefinitely, leaving the job busy with no result and the UI
        // unable to recover without restarting the app.
        match tokio::time::timeout(std::time::Duration::from_secs(20), connect_task).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(e))) => {
                finish!(
                    Outcome::ConnectionError,
                    None,
                    Some(e.to_string()),
                    log_path.display().to_string()
                );
            }
            Ok(Err(e)) => {
                finish!(
                    Outcome::ConnectionError,
                    None,
                    Some(format!("internal error while connecting: {e}")),
                    log_path.display().to_string()
                );
            }
            Err(_) => {
                finish!(
                    Outcome::ConnectionError,
                    None,
                    Some(format!(
                        "no response from {share_for_msg} after 20 s: check that the NAS is powered on and reachable on the network"
                    )),
                    log_path.display().to_string()
                );
            }
        }
    }

    // A network source can only be checked now that the NAS is awake and the
    // share connected (see `validate_paths`).
    if is_network_path(&profile.source) && !Path::new(&profile.source).is_dir() {
        if let Some(share) = &share {
            netuse::disconnect(share);
        }
        finish!(
            Outcome::Failed,
            None,
            Some(PathError::SourceMissing(profile.source.clone()).to_string()),
            log_path.display().to_string()
        );
    }

    // Files open in other programs need a shadow copy, which needs an administrator.
    if profile.advanced.shadow_copy
        && !dry_run
        && !is_network_path(&profile.source)
        && !crate::shadow::is_elevated()
    {
        notice = Some(format!("{}.", capitalize(crate::shadow::NOT_ELEVATED)));
    }

    if profile.engine == Engine::Restic {
        let restic_password = req.restic_password.clone();
        let result = run_restic_job(
            &ctx.job_id,
            &profile,
            restic_password,
            req.dry_run,
            &log_path,
            ctx.cancel.clone(),
            &emit,
        )
        .await;
        if let Some(share) = &share {
            netuse::disconnect(share);
        }
        // Elapsed time counts from job start (including WoL and connection),
        // as on the robocopy path.
        let ejected = eject_after(&profile, result.outcome, dry_run).await;
        let result = JobResult {
            elapsed_secs: started.elapsed().as_secs_f64(),
            notice: join_notices(notice.take(), ejected),
            ..result
        };
        if !dry_run {
            crate::history::record(Path::new(&result.log_path), &profile, &result, None);
        }
        emit(JobEvent::Finished {
            job_id: job_id.clone(),
            result: result.clone(),
        });
        return result;
    }

    // ── Scan (list-only pass, /L) ────────────────────────────────
    // A copy confirmed from the preview reuses what the preview found: its
    // numbers only drive the progress bar, and robocopy itself decides what
    // to copy.
    let preview = req.preview.filter(|_| !dry_run);
    // Skipping the scan skips the check of what mirror mode deletes, so the
    // preview must still describe the destination: not hours old, and of the
    // same disk (another one can take the drive letter of the one analysed).
    if preview.is_some() {
        if let Some(problem) = preview_problem(
            req.preview_stamp.as_ref(),
            now_ms(),
            local_volume_serial(&profile.destination),
        ) {
            if let Some(share) = &share {
                netuse::disconnect(share);
            }
            finish!(
                Outcome::Failed,
                None,
                Some(format!(
                    "nothing was copied or deleted: {problem}. Start the job again to analyse \
                     the destination as it is now."
                )),
                log_path.display().to_string()
            );
        }
    }
    let scan = if let Some(totals) = preview {
        robocopy::ScanOutcome {
            totals,
            warning: None,
            deletions: Vec::new(),
            deletion_groups: 0,
            breakdown: req.planned.unwrap_or_default(),
            signals: guard::Signals::new(),
        }
    } else {
        phase(
            JobPhase::Scanning,
            robocopy::scan_command_line(
                &profile.source,
                &profile.destination,
                profile.mode,
                &profile.advanced,
            ),
        );
        match robocopy::scan(
            &profile.source,
            &profile.destination,
            profile.mode,
            &profile.advanced,
            ctx.cancel.clone(),
            |so_far| {
                emit(JobEvent::ScanProgress {
                    job_id: job_id.clone(),
                    dirs_scanned: so_far.dirs_scanned,
                    current_dir: so_far.current_dir.to_string(),
                    totals: so_far.totals,
                    breakdown: so_far.breakdown.snapshot(),
                })
            },
        )
        .await
        {
            Ok(Some(s)) => s,
            Ok(None) => {
                if let Some(share) = &share {
                    netuse::disconnect(share);
                }
                finish!(
                    Outcome::Cancelled,
                    None,
                    None,
                    log_path.display().to_string()
                );
            }
            Err(e) => {
                if let Some(share) = &share {
                    netuse::disconnect(share);
                }
                finish!(
                    Outcome::Failed,
                    None,
                    Some(format!("could not scan the copy: {e}")),
                    log_path.display().to_string()
                );
            }
        }
    };
    // Only a fresh scan is judged: a copy confirmed from the preview was
    // judged there, and confirmed past any warning.
    let confirm_deletions = if preview.is_some() {
        None
    } else {
        deletion_guard(
            &profile.source,
            &profile.destination,
            &scan.totals,
            &scan.deletions,
        )
    };
    // Judged on a fresh scan, like the deletions: ransomware's signs and the room left.
    let (suspicious, space) = if preview.is_some() {
        (None, None)
    } else {
        judge_scan(&profile, &scan).await
    };
    emit(JobEvent::ScanResult {
        job_id: job_id.clone(),
        totals: scan.totals,
        warning: scan.warning.clone(),
        deletions: scan.deletions.clone(),
        deletion_groups: scan.deletion_groups,
        confirm_deletions: confirm_deletions.clone(),
        suspicious: suspicious.clone(),
        space,
        breakdown: scan.breakdown.clone(),
        preview_stamp: PreviewStamp {
            scanned_at_ms: now_ms(),
            volume_serial: local_volume_serial(&profile.destination),
        },
    });

    // Unattended (no preview to confirm, not a dry run): large or odd
    // deletions are refused rather than made with nobody watching.
    if let Some(reason) = confirm_deletions.as_ref().filter(|_| !dry_run) {
        if let Some(share) = &share {
            netuse::disconnect(share);
        }
        finish!(
            Outcome::Failed,
            None,
            Some(format!(
                "nothing was copied or deleted: {reason}. Run the job from the window to see what \
                 would be deleted and confirm it, or correct the destination."
            )),
            log_path.display().to_string()
        );
    }

    // Unattended, the same: a copy that looks like ransomware's work, or one
    // that cannot fit, is refused rather than made with nobody watching.
    let refusal = if dry_run {
        None
    } else if let Some(why) = &suspicious {
        Some(format!(
            "nothing was copied or deleted: {why}. If your files have been encrypted, do not \
             run this job: the backup still holds them as they were. If the change is yours, \
             run the job from the window and confirm it."
        ))
    } else {
        space.filter(SpaceCheck::surely_short).map(|s| {
            format!(
                "nothing was copied: the destination has {} free and the copy would add about {}. \
                 Make room on it, or copy to a larger one.",
                human_bytes(s.free_bytes),
                human_bytes(s.adds_bytes)
            )
        })
    };
    if let Some(why) = refusal {
        if let Some(share) = &share {
            netuse::disconnect(share);
        }
        finish!(Outcome::Failed, None, Some(why), log_path.display().to_string());
    }

    if scan.totals.is_empty() {
        if let Some(share) = &share {
            netuse::disconnect(share);
        }
        // Nothing to do in what could be read: a problem robocopy reported
        // (an unreadable folder, say) is still a failure, as it would be in
        // the copy.
        let outcome = if scan.warning.is_some() {
            Outcome::Failed
        } else {
            Outcome::NoChanges
        };
        finish!(
            outcome,
            None,
            scan.warning.clone(),
            log_path.display().to_string()
        );
    }

    if req.dry_run {
        if let Some(share) = &share {
            netuse::disconnect(share);
        }
        // `--dry-run` has no window to show the scan's warning in.
        finish!(
            Outcome::Success,
            None,
            scan.warning.clone(),
            log_path.display().to_string()
        );
    }

    // ── Shadow copy (files open in other programs) ──────────────
    // Read from a frozen picture of the source's volume; deleted when
    // `_shadow` goes, however the job ends.
    let mut copy_profile = profile.clone();
    let mut _shadow: Option<crate::shadow::Shadow> = None;
    if profile.advanced.shadow_copy
        && !is_network_path(&profile.source)
        && crate::shadow::is_elevated()
    {
        phase(
            JobPhase::Checking,
            format!("shadow copy of {} for files in use", profile.source.get(..3).unwrap_or("")),
        );
        let source = profile.source.clone();
        match tokio::task::spawn_blocking(move || crate::shadow::Shadow::create(&source)).await {
            Ok(Ok(shadow)) => {
                copy_profile.source = shadow.path_of(&profile.source);
                _shadow = Some(shadow);
            }
            Ok(Err(why)) => {
                notice = join_notices(
                    notice.take(),
                    Some(format!(
                        "No shadow copy could be taken ({why}): files open in other programs may \
                         not have been copied."
                    )),
                );
            }
            Err(_) => {}
        }
    }

    // ── Copy ─────────────────────────────────────────────────────
    copy_started = Some(Instant::now());
    phase(
        JobPhase::Copying,
        robocopy::copy_command_line(
            &copy_profile.source,
            &copy_profile.destination,
            copy_profile.mode,
            &copy_profile.advanced,
        ),
    );
    let outcome = run_copy(
        &job_id,
        &copy_profile,
        &scan,
        &log_path,
        ctx.cancel.clone(),
        &emit,
    )
    .await;

    if let Some(share) = &share {
        netuse::disconnect(share);
    }

    match outcome {
        Ok((exit_code, summary, errors)) => {
            let summary = Some(EngineSummary::Robocopy(summary));
            if ctx.cancel.load(Ordering::SeqCst) {
                finish!(
                    Outcome::Cancelled,
                    summary,
                    None,
                    log_path.display().to_string()
                );
            }
            let result_outcome = classify_exit_code(exit_code);
            // Robocopy explains failures only in its output: without this the
            // window would just say "failed" and leave the reason in the log.
            let error = match result_outcome {
                Outcome::Failed => Some(errors.unwrap_or_else(|| {
                    format!("robocopy exited with code {exit_code}; the log has the details")
                })),
                Outcome::CompletedWithErrors => Some(errors.unwrap_or_else(|| {
                    "some files or folders could not be copied; the log names them".into()
                })),
                _ => None,
            };
            finish!(
                result_outcome,
                summary,
                error,
                log_path.display().to_string()
            );
        }
        Err(e) => {
            finish!(
                Outcome::Failed,
                None,
                Some(e),
                log_path.display().to_string()
            );
        }
    }
}

/// Robocopy exit codes are a bitmask: 0 = nothing to do, 1 = files copied,
/// 2 = extra files detected, 4 = mismatches, 8 = some copies failed,
/// 16 = fatal error. 16 means robocopy stopped; with 8 it went to the end
/// and only the items it names are missing.
fn classify_exit_code(code: i32) -> Outcome {
    if code & 16 != 0 {
        Outcome::Failed
    } else if code & 8 != 0 {
        Outcome::CompletedWithErrors
    } else if code & 4 != 0 {
        Outcome::SuccessWithMismatches
    } else {
        Outcome::Success
    }
}

const PROGRESS_SAMPLE_INTERVAL_MS: u128 = 200;
/// The breakdown of what has been copied is larger than a progress sample
/// and changes more slowly: once a second is enough to watch it fill.
const BREAKDOWN_INTERVAL_MS: u128 = 1_000;

/// What the copy has done, from robocopy's file lines. A file is credited
/// once the next file line arrives (or robocopy ends) with no error in
/// between: a file that fails prints its line again for every retry, and
/// counted on sight it was counted once per attempt, and as copied even
/// when it never was.
#[derive(Default)]
struct CopyTally {
    files: u64,
    bytes: u64,
    breakdown: Breakdown,
    /// The file in hand: its size and its path below the source.
    unconfirmed: Option<(u64, String)>,
}

impl CopyTally {
    /// Robocopy has gone on to another file: the one before it is done.
    fn started(&mut self, bytes: u64, relative_path: &str) {
        self.confirm();
        self.unconfirmed = Some((bytes, relative_path.to_string()));
    }

    /// The file in hand failed, and robocopy retries it or gives up.
    fn failed(&mut self) {
        self.unconfirmed = None;
    }

    fn confirm(&mut self) {
        if let Some((bytes, path)) = self.unconfirmed.take() {
            self.files += 1;
            self.bytes += bytes;
            self.breakdown.add(&path, bytes);
        }
    }
}

async fn run_copy(
    job_id: &str,
    profile: &Profile,
    scan: &robocopy::ScanOutcome,
    log_path: &Path,
    cancel: Arc<AtomicBool>,
    emit: &(impl Fn(JobEvent) + Send + Sync + 'static),
) -> Result<(i32, RobocopySummary, Option<String>), String> {
    let mut child = robocopy::start_copy(
        &profile.source,
        &profile.destination,
        profile.mode,
        &profile.advanced,
    )
    .map_err(|e| format!("could not start robocopy: {e}"))?;

    let stdout = child.stdout.take().ok_or("robocopy produced no output")?;
    let mut lines = console::ConsoleLines::new(stdout);
    let parser = robocopy::LineParser::new(&profile.source, &profile.destination);

    let mut log_file = std::fs::File::create(log_path)
        .map(std::io::BufWriter::new)
        .map_err(|e| format!("could not create the log file: {e}"))?;
    let _ = writeln!(
        log_file,
        "START: {}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    );
    let _ = writeln!(log_file, "SRC  : {}", profile.source);
    let _ = writeln!(log_file, "DST  : {}", profile.destination);
    let _ = writeln!(log_file, "MODE : {}", profile.mode.robocopy_flag());
    let _ = writeln!(
        log_file,
        "CMD  : {}",
        robocopy::copy_command_line(
            &profile.source,
            &profile.destination,
            profile.mode,
            &profile.advanced
        )
    );
    let _ = writeln!(log_file, "{}", "-".repeat(64));

    let mut tail: Vec<String> = Vec::new();
    let mut errors = robocopy::ErrorLog::default();
    let mut copied = CopyTally::default();
    // What has been copied, in the rows of what the scan found to copy.
    let copied_so_far = |copied: &CopyTally| {
        if scan.breakdown.is_empty() {
            copied.breakdown.snapshot()
        } else {
            copied.breakdown.project(&scan.breakdown)
        }
    };
    // In mirror mode each line for something only in the destination is a
    // deletion: counted, since a run can spend minutes deleting and copying
    // nothing.
    let deleting = profile.mode == CopyMode::Mirror;
    let mut items_deleted = 0u64;
    let mut bytes_deleted = 0u64;
    let mut current_file = String::new();
    let mut current_deleted = false;
    let start = Instant::now();
    let mut last_sample = 0u128;
    let mut last_breakdown = 0u128;

    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.start_kill();
            break;
        }
        let next = tokio::time::timeout(std::time::Duration::from_millis(150), lines.next_line());
        match next.await {
            Ok(Ok(Some(line))) => {
                let _ = writeln!(log_file, "{line}");
                errors.push(&line);
                tail.push(line.clone());
                if tail.len() > 80 {
                    tail.remove(0);
                }
                match parser.parse(&line) {
                    robocopy::RcLine::File { bytes, path } => {
                        copied.started(bytes, parser.relative_to_source(&path));
                        current_file = path;
                        current_deleted = false;
                    }
                    // Deleted (mirror) or left alone (add-only): not part of
                    // the bytes being copied. Folders are not listed (/NDL).
                    robocopy::RcLine::Extra { path, bytes } => {
                        if deleting {
                            items_deleted += 1;
                            bytes_deleted += bytes.unwrap_or(0);
                            current_file = path;
                            current_deleted = true;
                        }
                    }
                    robocopy::RcLine::Dir { .. } => {}
                    robocopy::RcLine::Other(line) => {
                        if robocopy::is_error_line(&line) {
                            copied.failed();
                        }
                    }
                }
            }
            Ok(Ok(None)) => {
                // EOF: robocopy has exited, so its last file is done.
                copied.confirm();
                break;
            }
            Ok(Err(e)) => {
                let _ = writeln!(log_file, "[read error: {e}]");
            }
            Err(_) => { /* polling timeout, only so `cancel` gets checked */ }
        }

        let now_ms = start.elapsed().as_millis();
        if now_ms - last_sample >= PROGRESS_SAMPLE_INTERVAL_MS {
            last_sample = now_ms;
            emit(JobEvent::Progress(ProgressSample {
                job_id: job_id.to_string(),
                at_ms: now_ms as u64,
                bytes_done: copied.bytes,
                bytes_total: scan.totals.bytes_to_copy.max(copied.bytes),
                files_done: copied.files,
                files_total: scan.totals.files_to_copy.max(copied.files),
                current_file: current_file.clone(),
                current_deleted,
                items_deleted,
                bytes_deleted,
            }));
        }
        if now_ms - last_breakdown >= BREAKDOWN_INTERVAL_MS {
            last_breakdown = now_ms;
            emit(JobEvent::CopyBreakdown {
                job_id: job_id.to_string(),
                breakdown: copied_so_far(&copied),
            });
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("robocopy did not exit cleanly: {e}"))?;
    let exit_code = status.code().unwrap_or(-1);

    // Final sample: reflects the actual state rather than a forced 100%.
    emit(JobEvent::CopyBreakdown {
        job_id: job_id.to_string(),
        breakdown: copied_so_far(&copied),
    });
    emit(JobEvent::Progress(ProgressSample {
        job_id: job_id.to_string(),
        at_ms: start.elapsed().as_millis() as u64,
        bytes_done: copied.bytes,
        bytes_total: scan.totals.bytes_to_copy.max(copied.bytes),
        files_done: copied.files,
        files_total: scan.totals.files_to_copy.max(copied.files),
        current_file: String::new(),
        current_deleted: false,
        items_deleted,
        bytes_deleted,
    }));

    let _ = writeln!(log_file, "{}", "-".repeat(64));
    let _ = writeln!(
        log_file,
        "END  : {}   EXIT: {}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
        exit_code
    );
    let _ = log_file.flush();

    // A cancelled (killed) robocopy prints no summary: count what this run
    // saw finish, so the result and the history do not claim nothing was
    // copied. The file in hand when it was stopped is left out, so this is a
    // lower bound; the folders are not known.
    let summary = robocopy::parse_summary(&tail, exit_code).unwrap_or(RobocopySummary {
        exit_code,
        dirs_copied: 0,
        files_copied: copied.files,
        files_failed: 0,
        files_extra: 0,
        bytes_copied: copied.bytes,
        bytes_failed: 0,
    });
    Ok((exit_code, summary, errors.summary()))
}

/// Restic counterpart of `run_copy`: same line-reading loop with cancellation
/// polling, but progress comes from restic's structured `--json` output.
async fn run_restic_job(
    job_id: &str,
    profile: &Profile,
    restic_password: Option<String>,
    dry_run: bool,
    log_path: &Path,
    cancel: Arc<AtomicBool>,
    emit: &(impl Fn(JobEvent) + Send + Sync + 'static),
) -> JobResult {
    let start = Instant::now();
    let log_path_str = log_path.display().to_string();
    macro_rules! fail {
        ($outcome:expr, $error:expr) => {
            return JobResult {
                outcome: $outcome,
                summary: None,
                error: Some($error),
                has_log: log_path.is_file(),
                log_path: log_path_str.clone(),
                elapsed_secs: start.elapsed().as_secs_f64(),
                notice: None,
            }
        };
    }

    let repo = profile.destination.clone();
    let password = match restic_password {
        Some(p) if !p.is_empty() => p,
        _ => fail!(
            Outcome::Failed,
            "This job uses restic: enter the repository password.".into()
        ),
    };

    let phase = |phase: JobPhase, detail: String| {
        emit(JobEvent::Phase {
            job_id: job_id.to_string(),
            phase,
            detail: Some(detail),
        })
    };

    phase(
        JobPhase::Connecting,
        format!("opening the restic repository at {repo}"),
    );
    match restic::is_initialized(&repo, &password).await {
        Ok(true) => {}
        Ok(false) => {
            phase(
                JobPhase::Connecting,
                format!("no repository there yet: creating one at {repo}"),
            );
            if let Err(e) = restic::init_repo(&repo, &password).await {
                fail!(
                    Outcome::Failed,
                    format!("could not initialise the restic repository: {e}")
                );
            }
        }
        Err(e @ restic::ResticError::WrongPassword) => fail!(Outcome::Failed, e.to_string()),
        Err(e) => fail!(Outcome::ConnectionError, e.to_string()),
    }

    phase(
        JobPhase::Copying,
        format!(
            "restic backup \"{}\" --json{}",
            profile.source,
            if dry_run { " --dry-run" } else { "" }
        ),
    );

    let mut child = match restic::start_backup(
        &profile.source,
        &repo,
        &password,
        &profile.advanced,
        dry_run,
    ) {
        Ok(c) => c,
        Err(e) => fail!(Outcome::Failed, e.to_string()),
    };

    let Some(stdout) = child.stdout.take() else {
        fail!(Outcome::Failed, "restic produced no output".into());
    };
    let mut lines = BufReader::new(stdout).lines();
    // Drain stderr concurrently and keep the last lines: that is where restic
    // explains failures (wrong password, locked repository, ...).
    let stderr_task = child.stderr.take().map(|stderr| {
        tokio::spawn(async move {
            let mut tail: Vec<String> = Vec::new();
            let mut err_lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = err_lines.next_line().await {
                tail.push(line);
                if tail.len() > 50 {
                    tail.remove(0);
                }
            }
            tail
        })
    });
    let mut log_file = match std::fs::File::create(log_path).map(std::io::BufWriter::new) {
        Ok(f) => f,
        Err(e) => fail!(Outcome::Failed, format!("could not create the log file: {e}")),
    };
    let _ = writeln!(
        log_file,
        "START : {}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    );
    let _ = writeln!(log_file, "ENGINE: restic");
    let _ = writeln!(log_file, "SRC   : {}", profile.source);
    let _ = writeln!(log_file, "REPO  : {repo}");
    let _ = writeln!(log_file, "{}", "-".repeat(64));

    let mut last_sample = 0u128;
    let mut summary: Option<ResticSummary> = None;

    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.start_kill();
            break;
        }
        let next = tokio::time::timeout(std::time::Duration::from_millis(150), lines.next_line());
        match next.await {
            Ok(Ok(Some(line))) => {
                let _ = writeln!(log_file, "{line}");
                match restic::parse_line(&line) {
                    restic::Event::Status(s) => {
                        let now_ms = start.elapsed().as_millis();
                        if now_ms - last_sample >= PROGRESS_SAMPLE_INTERVAL_MS {
                            last_sample = now_ms;
                            emit(JobEvent::Progress(ProgressSample {
                                job_id: job_id.to_string(),
                                at_ms: now_ms as u64,
                                bytes_done: s.bytes_done,
                                bytes_total: s.bytes_total,
                                files_done: s.files_done,
                                files_total: s.files_total,
                                current_file: s.current_file,
                                current_deleted: false,
                                items_deleted: 0,
                                bytes_deleted: 0,
                            }));
                        }
                    }
                    restic::Event::Summary(s) => summary = Some(s),
                    restic::Event::Other => {}
                }
            }
            Ok(Ok(None)) => break,
            Ok(Err(e)) => {
                let _ = writeln!(log_file, "[read error: {e}]");
            }
            Err(_) => {}
        }
    }

    let status = match child.wait().await {
        Ok(s) => s,
        Err(e) => fail!(Outcome::Failed, format!("restic did not exit cleanly: {e}")),
    };
    let stderr_tail = match stderr_task {
        Some(task) => task.await.unwrap_or_default(),
        None => Vec::new(),
    };
    for line in &stderr_tail {
        let _ = writeln!(log_file, "[stderr] {line}");
    }
    let _ = writeln!(log_file, "{}", "-".repeat(64));
    let _ = writeln!(
        log_file,
        "END   : {}   EXIT: {:?}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
        status.code()
    );
    let _ = log_file.flush();

    let summary_out = summary.clone().map(EngineSummary::Restic);

    if cancel.load(Ordering::SeqCst) {
        return JobResult {
            outcome: Outcome::Cancelled,
            summary: summary_out,
            error: None,
            has_log: log_path.is_file(),
            log_path: log_path_str,
            elapsed_secs: start.elapsed().as_secs_f64(),
            notice: None,
        };
    }
    let last_stderr = stderr_tail.iter().rev().map(|l| l.trim()).find(|l| !l.is_empty());
    let exit = restic::classify_backup_exit(status.code());
    if exit == restic::BackupExit::Failed {
        return JobResult {
            outcome: Outcome::Failed,
            summary: summary_out,
            error: Some(match last_stderr {
                Some(last) => format!("restic exited with code {:?}: {last}", status.code()),
                None => format!("restic exited with code {:?}", status.code()),
            }),
            has_log: log_path.is_file(),
            log_path: log_path_str,
            elapsed_secs: start.elapsed().as_secs_f64(),
            notice: None,
        };
    }
    let incomplete = exit == restic::BackupExit::Incomplete;
    let (mut outcome, mut warning) = if incomplete {
        let warning = match last_stderr {
            Some(last) => format!("some files could not be read, so the snapshot is incomplete: {last}"),
            None => "some files could not be read, so the snapshot is incomplete (see the log)".into(),
        };
        (Outcome::CompletedWithErrors, Some(warning))
    } else {
        let outcome = match &summary {
            Some(s) if s.files_new == 0 && s.files_changed == 0 => Outcome::NoChanges,
            _ => Outcome::Success,
        };
        (outcome, None)
    };

    if incomplete {
        // Retention keeps the newest snapshot of each day, week and month, so
        // an incomplete one could push out a complete one: wait for a
        // complete run.
        let _ = writeln!(log_file, "[forget --prune skipped: the snapshot is incomplete]");
    } else if !dry_run {
        if let Err(e) = restic::forget_and_prune(
            &repo,
            &password,
            profile.restic.keep_daily,
            profile.restic.keep_weekly,
            profile.restic.keep_monthly,
        )
        .await
        {
            let _ = writeln!(log_file, "[forget --prune failed: {e}]");
            // The snapshot is safe, but old versions are piling up: say so
            // instead of reporting a clean run while the repository grows.
            outcome = Outcome::SuccessWithMismatches;
            warning = Some(format!(
                "the new version was saved, but old versions could not be cleaned up (retention): {e}"
            ));
        }
    }
    let _ = log_file.flush();

    JobResult {
        outcome,
        summary: summary_out,
        error: warning,
        has_log: log_path.is_file(),
        log_path: log_path_str,
        elapsed_secs: start.elapsed().as_secs_f64(),
        notice: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_paths() {
        assert_eq!(normalize("  C:/Data/Photos/ "), "c:\\data\\photos");
        assert_eq!(normalize(r"\\NAS\Backup\"), r"\\nas\backup");
    }

    #[test]
    fn share_root_extracts_host_and_share() {
        assert_eq!(
            share_root(r"\\nas\backup\photos").as_deref(),
            Some(r"\\nas\backup")
        );
        assert_eq!(share_root(r"\\nas\backup").as_deref(), Some(r"\\nas\backup"));
        assert_eq!(share_root(r"\\nas"), None);
        assert_eq!(share_root(r"D:\backups"), None);
    }

    #[test]
    fn share_root_accepts_every_network_spelling() {
        // Whatever `is_network_path` accepts must yield a share, or a job with
        // credentials would skip the connection.
        for path in ["//nas/backup/photos", r"  \\nas\backup\photos ", r"\\nas/backup"] {
            assert!(is_network_path(path), "{path:?}");
            assert_eq!(share_root(path).as_deref(), Some(r"\\nas\backup"), "{path:?}");
        }
        assert_eq!(share_root("C:/data"), None);
    }

    #[test]
    fn wol_host_comes_from_whichever_side_is_a_share() {
        let profile = |source: &str, destination: &str| -> Profile {
            serde_json::from_value(serde_json::json!({
                "id": "p1",
                "name": "WoL",
                "source": source,
                "destination": destination,
                "mode": "mirror",
            }))
            .unwrap()
        };
        assert_eq!(wol_host_guess(&profile(r"C:\data", r"\\nas\backup\data")), "nas");
        // A NAS backed up to a local drive: the source is what needs waking.
        assert_eq!(wol_host_guess(&profile(r"\\nas\photos", r"E:\photos")), "nas");
        assert_eq!(wol_host_guess(&profile("//nas2/photos", r"E:\photos")), "nas2");
        assert_eq!(wol_host_guess(&profile(r"C:\data", r"E:\data")), "");
    }

    #[tokio::test]
    async fn paths_are_trimmed_before_validating() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let src = base.join("source");
        std::fs::create_dir_all(&src).unwrap();
        let profile = Profile {
            id: "p1".into(),
            name: "Spaces".into(),
            source: format!("  {}  ", src.display()),
            destination: format!(" {} ", base.join("dest").display()),
            mode: types::CopyMode::Accumulate,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: true,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let logs = base.join("logs");
        let result = run_job(&JobContext::new("j1".into()), request, &logs, |_| {}).await;
        // Whatever robocopy then does, the source must have been found.
        let error = result.error.unwrap_or_default();
        assert!(!error.contains("does not exist"), "{error}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validate_paths_rules() {
        let src = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&src).unwrap();
        let src_s = src.display().to_string();

        assert!(matches!(
            validate_paths(&format!("{src_s}-missing"), r"D:\x"),
            Err(PathError::SourceMissing(_))
        ));
        assert!(matches!(
            validate_paths(&src_s, "  "),
            Err(PathError::DestinationEmpty)
        ));
        assert!(matches!(
            validate_paths(&src_s, &format!("{}\\", src_s.to_uppercase())),
            Err(PathError::SameSourceAndDestination)
        ));
        assert!(matches!(
            validate_paths(&src_s, &format!("{src_s}\\sub")),
            Err(PathError::DestinationInsideSource)
        ));
        // A sibling sharing the same prefix is NOT inside the source.
        assert!(validate_paths(&src_s, &format!("{src_s}-copy")).is_ok());
        // The source's parent as destination: /MIR would delete the source.
        let parent_s = src.parent().unwrap().display().to_string();
        assert!(matches!(
            validate_paths(&src_s, &parent_s),
            Err(PathError::SourceInsideDestination)
        ));

        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn validate_paths_rejects_paths_that_are_not_full() {
        let src = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&src).unwrap();
        let src_s = src.display().to_string();

        // `\nas\share` (one backslash short) would land in C:\nas\share.
        for dst in [r"\nas\share\copy", "backup", r"D:backup", "D:", r"\\nas"] {
            assert!(
                matches!(validate_paths(&src_s, dst), Err(PathError::NotAbsolute(_))),
                "{dst:?}"
            );
        }
        assert!(matches!(
            validate_paths(r"\Photos", r"D:\mirror"),
            Err(PathError::NotAbsolute(_))
        ));
        for dst in [r"D:\", "D:/mirror", r"\\nas\share", "//nas/share/copy"] {
            assert!(validate_paths(&src_s, dst).is_ok(), "{dst:?}");
        }

        let _ = std::fs::remove_dir_all(&src);
    }

    /// A file robocopy cannot read fails the run (exit code 8), and the
    /// result has to say which file and why, not just "failed".
    #[cfg(windows)]
    #[tokio::test]
    async fn a_failed_copy_says_why() {
        use std::os::windows::fs::OpenOptionsExt;

        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let src = base.join("source");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("ok.txt"), "ok").unwrap();
        std::fs::write(src.join("locked.txt"), "locked").unwrap();
        // No sharing at all: robocopy cannot open it.
        let _lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(src.join("locked.txt"))
            .unwrap();
        let profile = Profile {
            id: "p1".into(),
            name: "Locked".into(),
            source: src.display().to_string(),
            destination: base.join("dest").display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: types::AdvancedOptions {
                // One retry: the locked file is attempted, and listed, twice.
                retries: 1,
                wait_secs: 0,
                ..Default::default()
            },
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let (result, events) = run_with_events(request, &base.join("logs")).await;
        // One file missing is not a failed copy: the rest is in it.
        assert_eq!(result.outcome, Outcome::CompletedWithErrors);
        assert!(base.join("dest").join("ok.txt").exists());
        assert!(result.has_log, "the log is where robocopy explains the failure");
        let error = result.error.unwrap_or_default();
        assert!(error.contains("locked.txt"), "{error}");
        match result.summary {
            Some(EngineSummary::Robocopy(s)) => assert_eq!((s.files_copied, s.files_failed), (1, 1)),
            other => panic!("expected a robocopy summary, got {other:?}"),
        }
        // The progress counts ok.txt only: not the failed file, nor its retry.
        let last = events.iter().rev().find_map(|e| match e {
            JobEvent::Progress(p) => Some(p.clone()),
            _ => None,
        });
        let last = last.expect("a progress sample");
        assert_eq!((last.files_done, last.bytes_done), (1, 2));

        drop(_lock);
        let _ = std::fs::remove_dir_all(&base);
    }

    fn group(name: &str, is_dir: bool, files: u64, bytes: u64) -> DeletionGroup {
        DeletionGroup {
            name: name.into(),
            is_dir,
            files,
            bytes,
        }
    }

    fn deleting(items: u64, bytes: u64) -> ScanTotals {
        ScanTotals {
            files_to_delete: items,
            bytes_to_delete: bytes,
            ..Default::default()
        }
    }

    #[test]
    fn numbers_read_as_in_the_window() {
        assert_eq!(human_count(0), "0");
        assert_eq!(human_count(4_813), "4,813");
        assert_eq!(human_count(1_234_567), "1,234,567");
        assert_eq!(plural(1, "file", "files"), "1 file");
        assert_eq!(plural(4_813, "file", "files"), "4,813 files");
        assert_eq!(human_bytes(512), "512 B");
        assert_eq!(human_bytes(9_605_000), "9.16 MB");
        assert_eq!(human_bytes(20 << 30), "20.0 GB");
    }

    #[test]
    fn deletion_guard_stops_what_cost_a_backup() {
        // The case it comes from: C:\Photos mirrored into the share's root,
        // which held the previous copy in Photos\ next to Photos old\ and
        // Photos old old\.
        let groups = [
            group("Photos", true, 210_000, 20 << 30),
            group("Photos old", true, 150_000, 15 << 30),
        ];
        let reason = deletion_guard(
            r"C:\Photos",
            r"\\nas\copy",
            &deleting(400_000, 40 << 30),
            &groups,
        )
        .expect("must ask");
        assert!(reason.contains("folder named \"Photos\""), "{reason}");
        assert!(reason.contains(r"\\nas\copy\Photos"), "{reason}");

        // Any deletion at the root of a share or a drive.
        let reason = deletion_guard(r"C:\data", r"\\nas\share", &deleting(3, 10), &[group("x.txt", false, 1, 10)])
            .expect("must ask");
        assert!(reason.contains("root of"), "{reason}");
        assert!(deletion_guard(r"C:\data", r"E:\", &deleting(1, 1), &[]).is_some());

        // Large deletions anywhere.
        assert!(deletion_guard(r"C:\data", r"E:\copy", &deleting(1_000, 0), &[]).is_some());
        assert!(deletion_guard(r"C:\data", r"E:\copy", &deleting(1, 2 << 30), &[]).is_some());

        // Routine: a few files removed from the source since the last run.
        assert_eq!(deletion_guard(r"C:\data", r"E:\copy", &deleting(12, 1 << 20), &[]), None);
        assert_eq!(deletion_guard(r"C:\data", r"\\nas\share\copy", &deleting(0, 0), &[]), None);
    }

    /// An unattended run (no preview) refuses deletions that need a yes,
    /// and touches nothing: here the destination is the folder that holds
    /// the earlier copy's parent, as in the real case.
    #[cfg(windows)]
    #[tokio::test]
    async fn an_unattended_run_refuses_to_delete_an_earlier_copy() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let src = base.join("Photos");
        let dst = base.join("nas");
        std::fs::create_dir_all(src.join("2026")).unwrap();
        std::fs::write(src.join(r"2026\a.txt"), "a").unwrap();
        for old in [r"Photos\2026", r"Photos old\2026"] {
            std::fs::create_dir_all(dst.join(old)).unwrap();
            std::fs::write(dst.join(old).join("a.txt"), "a").unwrap();
        }
        let profile = Profile {
            id: "p1".into(),
            name: "Unattended".into(),
            source: src.display().to_string(),
            destination: dst.display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let (result, events) = run_with_events(request, &base.join("logs")).await;

        assert_eq!(result.outcome, Outcome::Failed);
        let error = result.error.unwrap_or_default();
        assert!(error.starts_with("nothing was copied or deleted"), "{error}");
        assert!(dst.join(r"Photos\2026\a.txt").is_file());
        assert!(dst.join(r"Photos old\2026\a.txt").is_file());
        assert!(!dst.join("2026").exists(), "nothing may be copied either");
        // The window gets the same reason and what would go, folder by folder.
        let deletions = events.iter().find_map(|e| match e {
            JobEvent::ScanResult { deletions, confirm_deletions: Some(_), .. } => Some(deletions.clone()),
            _ => None,
        });
        let names: Vec<String> = deletions.expect("a scan result asking to confirm").into_iter().map(|g| g.name).collect();
        assert!(names.contains(&"Photos".to_string()) && names.contains(&"Photos old".to_string()), "{names:?}");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// The earlier copy is found however small it is next to the rest of
    /// what would be deleted: the window is sent only the largest dozen
    /// items, and the check used to look only among those.
    #[cfg(windows)]
    #[tokio::test]
    async fn an_earlier_copy_is_found_among_larger_deletions() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let src = base.join("Photos");
        let dst = base.join("backups");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("a.txt"), "a").unwrap();
        std::fs::create_dir_all(dst.join("Photos")).unwrap();
        std::fs::write(dst.join("Photos").join("a.txt"), "a").unwrap();
        for n in 0..15 {
            std::fs::write(dst.join(format!("big{n}.bin")), "x".repeat(100)).unwrap();
        }
        let profile = Profile {
            id: "p1".into(),
            name: "Small earlier copy".into(),
            source: src.display().to_string(),
            destination: dst.display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: true,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let (_, events) = run_with_events(request, &base.join("logs")).await;
        let (deletions, groups, confirm) = events
            .iter()
            .find_map(|e| match e {
                JobEvent::ScanResult {
                    deletions,
                    deletion_groups,
                    confirm_deletions,
                    ..
                } => Some((deletions.clone(), *deletion_groups, confirm_deletions.clone())),
                _ => None,
            })
            .expect("a scan result");
        // Not a root, and far below the size limits: only the name gives it away.
        let confirm = confirm.expect("the earlier copy needs a yes");
        assert!(confirm.contains("folder named \"Photos\""), "{confirm}");
        assert!(deletions.iter().any(|g| g.name == "Photos"), "{deletions:?}");
        assert_eq!((deletions.len(), groups), (13, 16));
        assert!(dst.join("Photos").join("a.txt").is_file());

        let _ = std::fs::remove_dir_all(&base);
    }

    /// A scheduled `--job` and the window cannot run at the same time.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_job_does_not_start_while_another_process_runs_one() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let logs = base.join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let other = lock_runs(&logs).ok().flatten().expect("the lock");
        let profile = Profile {
            id: "p1".into(),
            name: "Second".into(),
            source: base.join("src").display().to_string(),
            destination: base.join("dst").display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let (result, _) = run_with_events(request, &logs).await;
        assert_eq!(result.outcome, Outcome::Failed);
        let error = result.error.unwrap_or_default();
        assert!(error.contains("already running a job"), "{error}");

        drop(other);
        assert!(matches!(lock_runs(&logs), Ok(Some(_))), "released with its process");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Deletions show in the copy's progress: a mirror run that only deletes
    /// used to sit at 0 with nothing moving.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_copy_counts_what_it_deletes() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let (src, dst) = (base.join("src"), base.join("dst"));
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(dst.join("gone")).unwrap();
        for n in 0..5 {
            std::fs::write(dst.join(format!(r"gone\{n}.txt")), "12345").unwrap();
        }
        let profile = Profile {
            id: "p1".into(),
            name: "Deletes".into(),
            source: src.display().to_string(),
            destination: dst.display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        // As confirmed from the preview: the folder and its 5 files.
        let preview = ScanTotals {
            files_to_delete: 6,
            bytes_to_delete: 25,
            ..Default::default()
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: Some(preview),
            preview_stamp: fresh_stamp(),
            planned: None,
        };
        let (result, events) = run_with_events(request, &base.join("logs")).await;
        assert_eq!(result.outcome, Outcome::Success, "{:?}", result.error);
        assert!(!dst.join("gone").exists());
        let last = events.iter().rev().find_map(|e| match e {
            JobEvent::Progress(p) => Some(p.clone()),
            _ => None,
        });
        let last = last.expect("a progress sample");
        assert_eq!((last.items_deleted, last.bytes_deleted), (6, 25));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validate_paths_does_not_touch_network_sources() {
        // Not checked for existence (the share may be asleep or need the
        // job's login), but still checked for nesting.
        assert!(validate_paths(r"\\nas\share\photos", r"D:\mirror").is_ok());
        assert!(matches!(
            validate_paths(r"\\nas\share", r"\\NAS\share\sub"),
            Err(PathError::DestinationInsideSource)
        ));
        assert!(matches!(
            validate_paths(r"\\nas\share\photos", r"\\nas\share"),
            Err(PathError::SourceInsideDestination)
        ));
    }

    #[tokio::test]
    async fn rejected_run_leaves_a_history_entry() {
        let log_dir = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let missing = log_dir.join("no-such-source").display().to_string();
        let profile = Profile {
            id: "p1".into(),
            name: "Unplugged drive".into(),
            source: missing,
            destination: r"D:\mirror".into(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let result = run_job(&JobContext::new("j1".into()), request, &log_dir, |_| {}).await;
        assert_eq!(result.outcome, Outcome::Failed);
        assert!(!result.has_log);

        let entries = crate::history::list(&log_dir);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].profile_name, "Unplugged drive");
        assert_eq!(entries[0].outcome, Some(Outcome::Failed));
        assert!(entries[0].error.as_deref().unwrap_or("").contains("does not exist"));
        assert!(!entries[0].has_log);

        let _ = std::fs::remove_dir_all(&log_dir);
    }

    #[test]
    fn lexical_normalize_resolves_dot_dot() {
        assert_eq!(lexical_normalize(r"C:\a\b\..\c"), r"C:\a\c");
        assert_eq!(lexical_normalize(r"C:\a\.\b"), r"C:\a\b");
        // An extra `..` does not escape the root.
        assert_eq!(lexical_normalize(r"C:\..\..\a"), r"C:\a");
        assert_eq!(lexical_normalize(r"\\nas\backup\x\..\y"), r"\\nas\backup\y");
    }

    #[test]
    fn validate_paths_resolves_traversal() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let src = base.join("source");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        let src_s = src.display().to_string();

        // `source\sub\..` is the source itself, even though the text differs.
        assert!(matches!(
            validate_paths(&src_s, &format!(r"{src_s}\sub\..")),
            Err(PathError::SameSourceAndDestination)
        ));
        // `source\..\source\data` is still inside the source.
        assert!(matches!(
            validate_paths(&src_s, &format!(r"{src_s}\..\source\data")),
            Err(PathError::DestinationInsideSource)
        ));
        // Actually leaving the source is fine, even if the destination does not exist yet.
        assert!(validate_paths(&src_s, &format!(r"{src_s}\..\dest")).is_ok());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn robocopy_exit_codes() {
        assert_eq!(classify_exit_code(0), Outcome::Success);
        assert_eq!(classify_exit_code(1), Outcome::Success);
        assert_eq!(classify_exit_code(3), Outcome::Success);
        assert_eq!(classify_exit_code(4), Outcome::SuccessWithMismatches);
        // 8: robocopy went to the end; only what it names is missing.
        assert_eq!(classify_exit_code(8), Outcome::CompletedWithErrors);
        assert_eq!(classify_exit_code(9), Outcome::CompletedWithErrors);
        assert_eq!(classify_exit_code(12), Outcome::CompletedWithErrors);
        // 16: it stopped.
        assert_eq!(classify_exit_code(16), Outcome::Failed);
        assert_eq!(classify_exit_code(25), Outcome::Failed);
    }

    /// A stamp as a preview made just now of the temp folder's drive.
    fn fresh_stamp() -> Option<PreviewStamp> {
        Some(PreviewStamp {
            scanned_at_ms: now_ms(),
            volume_serial: local_volume_serial(&std::env::temp_dir().display().to_string()),
        })
    }

    #[test]
    fn a_preview_stands_in_for_a_scan_only_while_it_still_describes_the_destination() {
        let now = 1_000_000_000_000;
        let stamp = |minutes_ago: u64, serial: Option<u32>| PreviewStamp {
            scanned_at_ms: now - minutes_ago * 60_000,
            volume_serial: serial,
        };
        assert_eq!(preview_problem(Some(&stamp(2, Some(7))), now, Some(7)), None);
        // A network destination has no serial to compare.
        assert_eq!(preview_problem(Some(&stamp(14, None)), now, None), None);

        let old = preview_problem(Some(&stamp(16, Some(7))), now, Some(7)).unwrap();
        assert!(old.contains("16 minutes old"), "{old}");
        let swapped = preview_problem(Some(&stamp(1, Some(7))), now, Some(8)).unwrap();
        assert!(swapped.contains("another disk"), "{swapped}");
        let gone = preview_problem(Some(&stamp(1, Some(7))), now, None).unwrap();
        assert!(gone.contains("no longer there"), "{gone}");
        assert!(preview_problem(None, now, Some(7)).is_some());
    }

    #[cfg(windows)]
    #[test]
    fn the_volume_serial_is_read_for_a_local_drive_only() {
        let temp = std::env::temp_dir().display().to_string();
        assert!(local_volume_serial(&temp).is_some(), "{temp}");
        assert_eq!(local_volume_serial(r"\\nas\share\copy"), None);
        assert_eq!(local_volume_serial("relative"), None);
    }

    fn mirror_profile(src: &Path, dst: &Path, advanced: types::AdvancedOptions) -> Profile {
        Profile {
            id: "p1".into(),
            name: "Mirror".into(),
            source: src.display().to_string(),
            destination: dst.display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced,
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        }
    }

    /// A preview confirmed too late deletes nothing: the destination may no
    /// longer be what it showed.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_stale_preview_is_refused_and_nothing_is_deleted() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let (src, dst) = (base.join("src"), base.join("dst"));
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(dst.join("only-here.txt"), "keep").unwrap();
        let request = JobRequest {
            profile: mirror_profile(&src, &dst, Default::default()),
            password: None,
            restic_password: None,
            dry_run: false,
            preview: Some(ScanTotals {
                files_to_delete: 1,
                bytes_to_delete: 4,
                ..Default::default()
            }),
            preview_stamp: fresh_stamp().map(|s| PreviewStamp {
                scanned_at_ms: s.scanned_at_ms - PREVIEW_MAX_AGE_MS - 60_000,
                ..s
            }),
            planned: None,
        };
        let (result, _) = run_with_events(request, &base.join("logs")).await;
        assert_eq!(result.outcome, Outcome::Failed);
        let error = result.error.unwrap_or_default();
        assert!(error.contains("nothing was copied or deleted"), "{error}");
        assert!(dst.join("only-here.txt").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A folder link in the source is skipped, and the copy the destination
    /// already has of it (from when links were followed) is kept.
    #[cfg(windows)]
    #[tokio::test]
    async fn folder_links_are_skipped_and_their_old_copy_is_kept() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let (src, dst, elsewhere) = (base.join("src"), base.join("dst"), base.join("elsewhere"));
        std::fs::create_dir_all(src.join("real")).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::create_dir_all(dst.join("link")).unwrap();
        std::fs::write(src.join("real").join("a.txt"), "a").unwrap();
        std::fs::write(elsewhere.join("b.txt"), "b").unwrap();
        std::fs::write(dst.join("link").join("old.txt"), "old").unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(src.join("link"))
            .arg(&elsewhere)
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");

        let request = JobRequest {
            profile: mirror_profile(&src, &dst, Default::default()),
            password: None,
            restic_password: None,
            dry_run: false,
            preview: None,
            preview_stamp: None,
            planned: None,
        };
        let (result, _) = run_with_events(request, &base.join("logs")).await;
        assert_eq!(result.outcome, Outcome::Success, "{:?}", result.error);
        assert!(dst.join("real").join("a.txt").exists());
        assert!(!dst.join("link").join("b.txt").exists(), "the link was followed");
        assert!(dst.join("link").join("old.txt").exists(), "the old copy was deleted");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Runs `run_job` and keeps the events it sends.
    async fn run_with_events(request: JobRequest, log_dir: &Path) -> (JobResult, Vec<JobEvent>) {
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let result = run_job(&JobContext::new("j1".into()), request, log_dir, move |e| {
            sink.lock().unwrap().push(e)
        })
        .await;
        let events = events.lock().unwrap().clone();
        (result, events)
    }

    /// Confirming a preview copies without scanning again, and the progress
    /// is measured against the preview's totals.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_confirmed_preview_copies_without_scanning_again() {
        let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        let src = base.join("source");
        std::fs::create_dir_all(src.join("empty")).unwrap();
        std::fs::write(src.join("a.txt"), "1234").unwrap();
        let profile = Profile {
            id: "p1".into(),
            name: "Preview".into(),
            source: src.display().to_string(),
            destination: base.join("dest").display().to_string(),
            mode: types::CopyMode::Mirror,
            credentials: None,
            wake_on_lan: None,
            advanced: Default::default(),
            engine: Engine::Robocopy,
            restic: Default::default(),
            destination_volume: None,
            eject_after: false,
        };
        let preview = types::ScanTotals {
            files_to_copy: 1,
            bytes_to_copy: 4,
            files_to_delete: 0,
            dirs_to_create: 2,
            bytes_to_delete: 0,
        };
        let request = JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: Some(preview),
            preview_stamp: fresh_stamp(),
            planned: None,
        };
        let (result, events) = run_with_events(request, &base.join("logs")).await;

        assert_eq!(result.outcome, Outcome::Success, "{:?}", result.error);
        assert!(base.join("dest").join("empty").is_dir());
        assert!(!events.iter().any(|e| matches!(
            e,
            JobEvent::Phase { phase: JobPhase::Scanning, .. }
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            JobEvent::ScanResult { totals, warning: None, .. }
                if totals.files_to_copy == 1 && totals.dirs_to_create == 2
        )));
        let last = events.iter().rev().find_map(|e| match e {
            JobEvent::Progress(p) => Some(p.clone()),
            _ => None,
        });
        let last = last.expect("a progress sample");
        assert_eq!((last.files_done, last.bytes_done, last.bytes_total), (1, 4, 4));

        let _ = std::fs::remove_dir_all(&base);
    }
}
