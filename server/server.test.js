import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

test("signaling server exposes health and protects host pairing endpoint", async t => {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["server.mjs"], { cwd: new URL(".", import.meta.url), env: { ...process.env, PORT: String(port), MIRROWEB_HOST_SECRET: "test-secret" }, stdio: "ignore" });
  t.after(() => child.kill());
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(ready, true);
  const denied = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST" });
  assert.equal(denied.status, 401);
  const pair = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", headers: { authorization: "Bearer test-secret" } });
  assert.equal(pair.status, 201);
  const { passcode } = await pair.json();
  assert.match(passcode, /^[A-HJ-NP-Z2-9]{8}$/);
  const redeemed = await fetch(`http://127.0.0.1:${port}/api/redeem`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passcode }) });
  assert.equal(redeemed.status, 200);
  const replay = await fetch(`http://127.0.0.1:${port}/api/redeem`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passcode }) });
  assert.equal(replay.status, 404);
});
