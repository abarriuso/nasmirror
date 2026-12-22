//! The robocopy copy itself: reading its output as it goes, counting what
//! it copies and deletes, and its exit code.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use super::breakdown::Breakdown;
use super::tail::Tail;
use super::types::{CopyMode, JobEvent, Outcome, Profile, ProgressSample, RobocopySummary};
use super::{console, robocopy};

/// Robocopy exit codes are a bitmask: 0 = nothing to do, 1 = files copied,
/// 2 = extra files detected, 4 = mismatches, 8 = some copies failed,
/// 16 = fatal error. 16 means robocopy stopped; with 8 it went to the end
/// and only the items it names are missing.
pub(super) fn classify_exit_code(code: i32) -> Outcome {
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

pub(super) const PROGRESS_SAMPLE_INTERVAL_MS: u128 = 200;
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

pub(super) async fn run_copy(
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

    let mut tail = Tail::new(80);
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
                tail.push(line);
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
    let summary = robocopy::parse_summary(&tail.into_lines(), exit_code).unwrap_or(RobocopySummary {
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

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn a_file_counts_once_and_only_if_it_was_copied() {
        let mut tally = CopyTally::default();
        tally.confirm();
        assert_eq!((tally.files, tally.bytes), (0, 0));
        tally.started(10, "a.txt");
        assert_eq!(tally.files, 0, "still being copied");
        // Fails, is listed again for the retry, and then works.
        tally.started(5, "b.txt");
        tally.failed();
        tally.started(5, "b.txt");
        // Fails for good.
        tally.started(100, "c.txt");
        tally.failed();
        tally.confirm();
        tally.confirm();
        assert_eq!((tally.files, tally.bytes), (2, 15));
    }
}
