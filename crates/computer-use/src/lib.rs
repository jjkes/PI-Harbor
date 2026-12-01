//! Native computer-use controller for PI-Desktop (design § 5.1, § 5.3).
//!
//! Two halves: the pure observation and policy helpers (`coords`, `snapshot`,
//! `policy`), and the orchestration that turns NDJSON lines into observations and
//! actions (`protocol`, `controller`). `fixture` is the P0 backend and `macos` the
//! native one; `main` serves the same lines over stdio and picks between them.
//!
//! The crate deliberately owns no database, no network, and no async runtime: it
//! is the small process the host supervises, not a second host.
pub mod controller;
pub mod coords;
pub mod fixture;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod policy;
pub mod protocol;
pub mod snapshot;
