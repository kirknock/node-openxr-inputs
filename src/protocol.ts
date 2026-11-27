// Messages between the main thread (inputs.ts) and the reader worker (worker.ts).
import type { DeviceSelection } from "./device.js";
import type { InputDeviceInfo, InputEvent } from "./types.js";

export interface WorkerConfig {
  selection: DeviceSelection;
  hotplug: boolean;
  grab: boolean;
}

export type ToMain =
  | { t: "ready"; wakeFd: number }
  /** Initial enumeration finished; every `probe`/`denied` for existing nodes came before this. */
  | { t: "scanned" }
  /** A wanted device was opened; main answers `accept` or `reject`. */
  | { t: "probe"; info: InputDeviceInfo }
  | { t: "denied"; info: InputDeviceInfo; error: string }
  | { t: "removed"; path: string; events: InputEvent[] }
  | { t: "events"; events: InputEvent[] }
  | { t: "grabbed"; path: string; grabbed: boolean }
  | { t: "warning"; kind: "device" | "grab"; message: string; device?: string }
  | { t: "fatal"; message: string }
  | { t: "closed" };

export type ToWorker =
  | { t: "accept"; path: string }
  | { t: "reject"; path: string }
  | { t: "grab"; value: boolean }
  | { t: "close" };
