//! Whether the backup still holds what the source holds, byte for byte.
//!
//! Robocopy decides what to copy by size and date, so a file in the backup
//! that went bad (a failing disk, a NAS that corrupted it, someone who
//! edited it there) looks the same as a good one and is never copied again.
//! This reads both copies and compares them. A quick check takes a random
//! sample; a full one reads everything, which on a large NAS takes hours.
//!
//! Files changed in the source since the copy are not differences of the
//! backup: they will be copied next time. A file is taken as changed when its
//! date in the source is later than in the backup, or later than the job's
//! last good run when the backup has none.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;

use crate::engine::types::AdvancedOptions;

/// A quick check reads at most this many files...
const SAMPLE_FILES: usize = 1_000;
/// ...and stops adding large ones past this many bytes.
const SAMPLE_BYTES: u64 = 8 << 30;
/// Names of the files found wrong, kept for the report.
const LISTED: usize = 100;
/// Dates closer than this are the same: FAT and some NAS keep 2 s steps.
const SAME_TIME: Duration = Duration::from_secs(2);
const PROGRESS_EVERY: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Serialize, Default)]
pub struct VerifyProgress {
    pub files_done: u64,
    pub files_total: u64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    /// The file being read; empty while the source is listed.
    pub current: String,
    /// Files listed in the source so far, while it is being listed.
    pub listed: u64,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
pub struct VerifyReport {
    /// Only a sample was read.
    pub sampled: bool,
    /// Files in the source, all of them.
    pub files_in_source: u64,
    pub files_checked: u64,
    pub bytes_checked: u64,
    /// Same size and date as the source, different content: the backup's copy went bad.
    pub differ: Vec<String>,
    pub differ_count: u64,
    /// In the source since before the last copy, not in the backup.
    pub missing: Vec<String>,
    pub missing_count: u64,
    /// Could not be read on one side or the other.
    pub unreadable: Vec<String>,
    pub unreadable_count: u64,
    /// Changed in the source after the copy: copied next time, not checked.
    pub changed_since: u64,
}

impl VerifyReport {
    fn note(list: &mut Vec<String>, count: &mut u64, path: &str) {
        *count += 1;
        if list.len() < LISTED {
            list.push(path.to_string());
        }
    }
}

/// `*` and `?` against `name`, ignoring case, as robocopy's /XF and /XD do.
fn wildcard(pattern: &str, name: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let n: Vec<char> = name.to_lowercase().chars().collect();
    let (mut pi, mut ni) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ni;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ni = mark;
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

/// A folder the job leaves out: by name (`node_modules`, `*.tmp`) or by full path.
fn excluded_dir(adv: &AdvancedOptions, path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let full = path.to_string_lossy().to_lowercase();
    adv.exclude_dirs.iter().any(|x| {
        let x = x.trim().trim_end_matches('\\');
        if x.contains('\\') {
            full == x.to_lowercase()
        } else {
            wildcard(x, &name)
        }
    })
}

fn excluded_file(adv: &AdvancedOptions, name: &str) -> bool {
    adv.exclude_files.iter().any(|x| wildcard(x.trim(), name))
}

struct SourceFile {
    relative: String,
    bytes: u64,
    modified: Option<SystemTime>,
}

/// Lists the files of `root` the job copies, or None if cancelled.
fn list(
    root: &Path,
    adv: &AdvancedOptions,
    cancel: &AtomicBool,
    mut each: impl FnMut(u64),
) -> Option<Vec<SourceFile>> {
    let mut out = Vec::new();
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            // Links (and junctions) are not followed unless the job follows them.
            if kind.is_symlink() && !adv.follow_links {
                continue;
            }
            if path.is_dir() {
                if !excluded_dir(adv, &path) {
                    stack.push(path);
                }
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if excluded_file(adv, &name) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let Ok(relative) = path.strip_prefix(root) else { continue };
            out.push(SourceFile {
                relative: relative.to_string_lossy().into_owned(),
                bytes: meta.len(),
                modified: meta.modified().ok(),
            });
            each(out.len() as u64);
        }
    }
    Some(out)
}

/// A random sample of `files`, at most `SAMPLE_FILES` and about `SAMPLE_BYTES`.
fn sample(mut files: Vec<SourceFile>, seed: u64) -> Vec<SourceFile> {
    // Fisher-Yates with xorshift: no dependency, evenly random.
    let mut rng = seed | 1;
    for i in (1..files.len()).rev() {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        files.swap(i, (rng % (i as u64 + 1)) as usize);
    }
    let mut bytes = 0u64;
    let mut out = Vec::new();
    for f in files {
        if out.len() >= SAMPLE_FILES {
            break;
        }
        // Large files only while there is room: one 50 GB video is not a sample.
        if bytes + f.bytes > SAMPLE_BYTES && !out.is_empty() {
            continue;
        }
        bytes += f.bytes;
        out.push(f);
    }
    out
}

fn later(a: Option<SystemTime>, b: Option<SystemTime>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => a.duration_since(b).is_ok_and(|d| d > SAME_TIME),
        _ => false,
    }
}

