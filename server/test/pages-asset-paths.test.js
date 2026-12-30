import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";

const repositoryRoot = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const indexPath = resolve(repositoryRoot, "index.html");
const html = readFileSync(indexPath, "utf8");
const pagesBase = new URL("https://ftrevino739-ctrl.github.io/MirroWeb/");

function readAttributes(tag) {
  const attributes = new Map();
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(["'])(.*?)\2/g;
  for (const match of tag.matchAll(pattern)) {
    attributes.set(match[1].toLowerCase(), match[3]);
  }
  return attributes;
}

function localHtmlAssets(source) {
  const assets = [];
  for (const match of source.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const tagName = match[1].toLowerCase();
    const attributes = readAttributes(match[0]);
    const value = tagName === "script"
      ? attributes.get("src")
      : attributes.get("href");
    if (!value) continue;

    if (tagName === "link" && !attributes.get("rel")?.toLowerCase().split(/\s+/).includes("stylesheet")) {
      continue;
    }
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(value)) continue;
    assets.push(value);
  }
  return assets;
}

test("GitHub Pages root entry point exists with the expected lowercase name", () => {
  assert.ok(existsSync(indexPath), "index.html must exist at the Pages publishing root");
  assert.match(html, /<html\b[^>]*\blang\s*=\s*["']en["']/i);
});

test("all local HTML script and stylesheet assets resolve under the project Pages path", () => {
  const assets = localHtmlAssets(html);
  assert.ok(assets.length > 0, "index.html should reference local browser assets");

  for (const reference of assets) {
    assert.ok(!reference.startsWith("/"), `Use a relative asset path, not an origin-root path: ${reference}`);
    const resolvedUrl = new URL(reference, pagesBase);
    assert.equal(resolvedUrl.origin, pagesBase.origin, `Asset must stay on the Pages origin: ${reference}`);
    assert.ok(
      resolvedUrl.pathname.startsWith(pagesBase.pathname),
      `Asset escaped the /MirroWeb/ project path: ${reference} -> ${resolvedUrl.pathname}`
    );

    const relativePath = decodeURIComponent(resolvedUrl.pathname.slice(pagesBase.pathname.length));
    const assetPath = resolve(repositoryRoot, relativePath);
    assert.ok(
      assetPath === repositoryRoot || assetPath.startsWith(repositoryRoot + sep),
      `Asset path must stay inside the repository: ${reference}`
    );
    assert.ok(existsSync(assetPath), `Referenced local asset does not exist: ${reference}`);
  }
});

test("browser JavaScript module imports resolve under the project Pages path", () => {
  const appPath = resolve(repositoryRoot, "app.js");
  const appSource = readFileSync(appPath, "utf8");
  const importPattern = /^\s*import\s+.*?\s+from\s+["']([^"']+)["'];?/gm;
  const imports = [...appSource.matchAll(importPattern)].map(match => match[1]);
  assert.ok(imports.length > 0, "app.js should expose its browser module dependencies to this check");

  const appUrl = new URL("app.js", pagesBase);
  for (const specifier of imports) {
    assert.ok(
      specifier.startsWith("./") || specifier.startsWith("../"),
      `Browser module imports must be relative for static GitHub Pages hosting: ${specifier}`
    );
    const resolvedUrl = new URL(specifier, appUrl);
    assert.equal(resolvedUrl.origin, pagesBase.origin, `Module import must stay on the Pages origin: ${specifier}`);
    assert.ok(
      resolvedUrl.pathname.startsWith(pagesBase.pathname),
      `Module import escaped the /MirroWeb/ project path: ${specifier} -> ${resolvedUrl.pathname}`
    );

    const relativePath = decodeURIComponent(resolvedUrl.pathname.slice(pagesBase.pathname.length));
    const modulePath = resolve(repositoryRoot, relativePath);
    assert.ok(
      modulePath === repositoryRoot || modulePath.startsWith(repositoryRoot + sep),
      `Module import path must stay inside the repository: ${specifier}`
    );
    assert.ok(existsSync(modulePath), `Imported browser module does not exist: ${specifier}`);
  }
});

test("formatted pairing codes can be pasted before the host normalizes them", () => {
  const passcodeTag = [...html.matchAll(/<input\\b[^>]*>/gi)]
    .map(match => match[0])
    .find(tag => /\\bid=["']passcode["']/i.test(tag));
  assert.ok(passcodeTag, "the pairing code input must exist");
  const maxLength = Number(passcodeTag.match(/\\bmaxlength=["'](\\d+)["']/i)?.[1] || 0);
  assert.ok(maxLength >= 10, "the HTML maxlength must allow separators in a pasted 8-character pairing code");

  const appSource = readFileSync(resolve(repositoryRoot, "app.js"), "utf8");
  assert.match(appSource, /\\.replace\\(\\s*\\/\\[\\^A-Z0-9\\]\\/g/, "the input handler must remove separators");
  assert.match(appSource, /\\.slice\\(0,\\s*8\\)/, "the input handler must still cap the normalized code at eight characters");
});
