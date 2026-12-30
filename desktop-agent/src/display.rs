use xcap::Monitor;

/// The EDID/friendly name that the MirroWeb IddCx driver must expose to Windows.
pub const MIRROWEB_DISPLAY_NAME: &str = "MirroWeb Virtual Display";

/// A frame captured from one display exposed by the host operating system.
pub struct CapturedDisplay {
    pub width: u32,
    pub height: u32,
    pub name: String,
    pub rgba: Vec<u8>,
}

/// Abstraction boundary for the Windows virtual display and development capture backends.
pub trait DisplayBackend: Send + Sync {
    fn capture_target(&self) -> Result<CapturedDisplay, String>;
}

/// Captures the MirroWeb virtual monitor on Windows.
///
/// Windows deliberately does not fall back to the physical primary monitor: doing so would
/// silently turn an extended-display product into ordinary screen mirroring.
pub struct SystemDisplayBackend;

impl DisplayBackend for SystemDisplayBackend {
    fn capture_target(&self) -> Result<CapturedDisplay, String> {
        let monitors =
            Monitor::all().map_err(|error| format!("Could not list displays: {error}"))?;

        #[cfg(target_os = "windows")]
        let monitor = {
            let target_index = monitors.iter().position(|monitor| {
                monitor
                    .friendly_name()
                    .map(|name| is_mirroweb_display_name(&name))
                    .unwrap_or(false)
            });
            target_index
                .and_then(|index| monitors.into_iter().nth(index))
                .ok_or_else(|| {
                    format!(
                        "{MIRROWEB_DISPLAY_NAME} is not connected. Install and start the MirroWeb virtual display driver; the physical monitor will not be streamed as a fallback."
                    )
                })?
        };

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
    name.trim().eq_ignore_ascii_case(MIRROWEB_DISPLAY_NAME)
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
                name: "MirroWeb Virtual Display".to_owned(),
                rgba: vec![0; 2 * 2 * 4],
            })
        }
    }

    #[test]
    fn only_the_named_virtual_monitor_is_selected() {
        assert!(is_mirroweb_display_name("MirroWeb Virtual Display"));
        assert!(is_mirroweb_display_name(" mirroweb virtual display "));
        assert!(!is_mirroweb_display_name("Primary Display"));
        assert!(!is_mirroweb_display_name("MirroWeb"));
    }

    #[test]
    fn display_backend_returns_a_well_formed_frame() {
        let frame = TestDisplayBackend.capture_target().expect("test frame");
        assert_eq!((frame.width, frame.height), (2, 2));
        assert_eq!(frame.rgba.len(), (frame.width * frame.height * 4) as usize);
        assert_eq!(frame.name, "MirroWeb Virtual Display");
    }
}
