import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const pagesUrl = "https://ftrevino739-ctrl.github.io/MirroWeb/";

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
    await passcode.fill("ab-12 cd34");
    assert.equal(await passcode.inputValue(), "AB12CD34", "pairing code input should normalize case and remove separators");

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
