(() => {
  "use strict";

  const form = document.getElementById("redeemForm");
  const serverInput = document.getElementById("serverUrl");
  const passcodeInput = document.getElementById("passcode");
  const button = document.getElementById("redeemButton");
  const disconnectButton = document.getElementById("disconnectButton");
  const status = document.getElementById("connectionStatus");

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

  const closeSession = (message = "Disconnected") => {
    sessionToken = null;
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

    let base;
    try {
      base = normalizeServer(serverInput.value.trim());
    } catch (error) {
      setStatus(error.message, "error");
      return;
    }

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
        let data;
        try { data = JSON.parse(message.data); } catch { return; }
        if (data.type === "ready" && data.role === "viewer") {
          setStatus("Connected to host. Waiting for screen streaming support.", "connected");
          disconnectButton.disabled = false;
        } else if (data.type === "peer-ready") {
          setStatus("Host is online. Secure signaling is ready; screen streaming is not implemented yet.", "connected");
        } else if (["offer", "answer", "ice", "signal", "video"].includes(data.type)) {
          setStatus("Signaling message received. Media rendering is not implemented yet.", "connected");
        }
      });
      socket.addEventListener("error", () => {
        setStatus("Could not connect to signaling server. Check its URL and deployment.", "error");
      });
      socket.addEventListener("close", (event) => {
        socket = null;
        sessionToken = null;
        button.disabled = false;
        disconnectButton.disabled = true;
        if (event.code !== 1000) setStatus("Connection closed. Redeem a new one-time code to reconnect.", "error");
        else setStatus("Disconnected");
      });
    } catch (error) {
      sessionToken = null;
      button.disabled = false;
      setStatus(error.message || "Could not connect.", "error");
    }
  });

  disconnectButton.addEventListener("click", () => closeSession());
  window.addEventListener("beforeunload", () => {
    sessionToken = null;
    if (socket) socket.close(1000, "page_unloaded");
  });
})();
