#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod connection;
mod display;
mod webrtc_bridge;
mod video_encoder;

use eframe::egui;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver},
        Arc,
    },
    thread,
};

const APP_NAME: &str = "MirroWeb Host";
const DEFAULT_SIGNALING_URL: &str = "wss://mirroweb.onrender.com";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct HostConfig {
    device_name: String,
    signaling_url: String,
}

impl Default for HostConfig {
    fn default() -> Self {
        Self {
            device_name: default_device_name(),
            signaling_url: DEFAULT_SIGNALING_URL.to_owned(),
        }
    }
}

fn default_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "My computer".to_owned())
}

fn config_path() -> Option<PathBuf> {
    dirs::config_dir().map(|base| base.join("mirroweb").join("config.json"))
}

fn load_config() -> HostConfig {
    let mut config = config_path()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<HostConfig>(&raw).ok())
        .unwrap_or_default();
    if config.signaling_url.trim().is_empty() {
        config.signaling_url = DEFAULT_SIGNALING_URL.to_owned();
    }
    config
}

fn save_config(config: &HostConfig) -> Result<(), String> {
    if config.device_name.trim().is_empty() {
        return Err("Enter a name for this computer.".to_owned());
    }
    validate_signaling_url(&config.signaling_url)?;

    let path = config_path()
        .ok_or_else(|| "Could not locate the system config directory.".to_owned())?;
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid config path.".to_owned())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Could not create config directory: {error}"))?;

    let serialized = serde_json::to_vec_pretty(config)
        .map_err(|error| format!("Could not serialize settings: {error}"))?;
    fs::write(&path, serialized)
        .map_err(|error| format!("Could not write settings: {error}"))
}

fn validate_signaling_url(value: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Ok(());
    }

    let parsed = url::Url::parse(value.trim())
        .map_err(|_| "Enter a valid secure WebSocket URL (wss://...).".to_owned())?;

    if parsed.scheme() != "wss" || parsed.host_str().is_none() {
        return Err("The signaling address must use wss:// and include a host.".to_owned());
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Do not put credentials in the signaling URL.".to_owned());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Do not put tokens or fragments in the signaling URL.".to_owned());
    }

    Ok(())
}

type CaptureResult = Result<(u32, u32, String, Vec<u8>), String>;

fn capture_screen_data() -> CaptureResult {
    let frame = display::capture_target_display()?;
    Ok((frame.width, frame.height, frame.name, frame.rgba))
}

