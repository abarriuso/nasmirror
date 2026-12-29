//! The drives of this computer, by what they are rather than their letter.
//!
//! A USB drive gets whatever letter is free when it is plugged in: the
//! backup drive that was E: last week is F: today, and E: may now be a
//! friend's stick. A job remembers its drive's volume (serial number and
//! label), finds it under any letter, and never copies, let alone mirrors
//! with deletions, onto a different drive that happens to have its letter.
//!
//! Also here: how the disk itself is doing (the health Windows reads from
//! its SMART data), and ejecting it safely once the copy is done.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// A volume as a job remembers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VolumeId {
    pub serial: u32,
    /// What the drive is called in Explorer ("BACKUP"); may be empty.
    #[serde(default)]
    pub label: String,
}

/// How a disk is doing, as Windows reports it without administrator rights.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskHealth {
    /// "WD Elements 25A3".
    pub model: String,
    /// "USB", "SATA", "NVMe"...
    pub bus: String,
    /// "Healthy", "Warning" or "Unhealthy": the drive's own SMART verdict.
    pub health: String,
    /// What is wrong, when something is: "Predictive Failure", "Degraded"...
    pub operational: String,
    /// Windows sees it as removable media, or it hangs off USB.
    pub removable: bool,
}

impl DiskHealth {
    pub fn healthy(&self) -> bool {
        self.health.eq_ignore_ascii_case("healthy") || self.health.is_empty()
    }
}

/// `E` of `E:\Backup`, upper case; None for a share or a relative path.
pub fn letter_of(path: &str) -> Option<char> {
    let p = path.trim().as_bytes();
    (p.len() >= 2 && p[0].is_ascii_alphabetic() && p[1] == b':')
        .then(|| (p[0] as char).to_ascii_uppercase())
}

/// `path` on another drive letter: `F:\Backup` of `E:\Backup`.
pub fn with_letter(path: &str, letter: char) -> String {
    let path = path.trim();
    format!("{letter}:{}", path.get(2..).unwrap_or(""))
}

#[cfg(windows)]
fn root_wide(letter: char) -> Vec<u16> {
    format!("{letter}:\\").encode_utf16().chain(std::iter::once(0)).collect()
}

/// The volume at `letter`, if a local drive is there.
#[cfg(windows)]
pub fn volume_at(letter: char) -> Option<VolumeId> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumeInformationW};
    /// `GetDriveTypeW` for a network drive.
    const DRIVE_REMOTE: u32 = 4;
    let root = root_wide(letter);
    let mut serial = 0u32;
    let mut label = [0u16; 261];
    // SAFETY: `root` is NUL-terminated and outlives the calls; the buffers are locals.
    unsafe {
        if GetDriveTypeW(PCWSTR(root.as_ptr())) == DRIVE_REMOTE {
            return None;
        }
        GetVolumeInformationW(
            PCWSTR(root.as_ptr()),
            Some(&mut label),
            Some(&mut serial),
            None,
            None,
            None,
        )
        .ok()?;
    }
    let len = label.iter().position(|&c| c == 0).unwrap_or(label.len());
    Some(VolumeId {
        serial,
        label: String::from_utf16_lossy(&label[..len]),
    })
}

#[cfg(not(windows))]
pub fn volume_at(_letter: char) -> Option<VolumeId> {
    None
}

/// The letters with a drive now, A and B (floppies, which make Windows
/// wait) left out.
#[cfg(windows)]
fn letters() -> Vec<char> {
    // SAFETY: no arguments; returns a bit mask.
    let mask = unsafe { windows::Win32::Storage::FileSystem::GetLogicalDrives() };
    (2..26u8).filter(|i| mask & (1 << i) != 0).map(|i| (b'A' + i) as char).collect()
}

#[cfg(not(windows))]
fn letters() -> Vec<char> {
    Vec::new()
}

/// The letter the volume with `serial` has now, if it is plugged in.
pub fn find_volume(serial: u32) -> Option<char> {
    letters().into_iter().find(|&l| volume_at(l).is_some_and(|v| v.serial == serial))
}

