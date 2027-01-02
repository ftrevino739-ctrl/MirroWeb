use enigo::{Axis, Button, Direction, Enigo, Key, Keyboard, Mouse, Settings};
#[cfg(not(target_os = "windows"))]
use enigo::Coordinate;
use image::{codecs::jpeg::JpegEncoder, ImageBuffer, Rgba};
use serde::Deserialize;
use std::{
    collections::HashMap,
    io::Cursor,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Sender, TryRecvError, TrySendError},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tungstenite::{connect, error::Error as WsError, stream::MaybeTlsStream, Message};
use url::Url;
use webrtc::peer_connection::RTCIceServer;
use xcap::Frame;
use crate::webrtc_bridge::WebRtcBridge;
use crate::display::{create_mirroweb_video_recorder, mirroweb_display_bounds, DisplayBounds};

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
    control_enabled: Arc<AtomicBool>,
) {
    match run_pairing(wss_url, &events, &stop, &control_enabled) {
        Ok(()) => {
            let _ = events.send(PairEvent::Closed);
        }
        Err(error) => {
            let _ = events.send(PairEvent::Failed(error));
        }
    }
    repaint.request_repaint();
}

fn encode_frame_jpeg(frame: Frame) -> Result<Vec<u8>, String> {
    let width = frame.width;
    let height = frame.height;
    let rgba: ImageBuffer<Rgba<u8>, Vec<u8>> =
        ImageBuffer::from_raw(width, height, frame.raw)
            .ok_or_else(|| "The virtual display recorder returned an invalid pixel buffer.".to_owned())?;

    let image = image::DynamicImage::ImageRgba8(rgba);
    // Cap network frames at 1600x900 without enlarging lower-resolution monitors.
    let image = if width > 1600 || height > 900 {
        image.thumbnail(1600, 900)
    } else {
        image
    };

    let mut output = Cursor::new(Vec::new());
    let rgb = image.to_rgb8();
    let jpeg_image = image::DynamicImage::ImageRgb8(rgb);
    JpegEncoder::new_with_quality(&mut output, 58)
        .encode_image(&jpeg_image)
        .map_err(|error| format!("Could not encode virtual display frame: {error}"))?;
    Ok(output.into_inner())
}

#[cfg(target_os = "windows")]
fn move_pointer_to_display(_enigo: &mut Enigo, x: i32, y: i32) -> Result<(), String> {
    use std::ffi::c_void;

    const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE: *mut c_void = (-3isize) as *mut c_void;

    #[link(name = "user32")]
    extern "system" {
        fn SetCursorPos(x: i32, y: i32) -> i32;
        fn SetThreadDpiAwarenessContext(context: *mut c_void) -> *mut c_void;
    }

    // XCap reports physical-pixel monitor coordinates. Match that coordinate space
    // for this call, then restore the Host thread's previous DPI-awareness context.
    let previous = unsafe {
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE)
    };
    if previous.is_null() {
        return Err("Windows could not enable per-monitor DPI awareness for pointer input.".to_owned());
    }

    let moved = unsafe { SetCursorPos(x, y) };
    unsafe {
        SetThreadDpiAwarenessContext(previous);
    }

    if moved != 0 {
        Ok(())
    } else {
        Err(format!(
            "Windows could not move the pointer to the MirroWeb display: {}",
            std::io::Error::last_os_error()
        ))
    }
}

#[cfg(not(target_os = "windows"))]
fn move_pointer_to_display(enigo: &mut Enigo, x: i32, y: i32) -> Result<(), String> {
    enigo
        .move_mouse(x, y, Coordinate::Abs)
        .map_err(|error| error.to_string())
}

