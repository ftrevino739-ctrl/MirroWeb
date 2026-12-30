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
