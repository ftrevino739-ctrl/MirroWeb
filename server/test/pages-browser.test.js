import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const pagesUrl = "https://ftrevino739-ctrl.github.io/MirroWeb/";

const repositoryRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

async function startProjectPreview() {
  const server = createServer((request, response) => {
    void (async () => {
      const pathname = decodeURIComponent(new URL(request.url || "/", "http://127.0.0.1").pathname);
      if (!pathname.startsWith("/MirroWeb/")) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }

      const relativePath = pathname.slice("/MirroWeb/".length) || "index.html";
      const filePath = resolve(repositoryRoot, relativePath);
      if (filePath !== repositoryRoot && !filePath.startsWith(repositoryRoot + sep)) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }

      const body = await readFile(filePath);
      const contentTypes = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8"
      };
      response.writeHead(200, {
        "content-type": contentTypes[extname(filePath)] || "application/octet-stream",
        "cache-control": "no-store"
      });
      response.end(body);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(404);
      response.end("Not found");
    });
  });

  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  return {
    server,
    url: `http://127.0.0.1:${address.port}/MirroWeb/`
  };
}

test("published GitHub Pages UI works on desktop and iPad-sized viewports", { timeout: 90000 }, async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"]
  });
  const pageErrors = [];

  try {
    const page = await browser.newPage({
      viewport: { width: 1365, height: 850 }
    });
    page.on("pageerror", error => pageErrors.push(error.message));

    const response = await page.goto(pagesUrl, {
      waitUntil: "networkidle",
      timeout: 30000
    });
    assert.equal(response?.status(), 200, "published GitHub Pages must return HTTP 200");
    assert.equal(await page.title(), "MirroWeb");
    assert.equal(await page.locator("#redeemForm").count(), 1);
    assert.equal(await page.locator("#passcode").isVisible(), true);
    assert.equal(await page.locator("#redeemButton").isVisible(), true);

    const stylesheetLoaded = await page.locator('link[rel="stylesheet"]').evaluate(element => Boolean(element.sheet));
    assert.equal(stylesheetLoaded, true, "the published stylesheet must load in Chromium");

    const passcode = page.locator("#passcode");
    await passcode.fill("ab12cd34");
    assert.equal(await passcode.inputValue(), "AB12CD34", "pairing code input should normalize letters to uppercase");

    await passcode.fill("INVALID1");
    await page.locator("#redeemButton").click();
    await page.waitForFunction(
      () => document.querySelector("#connectionStatus")?.dataset.state === "error",
      null,
      { timeout: 15000 }
    );
    assert.equal(
      (await page.locator("#connectionStatus").textContent())?.trim(),
      "Code is invalid, expired or already used.",
      "the UI should display the backend's invalid/expired pairing response"
    );
    assert.equal(await page.locator("#redeemButton").isEnabled(), true, "the Connect button should recover after a rejected code");

    await page.setViewportSize({ width: 820, height: 1180 });
    const layout = await page.evaluate(() => ({
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      passcodeVisible: Boolean(document.querySelector("#passcode")?.getBoundingClientRect().width)
    }));
    assert.equal(layout.passcodeVisible, true, "pairing control should remain visible at iPad viewport dimensions");
    assert.ok(
      layout.documentWidth <= layout.viewportWidth,
      `page should not overflow horizontally at iPad viewport size (${layout.documentWidth}px > ${layout.viewportWidth}px)`
    );
    assert.deepEqual(pageErrors, [], "the published page should not throw JavaScript runtime errors");
  } finally {
    await browser.close();
  }
});

