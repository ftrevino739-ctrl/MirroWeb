(() => {
  "use strict";

  const form = document.getElementById("redeemForm");
  const passcodeInput = document.getElementById("passcode");
  const button = document.getElementById("redeemButton");
  const disconnectButton = document.getElementById("disconnectButton");
  const status = document.getElementById("connectionStatus");
  const remoteView = document.getElementById("remoteView");
  const remoteImage = document.getElementById("remoteImage");
  let currentFrameUrl = null;
  let frameWatchdog = null;

  const SIGNALING_SERVER = "https://mirroweb.onrender.com";
  let socket = null;
  let sessionToken = null;

  const setStatus = (message, state = "idle") => {
    status.textContent = message;
    status.dataset.state = state;
  };

  const normalizeServer = (value) => {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol)) {
      throw new Error("Use an HTTPS signaling server URL.");
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error("The server URL cannot contain credentials, query parameters or fragments.");
    }
    url.pathname = "";
    return url;
  };

  const clearFrameWatchdog = () => {
    if (frameWatchdog !== null) {
      clearTimeout(frameWatchdog);
      frameWatchdog = null;
    }
  };

  const watchForFirstFrame = () => {
    clearFrameWatchdog();
    frameWatchdog = setTimeout(() => {
      frameWatchdog = null;
      setStatus("Host connected, but no screen frame arrived. Check the host's screen-capture permission.", "error");
    }, 12000);
  };

  const closeSession = (message = "Disconnected") => {
    clearFrameWatchdog();
    sessionToken = null;
    if (currentFrameUrl) { URL.revokeObjectURL(currentFrameUrl); currentFrameUrl = null; }
    remoteImage.hidden = true;
    const placeholder = remoteView.querySelector("span");
    if (placeholder) placeholder.hidden = false;
    if (socket) {
      const current = socket;
      socket = null;
      current.close(1000, "viewer_disconnected");
    }
    button.disabled = false;
    disconnectButton.disabled = true;
    setStatus(message);
  };

  passcodeInput.addEventListener("input", () => {
    passcodeInput.value = passcodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (socket || button.disabled) return;

    const base = normalizeServer(SIGNALING_SERVER);

    button.disabled = true;
    setStatus("Redeeming one-time code…");
    try {
      const response = await fetch(new URL("/api/redeem", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ passcode: passcodeInput.value })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(response.status === 404
          ? "Code is invalid, expired or already used."
          : (result.error || `Pairing failed (HTTP ${response.status}).`));
      }
      if (typeof result.viewerToken !== "string" || !result.viewerToken) {
        throw new Error("The signaling server returned an invalid session.");
      }

      sessionToken = result.viewerToken;
      const wsUrl = new URL("/ws", base);
      wsUrl.protocol = base.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(wsUrl);
      setStatus("Code accepted. Authenticating secure connection…");

      socket.addEventListener("open", () => {
        if (!sessionToken) return socket.close();
        socket.send(JSON.stringify({ type: "auth", role: "viewer", token: sessionToken }));
      });
      socket.addEventListener("message", (message) => {
        if (message.data instanceof Blob) {
          clearFrameWatchdog();
          if (currentFrameUrl) URL.revokeObjectURL(currentFrameUrl);
          const jpegFrame = new Blob([message.data], { type: "image/jpeg" });
          currentFrameUrl = URL.createObjectURL(jpegFrame);
          remoteImage.src = currentFrameUrl;
          remoteImage.hidden = false;
          const placeholder = remoteView.querySelector("span");
          if (placeholder) placeholder.hidden = true;
          setStatus("Receiving live screen frames.", "connected");
          return;
        }
        let data;
        try { data = JSON.parse(message.data); } catch { return; }
        if (data.type === "ready" && data.role === "viewer") {
          setStatus("Connected to host. Waiting for the first screen frame…", "connected");
          disconnectButton.disabled = false;
        } else if (data.type === "peer-ready") {
          setStatus("Host is online. Waiting for the first screen frame…", "connected");
          watchForFirstFrame();
        } else if (data.type === "peer-closed") {
          clearFrameWatchdog();
          setStatus("The other device disconnected.", "error");
          remoteImage.hidden = true;
          if (currentFrameUrl) { URL.revokeObjectURL(currentFrameUrl); currentFrameUrl = null; }
          const placeholder = remoteView.querySelector("span");
          if (placeholder) placeholder.hidden = false;
        } else if (["offer", "answer", "ice", "signal", "video"].includes(data.type)) {
          setStatus("Signaling message received. Media negotiation is not active; this session uses JPEG screen frames.", "connected");
        }
      });
      socket.addEventListener("error", () => {
        setStatus("Could not connect to signaling server. Check its URL and deployment.", "error");
      });
      socket.addEventListener("close", (event) => {
        clearFrameWatchdog();
        socket = null;
        sessionToken = null;
        if (currentFrameUrl) { URL.revokeObjectURL(currentFrameUrl); currentFrameUrl = null; }
        remoteImage.hidden = true;
        const placeholder = remoteView.querySelector("span");
        if (placeholder) placeholder.hidden = false;
        button.disabled = false;
        disconnectButton.disabled = true;
        if (event.code === 4006) setStatus("The pairing session expired. Generate a new code on the host.", "error");
        else if (event.code !== 1000) setStatus("Connection closed. Redeem a new one-time code to reconnect.", "error");
        else setStatus("Disconnected");
      });
    } catch (error) {
      sessionToken = null;
      button.disabled = false;
      setStatus(error.message || "Could not connect.", "error");
    }
  });

  const fullscreenButton = document.getElementById("fullscreenButton");
  fullscreenButton.addEventListener("click", async () => {
    try {
      if (!document.fullscreenElement) await remoteView.requestFullscreen();
      else await document.exitFullscreen();
    } catch {
      setStatus("Fullscreen is unavailable in this browser.", "error");
    }
  });
  document.addEventListener("fullscreenchange", () => {
    const active = document.fullscreenElement === remoteView;
    fullscreenButton.setAttribute("aria-label", active ? "Exit fullscreen" : "Enter fullscreen");
    fullscreenButton.title = active ? "Exit fullscreen" : "Fullscreen";
    fullscreenButton.textContent = active ? "×" : "⛶";
  });

  disconnectButton.addEventListener("click", () => closeSession());
  window.addEventListener("beforeunload", () => {
    sessionToken = null;
    if (currentFrameUrl) URL.revokeObjectURL(currentFrameUrl);
    if (socket) socket.close(1000, "page_unloaded");
  });
})();
