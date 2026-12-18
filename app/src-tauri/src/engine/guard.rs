//! Signs, in what a scan found to copy, that the source has been encrypted
//! by ransomware. Copied over the backup, encrypted files replace the good
//! ones (and in mirror mode, renamed ones get the originals deleted): the
//! one copy that could have saved the files becomes as useless as the rest.
//! The scan sees it coming, and the copy waits for a yes.
//!
//! What gives it away, most telling first:
//! - files with the extensions known ransomware gives them (`.locked`, `.wncry`...);
//! - ransom notes (`HOW_TO_DECRYPT.txt`, `_readme.txt`...) in several folders;
//! - files renamed in bulk: `photo.jpg` gone, `photo.jpg.x7k` new;
//! - an extension no known program uses on most of what is to be copied;
//! - far more of the backup's files changed than in this job's usual run.
//!
//! None of these is proof, and some legitimate work trips them (encrypting
//! a folder on purpose, a reorganisation): hence a question, not a block,
//! in the window. A ransomware that encrypts a few files a day passes under
//! them all; only versioned copies (restic) answer that.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::breakdown::{extension, FileKind};

/// Extensions known ransomware families give the files they encrypt. Only
/// distinctive ones: short generic ones (`.abc`, `.xyz`, `.enc`) are left
/// out, as real programs use them too.
const RANSOM_EXTENSIONS: &[&str] = &[
    "locked",
    "encrypted",
    "crypt",
    "crypted",
    "crypto",
    "cry",
    "wncry",
    "wnry",
    "wcry",
    "locky",
    "zepto",
    "odin",
    "cerber",
    "cerber3",
    "aesir",
    "thor",
    "zzzzz",
    "vvv",
    "ccc",
    "ecc",
    "ezz",
    "exx",
    "xtbl",
    "crysis",
    "dharma",
    "wallet",
    "arena",
    "phobos",
    "eking",
    "djvu",
    "ryk",
    "ryuk",
    "conti",
    "lockbit",
    "hive",
    "mallox",
    "akira",
    "babuk",
    "makop",
    "rapid",
    "kraken",
    "darkness",
    "nochance",
    "encrypt",
    "enciphered",
    "lockymap",
    "krab",
    "gdcb",
    "sage",
];

/// Words in the names of ransom notes, which tell the victim how to pay.
const NOTE_WORDS: &[&str] = &[
    "decrypt",
    "ransom",
    "restore-my-files",
    "restore_my_files",
    "recover_files",
    "recover-files",
    "how_to_recover",
    "how-to-recover",
    "your_files",
    "files_encrypted",
    "files-encrypted",
];

/// Thresholds: below these, a sign is noise.
const MIN_RANSOM_EXT_FILES: u64 = 10;
const MIN_NOTE_FOLDERS: usize = 3;
const MIN_RENAMED: u64 = 50;
const MIN_ODD_EXT_FILES: u64 = 200;
const MIN_CHANGED_FILES: u64 = 500;
/// How many times the usual run's files counts as a surge.
const SURGE_FACTOR: u64 = 10;
/// Files to copy sampled to tell changed files from new ones, and paths
/// kept to spot renames: bounded, so a scan of millions of files stays light.
const SAMPLE: usize = 400;
const KEPT: usize = 200_000;

/// What a scan found, gathered line by line, to be judged at its end.
#[derive(Default)]
pub struct Signals {
    files_to_copy: u64,
    ransom_ext: HashMap<String, u64>,
    /// Files to copy by extension that no known program uses.
    odd_ext: HashMap<String, u64>,
    note_folders: HashSet<String>,
    note_example: Option<String>,
    /// Files to copy with an odd extension, without it (`photos\a.jpg` of
    /// `photos\a.jpg.x7k`), lower case: renamed ones if the destination has them.
    renamed_candidates: Vec<String>,
    /// Files only in the destination, lower case, below it.
    extras: HashSet<String>,
    /// A reservoir sample of files to copy: path below the source, and size.
    sample: Vec<(String, u64)>,
    seen: u64,
    rng: u64,
}

/// The parent folder of a relative path, lower case.
fn parent(path: &str) -> String {
    path.rsplit_once('\\')
        .map_or(String::new(), |(dir, _)| dir.to_lowercase())
}

fn file_name(path: &str) -> &str {
    path.rsplit_once('\\').map_or(path, |(_, name)| name)
}