#[cfg(target_os = "windows")]
fn start_virtual_display_controller() -> Result<std::process::Child, String> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let host_exe = std::env::current_exe()
        .map_err(|error| format!("Could not locate MirroWeb Host: {error}"))?;
    let host_dir = host_exe
        .parent()
        .ok_or_else(|| "Could not locate the MirroWeb Host installation folder.".to_owned())?;

    let candidates = [
        host_dir.join("MirroWebDisplayControl.exe"),
        host_dir.join("windows-driver").join("out").join("MirroWebDisplayControl.exe"),
        host_dir
            .join("..")
            .join("..")
            .join("windows-driver")
            .join("out")
            .join("MirroWebDisplayControl.exe"),
    ];
    let controller_path = candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            "MirroWebDisplayControl.exe is missing. Reinstall the complete MirroWeb Windows package."
                .to_owned()
        })?;

    let mut child = Command::new(&controller_path)
        .arg("--service")
        .arg(std::process::id().to_string())
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start the MirroWeb display controller: {error}"))?;

    // Allow time for the Windows UAC consent prompt and subsequent PnP/IddCx monitor startup.
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut monitor_enumerated = false;
    let mut next_topology_attempt = Instant::now();
    let mut last_display_error =
        "Windows has not enumerated the MirroWeb virtual monitor yet.".to_owned();

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let diagnostics = read_display_controller_output(&mut child);
                return Err(format!(
                    "MirroWebDisplayControl.exe exited before Windows exposed the virtual monitor ({status}).{diagnostics} Check the driver's installation/signature and the MirroWeb device status in Device Manager."
                ));
            }
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Could not monitor the MirroWeb display controller: {error}"));
            }
        }

        // SwDeviceCreate's callback only confirms PnP enumeration of the software
        // device; the IDD may not have started or reported its monitor yet. Reapply
        // Extend at a bounded interval until MirroWeb is visible as an active output.
        if !monitor_enumerated && Instant::now() >= next_topology_attempt {
            match display::enable_extended_topology() {
                Ok(()) => match display::mirroweb_display_bounds() {
                    Ok(_) => monitor_enumerated = true,
                    Err(error) => {
                        last_display_error = error;
                        next_topology_attempt = Instant::now() + Duration::from_secs(1);
                    }
                },
                Err(error) => {
                    last_display_error = error;
                    next_topology_attempt = Instant::now() + Duration::from_secs(1);
                }
            }
        }

        if monitor_enumerated {
            match display::verify_mirroweb_capture_ready() {
                Ok(()) => return Ok(child),
                Err(error) => {
                    last_display_error = error;
                    if display::mirroweb_display_bounds().is_err() {
                        monitor_enumerated = false;
                        next_topology_attempt = Instant::now() + Duration::from_secs(1);
                    }
                }
            }
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let status = child.wait().ok();
            let diagnostics = read_display_controller_output(&mut child);
            return Err(format!(
                "Windows could not prepare the MirroWeb extended display within 60 seconds (controller exit: {}).{diagnostics} {last_display_error}",
                status.map(|value| value.to_string()).unwrap_or_else(|| "unknown".to_owned())
            ));
        }

        thread::sleep(Duration::from_millis(200));
    }
}


#[cfg(target_os = "windows")]
fn append_display_controller_stream<T: std::io::Read>(
    label: &str,
    stream: Option<T>,
    diagnostics: &mut String,
) {
    if let Some(mut stream) = stream {
        let mut output = String::new();
        if stream.read_to_string(&mut output).is_ok() && !output.trim().is_empty() {
            diagnostics.push_str(&format!(" Controller {label}: {}", output.trim()));
        }
    }
}

#[cfg(target_os = "windows")]
fn read_display_controller_output(child: &mut std::process::Child) -> String {
    let mut diagnostics = String::new();
    append_display_controller_stream("stdout", child.stdout.take(), &mut diagnostics);
    append_display_controller_stream("stderr", child.stderr.take(), &mut diagnostics);
    diagnostics
}

struct MirroWebHost {
    config: HostConfig,
    status: String,
    saved: bool,
    preview: Option<egui::TextureHandle>,
    preview_info: String,
    capture_pending: bool,
    capture_receiver: Option<Receiver<CaptureResult>>,
    connection_receiver: Option<Receiver<connection::PairEvent>>,
    stop_signal: Option<Arc<AtomicBool>>,
    pairing_pending: bool,
    connected: bool,
    passcode: String,
    remote_control_enabled: bool,
    control_signal: Arc<AtomicBool>,
    #[cfg(target_os = "windows")]
    display_controller: Option<std::process::Child>,
    #[cfg(target_os = "windows")]
    display_start_receiver: Option<Receiver<Result<std::process::Child, String>>>,
    #[cfg(target_os = "windows")]
    display_start_pending: bool,
}

impl Default for MirroWebHost {
    fn default() -> Self {
        Self {
            config: load_config(),
            status: String::new(),
            saved: false,
            preview: None,
            preview_info: String::new(),
            capture_pending: false,
            capture_receiver: None,
            connection_receiver: None,
            stop_signal: None,
            pairing_pending: false,
            connected: false,
            passcode: String::new(),
            remote_control_enabled: false,
            control_signal: Arc::new(AtomicBool::new(false)),
            #[cfg(target_os = "windows")]
            display_controller: None,
            #[cfg(target_os = "windows")]
            display_start_receiver: None,
            #[cfg(target_os = "windows")]
            display_start_pending: false,
        }
    }
}

