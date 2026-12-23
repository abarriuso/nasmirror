pub mod commands;
pub mod drives;
pub mod endpoints;
pub mod engine;
pub mod history;
pub mod profiles;
pub mod shadow;
pub mod verify;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // One NASMirror at a time: opening it again brings the open window
        // forward instead of a second copy that knows nothing of the running job.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .manage(commands::JobRegistry::default())
        .manage(commands::WakeRegistry::default())
        .manage(commands::VerifyRegistry::default())
        .setup(|app| {
            #[cfg(windows)]
            {
                use tauri::Manager;
                if let Some(window) = app.get_webview_window("main") {
                    paint_title_bar(&window);
                }
            }
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_profiles,
            commands::save_profile,
            commands::delete_profile,
            commands::open_log_dir,
            commands::list_history,
            commands::read_log,
            commands::delete_history_entry,
            commands::start_job,
            commands::cancel_job,
            commands::endpoint_status,
            commands::wake_device,
            commands::cancel_wake,
            commands::locate_destination,
            commands::adopt_destination_drive,
            commands::eject_drive,
            commands::verify_copy,
            commands::cancel_verify,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// The title bar in the app's own near-black, with its bone-white text, so
/// the window reads as one piece rather than a grey bar over a dark page.
/// Windows 11 only; Windows 10 ignores these attributes and keeps its own.
#[cfg(windows)]
fn paint_title_bar(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::{COLORREF, HWND};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };
    let Ok(handle) = window.hwnd() else { return };
    let hwnd = HWND(handle.0 as _);
    // COLORREF is 0x00BBGGRR: #0C0C0B and #ECE9E1.
    let caption = COLORREF(0x000B_0C0C);
    let text = COLORREF(0x00E1_E9EC);
    let border = COLORREF(0x0028_2B2C);
    for (attribute, colour) in [
        (DWMWA_CAPTION_COLOR, caption),
        (DWMWA_TEXT_COLOR, text),
        (DWMWA_BORDER_COLOR, border),
    ] {
        // SAFETY: a live window handle and a COLORREF of the size given.
        let _ = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute,
                &colour as *const COLORREF as *const _,
                std::mem::size_of::<COLORREF>() as u32,
            )
        };
    }
}
