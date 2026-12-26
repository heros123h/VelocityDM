//! `velocity-nmh.exe`: Native Messaging host registered as `org.velocitydm.nmh`.
//!
//! Browsers pass their own arguments (extension origin, parent window); they
//! are intentionally ignored and never logged.

use std::process::ExitCode;

fn main() -> ExitCode {
    velocity_nmh::host::run_production_stdio()
}
