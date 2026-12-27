# MirroWeb

MirroWeb is a browser-based workspace with an optional Rust host companion for authenticated remote access.

## Components

- **Web client:** static HTML, CSS and JavaScript, suitable for GitHub Pages.
- **Rust Host:** native desktop companion for Windows, macOS and Linux. It captures a local screen preview and can request a short-lived pairing session.
- **Signaling service:** Node.js WebSocket service that issues one-time pairing codes, redeems them in the browser and authenticates host/viewer sockets.

## Implemented and verified

- Browser pairing form accepts a signaling server URL and one-time code.
- Browser redeems the code through `POST /api/redeem`.
- Browser keeps the viewer token in memory only and authenticates a WebSocket using the viewer role.
- Browser can disconnect and clear its in-memory session.
- Signaling service supports one-time codes, expiry, single-use redemption and authenticated host/viewer sockets.
- Rust Host builds for Windows, macOS and Linux in CI; Rust regression tests cover secret serialization and secure signaling URL validation.
- macOS application and DMG packaging is part of CI.

## Not implemented yet

- [x] Initial JPEG screen-frame transport from the Rust Host to the authenticated browser viewer (implementation added; CI and real-device verification pending). The prototype downsizes frames to at most 1600×900 and sends them at roughly 1.4 frames per second.
- WebRTC negotiation/ICE handling (the current prototype uses JPEG frames over the authenticated WebSocket).
- [x] Browser renders incoming JPEG frames in the remote screen panel (implementation added; real session verification pending).
- Remote keyboard and mouse input.
- Explicit local approval, permission/revocation UX and end-to-end device testing on macOS, Windows and Linux.
- A production signaling deployment and TURN relay.

A connected WebSocket means only that the browser and host have authenticated with the signaling service. The current source now includes a JPEG frame path, but it must pass CI and a real Mac-to-browser session before streaming can be considered verified.

## Run the signaling service

Requires Node.js 22 or newer.

```sh
cd server
npm install
MIRROWEB_HOST_SECRET='replace-with-a-long-random-secret' \
ALLOWED_ORIGINS='https://ftrevino739-ctrl.github.io' \
npm start
```

Deploy behind HTTPS/WSS and expose the service on the configured port. Do not put `MIRROWEB_HOST_SECRET` in the browser or commit it to the repository. The Rust Host's signaling URL should be the service's secure WebSocket origin, for example `wss://signal.example.com`.

## Use the browser client

Open the GitHub Pages site, enter the deployed signaling service's HTTPS origin and the one-time code displayed by the Rust Host, then select **Connect**. The service URL is not currently preconfigured in the static site.

## Security notes

- Pairing codes are random, expire after five minutes and can be redeemed once.
- Configure `ALLOWED_ORIGINS` to restrict both HTTP pairing requests and WebSocket upgrades to the published web origin.
- Host and viewer sockets use separate short-lived bearer tokens.
- The browser stores the viewer token only in memory; it is not written to local storage.
- Keep the host secret exclusively in the host process environment/configuration input.
- Do not expose arbitrary shell execution. Future remote capabilities must be separately authorized and revocable.

## CI

GitHub Actions checks the web client and signaling service, runs Rust tests and builds the native host on all three desktop operating systems. A green CI run verifies those checks and builds; it does not replace real-device remote-session testing.
