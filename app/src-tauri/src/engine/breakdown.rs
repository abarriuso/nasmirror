//! What a job copies, broken down by kind of file, by folder and by size.
//!
//! The scan adds up what it is going to copy and the copy what it has
//! copied, with the same `Breakdown`, so the window can lay one over the
//! other ("Photos: 12,431 of 31,204 files, 18 of 28 GB") instead of a bare
//! total and a log. Robocopy prints one line per file: each costs one
//! extension lookup and a few additions here, and a snapshot of a few
//! hundred rows at most is taken a few times a second.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// What a file is, judged by its extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    Image,
    Video,
    Audio,
    Document,
    Code,
    Archive,
    DiskImage,
    Program,
    Other,
}

impl FileKind {
    pub const ALL: [FileKind; 9] = [
        FileKind::Image,
        FileKind::Video,
        FileKind::Audio,
        FileKind::Document,
        FileKind::Code,
        FileKind::Archive,
        FileKind::DiskImage,
        FileKind::Program,
        FileKind::Other,
    ];

    /// The kind of a file from its lower-case extension. `bytes` settles
    /// `.ts`, both a TypeScript source and an MPEG transport stream (what
    /// TV tuners and some cameras record): sources stay well under 1 MB,
    /// recordings well over.
    pub fn of(ext: &str, bytes: u64) -> FileKind {
        use FileKind::*;
        match ext {
            "ts" if bytes >= 1 << 20 => Video,
            "jpg" | "jpeg" | "jpe" | "jfif" | "png" | "gif" | "bmp" | "tif" | "tiff" | "webp"
            | "heic" | "heif" | "avif" | "jxl" | "svg" | "ico" | "psd" | "psb" | "xcf" | "ai"
            | "eps" | "cr2" | "cr3" | "crw" | "nef" | "nrw" | "arw" | "srf" | "sr2" | "dng"
            | "orf" | "rw2" | "raf" | "pef" | "srw" | "x3f" | "3fr" | "erf" | "kdc" | "mrw"
            | "raw" | "rwl" | "iiq" | "xmp" => Image,
            "mp4" | "m4v" | "mov" | "mkv" | "avi" | "wmv" | "webm" | "mts" | "m2ts" | "mpg"
            | "mpeg" | "m2v" | "vob" | "3gp" | "3g2" | "flv" | "f4v" | "ogv" | "mxf" | "dv"
            | "insv" | "lrv" | "braw" | "r3d" => Video,
            "mp3" | "flac" | "wav" | "m4a" | "aac" | "ogg" | "oga" | "opus" | "wma" | "aif"
            | "aiff" | "alac" | "ape" | "mid" | "midi" | "amr" | "m4b" => Audio,
            "pdf" | "doc" | "docx" | "docm" | "dot" | "dotx" | "odt" | "rtf" | "txt" | "md"
            | "tex" | "epub" | "mobi" | "azw3" | "xls" | "xlsx" | "xlsm" | "xlsb" | "ods"
            | "csv" | "tsv" | "ppt" | "pptx" | "pps" | "ppsx" | "odp" | "key" | "pages"
            | "numbers" | "one" | "msg" | "eml" | "vsd" | "vsdx" | "pub" | "xps" | "log"
            | "ics" | "vcf" => Document,
            "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "ipynb" | "c" | "h"
            | "cpp" | "cc" | "cxx" | "hpp" | "cs" | "java" | "kt" | "kts" | "go" | "rb" | "php"
            | "swift" | "m" | "mm" | "scala" | "lua" | "pl" | "sh" | "bash" | "zsh" | "ps1"
            | "psm1" | "bat" | "cmd" | "sql" | "r" | "dart" | "vue" | "svelte" | "html" | "htm"
            | "css" | "scss" | "sass" | "less" | "json" | "jsonc" | "yaml" | "yml" | "toml"
            | "xml" | "ini" | "cfg" | "conf" | "lock" | "gradle" | "cmake" | "mk" | "proto"
            | "graphql" | "gql" | "map" | "sln" | "csproj" => Code,
            "zip" | "7z" | "rar" | "tar" | "gz" | "tgz" | "bz2" | "tbz2" | "xz" | "txz" | "zst"
            | "lz" | "lz4" | "lzma" | "cab" | "arj" | "z" => Archive,
            "iso" | "img" | "vhd" | "vhdx" | "vmdk" | "vdi" | "qcow2" | "ova" | "ovf" | "dmg"
            | "wim" | "esd" => DiskImage,
            "exe" | "msi" | "msix" | "appx" | "appxbundle" | "dll" | "sys" | "drv" | "ocx"
            | "scr" | "jar" | "apk" | "aab" | "deb" | "rpm" | "pkg" => Program,
            _ => Other,
        }
    }

