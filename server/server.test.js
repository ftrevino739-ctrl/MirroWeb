import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";

process.env.ALLOWED_ORIGINS = "https://allowed.example";
process.env.MIRROWEB_TEST_NO_LISTEN = "1";
const { server } = await import("./server.mjs");

test("signaling server exposes health and creates one-time host pairing sessions", async t => {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "mirroweb-signaling" });

  const pair = await fetch(`${base}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(pair.status, 201);
  const { passcode, hostToken } = await pair.json();
  assert.match(passcode, /^[A-HJ-NP-Z2-9]{8}$/);

  for (let i = 0; i < 19; i++) {
    const extra = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(extra.status, 201);
  }
  const throttled = await fetch(`${base}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(throttled.status, 429);

  const blockedOrigin = await fetch(`${base}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ passcode })
  });
  assert.equal(blockedOrigin.status, 403);

  const redeemed = await fetch(`${base}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://allowed.example" },
    body: JSON.stringify({ passcode })
  });
  assert.equal(redeemed.status, 200);
  const { viewerToken } = await redeemed.json();


  const host = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  await new Promise((resolve, reject) => {
    host.once("open", resolve);
    host.once("error", reject);
  });
  const hostReadyPromise = new Promise(resolve => host.once("message", raw => resolve(JSON.parse(raw.toString()))));
  host.send(JSON.stringify({ type: "auth", role: "host", token: hostToken }));
  assert.equal((await hostReadyPromise).role, "host");

  const viewer = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  await new Promise((resolve, reject) => {
    viewer.once("open", resolve);
    viewer.once("error", reject);
  });
  const viewerReadyPromise = new Promise(resolve => viewer.once("message", raw => resolve(JSON.parse(raw.toString()))));
  const viewerPeerReadyPromise = new Promise(resolve => {
    const handler = raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === "peer-ready") { viewer.off("message", handler); resolve(message); }
    };
    viewer.on("message", handler);
  });
  const peerReadyPromise = new Promise(resolve => host.once("message", raw => resolve(JSON.parse(raw.toString()))));
  viewer.send(JSON.stringify({ type: "auth", role: "viewer", token: viewerToken }));
  assert.equal((await viewerReadyPromise).role, "viewer");
  assert.equal((await peerReadyPromise).type, "peer-ready");
  assert.equal((await viewerPeerReadyPromise).type, "peer-ready");

  const offerPromise = new Promise(resolve => viewer.once("message", raw => resolve(JSON.parse(raw.toString()))));
  host.send(JSON.stringify({ type: "offer", payload: { sdp: "test-offer" } }));
  assert.deepEqual(await offerPromise, { type: "offer", payload: { sdp: "test-offer" } });

  const frame = Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xd9]);
  const framePromise = new Promise(resolve => viewer.once("message", (data, isBinary) => resolve({ data, isBinary })));
  host.send(frame, { binary: true });
  const receivedFrame = await framePromise;
  assert.equal(receivedFrame.isBinary, true);
  assert.deepEqual(receivedFrame.data, frame);

  const inputPromise = new Promise(resolve => host.once("message", raw => resolve(JSON.parse(raw.toString()))));
  viewer.send(JSON.stringify({ type: "input", payload: { action: "test-input" } }));
  assert.deepEqual(await inputPromise, { type: "input", payload: { action: "test-input" } });

  const viewerClosedForBinary = new Promise(resolve => viewer.once("close", resolve));
  viewer.send(Buffer.from([0xff, 0xd8, 0xff]), { binary: true });
  const [viewerCloseCode] = await viewerClosedForBinary;
  assert.equal(viewerCloseCode, 4005);

  const hostClosed = new Promise(resolve => host.once("close", resolve));
  host.close();
  await hostClosed;

  const replay = await fetch(`${base}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode })
  });
  assert.equal(replay.status, 404);
});
