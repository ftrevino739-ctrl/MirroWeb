use openh264::{
    encoder::{
        BitRate, Complexity, Encoder, EncoderConfig, FrameRate, IntraFramePeriod,
        Level, Profile, RateControlMode, UsageType, VuiConfig,
    },
    formats::{RgbSliceU8, YUVBuffer},
    OpenH264API,
};

/// Stateful H.264 encoder for RGB screen frames.
///
/// Converts packed RGB frames to YUV420 before encoding Annex-B H.264 NAL units.
/// The WebRTC bridge can packetize those encoded access units as RTP samples.
pub struct ScreenVideoEncoder {
    encoder: Encoder,
}

impl ScreenVideoEncoder {
    pub fn new() -> Result<Self, String> {
        let config = EncoderConfig::new()
            .usage_type(UsageType::ScreenContentRealTime)
            .rate_control_mode(RateControlMode::Bitrate)
            .bitrate(BitRate::from_bps(1_500_000))
            .max_frame_rate(FrameRate::from_hz(10.0))
            .complexity(Complexity::Low)
            .profile(Profile::Baseline)
            .level(Level::Level_3_1)
            .num_threads(2)
            .skip_frames(true)
            .intra_frame_period(IntraFramePeriod::from_num_frames(30))
            .vui(VuiConfig::srgb());
        Encoder::with_api_config(OpenH264API::from_source(), config)
            .map(|encoder| Self { encoder })
            .map_err(|error| format!("Could not initialize H.264 encoder: {error}"))
    }

    pub fn encode_rgb(
        &mut self,
        rgb: &[u8],
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>, String> {
        if width < 2 || height < 2 || width % 2 != 0 || height % 2 != 0 {
            return Err("H.264 frame dimensions must be even and at least 2x2.".to_owned());
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|pixels| pixels.checked_mul(3))
            .ok_or_else(|| "H.264 frame dimensions overflow.".to_owned())?;
        if rgb.len() != expected {
            return Err("RGB frame length does not match its dimensions.".to_owned());
        }

        let source = RgbSliceU8::new(rgb, (width as usize, height as usize));
        let yuv = YUVBuffer::from_rgb_source(source);
        self.encoder
            .encode(&yuv)
            .map(|bitstream| bitstream.to_vec())
            .map_err(|error| format!("H.264 frame encoding failed: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::ScreenVideoEncoder;

    #[test]
    fn rejects_invalid_rgb_dimensions_and_lengths() {
        let mut encoder = ScreenVideoEncoder::new().expect("encoder should initialize");
        assert!(encoder.encode_rgb(&[0; 12], 3, 2).is_err());
        assert!(encoder.encode_rgb(&[0; 11], 2, 2).is_err());
    }

    #[test]
    fn encodes_rgb_screen_frame_to_annex_b_h264() {
        let mut encoder = ScreenVideoEncoder::new().expect("encoder should initialize");
        let rgb = vec![32_u8; 320 * 240 * 3];
        let encoded = encoder.encode_rgb(&rgb, 320, 240).expect("frame should encode");
        assert!(!encoded.is_empty());
        assert!(encoded.windows(4).any(|window| window == [0, 0, 0, 1]));
    }
}
