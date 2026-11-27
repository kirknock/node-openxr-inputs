import assert from "node:assert/strict";
import { test } from "node:test";
import { EventTypes, Keys, MscCodes, RelAxes, SynCodes, AbsAxes } from "../src/codes.js";
import { FrameDecoder, isButtonCode, readRawEvent, writeRawEvent, type RawInputEvent } from "../src/decoder.js";
import { INPUT_EVENT_SIZE } from "../src/native/libc.js";
import { bufferBits } from "../src/device.js";

const { EV_KEY, EV_MSC, EV_REL, EV_ABS, EV_SYN } = EventTypes;
const SYN = (time = 1000): RawInputEvent => ({ time, type: EV_SYN, code: SynCodes.SYN_REPORT, value: 0 });

function encode(events: Omit<RawInputEvent, "time">[], time = 1000): Buffer {
  const buf = Buffer.alloc(events.length * INPUT_EVENT_SIZE);
  events.forEach((e, i) => writeRawEvent(buf, i * INPUT_EVENT_SIZE, { time, ...e }));
  return buf;
}
const feed = (d: FrameDecoder, events: Omit<RawInputEvent, "time">[]) => {
  const buf = encode(events);
  return d.feed(buf, buf.length);
};
const syn = SYN();

void test("input_event round trip", () => {
  const buf = Buffer.alloc(INPUT_EVENT_SIZE);
  writeRawEvent(buf, 0, { time: 12345.678, type: EV_KEY, code: 30, value: 1 });
  const ev = readRawEvent(buf, 0);
  assert.equal(ev.type, EV_KEY);
  assert.equal(ev.code, 30);
  assert.equal(ev.value, 1);
  assert.ok(Math.abs(ev.time - 12345.678) < 0.001);
});

void test("key press/release with scancode (USB HID usage)", () => {
  const d = new FrameDecoder("/dev/input/event9", { hiResWheel: false });
  const down = feed(d, [
    { type: EV_MSC, code: MscCodes.MSC_SCAN, value: 0x70004 },
    { type: EV_KEY, code: Keys.KEY_A, value: 1 },
    syn,
  ]);
  assert.deepEqual(down, [{
    type: "key", device: "/dev/input/event9", time: 1000, code: 30, name: "KEY_A", xkbKeycode: 38, state: "down", scancode: 0x70004,
  }]);
  assert.ok(d.pressed.has(Keys.KEY_A));
  const rep = feed(d, [{ type: EV_KEY, code: Keys.KEY_A, value: 2 }, syn]);
  assert.equal(rep[0]?.type === "key" && rep[0].state, "repeat");
  assert.equal("scancode" in rep[0], false);
  const up = feed(d, [{ type: EV_MSC, code: MscCodes.MSC_SCAN, value: 0x70004 }, { type: EV_KEY, code: Keys.KEY_A, value: 0 }, syn]);
  assert.equal(up[0]?.type === "key" && up[0].state, "up");
  assert.equal(d.pressed.size, 0);
});

void test("several keys in one frame each get their own scancode", () => {
  const d = new FrameDecoder("k", { hiResWheel: false });
  const evs = feed(d, [
    { type: EV_MSC, code: MscCodes.MSC_SCAN, value: 0x700e1 },
    { type: EV_KEY, code: Keys.KEY_LEFTSHIFT, value: 1 },
    { type: EV_MSC, code: MscCodes.MSC_SCAN, value: 0x70005 },
    { type: EV_KEY, code: Keys.KEY_B, value: 1 },
    syn,
  ]);
  assert.deepEqual(evs.map((e) => e.type === "key" && [e.name, e.scancode]), [["KEY_LEFTSHIFT", 0x700e1], ["KEY_B", 0x70005]]);
});

void test("events are held until SYN_REPORT and split across reads", () => {
  const d = new FrameDecoder("k", { hiResWheel: false });
  assert.deepEqual(feed(d, [{ type: EV_KEY, code: Keys.KEY_Q, value: 1 }]), []);
  assert.equal(feed(d, [syn]).length, 1);
});

void test("mouse buttons, motion and wheel", () => {
  const d = new FrameDecoder("m", { hiResWheel: true });
  const evs = feed(d, [
    { type: EV_MSC, code: MscCodes.MSC_SCAN, value: 0x90001 },
    { type: EV_KEY, code: Keys.BTN_LEFT, value: 1 },
    { type: EV_REL, code: RelAxes.REL_X, value: 5 },
    { type: EV_REL, code: RelAxes.REL_Y, value: -3 },
    { type: EV_REL, code: RelAxes.REL_WHEEL, value: 1 },
    { type: EV_REL, code: RelAxes.REL_WHEEL_HI_RES, value: 120 },
    syn,
  ]);
  assert.deepEqual(evs, [
    { type: "mouse-button", device: "m", time: 1000, button: Keys.BTN_LEFT, name: "BTN_LEFT", state: "down", scancode: 0x90001 },
    { type: "mouse-move", device: "m", time: 1000, dx: 5, dy: -3 },
    { type: "mouse-wheel", device: "m", time: 1000, vertical: 1, horizontal: 0, verticalHiRes: 120, horizontalHiRes: 0 },
  ]);
});

