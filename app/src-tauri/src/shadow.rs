//! Copying files other programs have open, from a shadow copy (VSS).
//!
//! Outlook's .pst, a database, a virtual machine's disk: robocopy cannot
//! read a file another program holds locked, and fails on it every run.
//! Windows can take a shadow copy of the volume, a frozen picture of it at
//! one instant, in which every file can be read. The copy then reads from
//! that picture, which is also consistent: no file half-written as it was
//! copied. The shadow copy is deleted at the end, however the job ends.
//!
//! Windows lets only an administrator take one: NASMirror has to run as
//! administrator (for a scheduled job, "Run with highest privileges" in Task
//! Scheduler). Otherwise the copy goes ahead without it, and says so.

use std::path::{Path, PathBuf};

/// Whether this process runs as administrator (elevated).
#[cfg(windows)]
pub fn is_elevated() -> bool {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    let mut token = HANDLE::default();
    // SAFETY: the pseudo-handle of this process; `token` and `elevation` are
    // locals of the sizes given; the token is closed before returning.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut _),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    }
}

#[cfg(not(windows))]
pub fn is_elevated() -> bool {
    false
}

/// What to tell when a job asks for shadow copies and cannot have them.
pub const NOT_ELEVATED: &str = "files open in other programs were not copied: reading them from a \
     shadow copy needs NASMirror to run as administrator (for a scheduled job, tick \"Run with \
     highest privileges\" in Task Scheduler)";

/// A shadow copy of a volume, reachable through a folder link, deleted
/// (with the link) when dropped.
pub struct Shadow {
    id: String,
    link: PathBuf,
}

/// `C:\` of `C:\Users\me\Documents`.
fn volume_of(path: &str) -> Option<String> {
    let letter = crate::drives::letter_of(path)?;
    Some(format!("{letter}:\\"))
}

/// Where `source` is inside the shadow copy reached at `link`.
fn inside(link: &Path, source: &str) -> String {
    let rest = source.trim().get(3..).unwrap_or("");
    let base = link.display().to_string();
    if rest.is_empty() {
        base
    } else {
        format!("{base}\\{rest}")
    }
}

/// Of the folders or files a job leaves out, those named by their full path
/// on `source`'s drive, as they are called inside the shadow copy: robocopy
/// compares full paths, and would copy them from there.
fn exclusions_inside(link: &Path, source: &str, excluded: &[String]) -> Vec<String> {
    let letter = crate::drives::letter_of(source);
    excluded
        .iter()
        .filter(|x| letter.is_some() && crate::drives::letter_of(x) == letter)
        .map(|x| inside(link, &x.replace('/', "\\")))
        .collect()
}

/// A hidden PowerShell's output, or what it said went wrong.
#[cfg(windows)]
fn powershell(script: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let out = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(stderr.lines().next().unwrap_or("PowerShell failed").to_string())
    }
}

/// Shadow copies this app made and has not deleted yet (a job that was
/// killed): deleted before the next one is made, so they do not pile up and
/// take the volume's space.
fn ledger() -> PathBuf {
    crate::profiles::app_data_dir().join("shadow-copies.txt")
}

fn remember(id: &str) {
    let ids = std::fs::read_to_string(ledger()).unwrap_or_default();
    let mut kept: Vec<&str> = ids.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    kept.push(id);
    let _ = std::fs::write(ledger(), kept.join("\n"));
}

fn forget(id: &str) {
    let ids = std::fs::read_to_string(ledger()).unwrap_or_default();
    let kept: Vec<&str> = ids.lines().filter(|l| !l.trim().is_empty() && l.trim() != id).collect();
    let _ = std::fs::write(ledger(), kept.join("\n"));
}

