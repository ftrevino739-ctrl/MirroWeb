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
