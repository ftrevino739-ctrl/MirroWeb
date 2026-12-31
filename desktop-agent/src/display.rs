use xcap::{FrameReceiver, Monitor, VideoRecorder};
#[cfg(any(target_os = "windows", target_os = "macos"))]
use xcap::VideoRecorderOptions;

/// The EDID/friendly name that the MirroWeb IddCx driver must expose to Windows.
pub const MIRROWEB_DISPLAY_NAME: &str = "MirroWeb";

/// Ask Windows to activate the extended-desktop topology after the MirroWeb
/// indirect display adapter has reported its virtual monitor.
#[cfg(target_os = "windows")]
pub fn enable_extended_topology() -> Result<(), String> {
    use std::ffi::c_void;
    use std::ptr::null_mut;

    const SDC_TOPOLOGY_EXTEND: u32 = 0x0000_0004;
    const SDC_APPLY: u32 = 0x0000_0080;
    // Do not persist this temporary virtual-monitor topology in the user's
    // display database. Windows can restore its previous layout when the
    // MirroWeb software device is removed with the Host process.
    const FLAGS: u32 = SDC_TOPOLOGY_EXTEND | SDC_APPLY;

    #[link(name = "user32")]
    extern "system" {
        fn SetDisplayConfig(
            num_path_array_elements: u32,
            path_array: *mut c_void,
            num_mode_info_array_elements: u32,
            mode_info_array: *mut c_void,
            flags: u32,
        ) -> i32;
    }

    let result = unsafe {
        SetDisplayConfig(0, null_mut(), 0, null_mut(), FLAGS)
    };

    if result != 0 {
        return Err(format!(
            "Windows could not activate the extended-desktop topology (SetDisplayConfig error {result}). Open Settings > System > Display and choose Extend these displays, then start MirroWeb again."
        ));
    }

    Ok(())
}

/// A frame captured from one display exposed by the host operating system.
pub struct CapturedDisplay {
    pub width: u32,
    pub height: u32,
    pub name: String,
    pub rgba: Vec<u8>,
}

/// Pixel-space bounds of the virtual desktop output represented by the browser session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DisplayBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl DisplayBounds {
    /// Convert normalized browser coordinates into global Windows desktop coordinates.
    pub fn point_from_normalized(self, x: f64, y: f64) -> Result<(i32, i32), String> {
        if self.width == 0
            || self.height == 0
            || !x.is_finite()
            || !y.is_finite()
            || !(0.0..=1.0).contains(&x)
            || !(0.0..=1.0).contains(&y)
        {
            return Err("Invalid virtual display bounds or pointer coordinates.".to_owned());
        }

        let offset_x = ((self.width - 1) as f64 * x).round() as i32;
        let offset_y = ((self.height - 1) as f64 * y).round() as i32;
        let screen_x = self.x.checked_add(offset_x)
            .ok_or_else(|| "Virtual display x coordinate overflowed.".to_owned())?;
        let screen_y = self.y.checked_add(offset_y)
            .ok_or_else(|| "Virtual display y coordinate overflowed.".to_owned())?;
        Ok((screen_x, screen_y))
    }
}

/// Abstraction boundary for the Windows virtual display and development capture backends.
pub trait DisplayBackend: Send + Sync {
    fn capture_target(&self) -> Result<CapturedDisplay, String>;
}

/// Find the output that Windows exposes as the MirroWeb virtual display.
fn find_target_monitor() -> Result<Monitor, String> {
    let monitors = Monitor::all()
        .map_err(|error| format!("Could not list displays: {error}"))?;

    #[cfg(target_os = "windows")]
    let monitor = monitors
        .into_iter()
        .find(|monitor| {
            monitor
                .friendly_name()
                .map(|name| is_mirroweb_display_name(&name))
                .unwrap_or(false)
        })
        .ok_or_else(|| {
            format!(
                "{MIRROWEB_DISPLAY_NAME} is not connected. Install and start the MirroWeb virtual display driver; the physical monitor will not be streamed as a fallback."
            )
        })?;

    // Non-Windows builds remain available for development/CI only. Windows is the
    // supported Host platform and always requires the named virtual monitor above.
    #[cfg(not(target_os = "windows"))]
    let monitor = {
        let primary_index = monitors
            .iter()
            .position(|monitor| monitor.is_primary().unwrap_or(false));
        match primary_index {
            Some(index) => monitors.into_iter().nth(index),
            None => monitors.into_iter().next(),
        }
        .ok_or_else(|| "No display was detected.".to_owned())?
    };

    Ok(monitor)
}