impl MirroWebHost {
    fn save(&mut self) {
        self.saved = false;
        match save_config(&self.config) {
            Ok(()) => {
                self.saved = true;
                self.status = "Settings saved.".to_owned();
            }
            Err(error) => self.status = error,
        }
    }

    fn start_pairing(&mut self, ctx: &egui::Context) {
        if self.pairing_pending { return; }

        #[cfg(target_os = "windows")]
        {
            if self.display_start_pending { return; }

            let controller_status = self
                .display_controller
                .as_mut()
                .map(|controller| controller.try_wait());
            match controller_status {
                Some(Ok(None)) => {
                    match display::prepare_mirroweb_extended_display() {
                        Ok(_) => {
                            self.begin_pairing_connection(ctx);
                            return;
                        }
                        Err(error) => {
                            // A live helper without a usable extended display is stale.
                            // Remove its software device and report the actual activation error.
                            if let Some(mut controller) = self.display_controller.take() {
                                let _ = controller.kill();
                                let _ = controller.wait();
                            }
                            self.status = format!(
                                "The existing MirroWeb display could not be reactivated: {error}"
                            );
                            return;
                        }
                    }
                }
                Some(Ok(Some(_))) => self.display_controller = None,
                Some(Err(error)) => {
                    if let Some(mut controller) = self.display_controller.take() {
                        let _ = controller.kill();
                        let _ = controller.wait();
                    }
                    self.status = format!("Could not check the virtual display controller: {error}");
                    return;
                }
                None => {}
            }

            let (tx, rx) = mpsc::channel();
            self.display_start_receiver = Some(rx);
            self.display_start_pending = true;
            self.passcode.clear();
            self.status = "Starting the MirroWeb virtual display in Windows…".to_owned();

            let repaint = ctx.clone();
            thread::spawn(move || {
                let result = start_virtual_display_controller();
                let _ = tx.send(result);
                repaint.request_repaint();
            });
            return;
        }

        #[cfg(not(target_os = "windows"))]
        self.begin_pairing_connection(ctx);
    }

    fn begin_pairing_connection(&mut self, ctx: &egui::Context) {
        if self.pairing_pending { return; }
        if let Err(error) = validate_signaling_url(&self.config.signaling_url) {
            self.status = error;
            return;
        }
        if self.config.signaling_url.trim().is_empty() {
            self.status = "The built-in signaling endpoint is unavailable.".to_owned();
            return;
        }

        let (tx, rx) = mpsc::channel();
        self.connection_receiver = Some(rx);
        let stop = Arc::new(AtomicBool::new(false));
        self.stop_signal = Some(stop.clone());
        self.pairing_pending = true;
        self.passcode.clear();
        self.status = "Requesting a one-time passcode…".to_owned();
        let url = self.config.signaling_url.clone();
        let repaint = ctx.clone();
        let control_signal = self.control_signal.clone();
        thread::spawn(move || connection::pair_and_wait(&url, tx, repaint, stop, control_signal));
    }

    #[cfg(target_os = "windows")]
    fn collect_display_controller(&mut self, ctx: &egui::Context) {
        let result = self.display_start_receiver.as_ref().and_then(|receiver| {
            match receiver.try_recv() {
                Ok(result) => Some(result),
                Err(mpsc::TryRecvError::Empty) => None,
                Err(mpsc::TryRecvError::Disconnected) => Some(Err(
                    "The virtual display startup worker stopped unexpectedly.".to_owned()
                )),
            }
        });

        if let Some(result) = result {
            self.display_start_receiver = None;
            self.display_start_pending = false;
            match result {
                Ok(controller) => {
                    self.display_controller = Some(controller);
                    self.status = "MirroWeb virtual display ready. Requesting a pairing code…".to_owned();
                    self.begin_pairing_connection(ctx);
                }
                Err(error) => self.status = error,
            }
        }

        if self.display_start_pending {
            ctx.request_repaint_after(std::time::Duration::from_millis(100));
        }
    }

    fn pairing_start_pending(&self) -> bool {
        #[cfg(target_os = "windows")]
        {
            self.pairing_pending || self.display_start_pending
        }
        #[cfg(not(target_os = "windows"))]
        {
            self.pairing_pending
        }
    }