/// Where a job's destination drive is now, against the volume it remembers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Whereabouts {
    /// At its letter, or no volume remembered: copy as configured.
    InPlace,
    /// Plugged in under another letter: the destination there.
    Moved { destination: String },
    /// Its letter holds another drive, and the job's is nowhere.
    Replaced { found: VolumeId },
    /// Not plugged in.
    Missing,
}

/// Where the destination `path` of a job that remembers `volume` is now.
pub fn locate(path: &str, volume: Option<&VolumeId>) -> Whereabouts {
    locate_with(path, volume, volume_at, find_volume)
}

fn locate_with(
    path: &str,
    volume: Option<&VolumeId>,
    at: impl Fn(char) -> Option<VolumeId>,
    find: impl Fn(u32) -> Option<char>,
) -> Whereabouts {
    let (Some(volume), Some(letter)) = (volume, letter_of(path)) else {
        return Whereabouts::InPlace;
    };
    let here = at(letter);
    if here.as_ref().is_some_and(|v| v.serial == volume.serial) {
        return Whereabouts::InPlace;
    }
    match find(volume.serial) {
        Some(other) => Whereabouts::Moved { destination: with_letter(path, other) },
        None => match here {
            Some(found) => Whereabouts::Replaced { found },
            None => Whereabouts::Missing,
        },
    }
}

/// "BACKUP" in quotes, or "the backup drive" when it has no label.
pub fn describe(volume: &VolumeId) -> String {
    if volume.label.trim().is_empty() {
        "the backup drive".into()
    } else {
        format!("\"{}\"", volume.label.trim())
    }
}

/// How long a disk's health is trusted before asking again: it takes
/// PowerShell a second or two, and it changes over months.
const HEALTH_TTL: Duration = Duration::from_secs(10 * 60);

/// Each volume's health, and when it was read.
type HealthCache = Mutex<HashMap<u32, (Instant, Option<DiskHealth>)>>;

fn health_cache() -> &'static HealthCache {
    static CACHE: std::sync::OnceLock<HealthCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// A hidden PowerShell, its output as text, or None if it failed.
