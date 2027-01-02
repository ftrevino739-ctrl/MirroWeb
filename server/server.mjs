import http from "node:http";
import { randomBytes, randomInt } from "node:crypto";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8787);
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean));
const PAIR_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 60 * 60 * 1000;
const sessions = new Map();
const codeIndex = new Map();
const pairAttempts = new Map();
const redeemAttempts = new Map();
const tokenIndex = new Map();
const token = () => randomBytes(32).toString("base64url");
const code = () => Array.from({length: 8}, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(32)]).join("");
const json = (req, res, status, body) => {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "vary": "Origin",
  };
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) headers["access-control-allow-origin"] = origin;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
};
const clean = () => {
  const now = Date.now();
  for (const [id, s] of sessions) if (s.expiresAt <= now) {
    s.host?.close(4006, "session_expired");
    s.viewer?.close(4006, "session_expired");
    codeIndex.delete(s.code);
    tokenIndex.delete(s.hostToken);
    if (s.viewerToken) tokenIndex.delete(s.viewerToken);
    sessions.delete(id);
  }
  const cutoff = now - 10 * 60 * 1000;
  for (const attemptsByIp of [pairAttempts, redeemAttempts]) {
    for (const [ip, attempts] of attemptsByIp) {
      const recent = attempts.filter(timestamp => timestamp > cutoff);
      if (recent.length) attemptsByIp.set(ip, recent);
      else attemptsByIp.delete(ip);
    }
  }
};
const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.size && !ALLOWED_ORIGINS.has(origin)) {
    return json(req, res, 403, { error: "origin_not_allowed" });
  }
  if (req.method === "OPTIONS") {
    const headers = {
      "access-control-allow-methods": "POST,GET,OPTIONS",
      "access-control-allow-headers": "content-type,authorization",
      "access-control-max-age": "600",
      "vary": "Origin",
    };
    if (origin && ALLOWED_ORIGINS.has(origin)) headers["access-control-allow-origin"] = origin;
    res.writeHead(204, headers);
    return res.end();
  }
  if (req.method === "GET" && req.url === "/health") return json(req, res, 200, { ok: true, service: "mirroweb-signaling" });
  if (req.method === "GET" && req.url === "/api/ice-config") {
    const authorization = String(req.headers.authorization || "");
    const suppliedToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const sessionId = suppliedToken && tokenIndex.get(suppliedToken);
    const session = sessionId && sessions.get(sessionId);
    if (!session || session.expiresAt <= Date.now() ||
        (suppliedToken !== session.hostToken && suppliedToken !== session.viewerToken)) {
      return json(req, res, 401, { error: "authentication_required" });
    }
    const iceServers = [{ urls: ["stun:stun.l.google.com:19302"] }];
    const turnUrls = String(process.env.MIRROWEB_TURN_URLS || "").split(",").map(value => value.trim()).filter(value => /^(turn|turns):/i.test(value));
    const turnUsername = String(process.env.MIRROWEB_TURN_USERNAME || "");
    const turnCredential = String(process.env.MIRROWEB_TURN_CREDENTIAL || "");
    if (turnUrls.length && turnUsername && turnCredential) {
      iceServers.push({ urls: turnUrls, username: turnUsername, credential: turnCredential });
    }
    return json(req, res, 200, { iceServers });
  }
  if (req.method !== "POST") return json(req, res, 404, { error: "not_found" });
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 4096) return json(req, res, 413, { error: "payload_too_large" }); }
  let data;
  try { data = JSON.parse(body || "{}"); } catch { return json(req, res, 400, { error: "invalid_json" }); }
  if (req.url === "/api/pair") {
    clean();
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
    const clientIp = forwarded.at(-1) || req.socket.remoteAddress || "unknown";
    const windowStart = Date.now() - 10 * 60 * 1000;
    const recent = (pairAttempts.get(clientIp) || []).filter(timestamp => timestamp > windowStart);
    if (recent.length >= 20) return json(req, res, 429, { error: "pair_rate_limited" });
    recent.push(Date.now());
    pairAttempts.set(clientIp, recent);
    if (sessions.size >= 5000) return json(req, res, 503, { error: "pair_capacity_reached" });
    let passcode; do { passcode = code(); } while (codeIndex.has(passcode));
    const id = token();
    const hostToken = token();
    const session = { id, code: passcode, hostToken, viewerToken: null, host: null, viewer: null, expiresAt: Date.now() + PAIR_TTL_MS };
    sessions.set(id, session);
    codeIndex.set(passcode, id);
    tokenIndex.set(hostToken, id);
    return json(req, res, 201, { passcode, hostToken, expiresInSeconds: PAIR_TTL_MS / 1000 });
  }
  if (req.url === "/api/redeem") {
    clean();
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
    const clientIp = forwarded.at(-1) || req.socket.remoteAddress || "unknown";
    const windowStart = Date.now() - 10 * 60 * 1000;
    const recent = (redeemAttempts.get(clientIp) || []).filter(timestamp => timestamp > windowStart);
    if (recent.length >= 30) return json(req, res, 429, { error: "redeem_rate_limited" });
    recent.push(Date.now());
    redeemAttempts.set(clientIp, recent);

    const passcode = String(data.passcode || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (passcode.length !== 8) return json(req, res, 404, { error: "invalid_or_expired_passcode" });
    const id = codeIndex.get(passcode), session = id && sessions.get(id);
    if (!session || session.expiresAt <= Date.now() || session.viewerToken) return json(req, res, 404, { error: "invalid_or_expired_passcode" });
    session.viewerToken = token();
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    codeIndex.delete(passcode);
    tokenIndex.set(session.viewerToken, id);
    return json(req, res, 200, { sessionId: session.id, viewerToken: session.viewerToken, expiresInSeconds: SESSION_TTL_MS / 1000 });
  }
  return json(req, res, 404, { error: "not_found" });
});

