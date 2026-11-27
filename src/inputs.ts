// Main-thread API. Spawns the reader worker, applies the device filter,
// re-emits events and keeps per-frame state (held keys, accumulated motion)
// for render loops that poll instead of listening.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { MessageChannel, Worker } from "node:worker_threads";
import { describeDevice, eventNodes, isWanted, type DeviceSelection } from "./device.js";
import { errnoName, isPermissionError } from "./errno.js";
import { O_CLOEXEC, O_NONBLOCK, O_RDONLY, libc } from "./native/libc.js";
import { permissionHint } from "./permissions.js";
import type { ToMain, ToWorker, WorkerConfig } from "./protocol.js";
import type {
  InputDeviceInfo, InputEvent, InputWarning, KeyEvent, ListedInputDevice, MouseButtonEvent, MouseDelta,
  MouseMoveEvent, MouseWheelEvent, PointerAbsoluteEvent,
} from "./types.js";

export interface OpenInputsOptions {
  /** Read full keyboards. Default true. */
  keyboards?: boolean;
  /** Read relative pointers (mice, trackballs, trackpoints). Default true. */
  mice?: boolean;
  /** Read absolute pointers (VM tablets, touchscreens, pen tablets). Default false. */
  absolutePointers?: boolean;
  /** Read devices with only a few keys (media-key receivers, power button, YubiKey). Default false. */
  keyDevices?: boolean;
  /** Further narrow the devices (e.g. by name or bus). Called for every candidate, including hotplugged ones. */
  filter?: (device: InputDeviceInfo) => boolean;
  /**
   * Take the devices exclusively (EVIOCGRAB): the desktop, and the terminal
   * the app runs in, stop receiving their input. Default false. Released on
   * `close()`, `setGrab(false)`, or when the process exits for any reason.
   */
  grab?: boolean;
  /** Watch /dev/input for devices plugged in (or Bluetooth reconnecting) later. Default true. */
  hotplug?: boolean;
}

export interface InputsEventMap {
  key: [KeyEvent];
  "mouse-button": [MouseButtonEvent];
  "mouse-move": [MouseMoveEvent];
  "mouse-wheel": [MouseWheelEvent];
  "pointer-absolute": [PointerAbsoluteEvent];
  /** Every input event, in order, before its type-specific event. */
  input: [InputEvent];
  "device-added": [InputDeviceInfo];
  "device-removed": [InputDeviceInfo];
  warning: [InputWarning];
  error: [Error];
  close: [];
}

const zeroDelta = (): MouseDelta => ({ dx: 0, dy: 0, vertical: 0, horizontal: 0, verticalHiRes: 0, horizontalHiRes: 0 });

function workerUrl(): URL {
  // Running from sources (tsx) the worker is a .ts file next to this one;
  // tsx's loader is inherited by the worker through execArgv.
  return new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
}

export class Inputs extends EventEmitter<InputsEventMap> {
  private readonly deviceMap = new Map<string, InputDeviceInfo>();
  private readonly held = new Map<string, Set<number>>();
  private readonly grabbedPaths = new Set<string>();
  private delta = zeroDelta();
  private wakeFd = -1;
  private closed = false;
  private closing?: Promise<void>;
  private started = false;
  private startupQueue: (() => void)[] = [];
  private readonly onExit = () => this.wake();

  /** Warnings raised while opening (also emitted as `warning` right after `openInputs` resolves). */
  readonly startupWarnings: InputWarning[] = [];

  /** @internal Use `openInputs()`. */
  constructor(
    private readonly worker: Worker,
    private readonly port: import("node:worker_threads").MessagePort,
    private readonly filter: ((d: InputDeviceInfo) => boolean) | undefined,
  ) {
    super();
    process.on("exit", this.onExit);
  }

  /** Devices currently being read. */
  devices(): InputDeviceInfo[] {
    return [...this.deviceMap.values()];
  }

  device(path: string): InputDeviceInfo | undefined {
    return this.deviceMap.get(path);
  }