    fn collect_connection(&mut self, ctx: &egui::Context) {
        let event = self.connection_receiver.as_ref().and_then(|rx| match rx.try_recv() {
            Ok(event) => Some(event),
            Err(mpsc::TryRecvError::Empty) => None,
            Err(mpsc::TryRecvError::Disconnected) => Some(connection::PairEvent::Failed("Connection worker stopped.".into())),
        });
        if let Some(event) = event {
            match event {
                connection::PairEvent::Passcode(code) => { self.passcode = code; self.status = "Waiting for browser to redeem the code…".into(); }
                connection::PairEvent::Connected => { self.connected = true; self.status = "Browser paired. Waiting for viewer…".into(); }
                connection::PairEvent::StreamStatus(message) => { self.status = message; }
                connection::PairEvent::Failed(error) => { self.connected = false; self.status = error; self.pairing_pending = false; self.connection_receiver = None; self.stop_signal = None; }
                connection::PairEvent::Closed => { self.connected = false; self.status = "Session stopped.".into(); self.pairing_pending = false; self.connection_receiver = None; self.stop_signal = None; }
            }
        }
        if self.pairing_pending {
            ctx.request_repaint_after(std::time::Duration::from_millis(250));
        }
    }

    fn stop_session(&mut self) {
        if let Some(stop) = &self.stop_signal {
            stop.store(true, Ordering::Relaxed);
            self.status = "Stopping screen sharing…".to_owned();
        }
    }

    fn start_capture(&mut self, ctx: &egui::Context) {
        if self.capture_pending {
            return;
        }

        let (sender, receiver) = mpsc::channel();
        self.capture_receiver = Some(receiver);
        self.capture_pending = true;
        self.preview_info = "Capturing screen…".to_owned();

        let repaint_context = ctx.clone();
        thread::spawn(move || {
            let result = capture_screen_data();
            let _ = sender.send(result);
            repaint_context.request_repaint();
        });
    }

    fn collect_capture(&mut self, ctx: &egui::Context) {
        let result = self.capture_receiver.as_ref().and_then(|receiver| {
            match receiver.try_recv() {
                Ok(result) => Some(result),
                Err(mpsc::TryRecvError::Empty) => None,
                Err(mpsc::TryRecvError::Disconnected) => {
                    Some(Err("The screen capture worker stopped unexpectedly.".to_owned()))
                }
            }
        });

        if let Some(result) = result {
            self.capture_receiver = None;
            self.capture_pending = false;

            match result {
                Ok((width, height, display_name, pixels)) => {
                    let color_image = egui::ColorImage::from_rgba_unmultiplied(
                        [width as usize, height as usize],
                        &pixels,
                    );
                    self.preview = Some(ctx.load_texture(
                        "local-screen-preview",
                        color_image,
                        egui::TextureOptions::LINEAR,
                    ));
                    self.preview_info = format!("{display_name} — {width} × {height}");
                }
                Err(error) => self.preview_info = error,
            }
        } else if self.capture_pending {
            ctx.request_repaint_after(std::time::Duration::from_millis(100));
        }
    }
}

impl eframe::App for MirroWebHost {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.collect_capture(ctx);
        #[cfg(target_os = "windows")]
        self.collect_display_controller(ctx);
        self.collect_connection(ctx);

