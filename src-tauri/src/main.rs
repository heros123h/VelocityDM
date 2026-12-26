#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod engine;
mod ipc;
mod media;
mod queue;

use std::sync::Arc;

use ipc::handoff::{BridgeStart, HandoffHub, HubConfig, LaunchMode};

fn main() {
    // `velocity-nmh.exe` starts us as `VelocityDM.exe --background`.
    let launch = LaunchMode::from_args(std::env::args_os().skip(1));

    // Bind the Native Messaging pipe before anything else (SPEC 3.3). If
    // another process already owns it, a background launch must not open a
    // second engine on the same database: that instance serves the browser.
    let hub = Arc::new(HandoffHub::new(HubConfig::production()));
    let bridge = match ipc::handoff::start_bridge(&hub) {
        BridgeStart::Running(slot) => Some(slot),
        BridgeStart::OwnedElsewhere if launch.background => return,
        BridgeStart::OwnedElsewhere | BridgeStart::Unavailable => None,
    };

    let builder = ipc::with_commands(tauri::Builder::default()).manage(Arc::clone(&hub));
    let builder = match bridge {
        Some(slot) => builder.manage(slot),
        None => builder,
    };
    builder
        .setup(move |app| {
            // The main window starts hidden (tauri.conf.json); it is shown
            // here unless the browser host started us in the background, in
            // which case a hand-off shows it.
            ipc::handoff::attach_main_view(app.handle(), launch);
            // Opens the SQLite WAL store in the app-local data folder,
            // recovers interrupted runs and starts the download queue.
            ipc::init_download_engine(app)
        })
        .build(tauri::generate_context!())
        .expect("failed to build VelocityDM")
        .run(|app, event| match event {
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } if label == "main" => ipc::handoff::main_view_destroyed(app),
            tauri::RunEvent::Exit => {
                // No new hand-offs, then pause running downloads with a
                // final offset flush.
                ipc::handoff::shutdown_bridge(app);
                ipc::shutdown_download_engine(app);
            }
            _ => {}
        });
}