test("PR branch preview renders and accepts formatted pairing-code paste on iPad", { timeout: 60000 }, async () => {
  const preview = await startProjectPreview();
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"]
  });
  const pageErrors = [];

  try {
    const page = await browser.newPage({
      viewport: { width: 1365, height: 850 }
    });
    page.on("pageerror", error => pageErrors.push(error.message));

    const response = await page.goto(preview.url, {
      waitUntil: "networkidle",
      timeout: 15000
    });
    assert.equal(response?.status(), 200, "the branch preview should serve its Pages-style root");
    assert.equal(await page.title(), "MirroWeb");
    for (const selector of ["#remoteView", "#remoteControlButton", "#launcherButton", "#switchAppButton", "#fullscreenButton"]) {
      assert.equal(await page.locator(selector).count(), 1, `the PR viewer control ${selector} should exist`);
    }

    const passcode = page.locator("#passcode");
    await passcode.fill("ab-12 cd34");
    assert.equal(await passcode.inputValue(), "AB12CD34", "the PR input should accept and normalize a formatted pasted code");

    await page.setViewportSize({ width: 820, height: 1180 });
    const layout = await page.evaluate(() => ({
      viewportWidth: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      viewerWidth: document.querySelector("#remoteView")?.getBoundingClientRect().width || 0
    }));
    assert.ok(layout.viewerWidth > 0, "the remote viewer should remain visible at iPad viewport dimensions");
    assert.ok(
      layout.documentWidth <= layout.viewportWidth,
      `the PR viewer should not overflow horizontally at iPad viewport size (${layout.documentWidth}px > ${layout.viewportWidth}px)`
    );
    assert.deepEqual(pageErrors, [], "the PR branch preview should not throw JavaScript runtime errors");
  } finally {
    await browser.close();
    await new Promise(resolveClose => preview.server.close(resolveClose));
  }
});

