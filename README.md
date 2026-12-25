# MirroWeb

MirroWeb is a browser-based virtual desktop. The web workspace is its own environment; it does not mirror the computer that opened the page.

## Two parts

- **MirroWeb Web:** a static desktop that runs in a browser and can be hosted on GitHub Pages.
- **MirroWeb Host:** a planned Rust companion for explicitly approved access to native applications and screen capture on a computer.

## Current status

### Working in this first scaffold
- Browser-based desktop shell with taskbar, app launcher, draggable windows, minimize, maximize and close.
- Virtual Files app with text-file creation, import and download.
- Notes saved in the current browser's local storage.
- Browser launcher for HTTP/HTTPS links.
- Simulated terminal with a small, intentionally limited command set.
- Responsive desktop and mobile layout.

### Not implemented yet
- Pairing codes that connect a real computer to the website.
- Remote screen capture or WebRTC sessions.
- Launching native applications on Windows or Linux.
- Remote keyboard, mouse, audio, clipboard or file-system access.
- Public signaling service or TURN relay.

The PC connection panel is intentionally marked unavailable until the secure connection flow exists. A demo code would not connect anything, so MirroWeb does not pretend otherwise.

## Architecture

The browser runs the virtual desktop. A future pairing flow will connect it to a signaling service using a short-lived one-time code. The Rust Host will establish an outbound authenticated connection, request local approval, and expose separate capabilities such as screen viewing or launching an approved application.

The web desktop remains useful without the Host companion. Connecting a computer must not turn the website into an unrestricted remote shell.

## Security principles

1. Pairing codes must be random, short-lived, single-use and rate-limited.
2. Pairing must be confirmed locally on the computer being connected.
3. The host must expose explicit capabilities, not arbitrary command execution by default.
4. Connections must be authenticated and encrypted.
5. The user must be able to revoke a session locally at any time.
6. Never put private keys, API secrets or relay credentials in frontend files or Git history.

## Run locally

Open index.html in a modern browser. No local server is required for the static workspace. Files and notes are stored in that browser's local storage.

## GitHub Pages

GitHub Pages on GitHub Free requires a public repository. This repository is private for now. After review and explicit approval to make it public, enable Pages using the main branch and root folder.

## Roadmap

- [x] Create repository and static web-desktop foundation.
- [ ] Add automated tests and accessibility pass.
- [ ] Implement Rust Host desktop UI and secure local approval.
- [ ] Implement signaling and expiring one-time pairing.
- [ ] Implement WebRTC screen streaming (direct P2P first; relaying may incur cost).
- [ ] Add explicit, allowlisted native application launching.
- [ ] Add remote input, clipboard and file transfer behind separate permissions.
- [ ] Add Windows and Linux platform adapters.

## License

MIT. See LICENSE.