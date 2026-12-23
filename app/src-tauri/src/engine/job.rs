//! A job from start to end: each step of a run in order, and how it ends.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use super::checks::{deletion_guard, judge_scan, now_ms, preview_problem};
use super::copy::{classify_exit_code, run_copy};
use super::lock::{lock_runs, AnotherRun};
use super::paths::{is_network_path, local_volume_serial, share_root, validate_paths, PathError};
use super::restic_job::run_restic_job;
use super::text::{capitalize, human_bytes, join_notices};
use super::types::{
    Engine, EngineSummary, JobEvent, JobPhase, JobRequest, JobResult, Outcome, PreviewStamp,
    Profile, ScanTotals, SpaceCheck, WakeOnLan,
};
use super::{guard, netuse, robocopy, wol};
use crate::drives::{self, Whereabouts};
use crate::shadow::{self, Shadow};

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
pub fn wake_host(profile: &Profile, wol: &WakeOnLan) -> String {
    if wol.host.trim().is_empty() {
        wol_host_guess(profile)
    } else {
        wol.host.trim().to_string()
    }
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
    let letter = drives::letter_of(&profile.destination)?;
    let ejected = tokio::task::spawn_blocking(move || drives::eject(letter)).await;
    Some(match ejected {
        Ok(Ok(())) => format!("{letter}: was ejected: it is safe to unplug."),
        Ok(Err(why)) => format!("{letter}: could not be ejected: {why}."),
        Err(_) => format!("{letter}: could not be ejected."),
    })
}

/// How a run ended. `Job::finish` turns it into the `JobResult` that the
/// window and the history get.
#[derive(Debug)]
pub(super) struct Ending {
    pub outcome: Outcome,
    pub summary: Option<EngineSummary>,
    pub error: Option<String>,
}

impl Ending {
    pub(super) fn new(outcome: Outcome, summary: Option<EngineSummary>, error: Option<String>) -> Self {
        Self { outcome, summary, error }
    }

    /// Ended before copying anything, for the reason `error` gives.
    pub(super) fn because(outcome: Outcome, error: impl Into<String>) -> Self {
        Self::new(outcome, None, Some(error.into()))
    }
}

/// The share a job connected with its credentials: disconnected when this
/// goes, whichever step the job ends at.
struct ConnectedShare(String);

impl Drop for ConnectedShare {
    fn drop(&mut self) {
        netuse::disconnect(&self.0);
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
    let mut job = Job::new(ctx, req, log_dir, &emit);
    let _ = std::fs::create_dir_all(log_dir);
    let ending = match lock_runs(log_dir) {
        Ok(lock) => {
            job._running = lock;
            job.run().await
        }
        Err(AnotherRun) => Ending::because(
            Outcome::Failed,
            "another NASMirror (the window or a scheduled task) is already running a \
             job, so nothing was copied or deleted. Run this one when it has finished.",
        ),
    };
    job.finish(ending).await
}

/// A run in progress: what its steps share.
struct Job<'a, E> {
    ctx: &'a JobContext,
    req: JobRequest,
    emit: &'a E,
    /// The job as this run does it: paths trimmed, and the destination where
    /// its drive is today.
    profile: Profile,
    log_path: PathBuf,
    started: Instant,
    /// When the copy itself started, to measure its speed apart from the scan.
    copy_started: Option<Instant>,
    /// What to tell besides the outcome (see `JobResult::notice`).
    notice: Option<String>,
    /// The frozen picture of the source's volume the copy reads from. Deleted
    /// with the job, however it ends.
    shadow: Option<Shadow>,
    /// Held until the job ends, however it ends. Last, to go after the rest.
    _running: Option<std::fs::File>,
}

