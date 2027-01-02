import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";

process.env.MIRROWEB_TEST_NO_LISTEN = "1";
process.env.ALLOWED_ORIGINS = "https://viewer.example,https://ftrevino739-ctrl.github.io";
process.env.MIRROWEB_TURN_URLS = "turn:turn.example.test:3478?transport=udp,turns:turn.example.test:5349?transport=tcp";
process.env.MIRROWEB_TURN_USERNAME = "test-user";
process.env.MIRROWEB_TURN_CREDENTIAL = "test-credential";
const { server, wss, sessions, codeIndex, clean, stopMaintenance } = await import("../server.mjs");

let baseUrl;
let wsUrl;
const sockets = new Set();
server.on("connection", socket => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});

const withTimeout = (promise, label, milliseconds = 10000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), milliseconds);
  Promise.resolve(promise).then(
    value => { clearTimeout(timer); resolve(value); },
    error => { clearTimeout(timer); reject(error); }
  );
});

test("MirroWeb signaling integration", { timeout: 60000 }, async (t) => {
  server.listen(0, "127.0.0.1");
  await withTimeout(once(server, "listening"), "HTTP server listening", 5000)
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = `ws://127.0.0.1:${address.port}/ws`;

  t.after(async () => {
    stopMaintenance();
    for (const client of wss.clients) client.terminate();
    for (const socket of sockets) socket.destroy();
    sessions.clear();
    codeIndex.clear();
    const serverClosed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await withTimeout(serverClosed, "HTTP server shutdown", 5000);
  });

  await t.test("health endpoint reports ready with exact CORS origin", async () => {
    const response = await fetch(`${baseUrl}/health`, {
      headers: { origin: "https://viewer.example" }
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://viewer.example");
    assert.equal(response.headers.get("vary"), "Origin");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(await response.json(), { ok: true, service: "mirroweb-signaling" });
  });

  await t.test("approved origins receive a scoped preflight response", async () => {
    const response = await fetch(`${baseUrl}/api/redeem`, {
      method: "OPTIONS",
      headers: {
        origin: "https://viewer.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type"
      }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://viewer.example");
    assert.equal(response.headers.get("access-control-allow-methods"), "POST,GET,OPTIONS");
    assert.equal(response.headers.get("access-control-allow-headers"), "content-type,authorization");
  });

  await t.test("GitHub Pages origin receives scoped CORS access", async () => {
    const origin = "https://ftrevino739-ctrl.github.io";
    const health = await fetch(`${baseUrl}/health`, {
      headers: { origin }
    });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("access-control-allow-origin"), origin);

    const preflight = await fetch(`${baseUrl}/api/redeem`, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal(preflight.headers.get("access-control-allow-methods"), "POST,GET,OPTIONS");
    assert.equal(preflight.headers.get("access-control-allow-headers"), "content-type,authorization");
  });

  await t.test("unapproved origins are rejected and never receive wildcard CORS", async () => {
    const rejected = await fetch(`${baseUrl}/health`, {
      headers: { origin: "https://attacker.example" }
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get("access-control-allow-origin"), null);

    const preflight = await fetch(`${baseUrl}/api/redeem`, {
      method: "OPTIONS",
      headers: {
        origin: "https://attacker.example",
        "access-control-request-method": "POST"
      }
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  });

  await t.test("pairing codes are single-use and tokens authenticate both peers", async () => {
    const pairResponse = await fetch(`${baseUrl}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(pairResponse.status, 201);
    const pair = await pairResponse.json();
    assert.match(pair.passcode, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(typeof pair.hostToken, "string");
    assert.equal(pair.expiresInSeconds, 300);

    const pagesOrigin = "https://ftrevino739-ctrl.github.io";
    const redeemResponse = await fetch(`${baseUrl}/api/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: pagesOrigin },
      body: JSON.stringify({ passcode: pair.passcode })
    });
    assert.equal(redeemResponse.status, 200);
    assert.equal(redeemResponse.headers.get("access-control-allow-origin"), pagesOrigin);
    const viewer = await redeemResponse.json();
    assert.equal(typeof viewer.viewerToken, "string");
    assert.equal(viewer.expiresInSeconds, 3600);

    const unauthenticatedIce = await fetch(`${baseUrl}/api/ice-config`);
    assert.equal(unauthenticatedIce.status, 401);
    const [hostIceResponse, viewerIceResponse] = await Promise.all([
      fetch(`${baseUrl}/api/ice-config`, { headers: { authorization: `Bearer ${pair.hostToken}` } }),
      fetch(`${baseUrl}/api/ice-config`, { headers: { origin: pagesOrigin, authorization: `Bearer ${viewer.viewerToken}` } })
    ]);
    assert.equal(hostIceResponse.status, 200);
    assert.equal(viewerIceResponse.status, 200);
    assert.equal(viewerIceResponse.headers.get("access-control-allow-origin"), pagesOrigin);
    const hostIce = await hostIceResponse.json();
    const viewerIce = await viewerIceResponse.json();
    assert.deepEqual(hostIce, viewerIce);
    assert.deepEqual(hostIce.iceServers, [
      { urls: ["stun:stun.l.google.com:19302"] },
      {
        urls: ["turn:turn.example.test:3478?transport=udp", "turns:turn.example.test:5349?transport=tcp"],
        username: "test-user",
        credential: "test-credential"
      }
    ]);

    const replay = await fetch(`${baseUrl}/api/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: pair.passcode })
    });
    assert.equal(replay.status, 404);

    const host = new WebSocket(wsUrl);
    const browser = new WebSocket(wsUrl, { headers: { Origin: pagesOrigin } });
    await Promise.all([withTimeout(once(host, "open"), "host websocket open"), withTimeout(once(browser, "open"), "viewer websocket open")]);

    const hostReady = once(host, "message");
    host.send(JSON.stringify({ type: "auth", role: "host", token: pair.hostToken }));
    const hostMessage = JSON.parse((await withTimeout(hostReady, "host authentication"))[0].toString());
    assert.equal(hostMessage.type, "ready");
    assert.equal(hostMessage.role, "host");

    const browserReady = once(browser, "message");
    browser.send(JSON.stringify({ type: "auth", role: "viewer", token: viewer.viewerToken }));
    const browserMessage = JSON.parse((await withTimeout(browserReady, "viewer authentication"))[0].toString());
    assert.equal(browserMessage.type, "ready");
    assert.equal(browserMessage.role, "viewer");

    const controlStatus = once(browser, "message");
    host.send(JSON.stringify({ type: "control-status", payload: { enabled: true } }));
    const [controlRaw] = await withTimeout(controlStatus, "host control consent relay");
    assert.deepEqual(JSON.parse(controlRaw.toString()), { type: "control-status", payload: { enabled: true } });

    for (const [sender, receiver, type, payload] of [
      [browser, host, "offer", { type: "offer", sdp: "v=0\\r\\no=- 1 1 IN IP4 127.0.0.1\\r\\ns=-\\r\\nt=0 0\\r\\n" }],
      [host, browser, "answer", { type: "answer", sdp: "v=0\\r\\no=- 2 2 IN IP4 127.0.0.1\\r\\ns=-\\r\\nt=0 0\\r\\n" }],
      [browser, host, "ice", { candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 }],
      [host, browser, "ice", { candidate: "candidate:2 1 UDP 2122260223 192.0.2.2 50001 typ host", sdpMid: "0", sdpMLineIndex: 0 }]
    ]) {
      const relayed = once(receiver, "message");
      sender.send(JSON.stringify({ type, payload }));
      const [raw] = await withTimeout(relayed, `WebRTC ${type} signaling relay`);
      assert.deepEqual(JSON.parse(raw.toString()), { type, payload });
    }

    const webRtcError = once(browser, "message");
    host.send(JSON.stringify({ type: "webrtc-error", payload: { message: "test negotiation failure" } }));
    const [webRtcErrorRaw] = await withTimeout(webRtcError, "WebRTC negotiation error relay");
    assert.deepEqual(JSON.parse(webRtcErrorRaw.toString()), {
      type: "webrtc-error",
      payload: { message: "test negotiation failure" }
    });

    let rejectedSignalWasRelayed = false;
    const watchRejectedSignal = () => { rejectedSignalWasRelayed = true; };
    host.on("message", watchRejectedSignal);
    browser.on("message", watchRejectedSignal);
    browser.send(JSON.stringify({ type: "offer", payload: { type: "answer", sdp: "v=0\\r\\n" } }));
    host.send(JSON.stringify({ type: "offer", payload: { type: "offer", sdp: "v=0\\r\\n" } }));
    browser.send(JSON.stringify({ type: "answer", payload: { type: "answer", sdp: "v=0\\r\\n" } }));
    browser.send(JSON.stringify({ type: "offer", payload: { type: "offer", sdp: "x".repeat(256 * 1024 + 1) } }));
    browser.send(JSON.stringify({ type: "ice", payload: { candidate: "x".repeat(8193) } }));
    await new Promise(resolve => setTimeout(resolve, 150));
    host.off("message", watchRejectedSignal);
    browser.off("message", watchRejectedSignal);
    assert.equal(rejectedSignalWasRelayed, false, "invalid or wrong-direction WebRTC signaling must not be relayed");

    let viewerSpoofedHost = false;
    const onUnexpectedHostMessage = () => { viewerSpoofedHost = true; };
    host.on("message", onUnexpectedHostMessage);
    browser.send(JSON.stringify({ type: "control-status", payload: { enabled: true } }));
    await new Promise(resolve => setTimeout(resolve, 100));
    host.off("message", onUnexpectedHostMessage);
    assert.equal(viewerSpoofedHost, false, "viewer must not be allowed to change host consent state");

    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const browserFrame = new Promise((resolve) => {
      const onMessage = (data) => {
        if (!Buffer.isBuffer(data)) return;
        browser.off("message", onMessage);
        resolve(data);
      };
      browser.on("message", onMessage);
    });
    host.send(frame);
    const received = await withTimeout(browserFrame, "binary screen frame relay");
    assert.deepEqual(Buffer.from(received), frame);

    const hostClosed = withTimeout(once(host, "close"), "host websocket close");
    const browserClosed = withTimeout(once(browser, "close"), "viewer websocket close");
    host.close();
    browser.close();
    await Promise.all([hostClosed, browserClosed]);
  });

  await t.test("expired sessions close the connected host socket", async () => {
    const pairResponse = await fetch(`${baseUrl}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(pairResponse.status, 201);
    const pair = await pairResponse.json();
    const sessionId = codeIndex.get(pair.passcode);
    const session = sessions.get(sessionId);

    const host = new WebSocket(wsUrl);
    await withTimeout(once(host, "open"), "expiry-test host websocket open");
    const ready = once(host, "message");
    host.send(JSON.stringify({ type: "auth", role: "host", token: pair.hostToken }));
    assert.equal(JSON.parse((await withTimeout(ready, "expiry-test host authentication"))[0].toString()).type, "ready");

    const closed = once(host, "close");
    session.expiresAt = Date.now() - 1;
    clean();
    const [closeCode, reason] = await withTimeout(closed, "expired host websocket close");
    assert.equal(closeCode, 4006);
    assert.equal(reason.toString(), "session_expired");
    assert.equal(sessions.has(sessionId), false);
  });

  await t.test("malformed passcodes are rejected and redemption attempts are rate limited", async () => {
    for (let attempt = 0; attempt < 28; attempt += 1) {
      const response = await fetch(`${baseUrl}/api/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passcode: "123" })
      });
      assert.equal(response.status, 404);
    }
    const limited = await fetch(`${baseUrl}/api/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: "123" })
    });
    assert.equal(limited.status, 429);
  });
});