  /** Whether a key or button (`Keys.KEY_A`, `Keys.BTN_LEFT`) is held on any device, or on `device`. */
  isKeyDown(code: number, device?: string): boolean {
    if (device) return this.held.get(device)?.has(code) ?? false;
    for (const set of this.held.values()) if (set.has(code)) return true;
    return false;
  }

  /** Codes of all keys and buttons held, across devices (or on `device`). */
  pressedKeys(device?: string): number[] {
    const out = new Set<number>();
    for (const [path, set] of this.held) if (!device || path === device) for (const c of set) out.add(c);
    return [...out].sort((a, b) => a - b);
  }

  /** Relative motion and scrolling accumulated over all mice since the previous call; resets it. */
  consumeMouseDelta(): MouseDelta {
    const d = this.delta;
    this.delta = zeroDelta();
    return d;
  }

  /** Whether `path` is currently grabbed exclusively. */
  isGrabbed(path: string): boolean {
    return this.grabbedPaths.has(path);
  }

  /** Grab or release all devices. A grab is deferred per device until none of its keys is held. */
  setGrab(value: boolean): void {
    this.send({ t: "grab", value });
  }

  /** Stops reading, releases grabs and ends the worker. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => void this.worker.terminate().then(done, done), 2000);
      this.worker.once("exit", done);
      this.send({ t: "close" });
    }).finally(() => this.finish());
    return this.closing;
  }

  /** @internal */
  handle(msg: ToMain, resolveStart: () => void, rejectStart: (e: Error) => void): void {
    switch (msg.t) {
      case "ready":
        this.wakeFd = msg.wakeFd;
        break;
      case "scanned":
        resolveStart();
        // Let `await openInputs()` return and listeners attach first.
        setImmediate(() => {
          this.started = true;
          const queue = this.startupQueue;
          this.startupQueue = [];
          for (const fn of queue) fn();
        });
        break;
      case "probe": {
        const ok = !this.filter || this.filter(msg.info);
        this.send({ t: ok ? "accept" : "reject", path: msg.info.path });
        if (ok) {
          this.deviceMap.set(msg.info.path, msg.info);
          this.held.set(msg.info.path, new Set());
          // Devices present at open time are listed by devices(); the event is for hotplug.
          if (this.started) this.emit("device-added", msg.info);
        }
        break;
      }
      case "denied": {
        if (this.filter && !this.filter(msg.info)) break;
        const perm = isPermissionError(msg.error);
        this.warn({
          kind: perm ? "permission" : "device",
          device: msg.info.path,
          message: `cannot open ${msg.info.path} (${msg.info.name}): ${msg.error}${perm ? `. ${permissionHint()}` : ""}`,
        });
        break;
      }
      case "removed": {
        this.dispatch(msg.events);
        const info = this.deviceMap.get(msg.path);
        this.deviceMap.delete(msg.path);
        this.held.delete(msg.path);
        this.grabbedPaths.delete(msg.path);
        if (info) this.later(() => this.emit("device-removed", info));
        break;
      }
      case "events":
        this.dispatch(msg.events);
        break;
      case "grabbed":
        if (msg.grabbed) this.grabbedPaths.add(msg.path);
        else this.grabbedPaths.delete(msg.path);
        break;
      case "warning":
        this.warn({ kind: msg.kind, message: msg.message, ...(msg.device ? { device: msg.device } : {}) });
        break;
      case "fatal": {
        const err = new Error(`node-openxr-inputs reader failed: ${msg.message}`);
        rejectStart(err);
        if (this.started && this.listenerCount("error") > 0) this.emit("error", err);
        break;
      }
      case "closed":
        break;
    }
  }

  private warn(w: InputWarning): void {
    if (!this.started) this.startupWarnings.push(w);
    this.later(() => this.emit("warning", w));
  }

  private later(fn: () => void): void {
    if (this.started) fn();
    else this.startupQueue.push(fn);
  }