fn apply_remote_input(
    enigo: &mut Enigo,
    payload: &serde_json::Value,
    display_bounds: Option<DisplayBounds>,
) -> Result<(), String> {
    validate_input_payload(payload)?;
    match payload["action"].as_str().unwrap_or_default() {
        "move" => {
            let x = payload["x"].as_f64().ok_or("missing x coordinate")?;
            let y = payload["y"].as_f64().ok_or("missing y coordinate")?;
            let bounds = display_bounds
                .ok_or_else(|| "The MirroWeb virtual display is not available for pointer input.".to_owned())?;
            let (screen_x, screen_y) = bounds.point_from_normalized(x, y)?;
            move_pointer_to_display(enigo, screen_x, screen_y)
        }
        "button" => {
            let button = match payload["button"].as_str().unwrap_or_default() {
                "left" => Button::Left, "right" => Button::Right, "middle" => Button::Middle,
                "back" => Button::Back, "forward" => Button::Forward,
                _ => return Err("unsupported mouse button".into()),
            };
            enigo.button(button, if payload["pressed"].as_bool().unwrap_or(false) { Direction::Press } else { Direction::Release }).map_err(|e| e.to_string())
        }
        "scroll" => {
            let delta = payload["deltaY"].as_i64().unwrap_or(0).clamp(-8, 8) as i32;
            if delta == 0 { return Ok(()); }
            enigo.scroll(delta, Axis::Vertical).map_err(|e| e.to_string())
        }
        "text" => enigo.text(payload["value"].as_str().unwrap_or_default()).map_err(|e| e.to_string()),
        "key" => {
            let key = match payload["key"].as_str().unwrap_or_default() {
                "Enter" => Key::Return, "Backspace" => Key::Backspace, "Tab" => Key::Tab,
                "Escape" => Key::Escape, "Delete" => Key::Delete, "ArrowUp" => Key::UpArrow,
                "ArrowDown" => Key::DownArrow, "ArrowLeft" => Key::LeftArrow,
                "ArrowRight" => Key::RightArrow, "Home" => Key::Home, "End" => Key::End,
                "PageUp" => Key::PageUp, "PageDown" => Key::PageDown, " " => Key::Space,
                "Meta" => Key::Meta, "Control" => Key::Control, "Shift" => Key::Shift, "Alt" => Key::Alt,
                "CapsLock" => Key::CapsLock,
                "F1" => Key::F1, "F2" => Key::F2, "F3" => Key::F3, "F4" => Key::F4,
                "F5" => Key::F5, "F6" => Key::F6, "F7" => Key::F7, "F8" => Key::F8,
                "F9" => Key::F9, "F10" => Key::F10, "F11" => Key::F11, "F12" => Key::F12,
                value if value.chars().count() == 1 => Key::Unicode(value.chars().next().unwrap()),
                _ => return Err("unsupported keyboard key".into()),
            };
            let pressed = payload["pressed"].as_bool().unwrap_or(true);
            enigo.key(key, if pressed { Direction::Press } else { Direction::Release }).map_err(|e| e.to_string())
        }
        _ => Err("unsupported input action".into()),
    }
}

fn release_held_remote_inputs(
    backend: Option<&mut Enigo>,
    held: &mut HashMap<String, serde_json::Value>,
    display_bounds: Option<DisplayBounds>,
) {
    if let Some(backend) = backend {
        for payload in held.values() {
            let mut release = payload.clone();
            release["pressed"] = serde_json::Value::Bool(false);
            let _ = apply_remote_input(backend, &release, display_bounds);
        }
    }
    held.clear();
}

fn track_remote_input(payload: &serde_json::Value, held: &mut HashMap<String, serde_json::Value>) {
    let action = payload["action"].as_str().unwrap_or_default();
    let identity = match action {
        "button" => format!("button:{}", payload["button"].as_str().unwrap_or_default()),
        "key" => format!("key:{}", payload["key"].as_str().unwrap_or_default()),
        _ => return,
    };
    if payload["pressed"].as_bool().unwrap_or(false) {
        held.insert(identity, payload.clone());
    } else {
        held.remove(&identity);
    }
}