impl Signals {
    pub fn new() -> Self {
        Self {
            rng: 0x9E37_79B9_7F4A_7C15,
            ..Self::default()
        }
    }

    fn random(&mut self) -> u64 {
        // xorshift64: enough to sample evenly, no dependency.
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 7;
        self.rng ^= self.rng << 17;
        self.rng
    }

    /// A file the copy would write, as a path below the source.
    pub fn copy(&mut self, relative: &str, bytes: u64) {
        self.files_to_copy += 1;
        let name = file_name(relative);
        let lower = name.to_lowercase();
        if lower == "_readme.txt" || NOTE_WORDS.iter().any(|w| lower.contains(w)) {
            self.note_folders.insert(parent(relative));
            self.note_example.get_or_insert_with(|| name.to_string());
        }
        if let Some(ext) = extension(name) {
            if RANSOM_EXTENSIONS.contains(&ext.as_str()) {
                *self.ransom_ext.entry(ext.clone()).or_default() += 1;
            }
            if FileKind::of(&ext, bytes) == FileKind::Other {
                *self.odd_ext.entry(ext.clone()).or_default() += 1;
                if self.renamed_candidates.len() < KEPT {
                    let stem = &relative[..relative.len() - ext.len() - 1];
                    // Only a stem that still has an extension of its own: `a.jpg` of `a.jpg.x7k`.
                    if extension(file_name(stem)).is_some() {
                        self.renamed_candidates.push(stem.to_lowercase());
                    }
                }
            }
        }
        // Reservoir sampling: every file equally likely to be in the sample.
        self.seen += 1;
        if self.sample.len() < SAMPLE {
            self.sample.push((relative.to_string(), bytes));
        } else {
            let pick = (self.random() % self.seen) as usize;
            if pick < SAMPLE {
                self.sample[pick] = (relative.to_string(), bytes);
            }
        }
    }

    /// A file only in the destination, as a path below it.
    pub fn extra(&mut self, relative: &str) {
        if self.extras.len() < KEPT {
            self.extras.insert(relative.to_lowercase());
        }
    }

    /// The sampled files to copy (path below the source, size), to look up
    /// in the destination with `existing_of`.
    pub fn sample_paths(&self) -> Vec<(String, u64)> {
        self.sample.clone()
    }

    /// Which of the sampled files to copy are already in `destination`: those
    /// are changed files, the rest new.
    pub fn check_existing(&self, destination: &Path) -> Existing {
        Self::existing_of(&self.sample, destination)
    }

    /// As `check_existing`, for a sample taken out of the scan. Asked of the
    /// disk, so slow on a share (a few hundred lookups); run it off the async
    /// threads.
    pub fn existing_of(sample: &[(String, u64)], destination: &Path) -> Existing {
        let mut existing = Existing {
            sampled: sample.len() as u64,
            ..Existing::default()
        };
        for (relative, bytes) in sample {
            existing.sampled_bytes += bytes;
            if destination.join(relative).exists() {
                existing.found += 1;
                existing.found_bytes += bytes;
            }
        }
        existing
    }