void test("hi-res only wheel frames (smooth scrolling) are reported", () => {
  const d = new FrameDecoder("m", { hiResWheel: true });
  const evs = feed(d, [{ type: EV_REL, code: RelAxes.REL_HWHEEL_HI_RES, value: -30 }, syn]);
  assert.deepEqual(evs.map((e) => e.type === "mouse-wheel" && [e.horizontal, e.horizontalHiRes]), [[0, -30]]);
});

void test("lo-res wheel is scaled to 1/120 units on devices without hi-res axes", () => {
  const d = new FrameDecoder("m", { hiResWheel: false });
  const evs = feed(d, [{ type: EV_REL, code: RelAxes.REL_WHEEL, value: -2 }, syn]);
  assert.equal(evs[0]?.type === "mouse-wheel" && evs[0].verticalHiRes, -240);
});

void test("absolute pointer is normalised by axis range", () => {
  const d = new FrameDecoder("t", { hiResWheel: false, absX: { min: 0, max: 32767 }, absY: { min: 0, max: 32767 } });
  const evs = feed(d, [{ type: EV_ABS, code: AbsAxes.ABS_X, value: 32767 }, { type: EV_ABS, code: AbsAxes.ABS_Y, value: 0 }, syn]);
  assert.deepEqual(evs.map((e) => e.type === "pointer-absolute" && [e.nx, e.ny]), [[1, 0]]);
});

void test("SYN_DROPPED discards to the next SYN_REPORT and requests a resync", () => {
  const d = new FrameDecoder("k", { hiResWheel: false });
  feed(d, [{ type: EV_KEY, code: Keys.KEY_A, value: 1 }, syn]);
  const evs = feed(d, [
    { type: EV_KEY, code: Keys.KEY_B, value: 1 },
    { type: EV_SYN, code: SynCodes.SYN_DROPPED, value: 0 },
    { type: EV_KEY, code: Keys.KEY_C, value: 1 },
    syn,
    { type: EV_KEY, code: Keys.KEY_D, value: 1 },
    syn,
  ]);
  assert.deepEqual(evs.map((e) => e.type === "key" && e.name), ["KEY_D"]);
  assert.equal(d.needsResync, true);
  // Kernel says: A released, C held.
  const bits = Buffer.alloc(96);
  bits[Keys.KEY_C >> 3] |= 1 << (Keys.KEY_C & 7);
  bits[Keys.KEY_D >> 3] |= 1 << (Keys.KEY_D & 7);
  const sync = d.resync(bufferBits(bits), 2000);
  assert.deepEqual(sync.map((e) => e.type === "key" && [e.name, e.state, e.synthetic]), [["KEY_A", "up", true], ["KEY_C", "down", true]]);
  assert.equal(d.needsResync, false);
  assert.deepEqual([...d.pressed].sort((a, b) => a - b), [Keys.KEY_C, Keys.KEY_D].sort((a, b) => a - b));
});

void test("releaseAll emits synthetic releases", () => {
  const d = new FrameDecoder("k", { hiResWheel: false });
  feed(d, [{ type: EV_KEY, code: Keys.KEY_W, value: 1 }, { type: EV_KEY, code: Keys.BTN_RIGHT, value: 1 }, syn]);
  const evs = d.releaseAll(5);
  assert.deepEqual(evs.map((e) => [e.type, e.synthetic]), [["key", true], ["mouse-button", true]]);
  assert.equal(d.pressed.size, 0);
});

void test("seed records held keys without events", () => {
  const d = new FrameDecoder("k", { hiResWheel: false });
  const bits = Buffer.alloc(96);
  bits[Keys.KEY_ENTER >> 3] |= 1 << (Keys.KEY_ENTER & 7);
  d.seed(bufferBits(bits));
  assert.ok(d.pressed.has(Keys.KEY_ENTER));
  const evs = feed(d, [{ type: EV_KEY, code: Keys.KEY_ENTER, value: 0 }, syn]);
  assert.equal(evs[0]?.type === "key" && evs[0].state, "up");
});

void test("button vs key code ranges", () => {
  assert.equal(isButtonCode(Keys.BTN_LEFT), true);
  assert.equal(isButtonCode(Keys.BTN_EXTRA), true);
  assert.equal(isButtonCode(Keys.BTN_TRIGGER_HAPPY1), true);
  assert.equal(isButtonCode(Keys.KEY_A), false);
  assert.equal(isButtonCode(Keys.KEY_OK), false);
  assert.equal(isButtonCode(Keys.KEY_MUTE), false);
});
