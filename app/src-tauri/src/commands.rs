use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::engine::types::{JobEvent, JobRequest, JobResult, Outcome, Profile};
use crate::engine::JobContext;
use crate::profiles;

#[derive(Default)]
pub struct JobRegistry {
    pub jobs: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
}

const EVENT_CHANNEL: &str = "nasmirror://job";

#[tauri::command]
pub fn list_profiles() -> Result<Vec<Profile>, String> {
    profiles::load_profiles().map_err(|e| format!("could not read the saved jobs: {e}"))
}

#[tauri::command]
pub fn save_profile(profile: Profile) -> Result<Vec<Profile>, String> {
    profiles::upsert_profile(profile).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_profile(id: String) -> Result<Vec<Profile>, String> {
    profiles::delete_profile(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_log_dir(app: AppHandle) -> Result<(), String> {
    let dir = profiles::log_dir();
    let _ = std::fs::create_dir_all(&dir);
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(dir.display().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_history() -> Vec<crate::history::HistoryEntry> {
    crate::history::list(&profiles::log_dir())
}

/// The frontend sends only the entry id; `history` resolves it inside the log
/// folder and rejects anything that points outside it.
#[tauri::command]
pub fn read_log(id: String) -> Result<String, String> {
    crate::history::read_log(&profiles::log_dir(), &id)
}

#[tauri::command]
pub fn delete_history_entry(id: String) -> Result<Vec<crate::history::HistoryEntry>, String> {
    let dir = profiles::log_dir();
    crate::history::delete(&dir, &id)?;
    Ok(crate::history::list(&dir))
}

#[tauri::command]
pub async fn start_job(
    app: AppHandle,
    registry: State<'_, JobRegistry>,
    request: JobRequest,
) -> Result<String, String> {
    // Only one job at a time, so a double click cannot start two copies to the
    // same destination. Check and register under a single lock; otherwise two
    // concurrent calls could both pass the check.
    let job_id = Uuid::new_v4().to_string();
    let ctx = JobContext::new(job_id.clone());
    {
        let mut jobs = registry.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if !jobs.is_empty() {
            return Err("A job is already running. Wait for it to finish, or cancel it.".into());
        }
        jobs.insert(job_id.clone(), ctx.cancel.clone());
    }

    let log_dir = profiles::log_dir();
    let app_for_emit = app.clone();
    let job_id_for_cleanup = job_id.clone();

    tokio::spawn(async move {
        let job = tokio::spawn(async move {
            crate::engine::run_job(&ctx, request, &log_dir, move |event: JobEvent| {
                let _ = app_for_emit.emit(EVENT_CHANNEL, &event);
            })
            .await
        });
        // A job that panicked never said it ended: the window waited on its
        // progress screen for good. Say it failed, and why.
        if let Err(e) = job.await {
            let result = JobResult {
                outcome: Outcome::Failed,
                summary: None,
                error: Some(format!("NASMirror hit an internal error and stopped the job: {e}")),
                log_path: String::new(),
                has_log: false,
                elapsed_secs: 0.0,
                notice: None,
            };
            let _ = app.emit(
                EVENT_CHANNEL,
                &JobEvent::Finished {
                    job_id: job_id_for_cleanup.clone(),
                    result,
                },
            );
        }
        // Drop the cancel flag of the finished job, however it finished: left
        // behind, every later Start read as "a job is already running".
        app.state::<JobRegistry>()
            .jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&job_id_for_cleanup);
    });

    Ok(job_id)
}

#[tauri::command]
pub fn cancel_job(registry: State<'_, JobRegistry>, job_id: String) -> bool {
    if let Some(flag) = registry
        .jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&job_id)
    {
        flag.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

/// Wake-on-LAN sent on its own, without a copy: one at a time per device,
/// each with the flag that stops waiting for it.
#[derive(Default)]
pub struct WakeRegistry {
    pub wakes: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeOutcome {
    /// The device answered on its SMB port.
    Awake,
    /// It was already on: no packet was needed.
    AlreadyAwake,
    /// Sent, with no host to check whether it worked.
    Sent,
}

/// Whether a job's source or destination can be reached now, and the room
/// left on it.
#[tauri::command]
pub async fn endpoint_status(path: String) -> crate::endpoints::EndpointStatus {
    crate::endpoints::status(&path).await
}

/// Wakes the device of a job (its Wake-on-LAN settings) without copying
/// anything, and waits for it to answer as a copy would. `wake_id` names
/// the wait, for `cancel_wake`.
/// Where a job's destination drive is now, for its card (see `drives::locate`).
#[derive(serde::Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DriveWhereabouts {
    InPlace,
    Moved { destination: String },
    Replaced { found: crate::drives::VolumeId },
    Missing,
}

#[tauri::command]
pub async fn locate_destination(profile: Profile) -> DriveWhereabouts {
    use crate::drives::Whereabouts;
    let found = tokio::task::spawn_blocking(move || {
        crate::drives::locate(&profile.destination, profile.destination_volume.as_ref())
    })
    .await
    .unwrap_or(Whereabouts::InPlace);
    match found {
        Whereabouts::InPlace => DriveWhereabouts::InPlace,
        Whereabouts::Moved { destination } => DriveWhereabouts::Moved { destination },
        Whereabouts::Replaced { found } => DriveWhereabouts::Replaced { found },
        Whereabouts::Missing => DriveWhereabouts::Missing,
    }
}

/// Makes the drive now at the job's destination letter its backup drive:
/// a new disk that replaces the old one.
#[tauri::command]
pub fn adopt_destination_drive(id: String) -> Result<Vec<Profile>, String> {
    profiles::adopt_destination_drive(&id).map_err(|e| e.to_string())
}

/// Ejects the drive of `path`, as Explorer's "Eject" does.
#[tauri::command]
pub async fn eject_drive(path: String) -> Result<(), String> {
    let letter = crate::drives::letter_of(&path).ok_or("only a local drive can be ejected")?;
    tokio::task::spawn_blocking(move || crate::drives::eject(letter))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn wake_device(
    registry: State<'_, WakeRegistry>,
    profile: Profile,
    wake_id: String,
) -> Result<WakeOutcome, String> {
    let wol = profile
        .wake_on_lan
        .as_ref()
        .ok_or("This job has no Wake-on-LAN settings: add the device's MAC address in its advanced options.")?;
    let host = crate::engine::wake_host(&profile, wol);
    if crate::engine::wol::host_reachable(&host).await {
        return Ok(WakeOutcome::AlreadyAwake);
    }
    let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
    registry
        .wakes
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(wake_id.clone(), cancel.clone());
    let result = crate::engine::wol::wake_and_wait(&wol.mac, &host, wol.timeout_secs, cancel).await;
    registry.wakes.lock().unwrap_or_else(|e| e.into_inner()).remove(&wake_id);
    log::info!("wake {} ({host}): {result:?}", wol.mac);
    match result {
        Ok(()) if host.is_empty() => Ok(WakeOutcome::Sent),
        Ok(()) => Ok(WakeOutcome::Awake),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn cancel_wake(registry: State<'_, WakeRegistry>, wake_id: String) -> bool {
    match registry.wakes.lock().unwrap_or_else(|e| e.into_inner()).get(&wake_id) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            true
        }
        None => false,
    }
}