test("viewer translates browser pointer, keyboard and wheel events into host input messages", { timeout: 30000 }, async () => {
  const preview = await startProjectPreview();
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
    await page.addInitScript(() => {
      window.__mirrowebSocketMessages = [];
      class MockWebSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor() {
          super();
          window.__mirrowebSocket = this;
          this.readyState = MockWebSocket.CONNECTING;
          this.bufferedAmount = 0;
          setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.dispatchEvent(new Event("open"));
          }, 0);
        }
        send(raw) {
          const message = JSON.parse(raw);
          window.__mirrowebSocketMessages.push(message);
          if (message.type === "auth") {
            queueMicrotask(() => {
              this.dispatchEvent(new MessageEvent("message", {
                data: JSON.stringify({ type: "ready", role: "viewer", sessionId: "browser-test" })
              }));
              this.dispatchEvent(new MessageEvent("message", {
                data: JSON.stringify({ type: "control-status", payload: { enabled: true, platform: "linux" } })
              }));
            });
          }
        }
        close() {
          this.readyState = MockWebSocket.CLOSED;
          this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
        }
      }
      window.WebSocket = MockWebSocket;
    });
    await page.route("https://mirroweb.onrender.com/api/redeem", route => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ viewerToken: "browser-test-token" })
    }));

    await page.goto(preview.url, { waitUntil: "networkidle" });
    await page.locator("#passcode").fill("AB12CD34");
    await page.locator("#redeemButton").click();
    await page.waitForFunction(() => document.querySelector("#connectionPill")?.dataset.state === "connected");
    await page.waitForFunction(() => document.querySelector("#remoteControlButton")?.disabled === false);

    // Exercise the actual binary-frame path used by the Host's JPEG relay.
    // Generate a real JPEG in Chromium and deliver it as a WebSocket Blob.
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 480;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Could not create a JPEG test frame.");
      context.fillStyle = "#182432";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#f0c674";
      context.fillRect(80, 70, 480, 340);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.82));
      if (!(blob instanceof Blob) || blob.size === 0) throw new Error("Chromium did not encode the JPEG test frame.");
      window.__mirrowebSocket.dispatchEvent(new MessageEvent("message", { data: blob }));
    });
    await page.waitForFunction(() => {
      const image = document.querySelector("#remoteImage");
      return !image?.hidden && image.complete && image.naturalWidth === 640 && image.naturalHeight === 480;
    });
    assert.equal(await page.locator("#resolutionLabel").textContent(), "640 × 480",
      "a relayed binary JPEG should update the displayed resolution");
    assert.equal((await page.locator("#frameState").textContent())?.trim(), "Receiving screen",
      "a relayed binary JPEG should move the viewer into its receiving-frame state");

    await page.locator("#remoteControlButton").click();
    const imageBounds = await page.locator("#remoteImage").boundingBox();
    assert.ok(imageBounds && imageBounds.width > 0 && imageBounds.height > 0);
    await page.mouse.click(imageBounds.x + imageBounds.width / 2, imageBounds.y + imageBounds.height / 2);
    await page.locator("#remoteView").evaluate(element => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 160, bubbles: true, cancelable: true }));
    });
    await page.locator("#remoteView").focus();
    await page.keyboard.press("a");
    await page.keyboard.down("Shift");
    await page.keyboard.up("Shift");

    const messages = await page.evaluate(() => window.__mirrowebSocketMessages.filter(message => message.type === "input").map(message => message.payload));
    assert.ok(messages.some(message => message.action === "move" && Math.abs(message.x - 0.5) < 0.03 && Math.abs(message.y - 0.5) < 0.03),
      "a center click should become normalized host pointer coordinates");
    assert.ok(messages.some(message => message.action === "button" && message.button === "left" && message.pressed === true),
      "pointer down should press the host left mouse button");
    assert.ok(messages.some(message => message.action === "button" && message.button === "left" && message.pressed === false),
      "pointer up should release the host left mouse button");
    assert.ok(messages.some(message => message.action === "scroll" && message.deltaY === 2),
      "wheel input should be normalized into a host scroll message");
    assert.ok(messages.some(message => message.action === "text" && message.value === "a"),
      "printable keyboard input should be sent as text");
    assert.ok(messages.some(message => message.action === "key" && message.key === "Shift" && message.pressed === true),
      "modifier keydown should be sent to the host");
    assert.ok(messages.some(message => message.action === "key" && message.key === "Shift" && message.pressed === false),
      "modifier keyup should release the host key");

    await page.locator("#launcherButton").click();
    await page.locator("#switchAppButton").click();
    let shortcutMessages = await page.evaluate(() => window.__mirrowebSocketMessages.filter(message => message.type === "input").map(message => message.payload));
    assert.ok(shortcutMessages.some(message => message.action === "key" && message.key === "Meta" && message.pressed === true),
      "Linux launcher shortcut should press Super/Meta");
    assert.ok(shortcutMessages.some(message => message.action === "key" && message.key === "Alt" && message.pressed === true),
      "Linux application switching should press Alt");
    assert.ok(shortcutMessages.some(message => message.action === "key" && message.key === "Tab" && message.pressed === true),
      "Linux application switching should press Tab");

    await page.evaluate(() => {
      window.__mirrowebSocket.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ type: "control-status", payload: { enabled: true, platform: "macos" } })
      }));
    });
    assert.equal(await page.locator("#launcherButton").textContent(), "Spotlight");
    await page.locator("#launcherButton").click();
    shortcutMessages = await page.evaluate(() => window.__mirrowebSocketMessages.filter(message => message.type === "input").map(message => message.payload));
    assert.ok(shortcutMessages.some(message => message.action === "key" && message.key === " " && message.pressed === true),
      "macOS launcher shortcut should use Command+Space");
    assert.ok(shortcutMessages.some(message => message.action === "key" && message.key === "Meta" && message.pressed === true),
      "macOS launcher shortcut should use Command/Meta");

    await page.keyboard.down("Shift");
    await page.evaluate(() => {
      window.__mirrowebSocket.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ type: "control-status", payload: { enabled: false, platform: "macos" } })
      }));
    });
    assert.equal(await page.locator("#remoteControlButton").isDisabled(), true,
      "revoking host consent should disable remote control immediately");
    shortcutMessages = await page.evaluate(() => window.__mirrowebSocketMessages.filter(message => message.type === "input").map(message => message.payload));
    assert.ok(shortcutMessages.some(message => message.action === "key" && message.key === "Shift" && message.pressed === false),
      "revoking host consent should release every held modifier key");
    await page.keyboard.up("Shift");
  } finally {
    await browser.close();
    await new Promise(resolveClose => preview.server.close(resolveClose));
  }
});