        egui::CentralPanel::default()
            .frame(
                egui::Frame::new()
                    .fill(egui::Color32::from_rgb(13, 14, 16))
                    .inner_margin(egui::Margin::same(28)),
            )
            .show(ctx, |ui| {
                ui.set_max_width(560.0);
                ui.add_space(4.0);
                ui.heading(APP_NAME);
                ui.add_space(20.0);

                ui.horizontal(|ui| {
                    ui.label("Connection");
                    ui.add_space(12.0);
                    let (dot, label) = if self.connected { (egui::Color32::from_rgb(45, 145, 85), "Connected") } else { (egui::Color32::from_rgb(130, 130, 130), "Not connected") };
                    ui.colored_label(dot, "●");
                    ui.label(label);
                });

                ui.add_space(22.0);
                ui.separator();
                ui.add_space(18.0);

                ui.label("Computer name");
                ui.add_space(5.0);
                let name_changed = ui
                    .add(
                        egui::TextEdit::singleline(&mut self.config.device_name)
                            .desired_width(f32::INFINITY)
                            .hint_text("My computer"),
                    )
                    .changed();
                if name_changed {
                    self.saved = false;
                    self.status.clear();
                }

                ui.add_space(16.0);
                ui.label("Signaling server");
                ui.small("MirroWeb connects to its secure hosted service automatically. No server URL or secret is required.");

                ui.add_space(18.0);
                ui.horizontal(|ui| {
                    let control_changed = ui.checkbox(&mut self.remote_control_enabled, "Allow remote mouse and keyboard").changed();
                    if control_changed {
                        self.control_signal.store(self.remote_control_enabled, Ordering::Relaxed);
                    }
                });
                ui.small("Remote control stays off until you explicitly enable it here. macOS may ask for Accessibility permission.");
                ui.add_space(10.0);
                ui.horizontal(|ui| {
                    if ui.add_enabled(!self.pairing_start_pending(), egui::Button::new("Generate pairing code")).clicked() {
                        self.start_pairing(ctx);
                    }
                    if self.pairing_start_pending() {
                        ui.spinner();
                        if self.pairing_pending && ui.button("Stop session").clicked() {
                            self.stop_session();
                        }
                    }
                });
                if !self.passcode.is_empty() {
                    ui.add_space(8.0);
                    ui.heading(&self.passcode);
                    ui.small("Enter this one-time code in the MirroWeb website. It expires after five minutes.");
                }
                if ui.button("Save settings").clicked() {
                    self.save();
                }

                if !self.status.is_empty() {
                    ui.add_space(10.0);
                    let color = if self.saved {
                        egui::Color32::from_rgb(45, 115, 70)
                    } else {
                        egui::Color32::from_rgb(105, 105, 105)
                    };
                    ui.colored_label(color, &self.status);
                }

                ui.add_space(20.0);
                ui.separator();
                ui.add_space(14.0);
                ui.horizontal(|ui| {
                    ui.label("Local screen preview");
                    ui.add_space(8.0);
                    if ui
                        .add_enabled(!self.capture_pending, egui::Button::new("Capture screen"))
                        .clicked()
                    {
                        self.start_capture(ctx);
                    }
                    if self.capture_pending {
                        ui.spinner();
                    }
                });
                ui.small("Local preview is manual. During an authenticated remote session, compressed frames are sent to the paired browser.");
                if !self.preview_info.is_empty() {
                    ui.add_space(8.0);
                    ui.small(&self.preview_info);
                }
                if let Some(texture) = &self.preview {
                    ui.add_space(8.0);
                    ui.add(
                        egui::Image::new(texture)
                            .max_size(egui::vec2(500.0, 300.0)),
                    );
                }

                ui.add_space(20.0);
                ui.separator();
                ui.add_space(12.0);
                ui.label("Screen streaming");
                ui.small(if self.remote_control_enabled { "Remote input is enabled for the paired viewer. Turn this off at any time to revoke control." } else { "Remote input is disabled. Enable the consent switch above to allow mouse and keyboard events." });
            });
    }
}

