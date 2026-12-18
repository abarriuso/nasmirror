//! Where a job copies from and to, seen from here and now: whether it can be
//! reached (the NAS answers, the USB drive is plugged in) and how much room
//! is left on it. Read for the home screen and before a copy; never blocks
//! for long, as a sleeping NAS or a stale mapped drive can make Windows wait
//! for half a minute.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::engine::{share_root, wol};

/// How long to wait for Windows to say whether a drive is there.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(3);
/// How long to wait for the free space of a drive or share that answered.
const SPACE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long to wait for a disk's health.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EndpointKind {
    /// A network share, `\\host\share\...`.
    Share,
    /// A drive of this computer, internal or plugged in: `D:\...`.
    Local,
}

#[derive(Debug, Clone, Serialize)]
pub struct EndpointStatus {
    /// The path asked about, as given.
    pub path: String,
    pub kind: EndpointKind,
    /// The server of a share; None for a local drive.
    pub host: Option<String>,
    /// The NAS answers on its SMB port, or the drive is plugged in.
    pub reachable: bool,
    /// How long the NAS took to answer, in milliseconds.
    pub latency_ms: Option<u32>,
    /// The room left, for this user, and the size of the drive or share.
    pub free_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    /// The volume at a local drive's letter now: which drive it is.
    pub volume: Option<crate::drives::VolumeId>,
    /// How the disk of a local drive is doing, and whether it is removable.
    pub disk: Option<crate::drives::DiskHealth>,
}

/// `D:\` of `D:\Backup\Photos`.
fn drive_root(path: &str) -> Option<String> {
    let p = path.trim().as_bytes();
    (p.len() >= 2 && p[0].is_ascii_alphabetic() && p[1] == b':').then(|| format!("{}:\\", p[0] as char))
}

/// The nearest folder of `path` that exists, itself included: a job's
/// destination is often not created until its first copy, and the room
/// left is the same anywhere on its drive.
fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    path.ancestors().find(|p| p.exists()).map(Path::to_path_buf)
}

/// Free and total bytes of the drive or share holding `path`.
#[cfg(windows)]
fn disk_space(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let dir = existing_ancestor(path)?;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut free = 0u64;
    let mut total = 0u64;
    // SAFETY: `wide` is NUL-terminated and outlives the call; the out
    // pointers are to locals.
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), Some(&mut total), None) }.ok()?;
    Some((free, total))
}

#[cfg(not(windows))]
fn disk_space(_path: &Path) -> Option<(u64, u64)> {
    None
}

/// Free and total bytes where `path` is (its drive or share), or None when
/// it cannot be read. Blocks: call it off the async threads.
pub fn space_of(path: &str) -> Option<(u64, u64)> {
    disk_space(Path::new(path.trim()))
}

/// `f` on a blocking thread, given up after `limit`.
async fn blocking<T: Send + 'static>(limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::time::timeout(limit, tokio::task::spawn_blocking(f)).await.ok()?.ok()
}

/// Whether `path` can be reached now, and the room left on it.
pub async fn status(path: &str) -> EndpointStatus {
    let mut status = EndpointStatus {
        path: path.to_string(),
        kind: EndpointKind::Local,
        host: None,
        reachable: false,
        latency_ms: None,
        free_bytes: None,
        total_bytes: None,
        volume: None,
        disk: None,
    };
    if let Some(share) = share_root(path) {
        status.kind = EndpointKind::Share;
        status.host = wol::guess_host_from_share(&share);
        let latency = match &status.host {
            Some(host) => wol::probe_host(host).await,
            None => None,
        };
        status.reachable = latency.is_some();
        status.latency_ms = latency.map(|d| d.as_millis().min(u32::MAX as u128) as u32);
    } else if let Some(root) = drive_root(path) {
        status.reachable = blocking(LOCAL_TIMEOUT, move || Path::new(&root).exists()).await.unwrap_or(false);
    }
    // Only once it answered: asking a share that sleeps waits for Windows to give up.
    if status.reachable {
        let at = PathBuf::from(path.trim());
        if let Some(Some((free, total))) = blocking(SPACE_TIMEOUT, move || disk_space(&at)).await {
            status.free_bytes = Some(free);
            status.total_bytes = Some(total);
        }
        if let Some(letter) = crate::drives::letter_of(path) {
            status.volume = blocking(LOCAL_TIMEOUT, move || crate::drives::volume_at(letter)).await.flatten();
            // PowerShell takes a second or two the first time; cached after.
            status.disk = blocking(HEALTH_TIMEOUT, move || crate::drives::health_of(letter)).await.flatten();
        }
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_roots() {
        assert_eq!(drive_root(r"D:\Backup\Photos").as_deref(), Some(r"D:\"));
        assert_eq!(drive_root(" e:/x").as_deref(), Some(r"e:\"));
        assert_eq!(drive_root(r"\\nas\share"), None);
        assert_eq!(drive_root("backup"), None);
    }

    #[test]
    fn nearest_existing_folder() {
        let dir = std::env::temp_dir().join(format!("nasmirror-endpoints-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let missing = dir.join("not").join("yet");
        assert_eq!(existing_ancestor(&missing), Some(dir.clone()));
        assert_eq!(existing_ancestor(&dir), Some(dir.clone()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_local_folder_is_reachable_with_its_space() {
        let dir = std::env::temp_dir();
        let s = status(&dir.join("nasmirror-not-created-yet").display().to_string()).await;
        assert_eq!(s.kind, EndpointKind::Local);
        assert!(s.reachable);
        assert!(s.host.is_none());
        #[cfg(windows)]
        {
            let (free, total) = (s.free_bytes.unwrap(), s.total_bytes.unwrap());
            assert!(total > 0 && free <= total);
        }
    }

    #[tokio::test]
    async fn a_share_whose_server_does_not_answer_is_not_reachable() {
        // .invalid never resolves (RFC 2606): no network needed, no wait.
        let s = status(r"\\nasmirror-test.invalid\backup\Photos").await;
        assert_eq!(s.kind, EndpointKind::Share);
        assert_eq!(s.host.as_deref(), Some("nasmirror-test.invalid"));
        assert!(!s.reachable);
        assert!(s.latency_ms.is_none() && s.free_bytes.is_none());
    }

    #[tokio::test]
    async fn a_drive_that_is_not_there_is_not_reachable() {
        // The first free letter from the end, if any.
        let Some(letter) = ('D'..='Z').rev().find(|c| !Path::new(&format!("{c}:\\")).exists()) else {
            return;
        };
        let s = status(&format!(r"{letter}:\Backup")).await;
        assert!(!s.reachable);
        assert!(s.free_bytes.is_none());
    }
}
