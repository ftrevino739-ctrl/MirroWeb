# MirroWeb Host

Native desktop companion written in Rust with egui.

## Run

Install Rust stable and the platform graphics development dependencies, then:

```sh
cd desktop-agent
cargo run
```

## Implemented

- Native application window for Windows and Linux.
- Editable computer name.
- Secure signaling URL setting (accepts only `wss://` URLs without embedded credentials).
- Persistent settings in the operating system's user configuration directory.
- Unit tests for signaling URL validation.

## Not connected yet

The signaling service has not been deployed. The host therefore does not issue passcodes or accept remote sessions. The GitHub Pages site remains a minimal passcode field and Redeem button, but redemption is intentionally inactive until the server exists.

Screen capture, WebRTC, remote input, app launching and file transfer are not enabled. Each capability will require explicit local approval and session-scoped authorization. Arbitrary shell execution is out of scope.
