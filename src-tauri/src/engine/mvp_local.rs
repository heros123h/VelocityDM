//! Test-only first download from a synthetic IPv4 loopback fixture.

use std::fs;
use std::io;
use std::num::NonZeroU16;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::admission::Admission;
use super::download_publish::{download_and_publish, DownloadPublishError, PublishedDownload};

const RESOURCE_PATH: &str = "/mvp-first-download.bin";
const FILENAME: &str = "first-download.bin";
const STAGE_ID: &str = "mvp-local";
const BYTE_LIMIT: u64 = 4096;
static DIRECTORY_SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct MvpLocal {
    root: PathBuf,
}

impl MvpLocal {
    fn new() -> io::Result<Self> {
        let parent = Path::new(env!("CARGO_MANIFEST_DIR"));
        loop {
            let seq = DIRECTORY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let root = parent.join(format!(".velocitydm-mvp-local-{}-{seq}", std::process::id()));
            match fs::create_dir(&root) {
                Ok(()) => return Ok(Self { root }),
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(err),
            }
        }
    }

    /// The fixture supplies only its bound port. The URL and output paths are
    /// built here, then the admitted engine probes, transfers, and publishes.
    fn download(&self, port: NonZeroU16) -> Result<PublishedDownload, DownloadPublishError> {
        let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}{RESOURCE_PATH}"))
            .expect("fixed loopback fixture URL");
        let admission = Admission::new(1, BYTE_LIMIT, BYTE_LIMIT).expect("fixed fixture limits");
        tauri::async_runtime::block_on(download_and_publish(
            &admission,
            url,
            self.root.clone(),
            STAGE_ID.to_owned(),
            1,
            self.root.clone(),
            FILENAME.to_owned(),
        ))
    }

    fn destination(&self) -> PathBuf {
        self.root.join(FILENAME)
    }
}

impl Drop for MvpLocal {
    fn drop(&mut self) {
        let stage_dir = self.root.join(format!(".velocitydm-{STAGE_ID}"));
        let _ = fs::remove_file(self.destination());
        let _ = fs::remove_file(stage_dir.join("payload.vdmpart"));
        let _ = fs::remove_dir(stage_dir);
        let _ = fs::remove_dir(&self.root);
    }
}

#[path = "mvp_local_tests.rs"]
mod mvp_local_tests;