/// Shadow copy ids look like `{3F2504E0-4F89-11D3-9A0C-0305E82C3301}`:
/// nothing else goes into a PowerShell command.
fn plausible_id(id: &str) -> bool {
    id.len() == 38
        && id.starts_with('{')
        && id.ends_with('}')
        && id[1..37].chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

#[cfg(windows)]
fn delete_shadow(id: &str) {
    if !plausible_id(id) {
        return;
    }
    let _ = powershell(&format!(
        "Get-CimInstance Win32_ShadowCopy | Where-Object ID -eq '{id}' | Remove-CimInstance"
    ));
    forget(id);
}

#[cfg(not(windows))]
fn delete_shadow(_id: &str) {}

/// Deletes the shadow copies left by a job that did not get to.
pub fn clean_up_leftovers() {
    let ids = std::fs::read_to_string(ledger()).unwrap_or_default();
    for id in ids.lines().map(str::trim).filter(|l| !l.is_empty()) {
        delete_shadow(id);
    }
}

impl Shadow {
    /// Takes a shadow copy of the volume holding `source`. Takes a few
    /// seconds; blocks.
    #[cfg(windows)]
    pub fn create(source: &str) -> Result<Shadow, String> {
        let volume = volume_of(source).ok_or("only a folder on a drive of this computer can be")?;
        clean_up_leftovers();
        let out = powershell(&format!(
            "$r = Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create \
             -Arguments @{{ Volume = '{volume}'; Context = 'ClientAccessible' }}; \
             if ($r.ReturnValue -ne 0) {{ throw \"Windows refused the shadow copy (code $($r.ReturnValue))\" }}; \
             $s = Get-CimInstance Win32_ShadowCopy | Where-Object ID -eq $r.ShadowID; \
             \"$($s.ID)|$($s.DeviceObject)\""
        ))?;
        let (id, device) = out.split_once('|').ok_or("Windows did not say where the shadow copy is")?;
        let (id, device) = (id.trim().to_string(), device.trim().to_string());
        if !plausible_id(&id) || !device.starts_with(r"\\?\GLOBALROOT\Device\") {
            return Err("Windows did not say where the shadow copy is".into());
        }
        remember(&id);
        let link = crate::profiles::app_data_dir().join(format!("shadow-{}", &id[1..9]));
        let _ = std::fs::remove_dir(&link);
        // The trailing backslash makes the link point at the volume's root.
        if let Err(e) = std::os::windows::fs::symlink_dir(format!("{device}\\"), &link) {
            delete_shadow(&id);
            return Err(format!("the shadow copy could not be opened: {e}"));
        }
        Ok(Shadow { id, link })
    }

    #[cfg(not(windows))]
    pub fn create(_source: &str) -> Result<Shadow, String> {
        Err("shadow copies are only supported on Windows".into())
    }

    /// Where `source` is inside this shadow copy.
    pub fn path_of(&self, source: &str) -> String {
        inside(&self.link, source)
    }

    /// What to leave out besides `excluded` when copying from here.
    pub fn exclusions_of(&self, source: &str, excluded: &[String]) -> Vec<String> {
        exclusions_inside(&self.link, source, excluded)
    }
}

impl Drop for Shadow {
    fn drop(&mut self) {
        // Removes the link only, never what it points to.
        let _ = std::fs::remove_dir(&self.link);
        delete_shadow(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_inside_the_shadow_copy() {
        let link = Path::new(r"C:\data\shadow-3F2504E0");
        assert_eq!(inside(link, r"C:\Users\me\Docs"), r"C:\data\shadow-3F2504E0\Users\me\Docs");
        assert_eq!(inside(link, r"C:\"), r"C:\data\shadow-3F2504E0");
        assert_eq!(volume_of(r"d:\Projects").as_deref(), Some(r"D:\"));
        assert_eq!(volume_of(r"\\nas\share"), None);
    }

    #[test]
    fn full_path_exclusions_hold_inside_the_shadow_copy() {
        let link = Path::new(r"C:\data\shadow-3F2504E0");
        let excluded = [r"c:\Users\me\Private", "C:/Users/me/Tmp", "node_modules", r"E:\Backup\Keep"]
            .map(String::from);
        assert_eq!(
            exclusions_inside(link, r"C:\Users\me", &excluded),
            [r"C:\data\shadow-3F2504E0\Users\me\Private", r"C:\data\shadow-3F2504E0\Users\me\Tmp"]
        );
    }

    #[test]
    fn only_real_ids_reach_powershell() {
        assert!(plausible_id("{3F2504E0-4F89-11D3-9A0C-0305E82C3301}"));
        assert!(!plausible_id("{3F2504E0-4F89-11D3-9A0C-0305E82C3301}'; rm"));
        assert!(!plausible_id("3F2504E0-4F89-11D3-9A0C-0305E82C3301"));
    }

    #[test]
    fn this_process_knows_whether_it_is_elevated() {
        // Either answer is right; asking must not fail or hang.
        let _ = is_elevated();
    }
}