fn remote_input_requires_virtual_display(payload: &serde_json::Value) -> bool {
    match payload["action"].as_str().unwrap_or_default() {
        "move" | "scroll" | "text" => true,
        "button" | "key" => payload["pressed"].as_bool().unwrap_or(false),
        // Releases must still be sent even if the virtual monitor disappears, so
        // Windows does not leave a key or mouse button held down.
        _ => false,
    }
}

fn validate_input_payload(payload: &serde_json::Value) -> Result<(), String> {
    let action = payload.get("action").and_then(|v| v.as_str()).ok_or("missing input action")?;
    match action {
        "move" => {
            let x = payload.get("x").and_then(|v| v.as_f64()).ok_or("missing x")?;
            let y = payload.get("y").and_then(|v| v.as_f64()).ok_or("missing y")?;
            if x.is_finite() && y.is_finite() && (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y) { Ok(()) } else { Err("invalid normalized pointer coordinates".into()) }
        }
        "button" => {
            let button = payload.get("button").and_then(|v| v.as_str()).ok_or("missing button")?;
            if !["left", "right", "middle", "back", "forward"].contains(&button) { return Err("unsupported mouse button".into()); }
            if payload.get("pressed").and_then(|v| v.as_bool()).is_some() { Ok(()) } else { Err("missing pressed state".into()) }
        }
        "scroll" => if payload.get("deltaY").and_then(|v| v.as_i64()).is_some() { Ok(()) } else { Err("invalid scroll delta".into()) },
        "text" => {
            let value = payload.get("value").and_then(|v| v.as_str()).ok_or("missing text")?;
            if !value.is_empty() && value.chars().count() <= 256 && !value.chars().any(char::is_control) { Ok(()) } else { Err("invalid text".into()) }
        }
        "key" => {
            let key = payload.get("key").and_then(|v| v.as_str()).ok_or("missing key")?;
            if ["Enter","Backspace","Tab","Escape","Delete","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"," ","Meta","Control","Shift","Alt","CapsLock","F1","F2","F3","F4","F5","F6","F7","F8","F9","F10","F11","F12"].contains(&key) || (key.chars().count() == 1 && !key.chars().any(char::is_control)) {
                if payload.get("pressed").and_then(|v| v.as_bool()).is_some() { Ok(()) } else { Err("missing key pressed state".into()) }
            } else { Err("unsupported key".into()) }
        }
        _ => Err("unsupported input action".into()),
    }
}

#[cfg(test)]
mod input_tests {
    use super::{
        encode_frame_jpeg, release_held_remote_inputs, track_remote_input,
        validate_input_payload,
    };
    use std::collections::HashMap;
    use xcap::Frame;

    #[test]
    fn encodes_a_persistent_recorder_frame_as_jpeg() {
        let frame = Frame::new(
            2,
            2,
            vec![
                255, 0, 0, 255, 0, 255, 0, 255,
                0, 0, 255, 255, 255, 255, 255, 255,
            ],
        );
        let jpeg = encode_frame_jpeg(frame).expect("frame should encode");
        assert!(jpeg.starts_with(&[0xFF, 0xD8]));
        let decoded = image::load_from_memory(&jpeg).expect("JPEG should decode");
        assert_eq!((decoded.width(), decoded.height()), (2, 2));
    }

    #[test]
    fn rejects_a_recorder_frame_with_an_invalid_pixel_buffer() {
        let frame = Frame::new(2, 2, vec![0; 4]);
        assert!(encode_frame_jpeg(frame).is_err());
    }

    #[test]
    fn tracks_pressed_inputs_and_removes_released_inputs() {
        let mut held = HashMap::new();
        let left_down = serde_json::json!({"action":"button","button":"left","pressed":true});
        let meta_down = serde_json::json!({"action":"key","key":"Meta","pressed":true});
        track_remote_input(&left_down, &mut held);
        track_remote_input(&meta_down, &mut held);
        assert_eq!(held.len(), 2);

        let left_up = serde_json::json!({"action":"button","button":"left","pressed":false});
        track_remote_input(&left_up, &mut held);
        assert_eq!(held.len(), 1);
        assert!(held.contains_key("key:Meta"));
    }

