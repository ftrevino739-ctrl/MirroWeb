# MirroWeb Host

Native desktop application written in Rust with egui.

## Run

Install a Rust stable toolchain and the platform graphics development dependencies, then:

```sh
cd desktop-agent
cargo run
```

## Current implementation

- Opens a native MirroWeb Host window on Windows and Linux.
- Shows the explicit host/pairing-service state.
- Does not generate fake passcodes or claim a session is connected.

## Not implemented yet

The web page is only a passcode field and Redeem button. Redemption requires a deployed authenticated signaling service; until that exists, the button does not accept codes. Screen capture, WebRTC transport, remote input, app launching and file access are not enabled.

Remote capabilities must require local consent and narrow per-session permissions. Arbitrary shell access is out of scope.