    /// Why the copy looks like it would carry ransomware's work over the
    /// backup, or None. `usual` is how many files this job's recent runs
    /// copied (their median), when it has any.
    pub fn verdict(&self, existing: &Existing, usual: Option<u64>) -> Option<String> {
        let mut reasons = Vec::new();

        let ransom: u64 = self.ransom_ext.values().sum();
        if ransom >= MIN_RANSOM_EXT_FILES {
            let mut exts: Vec<_> = self.ransom_ext.iter().collect();
            exts.sort_by(|a, b| b.1.cmp(a.1));
            let names: Vec<String> = exts.iter().take(3).map(|(e, _)| format!(".{e}")).collect();
            reasons.push(format!(
                "{} {} an extension ransomware gives encrypted files ({})",
                count(ransom, "file"),
                if ransom == 1 { "has" } else { "have" },
                names.join(", ")
            ));
        }

        if self.note_folders.len() >= MIN_NOTE_FOLDERS {
            reasons.push(format!(
                "what look like ransom notes (\"{}\") are in {} folders",
                self.note_example.as_deref().unwrap_or("?"),
                self.note_folders.len()
            ));
        }

        let renamed = self
            .renamed_candidates
            .iter()
            .filter(|s| self.extras.contains(*s))
            .count() as u64;
        if renamed >= MIN_RENAMED && renamed * 5 >= self.files_to_copy {
            reasons.push(format!(
                "{} were renamed with an extra extension (the destination has them without it), \
                 as ransomware does",
                count(renamed, "file")
            ));
        }

        if let Some((ext, &n)) = self.odd_ext.iter().max_by_key(|(_, n)| **n) {
            let unusual = usual.map_or(true, |u| {
                n > SURGE_FACTOR * u.max(MIN_ODD_EXT_FILES / SURGE_FACTOR)
            });
            if n >= MIN_ODD_EXT_FILES
                && n * 2 >= self.files_to_copy
                && unusual
                && !RANSOM_EXTENSIONS.contains(&ext.as_str())
            {
                reasons.push(format!(
                    "{} of the {} files to copy end in .{ext}, an extension no common program uses",
                    count_plain(n),
                    count_plain(self.files_to_copy)
                ));
            }
        }

        let changed = existing.changed_estimate(self.files_to_copy);
        let surge = match usual {
            Some(u) => changed > SURGE_FACTOR * u.max(MIN_CHANGED_FILES / SURGE_FACTOR),
            // No history to compare with: only a very large change counts.
            None => changed >= 10 * MIN_CHANGED_FILES,
        };
        if changed >= MIN_CHANGED_FILES && surge {
            reasons.push(match usual {
                Some(u) => format!(
                    "about {} already in the backup changed, where this job usually copies {}",
                    count(changed, "file"),
                    count_plain(u)
                ),
                None => format!(
                    "about {} already in the backup changed",
                    count(changed, "file")
                ),
            });
        }

        (!reasons.is_empty()).then(|| reasons.join("; "))
    }
}

/// How many of the sampled files to copy are already in the destination.
#[derive(Debug, Default, Clone, Copy)]
pub struct Existing {
    pub sampled: u64,
    pub found: u64,
    pub sampled_bytes: u64,
    pub found_bytes: u64,
}

impl Existing {
    /// Files to copy that replace one in the destination, estimated.
    pub fn changed_estimate(&self, files_to_copy: u64) -> u64 {
        if self.sampled == 0 {
            return 0;
        }
        ((files_to_copy as f64) * (self.found as f64) / (self.sampled as f64)).round() as u64
    }

    /// The share of the bytes to copy that are new files, not replacements:
    /// what the copy adds to the destination. 1 when nothing was sampled.
    pub fn new_bytes_share(&self) -> f64 {
        if self.sampled_bytes == 0 {
            return 1.0;
        }
        1.0 - self.found_bytes as f64 / self.sampled_bytes as f64
    }
}

