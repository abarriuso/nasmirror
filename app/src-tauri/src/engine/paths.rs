//! Paths as the user types them: whether they are full, network or local,
//! nested in one another, a drive's or share's root.

use std::path::{Component, Path, PathBuf};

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

pub(super) fn normalize(p: &str) -> String {
    p.trim()
        .trim_end_matches(['\\', '/'])
        .to_lowercase()
        .replace('/', "\\")
}

/// Resolves `.` and `..` without touching the disk. `PathBuf::pop` at the root
/// returns false, so an extra `..` stays at the root instead of escaping it.
pub(super) fn lexical_normalize(path: &str) -> String {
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

pub(super) fn is_network_path(path: &str) -> bool {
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

/// The root of a drive (`D:\`) or of a network share (`\\nas\share`):
/// mirroring into one deletes everything else stored there.
pub(super) fn is_root(path: &str) -> bool {
    let normal = normalize(&lexical_normalize(path));
    if let Some(share) = share_root(path) {
        return normal == normalize(&share);
    }
    normal.len() == 2 && normal.ends_with(':')
}

/// The last folder of `path` (`D:\Photos\` → `Photos`); `None` for a drive
/// or share root, which has no name of its own.
pub(super) fn folder_name(path: &str) -> Option<String> {
    let path = path.trim().replace('/', "\\");
    Path::new(path.trim_end_matches('\\'))
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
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

    #[cfg(windows)]
    #[test]
    fn the_volume_serial_is_read_for_a_local_drive_only() {
        let temp = std::env::temp_dir().display().to_string();
        assert!(local_volume_serial(&temp).is_some(), "{temp}");
        assert_eq!(local_volume_serial(r"\\nas\share\copy"), None);
        assert_eq!(local_volume_serial("relative"), None);
    }

    #[test]
    fn a_root_is_a_drive_or_a_share_itself() {
        for root in [r"D:\", "D:/", r"d:\.", r"D:\copy\..", r"\\nas\share", r"\\nas\share\", "//NAS/share"] {
            assert!(is_root(root), "{root:?}");
        }
        for folder in [r"D:\copy", r"\\nas\share\copy", "//nas/share/copy"] {
            assert!(!is_root(folder), "{folder:?}");
        }
    }

    #[test]
    fn the_folder_name_is_the_last_one() {
        assert_eq!(folder_name(r"D:\Photos\").as_deref(), Some("Photos"));
        assert_eq!(folder_name(" D:/a/My Photos ").as_deref(), Some("My Photos"));
        assert_eq!(folder_name(r"\\nas\share\Photos").as_deref(), Some("Photos"));
        assert_eq!(folder_name(r"D:\"), None);
        assert_eq!(folder_name(r"\\nas\share"), None);
    }

    #[test]
    fn verbatim_prefixes_are_stripped() {
        assert_eq!(strip_verbatim(Path::new(r"\\?\C:\data")), r"C:\data");
        assert_eq!(strip_verbatim(Path::new(r"\\?\UNC\nas\share")), r"\\nas\share");
        assert_eq!(strip_verbatim(Path::new(r"C:\data")), r"C:\data");
    }
}
