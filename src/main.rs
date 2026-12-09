use std::env;
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use mapdocket::{
    PARK_SNAPSHOT, ReportError, analyze, preview_property, screen_demo, screen_property,
};
use serde::Serialize;
use thiserror::Error;

const USAGE: &str = "Usage: mapdocket [output.geojson]\n\
                     Omit the output path to write the demo GeoJSON to stdout.\n\
                     Use --preview-intake or --screen-intake to read a property request from stdin.\n\
                     Use --screen-demo to read a demo radius request from stdin.";

#[derive(Debug, Error)]
enum CliError {
    #[error("{USAGE}")]
    Arguments,
    #[error(transparent)]
    Analysis(#[from] ReportError),
    #[error("could not serialize report: {0}")]
    Output(#[from] serde_json::Error),
    #[error("could not write report: {0}")]
    Io(#[from] io::Error),
    #[error("could not save {path}: {error}")]
    Save { path: String, error: io::Error },
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mapdocket: {error}");
            if matches!(error, CliError::Analysis(ReportError::Intake(_))) {
                ExitCode::from(2)
            } else {
                ExitCode::FAILURE
            }
        }
    }
}

fn run() -> Result<(), CliError> {
    let mut args = env::args_os().skip(1);
    let output_path = args.next();
    if args.next().is_some() {
        return Err(CliError::Arguments);
    }
    match output_path
        .as_deref()
        .and_then(|argument| argument.to_str())
    {
        Some("--help" | "-h") => {
            println!("{USAGE}");
            return Ok(());
        }
        Some("--preview-intake") => {
            let preview = preview_property(io::stdin().lock())?;
            return write_report(&mut io::stdout().lock(), &preview);
        }
        Some("--screen-intake") => {
            let report = screen_property(io::stdin().lock())?;
            return write_report(&mut io::stdout().lock(), &report);
        }
        Some("--screen-demo") => {
            let report = screen_demo(io::stdin().lock())?;
            return write_report(&mut io::stdout().lock(), &report);
        }
        _ => {}
    }

    let report = analyze(PARK_SNAPSHOT)?;
    if let Some(path) = output_path.as_deref().map(Path::new) {
        let directory = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty());
        let mut output = tempfile::NamedTempFile::new_in(directory.unwrap_or(Path::new(".")))?;
        write_report(&mut output, &report)?;
        output
            .persist_noclobber(path)
            .map_err(|failure| CliError::Save {
                path: path.display().to_string(),
                error: failure.error,
            })?;
        eprintln!("Wrote {}", path.display());
    } else {
        write_report(&mut io::stdout().lock(), &report)?;
    }
    Ok(())
}

fn write_report(writer: &mut impl Write, report: &impl Serialize) -> Result<(), CliError> {
    serde_json::to_writer_pretty(&mut *writer, report)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}
