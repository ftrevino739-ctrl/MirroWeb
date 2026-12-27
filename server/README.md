# MirroWeb signaling service

Node.js 22+ HTTPS/WebSocket service for automatic MirroWeb host pairing and browser frame relay.

## Deployment

The repository includes a Render Blueprint at `/render.yaml`. It provisions a persistent Starter web service with TLS, health checks and automatic deployment from `main`. The public service URL is configured in the desktop host and web client; end users do not enter server addresses or shared secrets.

The service allows host-created pairing sessions without a pre-shared secret. Each session receives a random host token, an eight-character one-time code (five-minute lifetime), and a separate viewer token after redemption. Pair creation is rate-limited per observed client address, and the server caps active sessions.

## API

- `GET /health`
- `POST /api/pair`: creates a one-time pairing code and host token.
- `POST /api/redeem` with JSON `{"passcode":"..."}`: consumes the code once and returns a viewer token.
- `GET /ws`: authenticates host/viewer sockets using their session tokens. Authenticated host binary JPEG frames are relayed to the viewer.

Set `ALLOWED_ORIGINS` to the exact GitHub Pages origin. The host uses HTTPS/WSS; never downgrade the public service to plain HTTP/WS.

## Security

The service does not embed a global secret in distributed desktop binaries. Possession of a one-time code is required to join a host session; codes expire and cannot be redeemed twice. Session tokens are random, role-specific and kept in memory by the host/browser. This is an initial relay service, not a substitute for a full account/device identity system or independent security review.
