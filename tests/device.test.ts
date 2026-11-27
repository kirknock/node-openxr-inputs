import assert from "node:assert/strict";
import { test } from "node:test";
import { busName, classify, isWanted, parseSysfsBitmap } from "../src/device.js";
import { Keys, keyName, relName } from "../src/codes.js";

// Real sysfs capability files (an AT keyboard, a PS/2 explorer mouse, a QEMU tablet).
const atKeyboard = { key: "402000007 ff803078f800d001 feffffdfffcfffff fffffffffffffffe", rel: "0", abs: "0" };
const ps2Mouse = { key: "1f0000 0 0 0 0", rel: "143", abs: "0" };
const qemuTablet = { key: "70000 0 0 0 0", rel: "800", abs: "3" };
const bits = (c: { key: string; rel: string; abs: string }) => ({
  key: parseSysfsBitmap(c.key), rel: parseSysfsBitmap(c.rel), abs: parseSysfsBitmap(c.abs),
});

void test("sysfs bitmaps are most-significant word first", () => {
  const b = parseSysfsBitmap("1 8000000000000001");
  assert.equal(b(0), true);
  assert.equal(b(63), true);
  assert.equal(b(64), true);
  assert.equal(b(1), false);
  assert.equal(b(65), false);
  assert.equal(b(1000), false);
});

void test("classifies a keyboard", () => {
  const caps = classify(bits(atKeyboard));
  assert.equal(caps.keyboard, true);
  assert.equal(caps.keys, false);
  assert.equal(caps.mouse, false);
});

void test("classifies a mouse with a wheel", () => {
  const caps = classify(bits(ps2Mouse));
  assert.deepEqual(caps, { keyboard: false, keys: false, mouse: true, wheel: true, hiResWheel: false, absolutePointer: false });
});

void test("classifies an absolute tablet", () => {
  const caps = classify(bits(qemuTablet));
  assert.equal(caps.absolutePointer, true);
  assert.equal(caps.mouse, false);
  assert.equal(caps.hiResWheel, true);
});

void test("power button is a key-only device", () => {
  const caps = classify(bits({ key: "10000000000000 0", rel: "0", abs: "0" }));
  assert.equal(caps.keyboard, false);
  assert.equal(caps.keys, true);
});

void test("selection", () => {
  const kb = classify(bits(atKeyboard));
  const sel = { keyboards: false, mice: true, absolutePointers: false, keyDevices: false };
  assert.equal(isWanted(kb, sel), false);
  assert.equal(isWanted(kb, { ...sel, keyboards: true }), true);
});

void test("bus names", () => {
  assert.equal(busName(0x03), "usb");
  assert.equal(busName(0x05), "bluetooth");
  assert.equal(busName(0x11), "i8042");
  assert.equal(busName(0x99), "other");
});

void test("code names", () => {
  assert.equal(keyName(Keys.KEY_A), "KEY_A");
  assert.equal(keyName(0x110), "BTN_LEFT");
  assert.equal(keyName(0x100), "BTN_0");
  assert.equal(keyName(0x130), "BTN_SOUTH");
  assert.equal(keyName(0x2ff), "KEY_0x2ff");
  assert.equal(relName(8), "REL_WHEEL");
});