    #[test]
    fn clears_held_input_state_when_no_backend_remains() {
        let mut held = HashMap::new();
        track_remote_input(
            &serde_json::json!({"action":"key","key":"Shift","pressed":true}),
            &mut held,
        );
        release_held_remote_inputs(None, &mut held, None);
        assert!(held.is_empty());
    }

    #[test]
    fn accepts_normalized_pointer_and_known_button() {
        assert!(validate_input_payload(&serde_json::json!({"action":"move","x":0.5,"y":1.0})).is_ok());
        assert!(validate_input_payload(&serde_json::json!({"action":"button","button":"left","pressed":true})).is_ok());
        assert!(validate_input_payload(&serde_json::json!({"action":"button","button":"back","pressed":true})).is_ok());
        assert!(validate_input_payload(&serde_json::json!({"action":"button","button":"forward","pressed":false})).is_ok());
    }

    #[test]
    fn rejects_out_of_bounds_pointer_and_unknown_button() {
        assert!(validate_input_payload(&serde_json::json!({"action":"move","x":1.1,"y":0.5})).is_err());
        assert!(validate_input_payload(&serde_json::json!({"action":"button","button":"launch","pressed":true})).is_err());
    }

    #[test]
    fn rejects_oversized_or_control_text() {
        assert!(validate_input_payload(&serde_json::json!({"action":"text","value":"x".repeat(257)})).is_err());
        assert!(validate_input_payload(&serde_json::json!({"action":"text","value":"bad\ntext"})).is_err());
    }

    #[test]
    fn accepts_modifier_and_printable_shortcut_keys() {
        assert!(validate_input_payload(&serde_json::json!({"action":"key","key":"Meta","pressed":true})).is_ok());
        assert!(validate_input_payload(&serde_json::json!({"action":"key","key":"c","pressed":false})).is_ok());
        assert!(validate_input_payload(&serde_json::json!({"action":"key","key":"F11","pressed":true})).is_ok());
        assert!(validate_input_payload(&serde_json::json!({"action":"key","key":"CapsLock","pressed":false})).is_ok());
    }

    #[test]
    fn rejects_keys_without_press_state() {
        assert!(validate_input_payload(&serde_json::json!({"action":"key","key":"Enter"})).is_err());
        assert!(validate_input_payload(&serde_json::json!({"action":"key","key":"F20","pressed":true})).is_err());
    }

    #[test]
    fn pointer_actions_require_the_live_virtual_display_but_releases_do_not() {
        use super::remote_input_requires_virtual_display;

        assert!(remote_input_requires_virtual_display(
            &serde_json::json!({"action":"move","x":0.5,"y":0.5})
        ));
        assert!(remote_input_requires_virtual_display(
            &serde_json::json!({"action":"scroll","deltaY":1})
        ));
        assert!(remote_input_requires_virtual_display(
            &serde_json::json!({"action":"button","button":"left","pressed":true})
        ));
        assert!(!remote_input_requires_virtual_display(
            &serde_json::json!({"action":"button","button":"left","pressed":false})
        ));
        assert!(remote_input_requires_virtual_display(
            &serde_json::json!({"action":"key","key":"Escape","pressed":true})
        ));
        assert!(!remote_input_requires_virtual_display(
            &serde_json::json!({"action":"key","key":"Escape","pressed":false})
        ));
        assert!(remote_input_requires_virtual_display(
            &serde_json::json!({"action":"text","value":"typed text"})
        ));
    }
}