/// Create a persistent capture stream for the MirroWeb virtual monitor.
///
/// XCap's Windows video recorder uses DXGI Desktop Duplication. The recorder
/// remains attached to this HMONITOR and supplies a bounded stream of new
/// frames instead of creating a new screenshot session for every frame.
pub fn create_mirroweb_video_recorder() -> Result<(VideoRecorder, FrameReceiver), String> {
    let monitor = find_target_monitor()?;

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let recorder = monitor.video_recorder_with_options(
        VideoRecorderOptions::default().fps(30).channel_capacity(1),
    );

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let recorder = monitor.video_recorder();

    recorder.map_err(|error| format!("Could not open the MirroWeb display capture stream: {error}"))
}

/// Prove that the named MirroWeb output can deliver a real DXGI frame before pairing.
pub fn verify_mirroweb_capture_ready() -> Result<(), String> {
    use std::time::Duration;

    let (recorder, receiver) = create_mirroweb_video_recorder()?;
    recorder
        .start()
        .map_err(|error| format!("Could not start MirroWeb DXGI capture: {error}"))?;

    let frame_result = receiver.recv_timeout(Duration::from_secs(5));
    let stop_result = recorder.stop();

    let frame = frame_result.map_err(|error| match error {
        std::sync::mpsc::RecvTimeoutError::Timeout => {
            "DXGI did not deliver a frame from the MirroWeb virtual monitor within five seconds.".to_owned()
        }
        std::sync::mpsc::RecvTimeoutError::Disconnected => {
            "The MirroWeb DXGI capture stream disconnected before its first frame.".to_owned()
        }
    })?;

    stop_result.map_err(|error| {
        format!("Could not stop the MirroWeb DXGI capture preflight cleanly: {error}")
    })?;

    let expected_bytes = (frame.width as usize)
        .checked_mul(frame.height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "The MirroWeb capture frame dimensions overflowed.".to_owned())?;

    if frame.width == 0 || frame.height == 0 || frame.raw.len() != expected_bytes {
        return Err(format!(
            "DXGI returned an invalid MirroWeb frame ({}x{}, {} bytes).",
            frame.width,
            frame.height,
            frame.raw.len()
        ));
    }

    Ok(())
}

/// Check the active MirroWeb output and prove that DXGI can retrieve a real frame.
#[cfg(target_os = "windows")]
pub fn verify_mirroweb_extended_display_ready() -> Result<DisplayBounds, String> {
    let bounds = mirroweb_display_bounds()?;
    verify_mirroweb_capture_ready()?;
    Ok(bounds)
}

/// Activate MirroWeb as an independent Windows desktop output and verify its first frame.
#[cfg(target_os = "windows")]
pub fn prepare_mirroweb_extended_display() -> Result<DisplayBounds, String> {
    // Enable the newly arrived indirect monitor before querying active HMONITORs.
    // An inactive virtual output may not appear in Monitor::all() until Windows
    // applies the extended topology.
    enable_extended_topology()?;
    verify_mirroweb_extended_display_ready()
}

/// Return the current global desktop rectangle for the output mirrored in the browser.
pub fn mirroweb_display_bounds() -> Result<DisplayBounds, String> {
    let monitor = find_target_monitor()?;
    let bounds = DisplayBounds {
        x: monitor.x().map_err(|error| format!("Could not read virtual display x position: {error}"))?,
        y: monitor.y().map_err(|error| format!("Could not read virtual display y position: {error}"))?,
        width: monitor.width().map_err(|error| format!("Could not read virtual display width: {error}"))?,
        height: monitor.height().map_err(|error| format!("Could not read virtual display height: {error}"))?,
    };

    if bounds.width == 0 || bounds.height == 0 {
        return Err("The MirroWeb virtual display reported an empty resolution.".to_owned());
    }

    Ok(bounds)
}

