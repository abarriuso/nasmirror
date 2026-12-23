//! One job at a time, across every NASMirror process.

use std::path::Path;

/// A job is running in another NASMirror process.
pub(super) struct AnotherRun;

/// One job at a time across processes, not only within the window: a
/// scheduled `--job` starting while the window copies to the same
/// destination ran a second robocopy next to the first, competing for the
/// NAS and, in mirror mode, deleting what the other was copying. Held as a
/// file in `log_dir` opened with no sharing, which Windows releases when the
/// process ends, however it ends. Best effort: if the file cannot be created
/// at all, the job runs without it rather than not at all.
pub(super) fn lock_runs(log_dir: &Path) -> Result<Option<std::fs::File>, AnotherRun> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn one_holder_at_a_time() {
        let dir = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = lock_runs(&dir).ok().flatten().expect("the lock");
        assert!(matches!(lock_runs(&dir), Err(AnotherRun)));
        drop(first);
        assert!(matches!(lock_runs(&dir), Ok(Some(_))));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lock_that_cannot_be_created_does_not_stop_the_job() {
        let dir = std::env::temp_dir().join(format!("nasmirror-test-{}", uuid::Uuid::new_v4()));
        assert!(matches!(lock_runs(&dir), Ok(None)));
    }
}
