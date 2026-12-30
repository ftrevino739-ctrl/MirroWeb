use xcap::Monitor;

/// A frame captured from one display exposed by the host operating system.
pub struct CapturedDisplay {
    pub width: u32,
    pub height: u32,
    pub name: String,
    pub rgba: Vec<u8>,
}

/// Abstraction boundary for physical and future virtual-display capture backends.
pub trait DisplayBackend: Send + Sync {
    fn capture_primary(&self) -> Result<CapturedDisplay, String>;
}

/// Current backend: captures the host's primary physical display.
///
/// A virtual-display backend can implement `DisplayBackend` later without
/// changing the viewer, pairing, or frame-transport layers.
pub struct PhysicalDisplayBackend;

impl DisplayBackend for PhysicalDisplayBackend {
    fn capture_primary(&self) -> Result<CapturedDisplay, String> {
        let monitors =
            Monitor::all().map_err(|error| format!("Could not list displays: {error}"))?;
        let primary_index = monitors
            .iter()
            .position(|monitor| monitor.is_primary().unwrap_or(false));
        let monitor = match primary_index {
            Some(index) => monitors.into_iter().nth(index),
            None => monitors.into_iter().next(),
        }
        .ok_or_else(|| "No display was detected.".to_owned())?;

        let name = monitor
            .friendly_name()
            .unwrap_or_else(|_| "Primary display".to_owned());
        let image = monitor
            .capture_image()
            .map_err(|error| format!("Screen capture failed: {error}"))?;

        Ok(CapturedDisplay {
            width: image.width(),
            height: image.height(),
            name,
            rgba: image.as_raw().clone(),
        })
    }
}

pub fn capture_primary_display() -> Result<CapturedDisplay, String> {
    PhysicalDisplayBackend.capture_primary()
}

#[cfg(test)]
mod tests {
    use super::{CapturedDisplay, DisplayBackend};

    struct TestDisplayBackend;

    impl DisplayBackend for TestDisplayBackend {
        fn capture_primary(&self) -> Result<CapturedDisplay, String> {
            Ok(CapturedDisplay {
                width: 2,
                height: 2,
                name: "test display".to_owned(),
                rgba: vec![0; 2 * 2 * 4],
            })
        }
    }

    #[test]
    fn display_backend_returns_a_well_formed_frame() {
        let frame = TestDisplayBackend.capture_primary().expect("test frame");
        assert_eq!((frame.width, frame.height), (2, 2));
        assert_eq!(frame.rgba.len(), (frame.width * frame.height * 4) as usize);
        assert_eq!(frame.name, "test display");
    }
}
