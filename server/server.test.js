import test from "node:test";
import assert from "node:assert/strict";

process.env.MIRROWEB_HOST_SECRET = "test-secret";
process.env.MIRROWEB_TEST_NO_LISTEN = "1";
const { server } = await import("./server.mjs");

test("signaling server exposes health and protects host pairing endpoint", async t => {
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

  const denied = await fetch(`${base}/api/pair`, { method: "POST" });
  assert.equal(denied.status, 401);

  const pair = await fetch(`${base}/api/pair`, {
    method: "POST",
    headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(pair.status, 201);
  const { passcode } = await pair.json();
  assert.match(passcode, /^[A-HJ-NP-Z2-9]{8}$/);

  const redeemed = await fetch(`${base}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode })
  });
  assert.equal(redeemed.status, 200);

  const replay = await fetch(`${base}/api/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode })
  });
  assert.equal(replay.status, 404);
});
