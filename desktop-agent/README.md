# MirroWeb Host

Native desktop companion written in Rust with egui.

## End-user flow

1. Install and open MirroWeb Host.
2. Press **Generate pairing code**.
3. Open the MirroWeb website and enter the displayed one-time code.

The signaling endpoint is built into the application. Users do not need to install Node.js, configure a WSS URL, create a server secret or edit configuration files. The host requests a short-lived session from the hosted service over HTTPS, then authenticates its WSS connection with a session-specific token.

macOS may ask the user to grant Screen Recording permission the first time capture is requested. This OS permission cannot be silently bypassed.

## Build

```sh
cd desktop-agent
cargo test
cargo build --release
```

The native GitHub Actions workflow builds Windows, macOS and Linux host binaries and packages Windows and macOS artifacts when desktop or packaging files change.

## Current capabilities and limits

- Native host UI and persistent computer name.
- Built-in secure signaling endpoint.
- One-time pairing code and authenticated host socket.
- Stop session control that closes the host socket and stops screen capture.
- JPEG screen frames sent to the paired browser while the viewer is connected.
- No remote keyboard/mouse control yet.
- Screen capture requires OS permission and an active paired viewer.
- The public service must be deployed and tested before the embedded endpoint is considered live.
