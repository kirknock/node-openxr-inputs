// Turns raw `struct input_event` records into high-level events, one evdev
// frame (everything up to SYN_REPORT) at a time. Pure: no I/O, so it is unit
// tested with synthetic buffers.
import { AbsAxes, EventTypes, Keys, MscCodes, RelAxes, SynCodes, keyName } from "./codes.js";
import type { Bits } from "./device.js";
import { INPUT_EVENT_SIZE } from "./native/libc.js";
import type { InputEvent, KeyEvent, MouseButtonEvent } from "./types.js";

export interface RawInputEvent {
  time: number;
  type: number;
  code: number;
  value: number;
}

/** Decodes one 64-bit `struct input_event` at `offset`. */
export function readRawEvent(buf: Buffer, offset: number): RawInputEvent {
  const sec = Number(buf.readBigInt64LE(offset));
  const usec = Number(buf.readBigInt64LE(offset + 8));
  return {
    time: sec * 1000 + usec / 1000,
    type: buf.readUInt16LE(offset + 16),
    code: buf.readUInt16LE(offset + 18),
    value: buf.readInt32LE(offset + 20),
  };
}

/** Encodes a `struct input_event` (tests and tools). */
export function writeRawEvent(buf: Buffer, offset: number, ev: RawInputEvent): void {
  const sec = Math.floor(ev.time / 1000);
  buf.writeBigInt64LE(BigInt(sec), offset);
  buf.writeBigInt64LE(BigInt(Math.round((ev.time - sec * 1000) * 1000)), offset + 8);
  buf.writeUInt16LE(ev.type, offset + 16);
  buf.writeUInt16LE(ev.code, offset + 18);
  buf.writeInt32LE(ev.value, offset + 20);
}

/** Buttons (mouse, joystick, digitizer) as opposed to keyboard keys. */
export function isButtonCode(code: number): boolean {
  return (code >= Keys.BTN_MISC && code < Keys.KEY_OK) || (code >= Keys.BTN_TRIGGER_HAPPY && code <= Keys.KEY_MAX);
}

export interface AxisRange {
  min: number;
  max: number;
}

export interface DecoderOptions {
  hiResWheel: boolean;
  absX?: AxisRange;
  absY?: AxisRange;
}

const WHEEL_HI_RES_PER_DETENT = 120;

export class FrameDecoder {
  /** Keys/buttons currently held on this device. */
  readonly pressed = new Set<number>();
  /** Set after SYN_DROPPED: the caller should resync key state (EVIOCGKEY). */
  needsResync = false;

  private dropping = false;
  private frame: RawInputEvent[] = [];
  private absX = 0;
  private absY = 0;

  constructor(
    readonly device: string,
    private readonly opts: DecoderOptions,
  ) {}

  /** Decodes `bytes` bytes of input_event records; returns the events of every completed frame. */
  feed(buf: Buffer, bytes: number, out: InputEvent[] = []): InputEvent[] {
    for (let off = 0; off + INPUT_EVENT_SIZE <= bytes; off += INPUT_EVENT_SIZE) {
      const ev = readRawEvent(buf, off);
      if (ev.type === EventTypes.EV_SYN) {
        if (ev.code === SynCodes.SYN_DROPPED) {
          // The kernel buffer overflowed: drop everything up to and
          // including the next SYN_REPORT, then resync.
          this.dropping = true;
          this.needsResync = true;
          this.frame = [];
        } else if (ev.code === SynCodes.SYN_REPORT) {
          if (this.dropping) this.dropping = false;
          else this.flush(ev.time, out);
          this.frame = [];
        }
      } else if (!this.dropping) {
        this.frame.push(ev);
      }
    }
    return out;
  }

  /** Brings `pressed` in line with the kernel's key bitmap, emitting synthetic up/down events. */
  resync(keyBits: Bits, time: number, out: InputEvent[] = []): InputEvent[] {
    this.needsResync = false;
    for (const code of [...this.pressed]) {
      if (!keyBits(code)) this.pushKey(out, code, 0, time, undefined, true);
    }
    for (let code = 1; code <= Keys.KEY_MAX; code++) {
      if (keyBits(code) && !this.pressed.has(code)) this.pushKey(out, code, 1, time, undefined, true);
    }
    return out;
  }

