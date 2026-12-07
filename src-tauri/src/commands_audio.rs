// Native microphone capture for the live-voice feature.
//
// Why native instead of getUserMedia: in the bundled app the webview loads over
// the `tauri://localhost` custom scheme, which WebKit treats as a non-secure
// context, so `navigator.mediaDevices` is undefined and getUserMedia throws.
// (Dev works because it loads http://localhost, which IS a secure context.)
// cpal captures the system default input device directly, bypassing the webview.
//
// Requires NSMicrophoneUsageDescription in Info.plist so macOS grants mic access.
// Note: raw capture has no echo cancellation — the renderer's half-duplex gating
// (and AI-audio mute) is what keeps the model from hearing its own playback.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

static RUNNING: AtomicBool = AtomicBool::new(false);

/// Start streaming mic audio to the renderer as `mic-chunk` events (Vec<f32>,
/// mono, 16 kHz). No-op if already running.
#[tauri::command]
pub async fn start_microphone(app: AppHandle) -> Result<(), String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    // cpal streams are !Send, so capture must live entirely on one thread.
    std::thread::spawn(move || {
        if let Err(e) = run_capture(&app) {
            log::error!("[audio] capture error: {e}");
            let _ = app.emit("mic-error", e);
        }
        RUNNING.store(false, Ordering::SeqCst);
    });
    Ok(())
}

#[tauri::command]
pub fn stop_microphone() -> Result<(), String> {
    RUNNING.store(false, Ordering::SeqCst);
    Ok(())
}

fn run_capture(app: &AppHandle) -> Result<(), String> {
    let host = cpal::default_host();
    let device = host.default_input_device().ok_or("no input device")?;
    let dev_name = device.name().unwrap_or_else(|_| "unknown".into());

    // Prefer mono 16 kHz (Gemini Live's rate); otherwise take the device default
    // and down-mix / decimate to 16 kHz in the callback.
    let supports_16k = device
        .supported_input_configs()
        .map_err(|e| e.to_string())?
        .any(|r| r.min_sample_rate().0 <= 16000 && r.max_sample_rate().0 >= 16000);
    let (config, in_rate, in_channels) = if supports_16k {
        (
            cpal::StreamConfig {
                channels: 1,
                sample_rate: cpal::SampleRate(16000),
                buffer_size: cpal::BufferSize::Default,
            },
            16000u32,
            1u16,
        )
    } else {
        let dc = device.default_input_config().map_err(|e| e.to_string())?;
        (dc.config(), dc.sample_rate().0, dc.channels())
    };
    log::info!(
        "[audio] capture starting device={dev_name:?} in_rate={in_rate} in_channels={in_channels} supports_16k={supports_16k}"
    );

    let app_cb = app.clone();
    let mut logged_first_chunk = false;
    let stream = device
        .build_input_stream(
            &config,
            move |data: &[f32], _| {
                if !RUNNING.load(Ordering::SeqCst) {
                    return;
                }
                // Down-mix interleaved channels to mono.
                let mono: Vec<f32> = if in_channels > 1 {
                    let ch = in_channels as usize;
                    data.chunks(ch)
                        .map(|frame| frame.iter().sum::<f32>() / ch as f32)
                        .collect()
                } else {
                    data.to_vec()
                };
                // Decimate to 16 kHz if the device gave us a higher rate.
                let samples: Vec<f32> = if in_rate == 16000 {
                    mono
                } else {
                    let ratio = in_rate as f64 / 16000.0;
                    let out_len = (mono.len() as f64 / ratio) as usize;
                    (0..out_len)
                        .map(|i| *mono.get((i as f64 * ratio) as usize).unwrap_or(&0.0))
                        .collect()
                };
                if !samples.is_empty() {
                    if !logged_first_chunk {
                        logged_first_chunk = true;
                        let peak = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
                        log::info!("[audio] first chunk len={} peak={:.6}", samples.len(), peak);
                    }
                    let _ = app_cb.emit("mic-chunk", samples);
                }
            },
            |e| log::error!("[audio] stream error: {e}"),
            None,
        )
        .map_err(|e| e.to_string())?;

    stream.play().map_err(|e| e.to_string())?;
    // Keep the stream (and thread) alive until stop_microphone flips the flag.
    while RUNNING.load(Ordering::SeqCst) {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Ok(())
}