fn main() -> eframe::Result<()> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title(APP_NAME)
            .with_inner_size([640.0, 760.0])
            .with_min_inner_size([500.0, 520.0]),
        ..Default::default()
    };

    eframe::run_native(
        APP_NAME,
        options,
        Box::new(|creation_context| {
            let mut visuals = egui::Visuals::dark();
            visuals.panel_fill = egui::Color32::from_rgb(13, 14, 16);
            visuals.window_fill = egui::Color32::from_rgb(20, 21, 23);
            visuals.widgets.noninteractive.bg_fill = egui::Color32::from_rgb(24, 25, 27);
            visuals.widgets.inactive.bg_fill = egui::Color32::from_rgb(35, 34, 31);
            visuals.widgets.inactive.fg_stroke.color = egui::Color32::from_rgb(225, 222, 215);
            visuals.widgets.hovered.bg_fill = egui::Color32::from_rgb(73, 62, 43);
            visuals.widgets.hovered.fg_stroke.color = egui::Color32::from_rgb(248, 241, 226);
            visuals.widgets.active.bg_fill = egui::Color32::from_rgb(143, 113, 65);
            visuals.widgets.active.fg_stroke.color = egui::Color32::from_rgb(255, 250, 240);
            visuals.selection.bg_fill = egui::Color32::from_rgb(126, 97, 54);
            visuals.selection.stroke.color = egui::Color32::from_rgb(245, 229, 198);
            creation_context.egui_ctx.set_visuals(visuals);
            Ok(Box::new(MirroWebHost::default()))
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::{save_config, validate_signaling_url, HostConfig, DEFAULT_SIGNALING_URL};
    #[cfg(target_os = "windows")]
    #[test]
    fn captures_both_display_controller_output_streams() {
        use std::io::Cursor;

        let mut diagnostics = String::new();
        super::append_display_controller_stream(
            "stdout",
            Some(Cursor::new(b"virtual display device created\n".to_vec())),
            &mut diagnostics,
        );
        super::append_display_controller_stream(
            "stderr",
            Some(Cursor::new(b"device start failed\n".to_vec())),
            &mut diagnostics,
        );

        assert_eq!(
            diagnostics,
            " Controller stdout: virtual display device created Controller stderr: device start failed"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn ignores_empty_display_controller_output_streams() {
        use std::io::Cursor;

        let mut diagnostics = String::new();
        super::append_display_controller_stream(
            "stdout",
            Some(Cursor::new(b"  \n".to_vec())),
            &mut diagnostics,
        );
        super::append_display_controller_stream::<Cursor<Vec<u8>>>(
            "stderr",
            None,
            &mut diagnostics,
        );

        assert!(diagnostics.is_empty());
    }


    #[test]
    fn accepts_empty_server_until_configured() {
        assert!(validate_signaling_url("").is_ok());
    }

    #[test]
    fn accepts_secure_websocket_url() {
        assert!(validate_signaling_url("wss://signal.example.com/socket").is_ok());
    }

    #[test]
    fn rejects_plain_websocket_url() {
        assert!(validate_signaling_url("ws://signal.example.com").is_err());
    }

    #[test]
    fn rejects_credentials_in_url() {
        assert!(validate_signaling_url("wss://user:secret@signal.example.com").is_err());
    }

    #[test]
    fn rejects_query_tokens_in_url() {
        assert!(validate_signaling_url("wss://signal.example.com/socket?token=secret").is_err());
    }

    #[test]
    fn rejects_blank_computer_name_before_writing() {
        let config = HostConfig {
            device_name: "   ".to_owned(),
            signaling_url: DEFAULT_SIGNALING_URL.to_owned(),
        };
        assert!(save_config(&config).is_err());
    }

    #[test]
    fn host_config_does_not_persist_shared_secrets() {
        let config = HostConfig {
            device_name: "Test Mac".to_owned(),
            signaling_url: "wss://signal.example.com/ws".to_owned(),
        };
        let encoded = serde_json::to_string(&config).unwrap();
        assert!(!encoded.contains("host_secret"));
    }

    #[test]
    fn rejects_insecure_or_malformed_signaling_addresses() {
        for value in [
            "http://signal.example.com",
            "ws://signal.example.com",
            "wss://",
            "wss://signal.example.com/path#fragment",
            "wss://signal.example.com/path?token=abc",
        ] {
            assert!(validate_signaling_url(value).is_err(), "accepted {value}");
        }
    }

    #[test]
    fn accepts_wss_with_custom_port_and_path() {
        assert!(validate_signaling_url("wss://signal.example.com:9443/remote/ws").is_ok());
    }
}