fn run_pairing(
    wss_url: &str,
    events: &Sender<PairEvent>,
    stop: &AtomicBool,
    control_enabled: &AtomicBool,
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
    let response = client.post(api.clone())
        .json(&serde_json::json!({}))
        .send().map_err(|e| format!("Pairing request failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Pairing server rejected the request (HTTP {}).", response.status()));
    }
    let pair: PairResponse = response.json().map_err(|e| format!("Invalid pairing response: {e}"))?;
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    let mut ice_config_url = api.clone();
    ice_config_url.set_path("/api/ice-config");
    let ice_servers = client.get(ice_config_url)
        .bearer_auth(&pair.host_token)
        .send()
        .ok()
        .filter(|response| response.status().is_success())
        .and_then(|response| response.json::<serde_json::Value>().ok())
        .and_then(|value| serde_json::from_value::<Vec<RTCIceServer>>(value["iceServers"].clone()).ok())
        .unwrap_or_else(|| vec![RTCIceServer {
            urls: vec!["stun:stun.l.google.com:19302".to_owned()],
            ..Default::default()
        }]);
    let webrtc_bridge = WebRtcBridge::new(ice_servers).ok();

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
        MaybeTlsStream::Plain(stream) => stream.set_read_timeout(Some(Duration::from_millis(20))),
        MaybeTlsStream::Rustls(stream) => stream.sock.set_read_timeout(Some(Duration::from_millis(20))),
        _ => Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "unsupported TLS stream")),
    };
    timeout_result.map_err(|e| format!("Could not configure signaling socket timeout: {e}"))?;
    socket.send(Message::Text(serde_json::json!({
        "type": "auth", "role": "host", "token": pair.host_token.clone()
    }).to_string().into())).map_err(|e| format!("Could not authenticate signaling socket: {e}"))?;

    let mut paired = false;
    let mut viewer_ready = false;
    let stream_active = Arc::new(AtomicBool::new(false));
    let capture_stop = Arc::new(AtomicBool::new(false));
    let worker_stop = capture_stop.clone();
    let worker_active = stream_active.clone();
    let (frame_tx, frame_rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        use std::sync::mpsc::RecvTimeoutError;

        let mut capture: Option<(xcap::VideoRecorder, xcap::FrameReceiver)> = None;
        let mut recorder_running = false;
        let mut retry_after = Instant::now();

        while !worker_stop.load(Ordering::Relaxed) {
            if !worker_active.load(Ordering::Relaxed) {
                if recorder_running {
                    if let Some((recorder, _)) = capture.as_ref() {
                        let _ = recorder.stop();
                    }
                    recorder_running = false;
                }
                thread::sleep(Duration::from_millis(25));
                continue;
            }

            if capture.is_none() {
                if Instant::now() < retry_after {
                    thread::sleep(Duration::from_millis(50));
                    continue;
                }

                match create_mirroweb_video_recorder() {
                    Ok(stream) => capture = Some(stream),
                    Err(error) => {
                        match frame_tx.try_send(Err(error)) {
                            Ok(()) | Err(TrySendError::Full(_)) => {}
                            Err(TrySendError::Disconnected(_)) => break,
                        }
                        retry_after = Instant::now() + Duration::from_secs(1);
                        continue;
                    }
                }
            }

            if !recorder_running {
                let start_result = capture
                    .as_ref()
                    .map(|(recorder, _)| recorder.start());
                match start_result {
                    Some(Ok(())) => recorder_running = true,
                    Some(Err(error)) => {
                        match frame_tx.try_send(Err(format!(
                            "Could not start the MirroWeb display stream: {error}"
                        ))) {
                            Ok(()) | Err(TrySendError::Full(_)) => {}
                            Err(TrySendError::Disconnected(_)) => break,
                        }
                        if let Some((recorder, _)) = capture.take() {
                            let _ = recorder.stop();
                        }
                        retry_after = Instant::now() + Duration::from_secs(1);
                        continue;
                    }
                    None => continue,
                }
            }

            let frame_result = match capture.as_ref() {
                Some((_, receiver)) => receiver.recv_timeout(Duration::from_millis(100)),
                None => continue,
            };

            match frame_result {
                Ok(frame) => {
                    let encoded = encode_frame_jpeg(frame);
                    match frame_tx.try_send(encoded) {
                        Ok(()) | Err(TrySendError::Full(_)) => {}
                        Err(TrySendError::Disconnected(_)) => break,
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    if let Some((recorder, _)) = capture.take() {
                        let _ = recorder.stop();
                    }
                    recorder_running = false;
                    match frame_tx.try_send(Err(
                        "The MirroWeb display capture stream disconnected; reconnecting…".to_owned()
                    )) {
                        Ok(()) | Err(TrySendError::Full(_)) => {}
                        Err(TrySendError::Disconnected(_)) => break,
                    }
                    retry_after = Instant::now() + Duration::from_millis(750);
                }
            }
        }

        if let Some((recorder, _)) = capture.take() {
            let _ = recorder.stop();
        }
    });
    struct CaptureWorkerGuard(Arc<AtomicBool>);
    impl Drop for CaptureWorkerGuard {
        fn drop(&mut self) { self.0.store(true, Ordering::Relaxed); }
    }
    let _capture_worker_guard = CaptureWorkerGuard(capture_stop);
    let mut last_capture_error = Instant::now() - Duration::from_secs(10);
    let mut input_backend: Option<Enigo> = None;
    let mut held_remote_inputs: HashMap<String, serde_json::Value> = HashMap::new();
    let mut input_backend_attempted = false;
    let mut last_input_event = Instant::now() - Duration::from_secs(1);
    let mut target_display_bounds: Option<DisplayBounds> = None;
    let mut last_display_bounds_refresh = Instant::now() - Duration::from_secs(3);
    let mut last_control_state: Option<bool> = None;
    loop {
        if let Some(bridge) = webrtc_bridge.as_ref() {
            while let Some(signal) = bridge.try_recv_signal() {
                socket.send(Message::Text(signal.to_string().into()))
                    .map_err(|e| format!("Could not send WebRTC signaling response: {e}"))?;
            }
        }
        if !control_enabled.load(Ordering::Relaxed) {
            release_held_remote_inputs(
                input_backend.as_mut(),
                &mut held_remote_inputs,
                target_display_bounds,
            );
            input_backend = None;
            input_backend_attempted = false;
        }
        if stop.load(Ordering::Relaxed) {
            release_held_remote_inputs(
                input_backend.as_mut(),
                &mut held_remote_inputs,
                target_display_bounds,
            );
            let _ = socket.close(None);
            return Ok(());
        }

        if viewer_ready {
            let enabled = control_enabled.load(Ordering::Relaxed);
            if last_control_state != Some(enabled) {
                let status = serde_json::json!({ "type": "control-status", "payload": { "enabled": enabled, "platform": std::env::consts::OS } });
                socket.send(Message::Text(status.to_string().into()))
                    .map_err(|e| format!("Could not update viewer control status: {e}"))?;
                last_control_state = Some(enabled);
            }
        } else {
            last_control_state = None;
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
                    stream_active.store(true, Ordering::Relaxed);
                } else if msg["type"] == "offer" {
                    if let (Some(bridge), Some(payload)) = (webrtc_bridge.as_ref(), msg.get("payload")) {
                        if let Err(error) = bridge.submit_offer(payload) {
                            events.send(PairEvent::StreamStatus(format!("WebRTC negotiation could not start: {error}"))).ok();
                        }
                    }
                } else if msg["type"] == "webrtc-error" {
                    let detail = msg["payload"]["message"].as_str().unwrap_or("unknown negotiation error");
                    events.send(PairEvent::StreamStatus(format!("WebRTC negotiation failed: {detail}"))).ok();
                } else if msg["type"] == "peer-closed" {
                    if let Some(bridge) = webrtc_bridge.as_ref() {
                        bridge.close_peer();
                    }
                    viewer_ready = false;
                    stream_active.store(false, Ordering::Relaxed);
                    release_held_remote_inputs(
                        input_backend.as_mut(),
                        &mut held_remote_inputs,
                        target_display_bounds,
                    );
                    events.send(PairEvent::StreamStatus("Browser disconnected. Screen capture paused.".into())).ok();
                    input_backend = None;
                    input_backend_attempted = false;
                } else if msg["type"] == "input" && control_enabled.load(Ordering::Relaxed) {
                    if let Some(payload) = msg.get("payload") {
                        let is_pointer_move = payload["action"] == "move";
                        let needs_virtual_display = remote_input_requires_virtual_display(payload);
                        let is_pointer_press = payload["action"] == "button"
                            && payload["pressed"].as_bool() == Some(true);
                        if !is_pointer_move || last_input_event.elapsed() >= Duration::from_millis(4) {
                            if is_pointer_move {
                                last_input_event = Instant::now();
                            }
                            if input_backend.is_none() && !input_backend_attempted {
                                input_backend_attempted = true;
                                match Enigo::new(&Settings::default()) {
                                    Ok(backend) => input_backend = Some(backend),
                                    Err(error) => { events.send(PairEvent::StreamStatus(format!("Remote control permission unavailable: {error}. On macOS, allow MirroWeb in System Settings → Privacy & Security → Accessibility."))).ok(); },
                                }
                            }

                            // Cursor motion uses a short-lived geometry cache. Clicks and
                            // scrolling re-check the monitor immediately before acting, so
                            // a disconnected MirroWeb output can never redirect input to a
                            // remaining physical display.
                            if needs_virtual_display
                                && (!is_pointer_move
                                    || last_display_bounds_refresh.elapsed() >= Duration::from_secs(2))
                            {
                                last_display_bounds_refresh = Instant::now();
                                match mirroweb_display_bounds() {
                                    Ok(bounds) => target_display_bounds = Some(bounds),
                                    Err(error) => {
                                        target_display_bounds = None;
                                        events.send(PairEvent::StreamStatus(format!(
                                            "MirroWeb virtual display unavailable; pointer input paused: {error}"
                                        ))).ok();
                                    }
                                }
                            }

                            if let Some(backend) = input_backend.as_mut() {
                                if !needs_virtual_display || target_display_bounds.is_some() {
                                    if let Err(error) =
                                        apply_remote_input(backend, payload, target_display_bounds)
                                    {
                                        events.send(PairEvent::StreamStatus(format!("Remote input rejected: {error}"))).ok();
                                    } else {
                                        track_remote_input(payload, &mut held_remote_inputs);
                                    }
                                } else if is_pointer_press {
                                    // Ignore a new press if the virtual display vanished.
                                }
                            }
                        }
                    }
                }
            }
            Ok(Message::Close(frame)) => {
                release_held_remote_inputs(
                    input_backend.as_mut(),
                    &mut held_remote_inputs,
                    target_display_bounds,
                );
                if frame.as_ref().is_some_and(|frame| frame.reason.to_string() == "session_expired") {
                    return Err("Pairing session expired. Generate a new code.".to_owned());
                }
                break;
            },
            Ok(Message::Ping(data)) => socket.send(Message::Pong(data)).map_err(|e| e.to_string())?,
            Ok(_) => {}
            Err(WsError::Io(error)) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(error) => {
                release_held_remote_inputs(
                    input_backend.as_mut(),
                    &mut held_remote_inputs,
                    target_display_bounds,
                );
                return Err(format!("Signaling socket error: {error}"));
            },
        }

        if paired && viewer_ready {
            match frame_rx.try_recv() {
                Ok(Ok(frame)) => {
                    if !webrtc_bridge.as_ref().is_some_and(|bridge| bridge.try_send_frame(&frame)) {
                        socket.send(Message::Binary(frame.into()))
                            .map_err(|e| format!("Could not send screen frame: {e}"))?;
                    }
                }
                Ok(Err(error)) => {
                    if last_capture_error.elapsed() >= Duration::from_secs(5) {
                        events.send(PairEvent::StreamStatus(error)).ok();
                        last_capture_error = Instant::now();
                    }
                }
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => {}
            }
        } else {
            let _ = frame_rx.try_recv();
        }
    }
    Ok(())
}
