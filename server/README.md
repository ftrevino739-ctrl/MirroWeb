# MirroWeb signaling service

Node 22+ WebSocket signaling and single-use pairing service.

## Environment
- `PORT`: HTTP port (default 8787).
- `MIRROWEB_HOST_SECRET`: required high-entropy secret used by the desktop host to request a pairing code. Never commit it.
- `ALLOWED_ORIGINS`: comma-separated exact browser origins allowed to open WebSocket connections (for example the MirroWeb Pages origin).

## Run
```sh
cd server
npm install
MIRROWEB_HOST_SECRET="$(openssl rand -hex 32)" ALLOWED_ORIGINS="https://ftrevino739-ctrl.github.io" npm start
```

## API
- `GET /health`
- `POST /api/pair` with `Authorization: Bearer <MIRROWEB_HOST_SECRET>`; creates an eight-character, five-minute, single-use passcode and host token.
- `POST /api/redeem` with JSON `{"passcode":"..." }`; consumes the passcode once and returns a viewer token.
- `GET /ws`; send an initial JSON auth message with role and token, then exchange bounded signaling messages.

The service provides authenticated pairing and message relay only. It is not a screen-streaming implementation: the desktop host and browser still need WebRTC capture, encoding, decoding, and an explicitly authorized input channel. Deploy behind a TLS-terminating platform and set the real origin allowlist before use.