    fn index(self) -> usize {
        self as usize
    }
}

/// The extension of a file name, in lower case: what follows its last dot,
/// if that is up to 10 letters or digits. Not ".gitignore" (a name that
/// starts with its only dot) nor "Report v2.final draft".
pub fn extension(name: &str) -> Option<String> {
    let (stem, ext) = name.rsplit_once('.')?;
    let plausible = !stem.is_empty()
        && (1..=10).contains(&ext.len())
        && ext.chars().all(|c| c.is_ascii_alphanumeric());
    plausible.then(|| ext.to_ascii_lowercase())
}

/// Upper bounds of the size classes: under 64 KB, under 1 MB, under 16 MB,
/// under 256 MB, under 4 GB, and 4 GB or more. A factor of 16 between them
/// separates what limits a copy: below about 1 MB, the round trips each
/// file costs over SMB (open, attributes, close); above, the bandwidth.
pub const SIZE_BOUNDS: [u64; 5] = [64 << 10, 1 << 20, 16 << 20, 256 << 20, 4 << 30];

fn size_class(bytes: u64) -> usize {
    SIZE_BOUNDS
        .iter()
        .position(|&bound| bytes < bound)
        .unwrap_or(SIZE_BOUNDS.len())
}

/// How deep the folder tree goes below the source, and how many folders it
/// names at each level, largest first: the rest only count in their
/// parent's total.
const FOLDERS_PER_LEVEL: [usize; 3] = [16, 10, 6];
/// How many extensions a snapshot names, largest first.
const TOP_EXTENSIONS: usize = 16;

/// A number of files and their size.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tally {
    pub files: u64,
    pub bytes: u64,
}

impl Tally {
    fn add(&mut self, bytes: u64) {
        self.files += 1;
        self.bytes += bytes;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KindTally {
    pub kind: FileKind,
    #[serde(flatten)]
    pub tally: Tally,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtensionTally {
    /// Lower case, without the dot; empty for files with no extension.
    pub ext: String,
    pub kind: FileKind,
    #[serde(flatten)]
    pub tally: Tally,
}

/// A folder and, below it, the folders that hold the most. Its tally counts
/// everything under it, named below or not.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderNode {
    /// As robocopy printed it; empty for the source itself.
    pub name: String,
    #[serde(flatten)]
    pub tally: Tally,
    pub children: Vec<FolderNode>,
}

/// A breakdown as the window gets it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BreakdownSnapshot {
    /// The kinds with any files, largest first.
    pub kinds: Vec<KindTally>,
    /// The largest extensions.
    pub extensions: Vec<ExtensionTally>,
    /// By size class, one entry per class: `size_bounds[i]` is the upper
    /// bound of class `i`; the last class has none.
    pub sizes: Vec<Tally>,
    pub size_bounds: Vec<u64>,
    /// The source, with everything in it.
    pub folders: FolderNode,
}

impl BreakdownSnapshot {
    pub fn is_empty(&self) -> bool {
        self.folders.tally.files == 0
    }
}

#[derive(Debug, Clone, Default)]
struct FolderTally {
    /// As first seen; the key in the parent is the name in lower case.
    name: String,
    tally: Tally,
    children: HashMap<String, FolderTally>,
}

impl FolderTally {
    /// Counts a file in this folder and in each of `dirs` below it, as deep
    /// as the tree goes.
    fn add<'a>(&mut self, dirs: impl Iterator<Item = &'a str>, bytes: u64) {
        self.tally.add(bytes);
        let mut node = self;
        for dir in dirs.take(FOLDERS_PER_LEVEL.len()) {
            node = node
                .children
                .entry(dir.to_lowercase())
                .or_insert_with(|| FolderTally {
                    name: dir.to_string(),
                    ..FolderTally::default()
                });
            node.tally.add(bytes);
        }
    }

    fn snapshot(&self, depth: usize) -> FolderNode {
        let mut children: Vec<&FolderTally> = self.children.values().collect();
        children.sort_by(|a, b| b.tally.bytes.cmp(&a.tally.bytes).then(a.name.cmp(&b.name)));
        let shown = FOLDERS_PER_LEVEL.get(depth).copied().unwrap_or(0);
        FolderNode {
            name: self.name.clone(),
            tally: self.tally,
            children: children
                .into_iter()
                .take(shown)
                .map(|c| c.snapshot(depth + 1))
                .collect(),
        }
    }

