fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "probe_url",
            "create_download",
            "create_batch_downloads",
            "pause_download",
            "resume_download",
            "refresh_download_url",
            "delete_download",
            "set_global_speed_limit",
            "control_queue",
            "update_queue_config",
            "open_completed_file",
            "get_media_tools_status",
            "update_ytdlp_verified",
            "get_app_settings",
            "save_app_settings",
            "list_downloads",
            "set_download_speed_limit",
            "bridge_handoff_ready",
            "bridge_settle_handoff",
        ]));

    let attributes = if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=velocitydm.manifest");
        // `[package.metadata.tauri-winres]` (OriginalFilename/InternalName) is
        // read by tauri-build's single WindowsResource from Cargo.toml.
        println!("cargo:rerun-if-changed=Cargo.toml");
        attributes.windows_attributes(
            tauri_build::WindowsAttributes::new()
                .app_manifest(include_str!("velocitydm.manifest")),
        )
    } else {
        attributes
    };

    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