  /** Synthetic release of everything still held (device unplugged or closed). */
  releaseAll(time: number, out: InputEvent[] = []): InputEvent[] {
    for (const code of [...this.pressed]) this.pushKey(out, code, 0, time, undefined, true);
    return out;
  }

  /** Seeds `pressed` without emitting events (state at open time). */
  seed(keyBits: Bits): void {
    for (let code = 1; code <= Keys.KEY_MAX; code++) if (keyBits(code)) this.pressed.add(code);
  }

  private flush(time: number, out: InputEvent[]): void {
    let dx = 0;
    let dy = 0;
    let wheel = 0;
    let hwheel = 0;
    let wheelHi = 0;
    let hwheelHi = 0;
    let absMoved = false;
    let scancode: number | undefined;
    for (const ev of this.frame) {
      switch (ev.type) {
        case EventTypes.EV_MSC:
          // MSC_SCAN precedes the EV_KEY it belongs to within the frame.
          if (ev.code === MscCodes.MSC_SCAN) scancode = ev.value >>> 0;
          break;
        case EventTypes.EV_KEY:
          this.pushKey(out, ev.code, ev.value, time, scancode, false);
          scancode = undefined;
          break;
        case EventTypes.EV_REL:
          switch (ev.code) {
            case RelAxes.REL_X: dx += ev.value; break;
            case RelAxes.REL_Y: dy += ev.value; break;
            case RelAxes.REL_WHEEL: wheel += ev.value; break;
            case RelAxes.REL_HWHEEL: hwheel += ev.value; break;
            case RelAxes.REL_WHEEL_HI_RES: wheelHi += ev.value; break;
            case RelAxes.REL_HWHEEL_HI_RES: hwheelHi += ev.value; break;
          }
          break;
        case EventTypes.EV_ABS:
          if (ev.code === AbsAxes.ABS_X) {
            this.absX = ev.value;
            absMoved = true;
          } else if (ev.code === AbsAxes.ABS_Y) {
            this.absY = ev.value;
            absMoved = true;
          }
          break;
      }
    }
    const device = this.device;
    if (dx !== 0 || dy !== 0) out.push({ type: "mouse-move", device, time, dx, dy });
    if (!this.opts.hiResWheel) {
      wheelHi = wheel * WHEEL_HI_RES_PER_DETENT;
      hwheelHi = hwheel * WHEEL_HI_RES_PER_DETENT;
    }
    if (wheel !== 0 || hwheel !== 0 || wheelHi !== 0 || hwheelHi !== 0) {
      out.push({
        type: "mouse-wheel", device, time,
        vertical: wheel, horizontal: hwheel, verticalHiRes: wheelHi, horizontalHiRes: hwheelHi,
      });
    }
    if (absMoved) {
      const norm = (v: number, r?: AxisRange) => (r && r.max > r.min ? (v - r.min) / (r.max - r.min) : 0);
      out.push({
        type: "pointer-absolute", device, time,
        x: this.absX, y: this.absY, nx: norm(this.absX, this.opts.absX), ny: norm(this.absY, this.opts.absY),
      });
    }
  }

  private pushKey(out: InputEvent[], code: number, value: number, time: number, scancode: number | undefined, synthetic: boolean): void {
    if (value === 0) this.pressed.delete(code);
    else this.pressed.add(code);
    const name = keyName(code);
    const extra = synthetic ? { synthetic: true } : {};
    if (isButtonCode(code)) {
      if (value === 2) return; // buttons do not autorepeat; ignore defensively
      const ev: MouseButtonEvent = { type: "mouse-button", device: this.device, time, button: code, name, state: value ? "down" : "up", ...extra };
      if (scancode !== undefined) ev.scancode = scancode;
      out.push(ev);
    } else {
      const ev: KeyEvent = {
        type: "key", device: this.device, time, code, name, xkbKeycode: code + 8,
        state: value === 0 ? "up" : value === 2 ? "repeat" : "down", ...extra,
      };
      if (scancode !== undefined) ev.scancode = scancode;
      out.push(ev);
    }
  }
}
