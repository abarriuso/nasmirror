//! A job that backs up with restic instead of copying with robocopy.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tokio::io::{AsyncBufReadExt, BufReader};

use super::copy::PROGRESS_SAMPLE_INTERVAL_MS;
use super::job::Ending;
use super::restic;
use super::tail::Tail;
use super::types::{EngineSummary, JobEvent, JobPhase, Outcome, Profile, ProgressSample, ResticSummary};

/// Restic counterpart of `run_copy`: same line-reading loop with cancellation
/// polling, but progress comes from restic's structured `--json` output.
pub(super) async fn run_restic_job(
    job_id: &str,
    profile: &Profile,
    restic_password: Option<String>,
    dry_run: bool,
    log_path: &Path,
    cancel: Arc<AtomicBool>,
    emit: &(impl Fn(JobEvent) + Send + Sync + 'static),
) -> Ending {
    let start = Instant::now();
    macro_rules! fail {
        ($outcome:expr, $error:expr) => {
            return Ending {
                outcome: $outcome,
                summary: None,
                error: Some($error),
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
            let mut tail = Tail::new(50);
            let mut err_lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = err_lines.next_line().await {
                tail.push(line);
            }
            tail.into_lines()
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
        return Ending {
            outcome: Outcome::Cancelled,
            summary: summary_out,
            error: None,
        };
    }
    let last_stderr = stderr_tail.iter().rev().map(|l| l.trim()).find(|l| !l.is_empty());
    let exit = restic::classify_backup_exit(status.code());
    if exit == restic::BackupExit::Failed {
        return Ending {
            outcome: Outcome::Failed,
            summary: summary_out,
            error: Some(match last_stderr {
                Some(last) => format!("restic exited with code {:?}: {last}", status.code()),
                None => format!("restic exited with code {:?}", status.code()),
            }),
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

    Ending {
        outcome,
        summary: summary_out,
        error: warning,
    }
}