const MAX_SDP_LENGTH = 256 * 1024;
const MAX_ICE_CANDIDATE_LENGTH = 8192;
const isValidDescription = (payload, expectedType) =>
  payload && typeof payload === "object" && !Array.isArray(payload) &&
  payload.type === expectedType && typeof payload.sdp === "string" &&
  payload.sdp.length > 0 && payload.sdp.length <= MAX_SDP_LENGTH &&
  payload.sdp.startsWith("v=0");
const isValidIceCandidate = payload =>
  payload && typeof payload === "object" && !Array.isArray(payload) &&
  typeof payload.candidate === "string" &&
  payload.candidate.length <= MAX_ICE_CANDIDATE_LENGTH &&
  (payload.sdpMid == null || (typeof payload.sdpMid === "string" && payload.sdpMid.length <= 256)) &&
  (payload.sdpMLineIndex == null || (Number.isInteger(payload.sdpMLineIndex) && payload.sdpMLineIndex >= 0 && payload.sdpMLineIndex <= 65535)) &&
  (payload.usernameFragment == null || (typeof payload.usernameFragment === "string" && payload.usernameFragment.length <= 256));
const isAllowedPeerMessage = (role, msg) => {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  if (msg.type === "offer") return role === "viewer" && isValidDescription(msg.payload, "offer");
  if (msg.type === "answer") return role === "host" && isValidDescription(msg.payload, "answer");
  if (msg.type === "webrtc-error") return role === "host" && msg.payload && typeof msg.payload.message === "string" && msg.payload.message.length <= 512;
  if (msg.type === "ice") return (role === "host" || role === "viewer") && isValidIceCandidate(msg.payload);
  if (msg.type === "input") return role === "viewer" && msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload);
  if (msg.type === "control-status") return role === "host" && msg.payload && typeof msg.payload.enabled === "boolean";
  return false;
};
const wss = new WebSocketServer({ noServer: true, maxPayload: 3 * 1024 * 1024 });
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 25_000);
heartbeat.unref();
server.on("upgrade", (req, socket, head) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.size && !ALLOWED_ORIGINS.has(origin)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); return socket.destroy(); }
  if (req.url !== "/ws") { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
});
wss.on("connection", ws => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  let session, role, authenticated = false;
  const timer = setTimeout(() => ws.close(4001, "authentication_timeout"), 5000);
  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      if (!authenticated || role !== "host" || raw.length > 2 * 1024 * 1024) {
        ws.close(4005, "invalid_media_frame");
        return;
      }
      const viewer = session.viewer;
      if (viewer?.readyState === 1 && viewer.bufferedAmount < 4 * 1024 * 1024) viewer.send(raw, { binary: true });
      return;
    }
    let msg; try { msg = JSON.parse(raw.toString()); } catch { ws.close(4002, "invalid_json"); return; }
    if (!authenticated) {
      if (msg.type !== "auth" || !["host", "viewer"].includes(msg.role) || typeof msg.token !== "string") { ws.close(4003, "authentication_required"); return; }
      const sessionId = tokenIndex.get(msg.token);
      session = sessionId && sessions.get(sessionId);
      const expectedToken = session && (msg.role === "host" ? session.hostToken : session.viewerToken);
      if (!session || expectedToken !== msg.token || session.expiresAt <= Date.now() || session[msg.role]) { ws.close(4004, "invalid_session"); return; }
      role = msg.role; session[role] = ws; authenticated = true; clearTimeout(timer);
      ws.send(JSON.stringify({ type: "ready", role, sessionId: session.id }));
      const peer = session[role === "host" ? "viewer" : "host"];
      if (peer?.readyState === 1) {
        const notice = JSON.stringify({ type: "peer-ready" });
        peer.send(notice);
        ws.send(notice);
      }
      return;
    }
    if (!isAllowedPeerMessage(role, msg)) return;
    const peer = session[role === "host" ? "viewer" : "host"];
    if (peer?.readyState === 1) peer.send(JSON.stringify({ type: msg.type, payload: msg.payload }));
  });
  ws.on("close", () => {
    clearTimeout(timer);
    if (session && session[role] === ws) {
      session[role] = null;
      const peer = session[role === "host" ? "viewer" : "host"];
      if (peer?.readyState === 1) peer.send(JSON.stringify({ type: "peer-closed" }));
    }
  });
});
const cleanupTimer = setInterval(clean, 30_000);
cleanupTimer.unref();
const stopMaintenance = () => {
  clearInterval(cleanupTimer);
  clearInterval(heartbeat);
};
if (process.env.MIRROWEB_TEST_NO_LISTEN !== "1") {
  server.listen(PORT, "0.0.0.0", () => console.log(`MirroWeb signaling listening on :${PORT}`));
}
export { server, wss, sessions, codeIndex, clean, stopMaintenance };