/// Captures the MirroWeb virtual monitor on Windows.
///
/// Windows deliberately does not fall back to the physical primary monitor: doing so would
/// silently turn an extended-display product into ordinary screen mirroring.
pub struct SystemDisplayBackend;

impl DisplayBackend for SystemDisplayBackend {
    fn capture_target(&self) -> Result<CapturedDisplay, String> {
        let monitor = find_target_monitor()?;

        let name = monitor
            .friendly_name()
            .unwrap_or_else(|_| "MirroWeb display".to_owned());
        let image = monitor
            .capture_image()
            .map_err(|error| format!("Display capture failed: {error}"))?;

        Ok(CapturedDisplay {
            width: image.width(),
            height: image.height(),
            name,
            rgba: image.as_raw().clone(),
        })
    }
}

pub fn is_mirroweb_display_name(name: &str) -> bool {
    name.to_ascii_lowercase().contains(&MIRROWEB_DISPLAY_NAME.to_ascii_lowercase())
}

pub fn capture_target_display() -> Result<CapturedDisplay, String> {
    SystemDisplayBackend.capture_target()
}

#[cfg(test)]
mod tests {
    use super::{is_mirroweb_display_name, CapturedDisplay, DisplayBackend};

    struct TestDisplayBackend;

    impl DisplayBackend for TestDisplayBackend {
        fn capture_target(&self) -> Result<CapturedDisplay, String> {
            Ok(CapturedDisplay {
                width: 2,
                height: 2,
                name: "MirroWeb".to_owned(),
                rgba: vec![0; 2 * 2 * 4],
            })
        }
    }

    #[test]
    fn only_the_named_virtual_monitor_is_selected() {
        assert!(is_mirroweb_display_name("MirroWeb"));
        assert!(is_mirroweb_display_name("MirroWeb (Virtual Display)"));
        assert!(!is_mirroweb_display_name("Primary Display"));
        assert!(!is_mirroweb_display_name("Virtual Display"));
    }

    #[test]
    fn display_backend_returns_a_well_formed_frame() {
        let frame = TestDisplayBackend.capture_target().expect("test frame");
        assert_eq!((frame.width, frame.height), (2, 2));
        assert_eq!(frame.rgba.len(), (frame.width * frame.height * 4) as usize);
        assert_eq!(frame.name, "MirroWeb");
    }

    #[test]
    fn browser_pointer_maps_to_a_virtual_display_to_the_right() {
        let bounds = super::DisplayBounds {
            x: 1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert_eq!(bounds.point_from_normalized(0.0, 0.0).unwrap(), (1920, 0));
        assert_eq!(bounds.point_from_normalized(0.5, 0.5).unwrap(), (2880, 540));
        assert_eq!(bounds.point_from_normalized(1.0, 1.0).unwrap(), (3839, 1079));
    }

    #[test]
    fn browser_pointer_maps_to_a_virtual_display_with_negative_origin() {
        let bounds = super::DisplayBounds {
            x: -1600,
            y: -200,
            width: 1600,
            height: 900,
        };
        assert_eq!(bounds.point_from_normalized(0.0, 0.0).unwrap(), (-1600, -200));
        assert_eq!(bounds.point_from_normalized(1.0, 1.0).unwrap(), (-1, 699));
    }

    #[test]
    fn browser_pointer_rejects_coordinates_outside_the_viewport() {
        let bounds = super::DisplayBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert!(bounds.point_from_normalized(-0.01, 0.5).is_err());
        assert!(bounds.point_from_normalized(0.5, 1.01).is_err());
        assert!(bounds.point_from_normalized(f64::NAN, 0.5).is_err());
    }
}