  private dispatch(events: InputEvent[]): void {
    for (const ev of events) {
      switch (ev.type) {
        case "key":
        case "mouse-button": {
          const set = this.held.get(ev.device);
          const code = ev.type === "key" ? ev.code : ev.button;
          if (set) {
            if (ev.state === "up") set.delete(code);
            else set.add(code);
          }
          break;
        }
        case "mouse-move":
          this.delta.dx += ev.dx;
          this.delta.dy += ev.dy;
          break;
        case "mouse-wheel":
          this.delta.vertical += ev.vertical;
          this.delta.horizontal += ev.horizontal;
          this.delta.verticalHiRes += ev.verticalHiRes;
          this.delta.horizontalHiRes += ev.horizontalHiRes;
          break;
        case "pointer-absolute":
          break;
      }
      this.emit("input", ev);
      // Narrowed per case so each listener gets its own event type.
      switch (ev.type) {
        case "key": this.emit("key", ev); break;
        case "mouse-button": this.emit("mouse-button", ev); break;
        case "mouse-move": this.emit("mouse-move", ev); break;
        case "mouse-wheel": this.emit("mouse-wheel", ev); break;
        case "pointer-absolute": this.emit("pointer-absolute", ev); break;
      }
    }
  }

  private send(msg: ToWorker): void {
    if (this.closed) return;
    this.port.postMessage(msg);
    this.wake();
  }

  /** Writes the worker's eventfd so it leaves epoll_wait and reads its port. */
  private wake(): void {
    if (this.wakeFd < 0 || this.closed) return;
    const one = Buffer.alloc(8);
    one.writeBigUInt64LE(1n);
    try {
      fs.writeSync(this.wakeFd, one);
    } catch {
      // worker already gone
    }
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.wakeFd = -1;
    process.off("exit", this.onExit);
    this.port.close();
    this.deviceMap.clear();
    this.held.clear();
    this.grabbedPaths.clear();
    this.emit("close");
  }
}

/**
 * Starts reading keyboards and mice. Resolves once the devices present now
 * are open; `devices()` lists them. Devices that cannot be opened are
 * reported as `warning` events (and in `startupWarnings`), not as a failure:
 * a later udev/ACL change or hotplug can still bring them in.
 */
export function openInputs(options: OpenInputsOptions = {}): Promise<Inputs> {
  if (process.platform !== "linux") {
    return Promise.reject(new Error("@kirknock/node-openxr-inputs reads Linux evdev and only runs on Linux"));
  }
  const config: WorkerConfig = {
    selection: {
      keyboards: options.keyboards ?? true,
      mice: options.mice ?? true,
      absolutePointers: options.absolutePointers ?? false,
      keyDevices: options.keyDevices ?? false,
    },
    hotplug: options.hotplug ?? true,
    grab: options.grab ?? false,
  };
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(workerUrl(), { workerData: { port: port2, config }, transferList: [port2] });
  const inputs = new Inputs(worker, port1, options.filter);
  return new Promise<Inputs>((resolve, reject) => {
    let settled = false;
    const ok = () => {
      settled = true;
      resolve(inputs);
    };
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      void inputs.close();
      reject(e);
    };
    port1.on("message", (msg: ToMain) => inputs.handle(msg, ok, fail));
    worker.on("error", (err) => {
      if (!settled) fail(err);
      else if (inputs.listenerCount("error") > 0) inputs.emit("error", err);
    });
    worker.on("exit", (code) => {
      if (!settled) fail(new Error(`node-openxr-inputs reader exited with code ${code}`));
    });
  });
}

/**
 * Lists /dev/input event nodes with their kind and whether this process can
 * open them. Synchronous and side-effect free: a diagnostic for "why do I
 * get no keys?".
 */
export function listInputDevices(selection?: Partial<DeviceSelection>): ListedInputDevice[] {
  const c = libc();
  const sel: DeviceSelection | undefined = selection && {
    keyboards: selection.keyboards ?? false,
    mice: selection.mice ?? false,
    absolutePointers: selection.absolutePointers ?? false,
    keyDevices: selection.keyDevices ?? false,
  };
  const out: ListedInputDevice[] = [];
  for (const path of eventNodes()) {
    const info = describeDevice(path);
    if (!info || (sel && !isWanted(info.capabilities, sel))) continue;
    const fd = c.open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd >= 0) {
      c.close(fd);
      out.push({ ...info, accessible: true });
    } else {
      out.push({ ...info, accessible: false, error: errnoName(c.errno()) });
    }
  }
  return out;
}