#[cfg(windows)]
fn powershell(script: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let out = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The health of the disk holding `letter`, from the cache when fresh.
/// Blocks for a second or two the first time: call it off the async threads.
#[cfg(windows)]
pub fn health_of(letter: char) -> Option<DiskHealth> {
    let serial = volume_at(letter)?.serial;
    if let Some((at, health)) = health_cache().lock().ok()?.get(&serial) {
        if at.elapsed() < HEALTH_TTL {
            return health.clone();
        }
    }
    // The physical disk behind the partition with this letter. Get-PhysicalDisk
    // gives the drive's own verdict; Get-Disk whether Windows sees it as removable.
    let script = format!(
        "$n = (Get-Partition -DriveLetter {letter} -ErrorAction Stop).DiskNumber; \
         $p = Get-PhysicalDisk | Where-Object DeviceId -eq \"$n\"; \
         $d = Get-Disk -Number $n; \
         @{{ model = [string]$p.FriendlyName; bus = [string]$p.BusType; \
         health = [string]$p.HealthStatus; \
         operational = ($p.OperationalStatus | ForEach-Object {{ [string]$_ }}) -join ', '; \
         removable = [bool]$d.IsRemovable }} | ConvertTo-Json -Compress"
    );
    let health = powershell(&script).and_then(|json| serde_json::from_str::<DiskHealth>(&json).ok()).map(|mut h| {
        h.removable |= h.bus.eq_ignore_ascii_case("usb");
        h
    });
    if let Ok(mut cache) = health_cache().lock() {
        cache.insert(serial, (Instant::now(), health.clone()));
    }
    health
}

#[cfg(not(windows))]
pub fn health_of(_letter: char) -> Option<DiskHealth> {
    None
}

/// Ejects the drive at `letter` as Explorer's "Eject" does: Windows flushes
/// it and tells the drive it may be unplugged. Fails while a program still
/// has a file open on it. Blocks for up to ten seconds.
#[cfg(windows)]
pub fn eject(letter: char) -> Result<(), String> {
    let before = volume_at(letter).ok_or_else(|| format!("there is no drive at {letter}:"))?;
    // "Eject" is the verb's canonical name, the same in every language of Windows.
    let script = format!(
        "(New-Object -ComObject Shell.Application).Namespace(17).ParseName('{letter}:').InvokeVerb('Eject')"
    );
    powershell(&script).ok_or_else(|| "Windows could not be asked to eject the drive".to_string())?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if volume_at(letter).map(|v| v.serial) != Some(before.serial) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(format!(
        "{letter}: is still connected: a program may have a file open on it. Close it and eject the \
         drive from the taskbar before unplugging it"
    ))
}

#[cfg(not(windows))]
pub fn eject(_letter: char) -> Result<(), String> {
    Err("ejecting drives is only supported on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vol(serial: u32, label: &str) -> VolumeId {
        VolumeId { serial, label: label.into() }
    }

    #[test]
    fn letters_of_paths() {
        assert_eq!(letter_of(r"e:\Backup"), Some('E'));
        assert_eq!(letter_of(r" F:\"), Some('F'));
        assert_eq!(letter_of(r"\\nas\backup"), None);
        assert_eq!(with_letter(r"E:\Backup\Docs", 'G'), r"G:\Backup\Docs");
        assert_eq!(with_letter("E:", 'G'), "G:");
    }

    #[test]
    fn the_drive_is_found_by_its_volume_not_its_letter() {
        let backup = vol(0xB0B, "BACKUP");
        let stick = vol(0x51C, "FRIEND");
        // At its letter.
        let at = |l: char| (l == 'E').then(|| backup.clone());
        assert_eq!(locate_with(r"E:\b", Some(&backup), at, |_| Some('E')), Whereabouts::InPlace);
        // Plugged in as F:, with a stick at E:.
        let at = |l: char| (l == 'E').then(|| stick.clone());
        assert_eq!(
            locate_with(r"E:\b\docs", Some(&backup), at, |_| Some('F')),
            Whereabouts::Moved { destination: r"F:\b\docs".into() }
        );
        // Not plugged in, a stick at E:: never copy onto it.
        let at = |l: char| (l == 'E').then(|| stick.clone());
        assert_eq!(
            locate_with(r"E:\b", Some(&backup), at, |_| None),
            Whereabouts::Replaced { found: stick.clone() }
        );
        // Nothing at all.
        assert_eq!(locate_with(r"E:\b", Some(&backup), |_| None, |_| None), Whereabouts::Missing);
        // No volume remembered, or a share: as configured.
        assert_eq!(locate_with(r"E:\b", None, |_| None, |_| None), Whereabouts::InPlace);
        assert_eq!(
            locate_with(r"\\nas\b", Some(&backup), |_| None, |_| None),
            Whereabouts::InPlace
        );
    }

    #[test]
    fn names_of_drives() {
        assert_eq!(describe(&vol(1, "BACKUP")), "\"BACKUP\"");
        assert_eq!(describe(&vol(1, " ")), "the backup drive");
    }

    #[test]
    fn health_verdicts() {
        let mut h = DiskHealth {
            model: "X".into(),
            bus: "USB".into(),
            health: "Healthy".into(),
            operational: "OK".into(),
            removable: true,
        };
        assert!(h.healthy());
        h.health = "Warning".into();
        assert!(!h.healthy());
    }

    #[cfg(windows)]
    #[test]
    fn the_system_drive_has_a_volume_and_is_found_by_it() {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        let letter = letter_of(&system).unwrap();
        let volume = volume_at(letter).expect("the system drive has a volume");
        assert_eq!(find_volume(volume.serial), Some(letter));
        assert_eq!(locate(&format!(r"{letter}:\x"), Some(&volume)), Whereabouts::InPlace);
    }
}
