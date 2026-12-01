//! `pi-harbor-computer-use`: the NDJSON stdio server from design § 11.2.
//!
//! One JSON object per line in, one per line out. The loop is blocking and
//! single-threaded on purpose: this process synthesizes input on behalf of exactly
//! one run (one per machine, § 8.2), so a second in-flight call has nothing to do
//! but wait. A malformed line, an unknown method, or a backend failure is answered
//! with a structured error and the loop keeps reading; EOF ends the process with
//! status 0.
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use computer_use::controller::{dispatch, Controller};
use computer_use::fixture::FixtureBackend;

fn main() -> ExitCode {
    let mut controller = Controller::new(FixtureBackend::new());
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