    /// This folder's tallies laid out as `shape`, folder by folder.
    fn project(&self, shape: &FolderNode) -> FolderNode {
        FolderNode {
            name: shape.name.clone(),
            tally: self.tally,
            children: shape
                .children
                .iter()
                .map(|s| match self.children.get(&s.name.to_lowercase()) {
                    Some(child) => child.project(s),
                    None => FolderTally::default().project(s),
                })
                .collect(),
        }
    }
}

/// Adds up files by kind, extension, size and folder.
#[derive(Debug, Clone, Default)]
pub struct Breakdown {
    kinds: [Tally; FileKind::ALL.len()],
    extensions: HashMap<String, (FileKind, Tally)>,
    sizes: [Tally; SIZE_BOUNDS.len() + 1],
    folders: FolderTally,
}

impl Breakdown {
    /// Counts a file, given by its path below the source (`Trips\2015\a.jpg`).
    pub fn add(&mut self, relative_path: &str, bytes: u64) {
        let (dirs, name) = match relative_path.rsplit_once('\\') {
            Some((dirs, name)) => (Some(dirs), name),
            None => (None, relative_path),
        };
        let ext = extension(name).unwrap_or_default();
        let kind = FileKind::of(&ext, bytes);
        self.kinds[kind.index()].add(bytes);
        self.extensions
            .entry(ext)
            .or_insert((kind, Tally::default()))
            .1
            .add(bytes);
        self.sizes[size_class(bytes)].add(bytes);
        let dirs = dirs
            .into_iter()
            .flat_map(|d| d.split('\\'))
            .filter(|d| !d.is_empty());
        self.folders.add(dirs, bytes);
    }

    pub fn snapshot(&self) -> BreakdownSnapshot {
        let mut kinds: Vec<KindTally> = FileKind::ALL
            .iter()
            .map(|&kind| KindTally {
                kind,
                tally: self.kinds[kind.index()],
            })
            .filter(|k| k.tally.files > 0)
            .collect();
        kinds.sort_by_key(|k| std::cmp::Reverse(k.tally.bytes));
        let mut extensions: Vec<ExtensionTally> = self
            .extensions
            .iter()
            .map(|(ext, &(kind, tally))| ExtensionTally {
                ext: ext.clone(),
                kind,
                tally,
            })
            .collect();
        extensions.sort_by(|a, b| b.tally.bytes.cmp(&a.tally.bytes).then(a.ext.cmp(&b.ext)));
        extensions.truncate(TOP_EXTENSIONS);
        BreakdownSnapshot {
            kinds,
            extensions,
            sizes: self.sizes.to_vec(),
            size_bounds: SIZE_BOUNDS.to_vec(),
            folders: self.folders.snapshot(0),
        }
    }