impl<'a, E: Fn(JobEvent) + Send + Sync + 'static> Job<'a, E> {
    fn new(ctx: &'a JobContext, req: JobRequest, log_dir: &Path, emit: &'a E) -> Self {
        // Paths come as typed in the form: stray spaces around them would make a
        // local folder "not exist" and hide a network share from `share_root`.
        let mut profile = req.profile.clone();
        profile.source = profile.source.trim().to_string();
        profile.destination = profile.destination.trim().to_string();
        Self {
            ctx,
            req,
            emit,
            profile,
            // Picked before validating, so a run rejected there still leaves a
            // history entry: in unattended mode that is the only place the
            // reason shows up.
            log_path: robocopy::default_log_path(log_dir),
            started: Instant::now(),
            copy_started: None,
            notice: None,
            shadow: None,
            _running: None,
        }
    }

    /// Every step in order. A step that ends the job early returns its
    /// `Ending` as the error.
    async fn run(&mut self) -> Ending {
        match self.steps().await {
            Ok(ending) | Err(ending) => ending,
        }
    }

    async fn steps(&mut self) -> Result<Ending, Ending> {
        self.check_paths()?;
        self.find_destination()?;
        self.wake().await?;
        // Disconnected when this function returns: before the result is
        // recorded and reported.
        let _share = self.connect().await?;
        self.check_network_source()?;
        self.warn_if_not_elevated();

        if self.profile.engine == Engine::Restic {
            return Ok(run_restic_job(
                &self.ctx.job_id,
                &self.profile,
                self.req.restic_password.clone(),
                self.req.dry_run,
                &self.log_path,
                self.ctx.cancel.clone(),
                self.emit,
            )
            .await);
        }

        // A copy confirmed from the preview reuses what the preview found: its
        // numbers only drive the progress bar, and robocopy itself decides what
        // to copy.
        let preview = self.req.preview.filter(|_| !self.req.dry_run);
        let scan = match preview {
            Some(totals) => self.reuse_preview(totals)?,
            None => self.scan().await?,
        };
        self.judge(&scan, preview.is_none()).await?;
        self.stop_if_nothing_to_copy(&scan)?;

        let copy_profile = self.freeze_source().await;
        Ok(self.copy(&copy_profile, &scan).await)
    }

    fn phase(&self, phase: JobPhase, detail: String) {
        (self.emit)(JobEvent::Phase {
            job_id: self.ctx.job_id.clone(),
            phase,
            detail: Some(detail),
        })
    }

    fn check_paths(&self) -> Result<(), Ending> {
        self.phase(
            JobPhase::Checking,
            format!("{} → {}", self.profile.source, self.profile.destination),
        );
        validate_paths(&self.profile.source, &self.profile.destination)
            .map_err(|e| Ending::because(Outcome::Failed, e.to_string()))
    }

    /// A USB drive is found by its volume, whatever letter it has today.
    fn find_destination(&mut self) -> Result<(), Ending> {
        let Some(volume) = &self.profile.destination_volume else {
            return Ok(());
        };
        let name = drives::describe(volume);
        match drives::locate(&self.profile.destination, Some(volume)) {
            Whereabouts::InPlace => Ok(()),
            Whereabouts::Moved { destination } => {
                self.notice = Some(format!(
                    "{name} is now {}: the copy went to {destination}.",
                    destination.get(..2).unwrap_or("")
                ));
                self.phase(JobPhase::Checking, format!("{name} found at {destination}"));
                self.profile.destination = destination;
                // Checked again where it is now: the drive may have taken the
                // letter the source is on, and hold the source inside it.
                validate_paths(&self.profile.source, &self.profile.destination)
                    .map_err(|e| Ending::because(Outcome::Failed, e.to_string()))
            }
            Whereabouts::Replaced { found } => {
                let letter = self.profile.destination.get(..2).unwrap_or("");
                Err(Ending::because(
                    Outcome::ConnectionError,
                    format!(
                        "{letter} is a different drive ({}), not {name}: nothing was copied or deleted. \
                         Plug in {name}, or, if this is the new backup drive, choose \"Use this drive\" \
                         on the job's card.",
                        drives::describe(&found)
                    ),
                ))
            }
            Whereabouts::Missing => Err(Ending::because(
                Outcome::ConnectionError,
                format!("{name} is not plugged in: nothing was copied. Plug it in and run the job again."),
            )),
        }
    }

    /// Wake-on-LAN, when the job uses it.
    async fn wake(&self) -> Result<(), Ending> {
        let Some(wol) = &self.profile.wake_on_lan else {
            return Ok(());
        };
        let host = wake_host(&self.profile, wol);
        self.phase(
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
        wol::wake_and_wait(&wol.mac, &host, wol.timeout_secs, self.ctx.cancel.clone())
            .await
            .map_err(|e| {
                let outcome = if matches!(e, wol::WolError::Cancelled) {
                    Outcome::Cancelled
                } else {
                    Outcome::ConnectionError
                };
                Ending::because(outcome, e.to_string())
            })
    }

    /// Connects the job's network share, when it has credentials for one.
    async fn connect(&self) -> Result<Option<ConnectedShare>, Ending> {
        let Some(creds) = &self.profile.credentials else {
            return Ok(None);
        };
        let Some(share) =
            share_root(&self.profile.destination).or_else(|| share_root(&self.profile.source))
        else {
            return Ok(None);
        };
        self.phase(JobPhase::Connecting, format!("{share} as {}", creds.user));
        let user = creds.user.clone();
        let password = self.req.password.clone().unwrap_or_default();
        let target = share.clone();
        let connect_task =
            tokio::task::spawn_blocking(move || netuse::connect(&target, &user, &password));
        // WNetAddConnection2W has no timeout of its own: if the NAS does not
        // respond (powered off, network down, stuck SMB negotiation) it can
        // block indefinitely, leaving the job busy with no result and the UI
        // unable to recover without restarting the app.
        let error = match tokio::time::timeout(std::time::Duration::from_secs(20), connect_task).await {
            Ok(Ok(Ok(()))) => return Ok(Some(ConnectedShare(share))),
            Ok(Ok(Err(e))) => e.to_string(),
            Ok(Err(e)) => format!("internal error while connecting: {e}"),
            Err(_) => format!(
                "no response from {share} after 20 s: check that the NAS is powered on and reachable on the network"
            ),
        };
        Err(Ending::because(Outcome::ConnectionError, error))
    }

    /// A network source can only be checked now that the NAS is awake and the
    /// share connected (see `validate_paths`).
    fn check_network_source(&self) -> Result<(), Ending> {
        let source = &self.profile.source;
        if is_network_path(source) && !Path::new(source).is_dir() {
            return Err(Ending::because(
                Outcome::Failed,
                PathError::SourceMissing(source.clone()).to_string(),
            ));
        }
        Ok(())
    }

    /// Whether the job asks for a shadow copy of a source that can have one.
    fn wants_shadow(&self) -> bool {
        self.profile.advanced.shadow_copy && !is_network_path(&self.profile.source)
    }

    /// Files open in other programs need a shadow copy, which needs an administrator.
    fn warn_if_not_elevated(&mut self) {
        if self.wants_shadow() && !self.req.dry_run && !shadow::is_elevated() {
            // Kept besides a drive found under another letter.
            self.notice = join_notices(
                self.notice.take(),
                Some(format!("{}.", capitalize(shadow::NOT_ELEVATED))),
            );
        }
    }

    /// The confirmed preview in place of a scan. Skipping the scan skips the
    /// check of what mirror mode deletes, so the preview must still describe
    /// the destination: not hours old, and of the same disk (another one can
    /// take the drive letter of the one analysed).
    fn reuse_preview(&self, totals: ScanTotals) -> Result<robocopy::ScanOutcome, Ending> {
        if let Some(problem) = preview_problem(
            self.req.preview_stamp.as_ref(),
            now_ms(),
            local_volume_serial(&self.profile.destination),
        ) {
            return Err(Ending::because(
                Outcome::Failed,
                format!(
                    "nothing was copied or deleted: {problem}. Start the job again to analyse \
                     the destination as it is now."
                ),
            ));
        }
        Ok(robocopy::ScanOutcome {
            totals,
            warning: None,
            deletions: Vec::new(),
            deletion_groups: 0,
            breakdown: self.req.planned.clone().unwrap_or_default(),
            signals: guard::Signals::new(),
        })
    }

    /// List-only pass (`/L`): what the copy would do.
    async fn scan(&self) -> Result<robocopy::ScanOutcome, Ending> {
        let profile = &self.profile;
        self.phase(
            JobPhase::Scanning,
            robocopy::scan_command_line(
                &profile.source,
                &profile.destination,
                profile.mode,
                &profile.advanced,
            ),
        );
        let scanned = robocopy::scan(
            &profile.source,
            &profile.destination,
            profile.mode,
            &profile.advanced,
            self.ctx.cancel.clone(),
            |so_far| {
                (self.emit)(JobEvent::ScanProgress {
                    job_id: self.ctx.job_id.clone(),
                    dirs_scanned: so_far.dirs_scanned,
                    current_dir: so_far.current_dir.to_string(),
                    totals: so_far.totals,
                    breakdown: so_far.breakdown.snapshot(),
                })
            },
        )
        .await;
        match scanned {
            Ok(Some(scan)) => Ok(scan),
            Ok(None) => Err(Ending::new(Outcome::Cancelled, None, None)),
            Err(e) => Err(Ending::because(
                Outcome::Failed,
                format!("could not scan the copy: {e}"),
            )),
        }
    }

    /// Reports what was found and, with nobody to ask (no preview to confirm,
    /// not a dry run), refuses what the window would ask about. Only a
    /// `fresh` scan is judged: a copy confirmed from the preview was judged
    /// there, and confirmed past any warning.
    async fn judge(&self, scan: &robocopy::ScanOutcome, fresh: bool) -> Result<(), Ending> {
        let (confirm_deletions, (suspicious, space)) = if fresh {
            (
                deletion_guard(
                    &self.profile.source,
                    &self.profile.destination,
                    &scan.totals,
                    &scan.deletions,
                ),
                judge_scan(&self.profile, scan).await,
            )
        } else {
            (None, (None, None))
        };
        (self.emit)(JobEvent::ScanResult {
            job_id: self.ctx.job_id.clone(),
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
                volume_serial: local_volume_serial(&self.profile.destination),
            },
        });
        if self.req.dry_run {
            return Ok(());
        }
        match refusal(confirm_deletions, suspicious, space) {
            Some(why) => Err(Ending::because(Outcome::Failed, why)),
            None => Ok(()),
        }
    }

    /// Ends a job with nothing to do, and a dry run.
    fn stop_if_nothing_to_copy(&self, scan: &robocopy::ScanOutcome) -> Result<(), Ending> {
        let outcome = if scan.totals.is_empty() {
            // Nothing to do in what could be read: a problem robocopy reported
            // (an unreadable folder, say) is still a failure, as it would be in
            // the copy.
            if scan.warning.is_some() {
                Outcome::Failed
            } else {
                Outcome::NoChanges
            }
        } else if self.req.dry_run {
            Outcome::Success
        } else {
            return Ok(());
        };
        // `--dry-run` has no window to show the scan's warning in.
        Err(Ending::new(outcome, None, scan.warning.clone()))
    }

    /// The profile to copy with: read from a shadow copy of the source's
    /// volume when the job asks for one, for files open in other programs.
    async fn freeze_source(&mut self) -> Profile {
        let mut copy_profile = self.profile.clone();
        if !self.wants_shadow() || !shadow::is_elevated() {
            return copy_profile;
        }
        let source = self.profile.source.clone();
        self.phase(
            JobPhase::Checking,
            format!("shadow copy of {} for files in use", source.get(..3).unwrap_or("")),
        );
        match tokio::task::spawn_blocking(move || Shadow::create(&source)).await {
            Ok(Ok(shadow)) => {
                copy_profile.source = shadow.path_of(&self.profile.source);
                let adv = &mut copy_profile.advanced;
                for list in [&mut adv.exclude_dirs, &mut adv.exclude_files] {
                    let there = shadow.exclusions_of(&self.profile.source, list);
                    list.extend(there);
                }
                self.shadow = Some(shadow);
            }
            Ok(Err(why)) => {
                self.notice = join_notices(
                    self.notice.take(),
                    Some(format!(
                        "No shadow copy could be taken ({why}): files open in other programs may \
                         not have been copied."
                    )),
                );
            }
            Err(_) => {}
        }
        copy_profile
    }

    async fn copy(&mut self, profile: &Profile, scan: &robocopy::ScanOutcome) -> Ending {
        self.copy_started = Some(Instant::now());
        self.phase(
            JobPhase::Copying,
            robocopy::copy_command_line(
                &profile.source,
                &profile.destination,
                profile.mode,
                &profile.advanced,
            ),
        );
        let copied = run_copy(
            &self.ctx.job_id,
            profile,
            scan,
            &self.log_path,
            self.ctx.cancel.clone(),
            self.emit,
        )
        .await;
        match copied {
            Ok((exit_code, summary, errors)) => copy_ending(
                exit_code,
                EngineSummary::Robocopy(summary),
                errors,
                self.ctx.cancel.load(Ordering::SeqCst),
            ),
            Err(e) => Ending::because(Outcome::Failed, e),
        }
    }

    /// Ejects the drive if asked to, records the run and reports its result.
    async fn finish(&mut self, ending: Ending) -> JobResult {
        let dry_run = self.req.dry_run;
        let ejected = eject_after(&self.profile, ending.outcome, dry_run).await;
        let result = JobResult {
            outcome: ending.outcome,
            summary: ending.summary,
            error: ending.error,
            has_log: self.log_path.is_file(),
            log_path: self.log_path.display().to_string(),
            elapsed_secs: self.started.elapsed().as_secs_f64(),
            notice: join_notices(self.notice.take(), ejected),
        };
        // Dry runs copy nothing, so they are not recorded in history.
        if !dry_run {
            let copy_secs = self.copy_started.map(|t| t.elapsed().as_secs_f64());
            crate::history::record(&self.log_path, &self.profile, &result, copy_secs);
        }
        (self.emit)(JobEvent::Finished {
            job_id: self.ctx.job_id.clone(),
            result: result.clone(),
        });
        result
    }
}

