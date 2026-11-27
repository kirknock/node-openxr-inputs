// Device discovery and classification from sysfs. Sysfs is world-readable,
// so names and capabilities are known even for nodes this process cannot
// open — that is what makes the permission warnings specific.
import fs from "node:fs";
import { AbsAxes, Keys, RelAxes } from "./codes.js";
import type { DeviceCapabilities, InputBus, InputDeviceInfo } from "./types.js";

export const DEV_INPUT = "/dev/input";
const SYS_CLASS_INPUT = "/sys/class/input";

/** Bit set parsed from a sysfs capability file. */
export type Bits = (bit: number) => boolean;

/**
 * Parses a sysfs capability bitmap: space-separated hex words, most
 * significant word first, each word `bitsPerWord` wide (unsigned long).
 */
export function parseSysfsBitmap(text: string, bitsPerWord = 64): Bits {
  const words = text.trim().split(/\s+/).filter(Boolean).reverse().map((w) => BigInt(`0x${w}`));
  return (bit) => {
    const word = words[Math.floor(bit / bitsPerWord)];
    return word !== undefined && ((word >> BigInt(bit % bitsPerWord)) & 1n) === 1n;
  };
}

/** Bit set over a raw kernel bitmap buffer (EVIOCGKEY result). */
export function bufferBits(buf: Buffer): Bits {
  return (bit) => (bit >> 3) < buf.length && ((buf[bit >> 3] >> (bit & 7)) & 1) === 1;
}

export interface RawCapabilities {
  key: Bits;
  rel: Bits;
  abs: Bits;
}

export function classify({ key, rel, abs }: RawCapabilities): DeviceCapabilities {
  let fullKeyboard = true;
  for (let code = Keys.KEY_ESC; code <= Keys.KEY_D; code++) {
    if (!key(code)) {
      fullKeyboard = false;
      break;
    }
  }
  let anyKey = false;
  for (let code = 1; code < Keys.BTN_MISC && !anyKey; code++) anyKey = key(code);
  const wheel = rel(RelAxes.REL_WHEEL) || rel(RelAxes.REL_HWHEEL);
  return {
    keyboard: fullKeyboard,
    keys: anyKey && !fullKeyboard,
    mouse: rel(RelAxes.REL_X) && rel(RelAxes.REL_Y) && key(Keys.BTN_LEFT),
    wheel,
    hiResWheel: rel(RelAxes.REL_WHEEL_HI_RES) || rel(RelAxes.REL_HWHEEL_HI_RES),
    absolutePointer: abs(AbsAxes.ABS_X) && abs(AbsAxes.ABS_Y),
  };
}

export function busName(busType: number): InputBus {
  switch (busType) {
    case 0x03: return "usb";
    case 0x05: return "bluetooth";
    case 0x11: return "i8042";
    case 0x06: return "virtual";
    case 0x18: return "i2c";
    case 0x12: return "hil";
    case 0x1d: return "rmi";
    default: return "other";
  }
}

const readSys = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

/** Reads name, ids and capabilities of `/dev/input/eventN` from sysfs. */
export function describeDevice(path: string): InputDeviceInfo | undefined {
  const node = path.slice(path.lastIndexOf("/") + 1);
  const base = `${SYS_CLASS_INPUT}/${node}/device`;
  const name = readSys(`${base}/name`);
  if (!name && !fs.existsSync(base)) return undefined;
  const hex = (f: string) => Number.parseInt(readSys(`${base}/id/${f}`) || "0", 16);
  const busType = hex("bustype");
  return {
    path,
    name,
    phys: readSys(`${base}/phys`),
    uniq: readSys(`${base}/uniq`),
    bus: busName(busType),
    busType,
    vendor: hex("vendor"),
    product: hex("product"),
    version: hex("version"),
    capabilities: classify({
      key: parseSysfsBitmap(readSys(`${base}/capabilities/key`) || "0"),
      rel: parseSysfsBitmap(readSys(`${base}/capabilities/rel`) || "0"),
      abs: parseSysfsBitmap(readSys(`${base}/capabilities/abs`) || "0"),
    }),
  };
}

export const isEventNode = (file: string) => /^event\d+$/.test(file);

/** All `/dev/input/event*` nodes, sorted numerically. */
export function eventNodes(): string[] {
  let files: string[];
  try {
    files = fs.readdirSync(DEV_INPUT);
  } catch {
    return [];
  }
  return files
    .filter(isEventNode)
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    .map((f) => `${DEV_INPUT}/${f}`);
}

export interface DeviceSelection {
  keyboards: boolean;
  mice: boolean;
  absolutePointers: boolean;
  /** Devices with only some keys (media keys, power button). */
  keyDevices: boolean;
}

export function isWanted(caps: DeviceCapabilities, sel: DeviceSelection): boolean {
  return (
    (sel.keyboards && caps.keyboard) ||
    (sel.mice && caps.mouse) ||
    (sel.absolutePointers && caps.absolutePointer) ||
    (sel.keyDevices && caps.keys)
  );
}