    /// This breakdown laid out as `shape`, row by row: what the copy has
    /// done, in the rows of what the scan found to do. A snapshot of its own
    /// would rank the rows by what is done so far, and a folder the scan
    /// named could be missing from it while it is being copied.
    pub fn project(&self, shape: &BreakdownSnapshot) -> BreakdownSnapshot {
        let zero = (FileKind::Other, Tally::default());
        BreakdownSnapshot {
            kinds: shape
                .kinds
                .iter()
                .map(|k| KindTally {
                    kind: k.kind,
                    tally: self.kinds[k.kind.index()],
                })
                .collect(),
            extensions: shape
                .extensions
                .iter()
                .map(|e| ExtensionTally {
                    ext: e.ext.clone(),
                    kind: e.kind,
                    tally: self.extensions.get(&e.ext).unwrap_or(&zero).1,
                })
                .collect(),
            sizes: self.sizes.to_vec(),
            size_bounds: SIZE_BOUNDS.to_vec(),
            folders: self.folders.project(&shape.folders),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_are_read_from_the_last_dot() {
        assert_eq!(extension("IMG_0001.JPG").as_deref(), Some("jpg"));
        assert_eq!(extension("backup.tar.gz").as_deref(), Some("gz"));
        assert_eq!(extension(".gitignore"), None);
        assert_eq!(extension("README"), None);
        assert_eq!(extension("Report v2.final draft"), None);
        assert_eq!(extension("trailing."), None);
    }

    #[test]
    fn kinds_come_from_the_extension() {
        assert_eq!(FileKind::of("cr3", 30 << 20), FileKind::Image);
        assert_eq!(FileKind::of("mkv", 1 << 30), FileKind::Video);
        assert_eq!(FileKind::of("xlsx", 50 << 10), FileKind::Document);
        assert_eq!(FileKind::of("vhdx", 1 << 30), FileKind::DiskImage);
        assert_eq!(FileKind::of("", 10), FileKind::Other);
    }

    #[test]
    fn a_ts_file_is_code_or_video_by_its_size() {
        assert_eq!(FileKind::of("ts", 12 << 10), FileKind::Code);
        assert_eq!(FileKind::of("ts", 700 << 20), FileKind::Video);
    }

    #[test]
    fn size_classes_split_at_their_bounds() {
        assert_eq!(size_class(0), 0);
        assert_eq!(size_class((64 << 10) - 1), 0);
        assert_eq!(size_class(64 << 10), 1);
        assert_eq!(size_class(5 << 20), 2);
        assert_eq!(size_class(4 << 30), SIZE_BOUNDS.len());
    }

    fn sample() -> Breakdown {
        let mut b = Breakdown::default();
        b.add(r"Trips\2015\London\a.jpg", 4 << 20);
        b.add(r"Trips\2015\London\b.JPG", 6 << 20);
        b.add(r"Trips\2016\clip.mp4", 900 << 20);
        b.add(r"Work\notes.txt", 2 << 10);
        b.add("top.pdf", 1 << 20);
        b
    }

    #[test]
    fn a_snapshot_adds_up_by_kind_extension_size_and_folder() {
        let s = sample().snapshot();
        assert_eq!(
            s.folders.tally,
            Tally {
                files: 5,
                bytes: (910 << 20) + (2 << 10) + (1 << 20)
            }
        );
        assert_eq!(s.kinds[0].kind, FileKind::Video);
        assert_eq!(
            s.kinds[1],
            KindTally {
                kind: FileKind::Image,
                tally: Tally {
                    files: 2,
                    bytes: 10 << 20
                }
            }
        );
        // Upper and lower case are one extension.
        let jpg = s.extensions.iter().find(|e| e.ext == "jpg").unwrap();
        assert_eq!(jpg.tally.files, 2);
        assert_eq!(s.sizes.iter().map(|t| t.files).sum::<u64>(), 5);
        assert_eq!(s.size_bounds, SIZE_BOUNDS.to_vec());
        // Largest folder first; a file at the top counts only in the root.
        let names: Vec<&str> = s.folders.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Trips", "Work"]);
        let trips = &s.folders.children[0];
        assert_eq!(trips.tally.files, 3);
        assert_eq!(trips.children[0].name, "2016");
        assert_eq!(trips.children[1].children[0].name, "London");
    }

    #[test]
    fn the_tree_stops_at_its_depth_and_names_the_largest_folders() {
        let mut b = Breakdown::default();
        for n in 0..40u64 {
            b.add(&format!(r"d{n:02}\a\b\c\d\file.bin"), n + 1);
        }
        let s = b.snapshot();
        assert_eq!(s.folders.children.len(), FOLDERS_PER_LEVEL[0]);
        assert_eq!(s.folders.children[0].name, "d39");
        let level3 = &s.folders.children[0].children[0].children[0];
        assert_eq!(level3.name, "b");
        assert!(level3.children.is_empty());
        // The folders not named still count at the top.
        assert_eq!(s.folders.tally.files, 40);
    }

    #[test]
    fn a_projection_keeps_the_rows_of_its_shape() {
        let plan = sample().snapshot();
        let mut done = Breakdown::default();
        done.add(r"trips\2015\london\a.jpg", 4 << 20);
        let p = done.project(&plan);
        assert_eq!(p.kinds.len(), plan.kinds.len());
        assert_eq!(p.kinds[0].kind, FileKind::Video);
        assert_eq!(p.kinds[0].tally, Tally::default());
        // Matched folder by folder whatever the case, under the plan's names.
        let trips = &p.folders.children[0];
        assert_eq!(trips.name, "Trips");
        assert_eq!(
            trips.tally,
            Tally {
                files: 1,
                bytes: 4 << 20
            }
        );
        assert_eq!(trips.children[1].children[0].tally.files, 1);
        assert_eq!(p.folders.children[1].tally, Tally::default());
    }
}
