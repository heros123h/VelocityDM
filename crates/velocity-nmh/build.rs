//! Embeds Windows PE resources (RT_VERSION + RT_MANIFEST) into velocity-nmh.exe.
//! No-op for non-Windows targets. No elevation, no signing, no payload changes.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=velocity-nmh.manifest");
    println!("cargo:rerun-if-changed=Cargo.toml");

    // Decide by *target* OS (not host) so cross builds behave correctly.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        windows_resources::embed();
    }
}

#[cfg(windows)]
mod windows_resources {
    pub fn embed() {
        let version = env!("CARGO_PKG_VERSION");
        let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
        let manifest = std::path::Path::new(&manifest_dir).join("velocity-nmh.manifest");
        let manifest = manifest.to_str().expect("manifest path must be UTF-8");

        let mut res = tauri_winres::WindowsResource::new();
        res.set_language(0x0409)
            .set("FileVersion", version)
            .set("ProductVersion", version)
            .set("ProductName", "VelocityDM")
            .set("FileDescription", "VelocityDM Native Messaging Host")
            .set("OriginalFilename", "velocity-nmh.exe")
            .set("InternalName", "velocity-nmh")
            .set("LegalCopyright", "Copyright (c) VelocityDM contributors. Licensed under the MIT License.")
            .set_manifest_file(manifest);

        // Link only into the velocity-nmh binary (not lib/test targets).
        res.compile_for(&["velocity-nmh"])
            .expect("failed to compile Windows resources for velocity-nmh");
    }
}

#[cfg(not(windows))]
mod windows_resources {
    pub fn embed() {
        // Cross-compiling to Windows from a non-Windows host: resources are not
        // embedded here; release binaries are built on Windows.
        println!("cargo:warning=velocity-nmh: Windows PE resources skipped (non-Windows host)");
    }
}
