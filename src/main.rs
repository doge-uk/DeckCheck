mod batch;
mod config;
mod encoder;
mod rekordbox;
mod report;
mod scanner;

use clap::Parser;
use std::path::PathBuf;

#[derive(Parser)]
#[command(author, version, about, long_about = None)]
struct Cli {
    #[arg(short, long, value_name = "FOLDER_PATH")]
    path: Option<PathBuf>,

    #[arg(short, long, value_name = "DEVICE_NAME")]
    device: Option<String>,

    #[arg(short, long, value_name = "XML_PATH")]
    xml: Option<PathBuf>,

    /// Re-encode specified WAV files to compatible format
    #[arg(long, value_name = "FILES", num_args = 1..)]
    reencode: Vec<String>,
}

fn main() {
    let cli = Cli::parse();

    // Re-encode mode
    if !cli.reencode.is_empty() {
        let mut results = Vec::new();
        for file_path in &cli.reencode {
            let path = PathBuf::from(file_path);
            match encoder::reencode_wav(&path) {
                Ok(output) => {
                    results.push(serde_json::json!({
                        "input": file_path,
                        "output": output.to_string_lossy(),
                        "status": "ok"
                    }));
                }
                Err(e) => {
                    results.push(serde_json::json!({
                        "input": file_path,
                        "output": null,
                        "status": "error",
                        "error": e
                    }));
                }
            }
        }
        println!("{}", serde_json::to_string_pretty(&results).unwrap());
        return;
    }

    // Normal scan mode
    let all_devices = config::get_devices();

    let devices_to_scan = if let Some(ref device_name) = cli.device {
        if let Some(device) = all_devices.iter().find(|d| d.name.eq_ignore_ascii_case(device_name)) {
            vec![device.clone()]
        } else {
            eprintln!("Error: Device '{}' not found.", device_name);
            eprintln!("Available devices:");
            for device in all_devices {
                eprintln!("- {}", device.name);
            }
            return;
        }
    } else {
        all_devices
    };

    let results = if let Some(ref xml_path) = cli.xml {
        match rekordbox::extract_file_paths(xml_path) {
            Ok(paths) => {
                let mut all_results = Vec::new();
                for path in &paths {
                    if path.exists() {
                        all_results.push(scanner::scan_file(path, &devices_to_scan));
                    }
                }
                all_results
            }
            Err(e) => {
                eprintln!("Failed to parse XML: {}", e);
                return;
            }
        }
    } else if let Some(ref folder_path) = cli.path {
        batch::batch_scan(folder_path, &devices_to_scan)
    } else {
        eprintln!("Error: Provide --path <FOLDER>, --xml <XML_FILE>, or --reencode <FILES...>");
        return;
    };

    let report = report::generate_report(&results);
    println!("{}", report);
}