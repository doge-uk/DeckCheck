use std::path::{Path, PathBuf};
use std::process::Command;

pub fn reencode_wav(input_path: &Path) -> Result<PathBuf, String> {
    if !input_path.exists() {
        return Err(format!("Input file does not exist: {}", input_path.display()));
    }

    let stem = input_path.file_stem().unwrap_or_default().to_string_lossy();
    let parent = input_path.parent().unwrap_or(Path::new("."));
    let output_path = parent.join(format!("{}_DC.wav", stem));

    let ffmpeg = std::env::var("DECKCHECK_FFMPEG_PATH").unwrap_or_else(|_| "ffmpeg".to_string());
    let output = Command::new(ffmpeg)
        .arg("-hide_banner")
        .arg("-y")
        .arg("-i")
        .arg(input_path)
        .arg("-map")
        .arg("0:a:0")
        .arg("-vn")
        .arg("-ac")
        .arg("2")
        .arg("-ar")
        .arg("48000")
        .arg("-c:a")
        .arg("pcm_s16le")
        .arg("-rf64")
        .arg("never")
        .arg(&output_path)
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "ffmpeg was not found. Install ffmpeg or set DECKCHECK_FFMPEG_PATH to ffmpeg.exe.".to_string()
            } else {
                format!("Failed to start ffmpeg: {}", e)
            }
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if stderr.is_empty() { stdout } else { stderr };
        return Err(if detail.is_empty() {
            format!("ffmpeg exited with status {}", output.status)
        } else {
            detail
        });
    }

    Ok(output_path)
}
