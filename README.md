# MirroWeb

MirroWeb is a browser-based remote screen viewer with a native Rust companion for macOS, Windows and Linux.

## User experience

- Install and open MirroWeb Host.
- Generate a one-time pairing code.
- Open the MirroWeb website and enter that code.
- The host streams compressed JPEG screen frames to the authenticated browser viewer.

End users do not configure a signaling URL, deploy a server, install Node.js or enter a shared host secret. The web client and desktop host use the same built-in service endpoint.

## Components

- **Web client:** static HTML/CSS/JavaScript hosted on GitHub Pages.
- **Desktop Host:** Rust application using XCap for screen capture and a secure WebSocket connection.
- **Signaling/relay service:** Node.js service under `server/`, deployable through the Render Blueprint `render.yaml`.

## Current implementation

- One-time pairing codes with five-minute expiry and single-use redemption.
- Separate random host and viewer session tokens.
- WSS authentication and authenticated host-to-viewer binary frame relay.
- JPEG capture scaled to a maximum 1600×900, approximately 1.4 frames per second.
- Browser renders incoming JPEG frames and revokes prior object URLs to limit memory growth.
- Pair creation and code-redemption rate limiting, exact CORS origin allowlisting, security response headers, and indexed session-token lookup.
- GitHub Actions runs web/server integration tests on web changes and builds native Rust hosts for macOS, Windows, and Linux when desktop or packaging files change.

## Deployment status and limitations

The Render Blueprint defines a persistent Starter service and configures the GitHub Pages origin. A repository commit does **not** deploy the service automatically until the owner creates the Blueprint service in Render and authorizes the GitHub repository. The public endpoint is preconfigured in the clients, but it is not considered live until Render reports the service healthy.

The JPEG relay is a low-frame-rate prototype (currently around 1.4 frames per second), not WebRTC. The signaling service currently relays JPEG frames; WebRTC negotiation and ICE transport are not implemented. Remote keyboard/mouse control, audio, multi-monitor selection, adaptive quality, and end-to-end macOS/Windows/Linux validation remain future work. macOS screen recording permission must be granted by the user through the operating system.