fn count_plain(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn count(n: u64, what: &str) -> String {
    format!("{} {what}{}", count_plain(n), if n == 1 { "" } else { "s" })
}

/// The middle of how many files the job's recent successful runs copied.
pub fn usual_files(recent: &[u64]) -> Option<u64> {
    if recent.is_empty() {
        return None;
    }
    let mut sorted = recent.to_vec();
    sorted.sort_unstable();
    Some(sorted[sorted.len() / 2])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none() -> Existing {
        Existing::default()
    }

    /// `n` ordinary files under `dir`.
    fn ordinary(s: &mut Signals, dir: &str, n: u64) {
        for i in 0..n {
            s.copy(&format!("{dir}\\IMG_{i:05}.jpg"), 3 << 20);
        }
    }

    #[test]
    fn an_ordinary_run_is_not_suspicious() {
        let mut s = Signals::new();
        ordinary(&mut s, "2026\\Trip", 300);
        s.copy("notes\\readme.txt", 100);
        assert_eq!(s.verdict(&none(), Some(250)), None);
        // Nor a first, large run with nothing to compare with.
        assert_eq!(s.verdict(&none(), None), None);
    }

    #[test]
    fn known_ransomware_extensions() {
        let mut s = Signals::new();
        ordinary(&mut s, "a", 20);
        for i in 0..12 {
            s.copy(&format!("docs\\report{i}.docx.locked"), 1000);
        }
        let why = s.verdict(&none(), Some(20)).expect("suspicious");
        assert!(
            why.contains("12 files have an extension ransomware gives"),
            "{why}"
        );
        assert!(why.contains(".locked"), "{why}");
        // A handful is not enough.
        let mut few = Signals::new();
        few.copy("x\\a.locked", 1);
        assert_eq!(few.verdict(&none(), None), None);
    }

    #[test]
    fn ransom_notes_in_several_folders() {
        let mut s = Signals::new();
        for dir in ["Photos", "Documents", "Music", "Work"] {
            s.copy(&format!("{dir}\\HOW_TO_DECRYPT_FILES.txt"), 2000);
        }
        let why = s.verdict(&none(), None).expect("suspicious");
        assert!(
            why.contains("ransom notes (\"HOW_TO_DECRYPT_FILES.txt\") are in 4 folders"),
            "{why}"
        );
        // One note in one folder: a single document someone saved.
        let mut one = Signals::new();
        one.copy("Downloads\\how_to_decrypt.txt", 1);
        assert_eq!(one.verdict(&none(), None), None);
        // The note STOP/Djvu leaves, by its exact name.
        let mut djvu = Signals::new();
        for dir in ["a", "b", "c"] {
            djvu.copy(&format!("{dir}\\_readme.txt"), 1);
        }
        assert!(djvu.verdict(&none(), None).is_some());
    }

    #[test]
    fn files_renamed_with_an_extra_extension() {
        let mut s = Signals::new();
        for i in 0..80 {
            s.copy(&format!("Photos\\IMG_{i}.jpg.x7kq2"), 3 << 20);
            s.extra(&format!("Photos\\IMG_{i}.JPG"));
        }
        let why = s.verdict(&none(), Some(5)).expect("suspicious");
        assert!(why.contains("80 files were renamed"), "{why}");
    }

    #[test]
    fn an_odd_extension_on_most_of_the_copy() {
        let mut s = Signals::new();
        ordinary(&mut s, "a", 50);
        for i in 0..400 {
            s.copy(&format!("b\\{i}.qwzx"), 10);
        }
        let why = s.verdict(&none(), Some(30)).expect("suspicious");
        assert!(
            why.contains("400 of the 450 files to copy end in .qwzx"),
            "{why}"
        );
        // A job that always copies many such files (a program's own data) is its usual.
        assert_eq!(s.verdict(&none(), Some(400)), None);
    }

    #[test]
    fn a_surge_of_changed_files() {
        let mut s = Signals::new();
        ordinary(&mut s, "Photos", 3_000);
        // Every sampled file is already in the backup: all 3,000 changed.
        let all = Existing {
            sampled: 400,
            found: 400,
            sampled_bytes: 1,
            found_bytes: 1,
        };
        let why = s.verdict(&all, Some(40)).expect("suspicious");
        assert!(
            why.contains("about 3,000 files already in the backup changed"),
            "{why}"
        );
        assert!(why.contains("usually copies 40"), "{why}");
        // The same run, for a job that usually changes as much, is routine.
        assert_eq!(s.verdict(&all, Some(2_500)), None);
        // New files, not changed ones: a big import, not an attack.
        let new = Existing {
            sampled: 400,
            found: 0,
            sampled_bytes: 1,
            found_bytes: 0,
        };
        assert_eq!(s.verdict(&new, Some(40)), None);
    }

    #[test]
    fn the_sample_is_bounded_and_estimates_changes() {
        let mut s = Signals::new();
        ordinary(&mut s, "x", 10_000);
        assert_eq!(s.sample.len(), SAMPLE);
        let half = Existing {
            sampled: 400,
            found: 200,
            sampled_bytes: 400,
            found_bytes: 100,
        };
        assert_eq!(half.changed_estimate(10_000), 5_000);
        assert!((half.new_bytes_share() - 0.75).abs() < 1e-9);
        assert_eq!(none().new_bytes_share(), 1.0);
    }

    #[test]
    fn existing_files_are_looked_up_in_the_destination() {
        let dir = std::env::temp_dir().join(format!("nasmirror-guard-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Photos")).unwrap();
        std::fs::write(dir.join("Photos").join("a.jpg"), b"x").unwrap();
        let mut s = Signals::new();
        s.copy("Photos\\a.jpg", 10);
        s.copy("Photos\\b.jpg", 30);
        let e = s.check_existing(&dir);
        assert_eq!(
            (e.sampled, e.found, e.sampled_bytes, e.found_bytes),
            (2, 1, 40, 10)
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn usual_is_the_median() {
        assert_eq!(usual_files(&[]), None);
        assert_eq!(usual_files(&[5, 1000, 7]), Some(7));
        assert_eq!(usual_files(&[3, 9]), Some(9));
    }
}