/// Whether two files hold the same bytes, reading both in step. Err when
/// one cannot be read; `done` hears of each block read.
fn same_content(a: &Path, b: &Path, cancel: &AtomicBool, mut done: impl FnMut(u64)) -> std::io::Result<Option<bool>> {
    let mut fa = File::open(a)?;
    let mut fb = File::open(b)?;
    let mut ba = vec![0u8; 1 << 20];
    let mut bb = vec![0u8; 1 << 20];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let na = read_full(&mut fa, &mut ba)?;
        let nb = read_full(&mut fb, &mut bb)?;
        if na != nb || ba[..na] != bb[..nb] {
            return Ok(Some(false));
        }
        if na == 0 {
            return Ok(Some(true));
        }
        done(na as u64);
    }
}

fn read_full(f: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

/// Compares the source with the backup. `last_copy` is when the job last
/// copied successfully: files changed since then are not counted as missing.
/// None when cancelled.
pub fn verify(
    source: &Path,
    destination: &Path,
    adv: &AdvancedOptions,
    full: bool,
    last_copy: Option<SystemTime>,
    cancel: &AtomicBool,
    mut progress: impl FnMut(&VerifyProgress),
) -> Result<Option<VerifyReport>, String> {
    if !source.is_dir() {
        return Err(format!("the source folder {} cannot be read", source.display()));
    }
    if !destination.is_dir() {
        return Err(format!("the backup folder {} cannot be read", destination.display()));
    }
    let mut p = VerifyProgress::default();
    let mut last = Instant::now();
    let Some(files) = list(source, adv, cancel, |n| {
        if last.elapsed() >= PROGRESS_EVERY {
            last = Instant::now();
            p.listed = n;
            progress(&p);
        }
    }) else {
        return Ok(None);
    };
    let mut report = VerifyReport {
        sampled: !full,
        files_in_source: files.len() as u64,
        ..VerifyReport::default()
    };
    let seed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(1, |d| d.as_nanos() as u64);
    let chosen = if full { files } else { sample(files, seed) };
    p.files_total = chosen.len() as u64;
    p.bytes_total = chosen.iter().map(|f| f.bytes).sum();
    p.listed = report.files_in_source;

    for f in &chosen {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        p.current = f.relative.clone();
        let copy = destination.join(&f.relative);
        let changed_after_copy = later(f.modified, last_copy);
        match std::fs::metadata(&copy) {
            Err(_) if changed_after_copy => {
                report.changed_since += 1;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                VerifyReport::note(&mut report.missing, &mut report.missing_count, &f.relative);
            }
            Err(_) => VerifyReport::note(&mut report.unreadable, &mut report.unreadable_count, &f.relative),
            Ok(meta) => {
                if later(f.modified, meta.modified().ok()) {
                    // Changed in the source after it was copied.
                    report.changed_since += 1;
                } else if meta.len() != f.bytes {
                    VerifyReport::note(&mut report.differ, &mut report.differ_count, &f.relative);
                } else {
                    let base = p.bytes_done;
                    let read = same_content(&source.join(&f.relative), &copy, cancel, |n| {
                        p.bytes_done += n;
                        if last.elapsed() >= PROGRESS_EVERY {
                            last = Instant::now();
                            progress(&p);
                        }
                    });
                    p.bytes_done = base;
                    match read {
                        Ok(None) => return Ok(None),
                        Ok(Some(true)) => {
                            report.files_checked += 1;
                            report.bytes_checked += f.bytes;
                        }
                        Ok(Some(false)) => {
                            report.files_checked += 1;
                            report.bytes_checked += f.bytes;
                            VerifyReport::note(&mut report.differ, &mut report.differ_count, &f.relative);
                        }
                        Err(_) => VerifyReport::note(&mut report.unreadable, &mut report.unreadable_count, &f.relative),
                    }
                }
            }
        }
        p.files_done += 1;
        p.bytes_done += f.bytes;
        if last.elapsed() >= PROGRESS_EVERY {
            last = Instant::now();
            progress(&p);
        }
    }
    p.current.clear();
    progress(&p);
    Ok(Some(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> (PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("nasmirror-verify-{}", uuid::Uuid::new_v4()));
        let (src, dst) = (base.join("src"), base.join("dst"));
        for d in [&src, &dst] {
            std::fs::create_dir_all(d.join("photos")).unwrap();
            std::fs::create_dir_all(d.join("cache")).unwrap();
        }
        (base, src, dst)
    }

    /// Writes the same file on both sides, with the same date.
    fn both(src: &Path, dst: &Path, rel: &str, bytes: &[u8]) {
        std::fs::write(src.join(rel), bytes).unwrap();
        std::fs::write(dst.join(rel), bytes).unwrap();
        let t = std::fs::metadata(src.join(rel)).unwrap().modified().unwrap();
        File::options().write(true).open(dst.join(rel)).unwrap().set_modified(t).unwrap();
    }

    #[test]
    fn wildcards() {
        assert!(wildcard("*.tmp", "a.TMP"));
        assert!(wildcard("thumbs.db", "Thumbs.db"));
        assert!(wildcard("img_??.jpg", "IMG_12.jpg"));
        assert!(!wildcard("img_??.jpg", "IMG_123.jpg"));
        assert!(wildcard("*", "x"));
        assert!(!wildcard("*.jpg", "a.jpeg"));
    }

    #[test]
    fn finds_corruption_and_missing_files_and_skips_changes() {
        let (base, src, dst) = tree();
        both(&src, &dst, r"photos\good.jpg", b"good bytes");
        both(&src, &dst, r"photos\rotten.jpg", b"original!!");
        // Same size and date in the backup, other bytes: it went bad there.
        let t = std::fs::metadata(dst.join(r"photos\rotten.jpg")).unwrap().modified().unwrap();
        std::fs::write(dst.join(r"photos\rotten.jpg"), b"0riginal!!").unwrap();
        File::options().write(true).open(dst.join(r"photos\rotten.jpg")).unwrap().set_modified(t).unwrap();
        // Lost from the backup, older than the last copy.
        std::fs::write(src.join(r"photos\lost.jpg"), b"lost").unwrap();
        // Edited in the source after the copy: not the backup's fault.
        both(&src, &dst, r"photos\edited.jpg", b"v1");
        std::fs::write(src.join(r"photos\edited.jpg"), b"version 2").unwrap();
        File::options()
            .write(true)
            .open(src.join(r"photos\edited.jpg"))
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(60))
            .unwrap();
        // Left out by the job.
        std::fs::write(src.join(r"cache\x.bin"), b"x").unwrap();
        std::fs::write(src.join(r"photos\a.tmp"), b"x").unwrap();

        let adv = AdvancedOptions {
            exclude_dirs: vec!["cache".into()],
            exclude_files: vec!["*.tmp".into()],
            ..AdvancedOptions::default()
        };
        let last_copy = Some(SystemTime::now() + Duration::from_secs(30));
        let never = AtomicBool::new(false);
        let report = verify(&src, &dst, &adv, true, last_copy, &never, |_| {}).unwrap().unwrap();
        assert_eq!(report.files_in_source, 4);
        assert_eq!(report.differ, vec![r"photos\rotten.jpg".to_string()]);
        assert_eq!(report.missing, vec![r"photos\lost.jpg".to_string()]);
        assert_eq!(report.changed_since, 1);
        assert_eq!(report.files_checked, 2);
        assert!(!report.sampled);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_sample_is_bounded() {
        let files: Vec<SourceFile> = (0..5_000)
            .map(|i| SourceFile { relative: format!("f{i}"), bytes: 10, modified: None })
            .collect();
        let s = sample(files, 7);
        assert_eq!(s.len(), SAMPLE_FILES);
        // Random, not the first ones.
        assert!(s.iter().any(|f| f.relative.len() == 5));
        let big: Vec<SourceFile> = (0..10)
            .map(|i| SourceFile { relative: format!("v{i}"), bytes: 6 << 30, modified: None })
            .collect();
        // One huge file is still read; the second would pass the cap.
        assert_eq!(sample(big, 3).len(), 1);
    }

    #[test]
    fn stops_when_cancelled() {
        let (base, src, dst) = tree();
        both(&src, &dst, r"photos\a.jpg", b"a");
        let stop = AtomicBool::new(true);
        let r = verify(&src, &dst, &AdvancedOptions::default(), true, None, &stop, |_| {}).unwrap();
        assert_eq!(r, None);
        std::fs::remove_dir_all(&base).unwrap();
    }
}
