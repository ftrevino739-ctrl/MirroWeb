import test from "node:test";
import assert from "node:assert/strict";
import { getPrintableText } from "../../keyboard-input.mjs";

test("returns ordinary printable characters", () => {
  assert.equal(getPrintableText({ key: "a" }), "a");
  assert.equal(getPrintableText({ key: "A", shiftKey: true }), "A");
});

test("forwards repeated keydown events so held keys repeat remotely", () => {
  assert.equal(getPrintableText({ key: "a", repeat: false }), "a");
  assert.equal(getPrintableText({ key: "a", repeat: true }), "a");
});

test("leaves modifier shortcuts to the key event path", () => {
  assert.equal(getPrintableText({ key: "c", ctrlKey: true }), null);
  assert.equal(getPrintableText({ key: "c", metaKey: true }), null);
  assert.equal(getPrintableText({ key: "x", altKey: true }), null);
});

test("does not emit incomplete IME composition or dead keys", () => {
  assert.equal(getPrintableText({ key: "a", isComposing: true }), null);
  assert.equal(getPrintableText({ key: "Dead" }), null);
  assert.equal(getPrintableText({ key: "Process" }), null);
});

test("rejects non-printable and multi-character keys", () => {
  assert.equal(getPrintableText({ key: "Enter" }), null);
  assert.equal(getPrintableText({ key: "ArrowLeft" }), null);
  assert.equal(getPrintableText({ key: "" }), null);
  assert.equal(getPrintableText({ key: "ab" }), null);
});
