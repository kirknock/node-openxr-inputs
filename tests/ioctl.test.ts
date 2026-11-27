import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIOCGABS, EVIOCGKEY, EVIOCGRAB, EVIOCSCLOCKID, INPUT_EVENT_SIZE, IOC } from "../src/native/libc.js";

// Reference values computed by the C macros in <linux/input.h>.
void test("evdev ioctl request numbers", () => {
  assert.equal(IOC(2, 0x45, 0x06, 256), 0x81004506); // EVIOCGNAME(256)
  assert.equal(EVIOCGKEY(96), 0x80604518);
  assert.equal(EVIOCGABS(0), 0x80184540);
  assert.equal(EVIOCGRAB, 0x40044590);
  assert.equal(EVIOCSCLOCKID, 0x400445a0);
});

void test("struct input_event is 24 bytes on 64-bit", () => {
  assert.equal(INPUT_EVENT_SIZE, 24);
});
