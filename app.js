import { getPrintableText } from "./keyboard-input.mjs";

(() => {
  "use strict";
  const form = document.getElementById("redeemForm");
  const passcodeInput = document.getElementById("passcode");
  const button = document.getElementById("redeemButton");
  const disconnectButton = document.getElementById("disconnectButton");
  const fullscreenButton = document.getElementById("fullscreenButton");
  const remoteControlButton = document.getElementById("remoteControlButton");
  const launcherButton = document.getElementById("launcherButton");
  const switchAppButton = document.getElementById("switchAppButton");
  const shortcutButtons = [launcherButton, switchAppButton];
  const status = document.getElementById("connectionStatus");
  const remoteView = document.getElementById("remoteView");
  const remoteImage = document.getElementById("remoteImage");
  const emptyState = remoteView.querySelector(".empty-state");
  const connectionPill = document.getElementById("connectionPill");
  const connectPanel = document.querySelector(".connect-panel");
  const viewerActions = document.querySelector(".viewer-actions");
  const enterDesktopMode = () => {
    document.body.classList.add("desktop-mode");
    if (disconnectButton.parentElement !== viewerActions) viewerActions.prepend(disconnectButton);
  };
  const exitDesktopMode = () => {
    document.body.classList.remove("desktop-mode");
    if (disconnectButton.parentElement !== connectPanel) connectPanel.append(disconnectButton);
  };
  const frameState = document.getElementById("frameState");
  const resolutionLabel = document.getElementById("resolutionLabel");
  let currentFrameUrl = null;
  let frameWatchdog = null;
  const SIGNALING_SERVER = "https://mirroweb.onrender.com";
  let socket = null;
  let sessionToken = null;
  let remoteControlEnabled = false;
  let hostAllowsRemoteControl = false;
  let hostPlatform = null;
  let lastPointerSentAt = 0;
  const pressedPointerButtons = new Set();
  const pressedRemoteKeys = new Set();
  const pressedRemoteKeyCodes = new Map();
  let nextCloseMessage = null;
  let peerConnection = null;
  let frameChannel = null;
  let webRtcStarting = false;
  const pendingWebRtcFrames = new Map();

  const syncShortcutButtons = () => {
    const supportedPlatform = ["windows", "linux", "macos"].includes(hostPlatform);
    const enabled = remoteControlEnabled && hostAllowsRemoteControl && supportedPlatform;
    const isMacHost = hostPlatform === "macos";
    launcherButton.textContent = isMacHost ? "Spotlight" : "Launcher";
    launcherButton.title = isMacHost
      ? "Open Spotlight on the remote Mac (Command+Space)"
      : "Open the remote application launcher (Super / Windows key)";
    switchAppButton.title = isMacHost
      ? "Switch between remote Mac applications (Command+Tab)"
      : "Switch between remote applications (Alt+Tab)";
    for (const shortcutButton of shortcutButtons) shortcutButton.disabled = !enabled;
  };
  const sendRemoteShortcut = (keys) => {
    if (!remoteControlEnabled || !hostAllowsRemoteControl) return;
    const pressed = [];
    for (const key of keys) {
      if (!sendInput({ action: "key", key, pressed: true })) break;
      pressed.push(key);
    }
    for (const key of pressed.reverse()) sendInput({ action: "key", key, pressed: false });
  };
  const setStatus = (message, state = "idle") => {
    status.textContent = message;
    status.dataset.state = state;
    connectionPill.dataset.state = state;
    connectionPill.querySelector("span").textContent = state === "connected" ? "Connected" : state === "error" ? "Issue" : "Offline";
  };
  const normalizeServer = (value) => {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol)) throw new Error("Use an HTTPS signaling server URL.");
    if (url.username || url.password || url.search || url.hash) throw new Error("The server URL cannot contain credentials, query parameters or fragments.");
    url.pathname = "";
    return url;
  };
  const clearFrameWatchdog = () => {
    if (frameWatchdog !== null) { clearTimeout(frameWatchdog); frameWatchdog = null; }
  };
  const showEmptyState = () => {
    remoteImage.hidden = true;
    emptyState.hidden = false;
    resolutionLabel.textContent = "No display detected";
  };
  const watchForFirstFrame = () => {
    clearFrameWatchdog();
    frameWatchdog = setTimeout(() => {
      frameWatchdog = null;
      setStatus("Host connected, but no screen frame arrived. Check screen-capture permission on the host.", "error");
      frameState.textContent = "No video frames";
    }, 12000);
  };
  const disposeWebRtc = () => {
    if (frameChannel) { try { frameChannel.close(); } catch {} frameChannel = null; }
    if (peerConnection) { try { peerConnection.close(); } catch {} peerConnection = null; }
    webRtcStarting = false;
    pendingWebRtcFrames.clear();
  };
  const receiveWebRtcChunk = (data) => {
    if (!(data instanceof ArrayBuffer) || data.byteLength < 13) return;
    const bytes = new Uint8Array(data);
    const header = new DataView(data);
    const frameId = header.getUint32(0);
    const chunkIndex = header.getUint16(4);
    const chunkCount = header.getUint16(6);
    const totalSize = header.getUint32(8);
    if (!chunkCount || chunkCount > 128 || chunkIndex >= chunkCount || !totalSize || totalSize > 4 * 1024 * 1024) return;
    let frame = pendingWebRtcFrames.get(frameId);
    if (!frame) {
      if (pendingWebRtcFrames.size >= 3) pendingWebRtcFrames.delete(pendingWebRtcFrames.keys().next().value);
      frame = { chunkCount, totalSize, chunks: new Array(chunkCount), received: 0 };
      pendingWebRtcFrames.set(frameId, frame);
    }
    if (frame.chunkCount !== chunkCount || frame.totalSize !== totalSize || frame.chunks[chunkIndex]) return;
    const chunk = bytes.slice(12);
    frame.chunks[chunkIndex] = chunk;
    frame.received += 1;
    if (frame.received !== frame.chunkCount) return;
    const assembled = new Uint8Array(frame.totalSize);
    let offset = 0;
    for (const part of frame.chunks) {
      if (!part || offset + part.length > assembled.length) {
        pendingWebRtcFrames.delete(frameId);
        return;
      }
      assembled.set(part, offset);
      offset += part.length;
    }
    pendingWebRtcFrames.delete(frameId);
    if (offset === assembled.length) renderFrame(assembled.buffer);
  };
  const waitForIceGathering = (pc) => new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      pc.removeEventListener("icegatheringstatechange", onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => { if (pc.iceGatheringState === "complete") finish(); };
    const timer = setTimeout(finish, 12000);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
  const renderFrame = (data) => {
    clearFrameWatchdog();
    if (currentFrameUrl) URL.revokeObjectURL(currentFrameUrl);
    const blob = data instanceof Blob ? data : new Blob([data], { type: "image/jpeg" });
    currentFrameUrl = URL.createObjectURL(blob);
    remoteImage.src = currentFrameUrl;
    remoteImage.hidden = false;
    emptyState.hidden = true;
    frameState.textContent = frameChannel?.readyState === "open" ? "Receiving direct stream" : "Receiving screen";
    setStatus("Receiving screen frames.", "connected");
    remoteImage.onload = () => {
      if (remoteImage.naturalWidth && remoteImage.naturalHeight) {
        resolutionLabel.textContent = `${remoteImage.naturalWidth} × ${remoteImage.naturalHeight}`;
      }
    };
  };
  const startWebRtc = async () => {
    if (peerConnection || webRtcStarting || !sessionToken || !socket || socket.readyState !== WebSocket.OPEN) return;
    webRtcStarting = true;
    try {
      const configResponse = await fetch(new URL("/api/ice-config", SIGNALING_SERVER), {
        headers: { authorization: `Bearer ${sessionToken}` },
        cache: "no-store"
      });
      if (!configResponse.ok) throw new Error(`ICE configuration request failed (HTTP ${configResponse.status}).`);
      const config = await configResponse.json();
      if (!sessionToken || !socket || socket.readyState !== WebSocket.OPEN) return;
      if (!Array.isArray(config.iceServers) || !config.iceServers.length) throw new Error("The signaling server returned no ICE servers.");
      const pc = new RTCPeerConnection({ iceServers: config.iceServers });
      peerConnection = pc;
      const channel = pc.createDataChannel("mirroweb-frames", { ordered: false, maxRetransmits: 0 });
      frameChannel = channel;
      channel.binaryType = "arraybuffer";
      channel.onmessage = (event) => receiveWebRtcChunk(event.data);
      channel.onopen = () => {
        frameState.textContent = "Receiving direct stream";
        setStatus("Direct WebRTC connection established.", "connected");
      };
      channel.onclose = () => {
        if (peerConnection === pc) setStatus("Direct stream closed. Waiting for relay frames…", "connected");
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") {
          setStatus("Direct WebRTC connection established.", "connected");
        } else if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
          setStatus("Direct connection unavailable. Trying the relay stream.", "error");
        }
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc);
      if (peerConnection !== pc || !sessionToken) return;
      if (socket && socket.readyState === WebSocket.OPEN && pc.localDescription) {
        socket.send(JSON.stringify({ type: "offer", payload: pc.localDescription }));
      } else {
        throw new Error("Signaling connection closed before the offer was sent.");
      }
    } catch (error) {
      disposeWebRtc();
      setStatus(`WebRTC unavailable; using the relay stream. ${error.message || ""}`, "error");
    } finally {
      webRtcStarting = false;
    }
  };
  const sendInput = (payload) => {
    if (!remoteControlEnabled || !socket || socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 512 * 1024 && payload.pressed !== false) return false;
    socket.send(JSON.stringify({ type: "input", payload }));
    return true;
  };
  const releaseRemoteInputs = () => {
    for (const button of pressedPointerButtons) sendInput({ action: "button", button, pressed: false });
    for (const key of pressedRemoteKeys) sendInput({ action: "key", key, pressed: false });
    pressedPointerButtons.clear();
    pressedRemoteKeys.clear();
    pressedRemoteKeyCodes.clear();
  };
  const pointerButtonName = (button) => ({ 0: "left", 1: "middle", 2: "right", 3: "back", 4: "forward" })[button] || null;
  const imagePoint = (clientX, clientY) => {
    if (!remoteImage.naturalWidth || !remoteImage.naturalHeight) return null;
    const rect = remoteImage.getBoundingClientRect();
    const imageRatio = remoteImage.naturalWidth / remoteImage.naturalHeight;
    const boxRatio = rect.width / rect.height;
    let drawnWidth = rect.width, drawnHeight = rect.height, offsetX = 0, offsetY = 0;
    if (imageRatio > boxRatio) { drawnHeight = rect.width / imageRatio; offsetY = (rect.height - drawnHeight) / 2; }
    else { drawnWidth = rect.height * imageRatio; offsetX = (rect.width - drawnWidth) / 2; }
    const x = (clientX - rect.left - offsetX) / drawnWidth;
    const y = (clientY - rect.top - offsetY) / drawnHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  };
  const closeSession = (message = "Disconnected") => {
    clearFrameWatchdog();
    releaseRemoteInputs();
    exitDesktopMode();
    disposeWebRtc();
    sessionToken = null;
    if (currentFrameUrl) { URL.revokeObjectURL(currentFrameUrl); currentFrameUrl = null; }
    showEmptyState();
    if (socket) { const current = socket; socket = null; current.close(1000, "viewer_disconnected"); }
    button.disabled = false;
    disconnectButton.disabled = true;
    remoteControlEnabled = false;
    hostAllowsRemoteControl = false;
    remoteControlButton.disabled = true;
    remoteControlButton.setAttribute("aria-pressed", "false");
    remoteControlButton.textContent = "Control off";
    syncShortcutButtons();
    frameState.textContent = "Waiting for host";
    setStatus(message);
  };
  passcodeInput.addEventListener("input", () => {
    passcodeInput.value = passcodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  });
  remoteControlButton.addEventListener("click", () => {
    if (!hostAllowsRemoteControl) return;
    if (remoteControlEnabled) releaseRemoteInputs();
    remoteControlEnabled = !remoteControlEnabled;
    remoteControlButton.setAttribute("aria-pressed", String(remoteControlEnabled));
    remoteControlButton.textContent = remoteControlEnabled ? "Control on" : "Control off";
    syncShortcutButtons();
    if (remoteControlEnabled) remoteView.focus();
  });
  launcherButton.addEventListener("click", () => sendRemoteShortcut(hostPlatform === "macos" ? ["Meta", " "] : ["Meta"]));
  switchAppButton.addEventListener("click", () => sendRemoteShortcut(hostPlatform === "macos" ? ["Meta", "Tab"] : ["Alt", "Tab"]));
  remoteView.addEventListener("pointermove", (event) => {
    if (!remoteControlEnabled) return;
    const now = performance.now();
    if (now - lastPointerSentAt < 24) return;
    const point = imagePoint(event.clientX, event.clientY);
    if (!point) return;
    lastPointerSentAt = now;
    sendInput({ action: "move", ...point });
  });
  remoteView.addEventListener("pointerdown", (event) => {
    if (!remoteControlEnabled || event.button < 0 || event.button > 4) return;
    const point = imagePoint(event.clientX, event.clientY);
    if (!point) return;
    remoteView.focus({ preventScroll: true });
    try { remoteView.setPointerCapture(event.pointerId); } catch {}
    sendInput({ action: "move", ...point });
    const buttonName = pointerButtonName(event.button);
    if (buttonName && sendInput({ action: "button", button: buttonName, pressed: true })) pressedPointerButtons.add(buttonName);
    event.preventDefault();
  });
  const releasePointerButton = (event) => {
    if (!remoteControlEnabled) return;
    const buttonName = pointerButtonName(event.button);
    if (buttonName && pressedPointerButtons.has(buttonName)) {
      sendInput({ action: "button", button: buttonName, pressed: false });
      pressedPointerButtons.delete(buttonName);
    }
    event.preventDefault();
  };
  remoteView.addEventListener("pointerup", releasePointerButton);
  remoteView.addEventListener("pointercancel", releaseRemoteInputs);
  remoteView.addEventListener("lostpointercapture", (event) => {
    if (event.buttons === 0 && pressedPointerButtons.size) releaseRemoteInputs();
  });
  remoteView.addEventListener("contextmenu", (event) => { if (remoteControlEnabled) event.preventDefault(); });
  remoteView.addEventListener("wheel", (event) => {
    if (!remoteControlEnabled) return;
    const deltaY = Math.max(-8, Math.min(8, Math.round(event.deltaY / 80)));
    if (deltaY) sendInput({ action: "scroll", deltaY });
    event.preventDefault();
  }, { passive: false });
  const specialKeys = ["Enter","Backspace","Tab","Escape","Delete","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"," ","Meta","Control","Shift","Alt","CapsLock",...Array.from({ length: 12 }, (_, index) => `F${index + 1}`)];
  remoteView.addEventListener("keydown", (event) => {
    if (!remoteControlEnabled) return;
    if (event.isComposing || event.key === "Dead" || event.key === "Process") return;
    const printableText = getPrintableText(event);
    if (printableText !== null) {
      sendInput({ action: "text", value: printableText });
    } else if (specialKeys.includes(event.key) || event.key.length === 1) {
      const identity = event.code || event.key;
      if (!event.repeat && !pressedRemoteKeyCodes.has(identity)) {
        const alreadyHeld = [...pressedRemoteKeyCodes.values()].includes(event.key);
        if (alreadyHeld || sendInput({ action: "key", key: event.key, pressed: true })) {
          pressedRemoteKeyCodes.set(identity, event.key);
          if (!alreadyHeld) pressedRemoteKeys.add(event.key);
        }
      }
    } else return;
    event.preventDefault();
  });
  remoteView.addEventListener("keyup", (event) => {
    if (!remoteControlEnabled) return;
    const identity = event.code || event.key;
    const heldKey = pressedRemoteKeyCodes.get(identity);
    if (heldKey) {
      pressedRemoteKeyCodes.delete(identity);
      const stillHeld = [...pressedRemoteKeyCodes.values()].includes(heldKey);
      if (!stillHeld) {
        sendInput({ action: "key", key: heldKey, pressed: false });
        pressedRemoteKeys.delete(heldKey);
      }
      event.preventDefault();
    }
  });
  remoteView.addEventListener("blur", releaseRemoteInputs);
  window.addEventListener("blur", releaseRemoteInputs);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseRemoteInputs();
  });
  fullscreenButton.addEventListener("click", async () => {
    try {
      if (document.fullscreenElement === remoteView.closest(".viewer-panel")) await document.exitFullscreen();
      else await remoteView.closest(".viewer-panel").requestFullscreen();
    } catch { setStatus("Full-screen mode is unavailable in this browser.", "error"); }
  });
  document.addEventListener("fullscreenchange", () => {
    const active = document.fullscreenElement === remoteView.closest(".viewer-panel");
    fullscreenButton.textContent = active ? "×" : "⛶";
    fullscreenButton.setAttribute("aria-label", active ? "Exit full screen" : "Enter full screen");
    fullscreenButton.title = active ? "Exit full screen" : "Full screen";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (socket || button.disabled) return;
    const base = normalizeServer(SIGNALING_SERVER);
    button.disabled = true;
    setStatus("Redeeming one-time code…");
    try {
      const response = await fetch(new URL("/api/redeem", base), {
        method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ passcode: passcodeInput.value })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(response.status === 404 ? "Code is invalid, expired or already used." : (result.error || `Pairing failed (HTTP ${response.status}).`));
      if (typeof result.viewerToken !== "string" || !result.viewerToken) throw new Error("The signaling server returned an invalid session.");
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
          renderFrame(message.data);
          return;
        }
        let data;
        try { data = JSON.parse(message.data); } catch { return; }
        if (data.type === "ready" && data.role === "viewer") {
          passcodeInput.value = "";
          enterDesktopMode();
          setStatus("Connected to host. Waiting for the first screen frame…", "connected");
          disconnectButton.disabled = false;
          remoteControlButton.disabled = true;
          remoteControlButton.textContent = "Waiting for host";
        } else if (data.type === "control-status") {
          const allowed = data.payload?.enabled === true;
          const reportedPlatform = data.payload?.platform;
          hostPlatform = ["windows", "linux", "macos"].includes(reportedPlatform) ? reportedPlatform : null;
          if (!allowed && remoteControlEnabled) releaseRemoteInputs();
          hostAllowsRemoteControl = allowed;
          if (!allowed) {
            remoteControlEnabled = false;
            remoteControlButton.setAttribute("aria-pressed", "false");
          }
          remoteControlButton.disabled = !allowed;
          remoteControlButton.textContent = allowed ? "Control off" : "Host disabled";
          syncShortcutButtons();
        } else if (data.type === "peer-ready") {
          setStatus("Host is online. Negotiating direct WebRTC stream…", "connected");
          frameState.textContent = "Starting direct stream";
          watchForFirstFrame();
          startWebRtc();
        } else if (data.type === "answer" && peerConnection) {
          peerConnection.setRemoteDescription(data.payload).catch((error) => {
            disposeWebRtc();
            setStatus(`WebRTC answer rejected; using relay stream. ${error.message || ""}`, "error");
          });
        } else if (data.type === "webrtc-error") {
          disposeWebRtc();
          setStatus(`WebRTC negotiation failed; using relay stream. ${data.payload?.message || ""}`, "error");
        } else if (data.type === "peer-closed") {
          clearFrameWatchdog();
          disposeWebRtc();
          releaseRemoteInputs();
          remoteControlEnabled = false;
          hostAllowsRemoteControl = false;
          hostPlatform = null;
          remoteControlButton.disabled = true;
          remoteControlButton.textContent = "Control off";
          remoteControlButton.setAttribute("aria-pressed", "false");
          syncShortcutButtons();
          showEmptyState();
          frameState.textContent = "Host disconnected";
          if (currentFrameUrl) { URL.revokeObjectURL(currentFrameUrl); currentFrameUrl = null; }
          nextCloseMessage = "Host disconnected. Enter a new code to reconnect.";
          if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "host_disconnected");
        } else if (["offer", "answer", "ice", "signal", "video"].includes(data.type)) {
          setStatus("Signaling received. This build currently streams JPEG screen frames.", "connected");
        }
      });
      socket.addEventListener("error", () => setStatus("Could not connect to signaling server. Check its deployment.", "error"));
      socket.addEventListener("close", (event) => {
        clearFrameWatchdog();
        const closeMessage = nextCloseMessage;
        nextCloseMessage = null;
        disposeWebRtc();
        socket = null; sessionToken = null;
        if (currentFrameUrl) { URL.revokeObjectURL(currentFrameUrl); currentFrameUrl = null; }
        showEmptyState();
        exitDesktopMode();
        button.disabled = false; disconnectButton.disabled = true;
        releaseRemoteInputs(); remoteControlEnabled = false; hostAllowsRemoteControl = false; hostPlatform = null; remoteControlButton.disabled = true; remoteControlButton.textContent = "Control off"; remoteControlButton.setAttribute("aria-pressed", "false"); syncShortcutButtons();
        frameState.textContent = "Waiting for host";
        if (closeMessage) setStatus(closeMessage, "error");
        else if (event.code === 4006) setStatus("The pairing session expired. Generate a new code on the host.", "error");
        else if (event.code !== 1000) setStatus("Connection closed. Redeem a new one-time code to reconnect.", "error");
        else setStatus("Disconnected");
      });
    } catch (error) {
      sessionToken = null; button.disabled = false;
      setStatus(error.message || "Could not connect.", "error");
    }
  });
  disconnectButton.addEventListener("click", () => closeSession());
  window.addEventListener("beforeunload", () => {
    sessionToken = null;
    if (currentFrameUrl) URL.revokeObjectURL(currentFrameUrl);
    if (socket) socket.close(1000, "page_unloaded");
  });
})();