use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ImageBuffer, Rgba};
use serde::Deserialize;
use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::Sender,
        Arc,
    },
    time::{Duration, Instant},
};
use tungstenite::{connect, error::Error as WsError, stream::MaybeTlsStream, Message};
use url::Url;
use xcap::Monitor;

#[derive(Debug)]
pub enum PairEvent {
    Passcode(String),
    Connected,
    StreamStatus(String),
    Failed(String),
    Closed,
}

#[derive(Deserialize)]
struct PairResponse {
    passcode: String,
    #[serde(rename = "hostToken")]
    host_token: String,
}

pub fn pair_and_wait(
    wss_url: &str,
    events: Sender<PairEvent>,
    repaint: eframe::egui::Context,
    stop: Arc<AtomicBool>,
) {
    match run_pairing(wss_url, &events, &stop) {
        Ok(()) => {
            let _ = events.send(PairEvent::Closed);
        }
        Err(error) => {
            let _ = events.send(PairEvent::Failed(error));
        }
    }
    repaint.request_repaint();
}

fn capture_jpeg() -> Result<Vec<u8>, String> {
    let monitors = Monitor::all().map_err(|e| format!("Could not list displays: {e}"))?;
    let monitor = monitors
        .iter()
        .position(|m| m.is_primary().unwrap_or(false))
        .and_then(|index| monitors.into_iter().nth(index))
        .or_else(|| Monitor::all().ok().and_then(|mut list| if list.is_empty() { None } else { Some(list.remove(0)) }))
        .ok_or_else(|| "No display was detected.".to_owned())?;
    let image = monitor.capture_image().map_err(|e| format!("Screen capture permission or capture failed: {e}"))?;
    let (width, height) = (image.width(), image.height());
    let rgba: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_raw(width, height, image.into_raw())
        .ok_or_else(|| "Could not encode captured display pixels.".to_owned())?;
    let scaled = image::DynamicImage::ImageRgba8(rgba).resize(1600, 900, FilterType::Triangle).to_rgb8();
    let mut output = Cursor::new(Vec::new());
    JpegEncoder::new_with_quality(&mut output, 58)
        .encode_image(&image::DynamicImage::ImageRgb8(scaled))
        .map_err(|e| format!("Could not encode screen frame: {e}"))?;
    Ok(output.into_inner())
}

fn run_pairing(
    wss_url: &str,
    events: &Sender<PairEvent>,
    stop: &AtomicBool,
) -> Result<(), String> {
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }

    let mut api = Url::parse(wss_url).map_err(|e| format!("Invalid signaling URL: {e}"))?;
    api.set_scheme("https").map_err(|_| "Could not convert WSS address to HTTPS.".to_owned())?;
    api.set_path("/api/pair");
    api.set_query(None);
    api.set_fragment(None);

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build().map_err(|e| format!("Could not create HTTPS client: {e}"))?;
    let response = client.post(api)
        .json(&serde_json::json!({}))
        .send().map_err(|e| format!("Pairing request failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Pairing server rejected the request (HTTP {}).", response.status()));
    }
    let pair: PairResponse = response.json().map_err(|e| format!("Invalid pairing response: {e}"))?;
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    events.send(PairEvent::Passcode(pair.passcode.clone())).map_err(|e| e.to_string())?;

    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    let mut ws = Url::parse(wss_url).map_err(|e| e.to_string())?;
    ws.set_path("/ws");
    ws.set_query(None);
    ws.set_fragment(None);
    let (mut socket, _) = connect(ws.as_str()).map_err(|e| format!("Could not open secure signaling connection: {e}"))?;
    let timeout_result = match socket.get_mut() {
        MaybeTlsStream::Plain(stream) => stream.set_read_timeout(Some(Duration::from_millis(250))),
        MaybeTlsStream::Rustls(stream) => stream.sock.set_read_timeout(Some(Duration::from_millis(250))),
        _ => Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "unsupported TLS stream")),
    };
    timeout_result.map_err(|e| format!("Could not configure signaling socket timeout: {e}"))?;
    socket.send(Message::Text(serde_json::json!({
        "type": "auth", "role": "host", "token": pair.host_token
    }).to_string().into())).map_err(|e| format!("Could not authenticate signaling socket: {e}"))?;

    let mut paired = false;
    let mut viewer_ready = false;
    let mut next_frame = Instant::now();
    let mut last_capture_error = Instant::now() - Duration::from_secs(10);
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = socket.close(None);
            return Ok(());
        }

        match socket.read() {
            Ok(Message::Text(text)) => {
                let msg: serde_json::Value = serde_json::from_str(&text)
                    .map_err(|e| format!("Invalid signaling message: {e}"))?;
                if msg["type"] == "ready" && !paired {
                    paired = true;
                    events.send(PairEvent::Connected).map_err(|e| e.to_string())?;
                } else if msg["type"] == "peer-ready" {
                    viewer_ready = true;
                    events.send(PairEvent::StreamStatus("Browser connected. Starting screen stream…".into())).ok();
                    next_frame = Instant::now();
                } else if msg["type"] == "peer-closed" {
                    viewer_ready = false;
                    events.send(PairEvent::StreamStatus("Browser disconnected. Screen capture paused.".into())).ok();
                }
            }
            Ok(Message::Close(frame)) => {
                if frame.as_ref().is_some_and(|frame| frame.reason.to_string() == "session_expired") {
                    return Err("Pairing session expired. Generate a new code.".to_owned());
                }
                break;
            },
            Ok(Message::Ping(data)) => socket.send(Message::Pong(data)).map_err(|e| e.to_string())?,
            Ok(_) => {}
            Err(WsError::Io(error)) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(error) => return Err(format!("Signaling socket error: {error}")),
        }

        if paired && viewer_ready && Instant::now() >= next_frame {
            match capture_jpeg() {
                Ok(frame) => {
                    socket.send(Message::Binary(frame.into()))
                        .map_err(|e| format!("Could not send screen frame: {e}"))?;
                    next_frame = Instant::now() + Duration::from_millis(700);
                }
                Err(error) => {
                    if last_capture_error.elapsed() >= Duration::from_secs(5) {
                        events.send(PairEvent::StreamStatus(error)).ok();
                        last_capture_error = Instant::now();
                    }
                    next_frame = Instant::now() + Duration::from_secs(2);
                }
            }
        }
    }
    Ok(())
}
