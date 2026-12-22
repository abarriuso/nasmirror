//! What a scan found, judged before copying: deletions that need a yes,
//! signs of ransomware, room on the destination, and whether a confirmed
//! preview still describes the destination.

use std::path::PathBuf;

use super::paths::{folder_name, is_root};
use super::text::{human_bytes, plural};
use super::types::{CopyMode, DeletionGroup, Outcome, PreviewStamp, Profile, ScanTotals, SpaceCheck};
use super::{guard, robocopy};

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
pub(super) async fn judge_scan(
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

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn deletions_need_a_yes_from_the_limits_up() {
        let ask = |items, bytes| deletion_guard(r"C:\data", r"E:\copy", &deleting(items, bytes), &[]);
        assert_eq!(ask(CONFIRM_DELETIONS_FROM_ITEMS - 1, CONFIRM_DELETIONS_FROM_BYTES - 1), None);
        assert!(ask(CONFIRM_DELETIONS_FROM_ITEMS, 0).is_some());
        assert!(ask(1, CONFIRM_DELETIONS_FROM_BYTES).is_some());
        // The source's name in another case is the same folder; a file with it is not one.
        let named = |name, is_dir| {
            deletion_guard(r"C:\Data", r"E:\copy\", &deleting(1, 1), &[group(name, is_dir, 1, 1)])
        };
        assert!(named("dATA", true).unwrap().ends_with(r"E:\copy\dATA"));
        assert_eq!(named("Data", false), None);
    }

    #[test]
    fn a_preview_expires_after_its_maximum_age() {
        let stamp = PreviewStamp { scanned_at_ms: 1_000, volume_serial: None };
        assert_eq!(preview_problem(Some(&stamp), 1_000 + PREVIEW_MAX_AGE_MS, None), None);
        assert!(preview_problem(Some(&stamp), 1_001 + PREVIEW_MAX_AGE_MS, None).is_some());
        // A clock set back since then does not underflow.
        assert_eq!(preview_problem(Some(&stamp), 0, None), None);
    }
}
