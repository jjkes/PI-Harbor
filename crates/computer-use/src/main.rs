//! `pi-harbor-computer-use`: the NDJSON stdio server from design § 11.2.
//!
//! One JSON object per line in, one per line out. The loop is blocking and
//! single-threaded on purpose: this process synthesizes input on behalf of exactly
//! one run (one per machine, § 8.2), so a second in-flight call has nothing to do
//! but wait. A malformed line, an unknown method, or a backend failure is answered
//! with a structured error and the loop keeps reading; EOF ends the process with
//! status 0.
//!
//! Which backend answers is decided once at start-up:
//!
//! * `PI_HARBOR_COMPUTER_USE_BACKEND=fixture` (any case) forces the deterministic
//!   fixture, which is what the tests and a host without any grants use;
//! * otherwise macOS gets [`MacBackend`], whose `cu.init` reports the real probe
//!   results instead of promising capabilities it does not have;
//! * every other platform keeps the fixture.
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use computer_use::controller::{dispatch, Backend, Controller};
use computer_use::fixture::FixtureBackend;

/// Setting this to `fixture` forces the in-memory backend.
const BACKEND_ENV: &str = "PI_HARBOR_COMPUTER_USE_BACKEND";

fn main() -> ExitCode {
    if fixture_forced() {
        return serve(Controller::new(FixtureBackend::new()));
    }

    #[cfg(target_os = "macos")]
    {
        eprintln!("pi-harbor-computer-use: backend macos");
        serve(Controller::new(computer_use::macos::MacBackend::new()))
    }

    #[cfg(not(target_os = "macos"))]
    {
        eprintln!("pi-harbor-computer-use: backend fixture (no native backend on this platform)");
        serve(Controller::new(FixtureBackend::new()))
    }
}

/// Whether the environment asks for the fixture backend.
fn fixture_forced() -> bool {
    std::env::var(BACKEND_ENV).is_ok_and(|value| value.trim().eq_ignore_ascii_case("fixture"))
}

fn serve<B: Backend>(mut controller: Controller<B>) -> ExitCode {
    let stdin = io::stdin();
    let mut writer = io::BufWriter::new(io::stdout().lock());

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("pi-harbor-computer-use: stdin failed: {error}");
                return ExitCode::FAILURE;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = dispatch(&mut controller, &line);
        let encoded = match serde_json::to_string(&response) {
            Ok(encoded) => encoded,
            Err(error) => {
                eprintln!("pi-harbor-computer-use: response could not be encoded: {error}");
                return ExitCode::FAILURE;
            }
        };
        if writeln!(writer, "{encoded}")
            .and_then(|()| writer.flush())
            .is_err()
        {
            // The parent closed the channel; there is nobody left to answer.
            return ExitCode::FAILURE;
        }
    }

    ExitCode::SUCCESS
}
