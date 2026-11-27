// Public data types. Everything here is plain data so it crosses the worker
// boundary by structured clone unchanged.

/** Bus the device is attached through (`input_id.bustype`). */
export type InputBus = "usb" | "bluetooth" | "i8042" | "virtual" | "i2c" | "hil" | "rmi" | "other";

/** What a device can do, derived from its evdev capability bitmaps. */
export interface DeviceCapabilities {
  /** Full keyboard: has KEY_ESC through KEY_D (the same test udev uses for ID_INPUT_KEYBOARD). */
  keyboard: boolean;
  /** Has some KEY_* codes (media keys, power button, YubiKey, ...) but is not a full keyboard. */
  keys: boolean;
  /** Relative pointer: REL_X + REL_Y + BTN_LEFT. */
  mouse: boolean;
  /** Has a vertical or horizontal wheel. */
  wheel: boolean;
  /** Reports the kernel's 1/120-detent high-resolution wheel axes. */
  hiResWheel: boolean;
  /** Absolute pointer: ABS_X + ABS_Y (VM tablets, touchscreens, pen tablets). */
  absolutePointer: boolean;
}

export interface InputDeviceInfo {
  /** Device node, e.g. `/dev/input/event5`. Unique while the device is plugged in. */
  path: string;
  /** Kernel device name, e.g. "Logitech K380". */
  name: string;
  /** Physical path, e.g. "usb-0000:00:14.0-2/input0" (may be empty). */
  phys: string;
  /** Unique id; Bluetooth devices report their MAC address here (may be empty). */
  uniq: string;
  bus: InputBus;
  /** Raw `input_id.bustype` (BUS_USB = 0x03, BUS_BLUETOOTH = 0x05, ...). */
  busType: number;
  vendor: number;
  product: number;
  version: number;
  capabilities: DeviceCapabilities;
}

/** Device seen in /dev/input, with whether this process can open it. */
export interface ListedInputDevice extends InputDeviceInfo {
  accessible: boolean;
  /** errno-style code when not accessible ("EACCES", "EBUSY", ...). */
  error?: string;
}

/**
 * Event timestamps are milliseconds on CLOCK_MONOTONIC as set by the kernel
 * when the event happened (not when Node received it). The same clock OpenXR
 * runtimes use: convert with XR_KHR_convert_timespec_time
 * (`{ tv_sec: floor(time / 1000), tv_nsec: (time % 1000) * 1e6 }`).
 */
interface EventBase {
  /** Device node the event came from; look up details with `inputs.device(path)`. */
  device: string;
  time: number;
  /** True for events synthesized by the library (release on unplug, SYN_DROPPED resync). */
  synthetic?: boolean;
}

export type KeyState = "down" | "up" | "repeat";

export interface KeyEvent extends EventBase {
  type: "key";
  /** Linux key code (`KEY_*`): physical key position, layout independent. KEY_A = 30. */
  code: number;
  /** Code name, e.g. "KEY_A", "KEY_LEFTSHIFT". */
  name: string;
  /**
   * Raw hardware scancode from MSC_SCAN when the driver reports one: the HID
   * usage for USB/Bluetooth keyboards (KEY_A = 0x70004), the set-1/2 scancode
   * for PS/2 (KEY_A = 0x1e).
   */
  scancode?: number;
  /** X11/xkbcommon keycode (= code + 8), for use with an XKB keymap. */
  xkbKeycode: number;
  state: KeyState;
}

export interface MouseButtonEvent extends EventBase {
  type: "mouse-button";
  /** Button code (`BTN_LEFT` = 0x110, `BTN_RIGHT`, `BTN_MIDDLE`, `BTN_SIDE`, `BTN_EXTRA`, ...). */
  button: number;
  name: string;
  scancode?: number;
  state: "down" | "up";
}

export interface MouseMoveEvent extends EventBase {
  type: "mouse-move";
  /** Relative motion in device counts (no pointer acceleration applied). +x right, +y down. */
  dx: number;
  dy: number;
}

export interface MouseWheelEvent extends EventBase {
  type: "mouse-wheel";
  /** Wheel detents; positive = away from the user (scroll up). */
  vertical: number;
  /** Wheel detents; positive = right. */
  horizontal: number;
  /** 1/120ths of a detent (REL_WHEEL_HI_RES; detents × 120 on devices without it). */
  verticalHiRes: number;
  horizontalHiRes: number;
}

export interface PointerAbsoluteEvent extends EventBase {
  type: "pointer-absolute";
  /** Raw axis values. */
  x: number;
  y: number;
  /** Normalised to 0..1 using the axis ranges the device reports. */
  nx: number;
  ny: number;
}

export type InputEvent = KeyEvent | MouseButtonEvent | MouseMoveEvent | MouseWheelEvent | PointerAbsoluteEvent;

export interface InputWarning {
  /** "permission": a keyboard/mouse node cannot be opened; "device": other per-device failure. */
  kind: "permission" | "device" | "grab";
  message: string;
  device?: string;
}

/** Accumulated relative motion and scrolling since the previous `consumeMouseDelta()`. */
export interface MouseDelta {
  dx: number;
  dy: number;
  vertical: number;
  horizontal: number;
  verticalHiRes: number;
  horizontalHiRes: number;
}
