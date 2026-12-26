//! Queue manager and scheduler (Codex scope, SPEC §2.2 / UI-05).

pub mod admission_policy;
pub mod manager;

#[cfg(test)]
pub(crate) mod manager_tests;
#[cfg(test)]
pub(crate) mod test_server;