/// Why an unattended run is refused rather than made with nobody watching:
/// large or odd deletions, a copy that looks like ransomware's work, or one
/// that cannot fit.
fn refusal(
    confirm_deletions: Option<String>,
    suspicious: Option<String>,
    space: Option<SpaceCheck>,
) -> Option<String> {
    if let Some(reason) = confirm_deletions {
        return Some(format!(
            "nothing was copied or deleted: {reason}. Run the job from the window to see what \
             would be deleted and confirm it, or correct the destination."
        ));
    }
    if let Some(why) = suspicious {
        return Some(format!(
            "nothing was copied or deleted: {why}. If your files have been encrypted, do not \
             run this job: the backup still holds them as they were. If the change is yours, \
             run the job from the window and confirm it."
        ));
    }
    space.filter(SpaceCheck::surely_short).map(|s| {
        format!(
            "nothing was copied: the destination has {} free and the copy would add about {}. \
             Make room on it, or copy to a larger one.",
            human_bytes(s.free_bytes),
            human_bytes(s.adds_bytes)
        )
    })
}

/// How a copy that robocopy ran ended.
fn copy_ending(
    exit_code: i32,
    summary: EngineSummary,
    errors: Option<String>,
    cancelled: bool,
) -> Ending {
    if cancelled {
        return Ending::new(Outcome::Cancelled, Some(summary), None);
    }
    let outcome = classify_exit_code(exit_code);
    // Robocopy explains failures only in its output: without this the
    // window would just say "failed" and leave the reason in the log.
    let error = match outcome {
        Outcome::Failed => Some(errors.unwrap_or_else(|| {
            format!("robocopy exited with code {exit_code}; the log has the details")
        })),
        Outcome::CompletedWithErrors => Some(errors.unwrap_or_else(|| {
            "some files or folders could not be copied; the log names them".into()
        })),
        _ => None,
    };
    Ending::new(outcome, Some(summary), error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::types;
    use crate::engine::PREVIEW_MAX_AGE_MS;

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

    /// A stamp as a preview made just now of the temp folder's drive.
    fn fresh_stamp() -> Option<PreviewStamp> {
        Some(PreviewStamp {
            scanned_at_ms: now_ms(),
            volume_serial: local_volume_serial(&std::env::temp_dir().display().to_string()),
        })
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

    fn request(profile: Profile) -> JobRequest {
        JobRequest {
            profile,
            password: None,
            restic_password: None,
            dry_run: false,
            preview: None,
            preview_stamp: None,
            planned: None,
        }
    }

    /// A folder of its own with a source (one file) and a destination (another).
    struct Scratch {
        base: PathBuf,
        src: PathBuf,
        dst: PathBuf,
        logs: PathBuf,
    }

    impl Scratch {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
            let (src, dst, logs) = (base.join("src"), base.join("dst"), base.join("logs"));
            std::fs::create_dir_all(&src).unwrap();
            std::fs::create_dir_all(&dst).unwrap();
            std::fs::write(src.join("new.txt"), "new").unwrap();
            std::fs::write(dst.join("extra.txt"), "extra").unwrap();
            Self { base, src, dst, logs }
        }

        fn profile(&self) -> Profile {
            mirror_profile(&self.src, &self.dst, Default::default())
        }

        /// Nothing was copied to the destination, nor deleted from it.
        fn assert_untouched(&self) {
            assert!(!self.dst.join("new.txt").exists());
            assert!(self.dst.join("extra.txt").exists());
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn an_unattended_run_is_refused_for_the_most_serious_reason() {
        let s = |t: &str| Some(t.to_string());
        let space = |free_bytes, adds_bytes| {
            Some(SpaceCheck { free_bytes, total_bytes: 100, needs_bytes: adds_bytes, adds_bytes })
        };
        assert_eq!(refusal(None, None, None), None);
        assert_eq!(refusal(None, None, space(10, 10)), None);
        let short = refusal(None, None, space(1024, 2048)).unwrap();
        assert!(short.contains("1.00 KB free") && short.contains("about 2.00 KB"), "{short}");
        let encrypted = refusal(None, s("odd names"), space(1, 2)).unwrap();
        assert!(encrypted.contains("odd names. If your files have been encrypted"), "{encrypted}");
        let deletions = refusal(s("too many"), s("odd names"), space(1, 2)).unwrap();
        assert!(deletions.contains("too many. Run the job from the window"), "{deletions}");
    }

    #[test]
    fn a_copy_that_went_wrong_always_says_why() {
        let end = |code, errors: Option<&str>, cancelled| {
            let summary = types::RobocopySummary {
                exit_code: code,
                dirs_copied: 0,
                files_copied: 0,
                files_failed: 0,
                files_extra: 0,
                bytes_copied: 0,
                bytes_failed: 0,
            };
            let e = copy_ending(code, EngineSummary::Robocopy(summary), errors.map(String::from), cancelled);
            assert!(e.summary.is_some());
            (e.outcome, e.error)
        };
        assert_eq!(end(1, Some("retried"), false), (Outcome::Success, None));
        assert_eq!(end(8, Some("a.txt"), false), (Outcome::CompletedWithErrors, Some("a.txt".into())));
        assert!(end(8, None, false).1.unwrap().contains("the log names them"));
        assert!(end(16, None, false).1.unwrap().contains("code 16"));
        // Killed: its exit code says nothing.
        assert_eq!(end(16, Some("x"), true), (Outcome::Cancelled, None));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_dry_run_touches_nothing_and_is_not_in_the_history() {
        let t = Scratch::new();
        let req = JobRequest { dry_run: true, ..request(t.profile()) };
        let (result, events) = run_with_events(req, &t.logs).await;
        assert_eq!(result.outcome, Outcome::Success, "{:?}", result.error);
        t.assert_untouched();
        assert!(crate::history::list(&t.logs).is_empty());
        let found = events.iter().find_map(|e| match e {
            JobEvent::ScanResult { totals, .. } => Some((totals.files_to_copy, totals.files_to_delete)),
            _ => None,
        });
        assert_eq!(found, Some((1, 1)));
    }

    /// The steps in order, one result at the end, and nothing to do when run
    /// again (which also needs the first run's lock released).
    #[cfg(windows)]
    #[tokio::test]
    async fn a_run_goes_through_its_steps_and_a_second_one_has_nothing_to_do() {
        let t = Scratch::new();
        let (result, events) = run_with_events(request(t.profile()), &t.logs).await;
        assert_eq!(result.outcome, Outcome::Success, "{:?}", result.error);
        assert!(t.dst.join("new.txt").exists());
        assert!(!t.dst.join("extra.txt").exists());
        assert!(result.has_log);
        let phases: Vec<JobPhase> = events
            .iter()
            .filter_map(|e| match e {
                JobEvent::Phase { phase, .. } => Some(*phase),
                _ => None,
            })
            .collect();
        assert_eq!(phases, [JobPhase::Checking, JobPhase::Scanning, JobPhase::Copying]);
        let finished = events.iter().filter(|e| matches!(e, JobEvent::Finished { .. })).count();
        assert_eq!(finished, 1);
        assert!(matches!(events.last(), Some(JobEvent::Finished { .. })));

        let (again, _) = run_with_events(request(t.profile()), &t.logs).await;
        assert_eq!(again.outcome, Outcome::NoChanges, "{:?}", again.error);
        assert_eq!(crate::history::list(&t.logs).len(), 2);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn add_only_mode_deletes_nothing() {
        let t = Scratch::new();
        let profile = Profile { mode: types::CopyMode::Accumulate, ..t.profile() };
        let (result, _) = run_with_events(request(profile), &t.logs).await;
        assert_eq!(result.outcome, Outcome::Success, "{:?}", result.error);
        assert!(t.dst.join("new.txt").exists());
        assert!(t.dst.join("extra.txt").exists());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_cancelled_job_touches_nothing() {
        let t = Scratch::new();
        let ctx = JobContext::new("j1".into());
        ctx.cancel.store(true, Ordering::SeqCst);
        let result = run_job(&ctx, request(t.profile()), &t.logs, |_| {}).await;
        assert_eq!(result.outcome, Outcome::Cancelled);
        t.assert_untouched();
    }

    /// Another disk has the letter of the job's drive.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_different_drive_at_the_destination_is_refused() {
        let t = Scratch::new();
        let here = local_volume_serial(&t.dst.display().to_string()).unwrap();
        let volume = drives::VolumeId { serial: !here, label: "BACKUP".into() };
        let profile = Profile { destination_volume: Some(volume), ..t.profile() };
        let (result, _) = run_with_events(request(profile), &t.logs).await;
        assert_eq!(result.outcome, Outcome::ConnectionError);
        let error = result.error.unwrap_or_default();
        assert!(error.contains("is a different drive"), "{error}");
        t.assert_untouched();
    }

    /// The job's drive took another letter, where the destination turns out
    /// to be the source itself.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_moved_drive_is_checked_against_the_source_again() {
        let t = Scratch::new();
        let src = t.src.display().to_string();
        let serial = local_volume_serial(&src).unwrap();
        let free = ('D'..='Z').rev().find(|&l| drives::volume_at(l).is_none()).unwrap();
        let profile = Profile {
            destination: drives::with_letter(&src, free),
            destination_volume: Some(drives::VolumeId { serial, label: "BACKUP".into() }),
            ..t.profile()
        };
        let (result, events) = run_with_events(request(profile), &t.logs).await;
        assert_eq!(result.outcome, Outcome::Failed);
        assert_eq!(result.error, Some(PathError::SameSourceAndDestination.to_string()));
        assert!(!events.iter().any(|e| matches!(
            e,
            JobEvent::Phase { phase: JobPhase::Scanning | JobPhase::Copying, .. }
        )));
    }

    #[tokio::test]
    async fn restic_needs_a_password() {
        let t = Scratch::new();
        let profile = Profile { engine: Engine::Restic, ..t.profile() };
        let (result, _) = run_with_events(request(profile), &t.logs).await;
        assert_eq!(result.outcome, Outcome::Failed);
        let error = result.error.unwrap_or_default();
        assert!(error.contains("enter the repository password"), "{error}");
        assert_eq!(crate::history::list(&t.logs).len(), 1);
        t.assert_untouched();
    }

    /// The whole restic path against the real program, where it is installed
    /// (CI installs it, and sets NASMIRROR_TEST_RESTIC so it cannot be skipped).
    #[tokio::test]
    async fn restic_backs_up_into_a_new_repository() {
        if std::process::Command::new("restic").arg("version").output().is_err() {
            assert!(std::env::var_os("NASMIRROR_TEST_RESTIC").is_none(), "restic is not installed");
            eprintln!("skipped: restic is not installed");
            return;
        }
        let t = Scratch::new();
        let profile = Profile {
            engine: Engine::Restic,
            destination: t.base.join("repo").display().to_string(),
            ..t.profile()
        };
        let with = |password: &str| JobRequest {
            restic_password: Some(password.into()),
            ..request(profile.clone())
        };
        let (first, _) = run_with_events(with("test"), &t.logs).await;
        assert_eq!(first.outcome, Outcome::Success, "{:?}", first.error);
        assert!(first.has_log);
        match first.summary {
            Some(EngineSummary::Restic(s)) => assert_eq!(s.files_new, 1),
            other => panic!("expected a restic summary, got {other:?}"),
        }
        let (second, _) = run_with_events(with("test"), &t.logs).await;
        assert_eq!(second.outcome, Outcome::NoChanges, "{:?}", second.error);
        let (wrong, _) = run_with_events(with("other"), &t.logs).await;
        assert_eq!(wrong.outcome, Outcome::Failed, "{:?}", wrong.error);
    }
}
