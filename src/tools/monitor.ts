#!/usr/bin/env node
// Long-running input monitor: the hands-on test for this package.
//   openxr-inputs-monitor [--duration <s>] [--grab] [--all] [--json] [--list]
// Prints devices, every key/button press and release with code, name and
// scancode, relative motion (coalesced) and scrolling, then a per-device
// summary. Stops after --duration seconds (default 60, 0 = until Ctrl+C) or
// on Ctrl+C — read from evdev too, so it works while the keyboard is grabbed.
import { parseArgs } from "node:util";
import { Keys } from "../codes.js";
import { listInputDevices, openInputs } from "../inputs.js";
import type { InputDeviceInfo, InputEvent } from "../types.js";

const { values: args } = parseArgs({
  options: {
    duration: { type: "string", short: "d", default: "60" },
    grab: { type: "boolean", short: "g", default: false },
    all: { type: "boolean", short: "a", default: false },
    json: { type: "boolean", default: false },
    list: { type: "boolean", short: "l", default: false },
    "move-interval": { type: "string", default: "100" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (args.help) {
  console.log(`openxr-inputs-monitor — print keyboard/mouse events read from /dev/input

  -d, --duration <s>     stop after s seconds (default 60; 0 = until Ctrl+C)
  -g, --grab             take devices exclusively (desktop/terminal get no input)
  -a, --all              also absolute pointers and key-only devices
  -l, --list             list input devices and access, then exit
      --move-interval <ms>  coalesce mouse motion into one line per interval (default 100; 0 = every frame)
      --json             one JSON object per event`);
  process.exit(0);
}

const hex = (n: number, w = 4) => `0x${n.toString(16).padStart(w, "0")}`;
const kinds = (d: InputDeviceInfo) =>
  Object.entries(d.capabilities).filter(([k, v]) => v && k !== "hiResWheel").map(([k]) => k).join("+") || "-";
const describe = (d: InputDeviceInfo) =>
  `${d.path}  ${kinds(d).padEnd(16)} ${d.bus.padEnd(9)} ${hex(d.vendor)}:${hex(d.product)}  "${d.name}"${d.uniq ? `  uniq=${d.uniq}` : ""}`;

if (args.list) {
  for (const d of listInputDevices()) {
    console.log(`${d.accessible ? "ok    " : (d.error ?? "?").padEnd(6)} ${describe(d)}`);
  }
  process.exit(0);
}

const durationS = Number(args.duration);
const moveIntervalMs = Number(args["move-interval"]);

const inputs = await openInputs({
  grab: args.grab,
  absolutePointers: args.all,
  keyDevices: args.all,
});

const out = (line: string) => process.stdout.write(`${line}\n`);
const start = performance.now();
const stamp = () => `[${((performance.now() - start) / 1000).toFixed(3).padStart(8)}s]`;
const short = (path: string) => path.replace("/dev/input/", "");

interface Stats { keysDown: number; keysUp: number; repeats: number; buttons: number; moves: number; dx: number; dy: number; wheel: number; hwheel: number; abs: number }
const stats = new Map<string, Stats>();
const statsFor = (p: string) => {
  let s = stats.get(p);
  if (!s) stats.set(p, (s = { keysDown: 0, keysUp: 0, repeats: 0, buttons: 0, moves: 0, dx: 0, dy: 0, wheel: 0, hwheel: 0, abs: 0 }));
  return s;
};

out(`node-openxr-inputs monitor — ${inputs.devices().length} device(s)${args.grab ? ", grabbing" : ""}; ` +
  `${durationS > 0 ? `stopping in ${durationS}s or ` : ""}on Ctrl+C`);
for (const d of inputs.devices()) out(`  ${describe(d)}`);
for (const w of inputs.startupWarnings) out(`  ! ${w.message}`);
if (inputs.devices().length === 0) out("  (no readable keyboard or mouse yet — waiting for hotplug or a permission change)");

// Motion is coalesced per device so a 1000 Hz mouse does not flood the terminal.
const pendingMove = new Map<string, { dx: number; dy: number; n: number }>();
const flushMoves = () => {
  for (const [dev, m] of pendingMove) out(`${stamp()} ${short(dev).padEnd(8)} move     dx=${String(m.dx).padStart(5)} dy=${String(m.dy).padStart(5)}  (${m.n} reports)`);
  pendingMove.clear();
};
const moveTimer = moveIntervalMs > 0 ? setInterval(flushMoves, moveIntervalMs) : undefined;

inputs.on("input", (ev: InputEvent) => {
  const s = statsFor(ev.device);
  const syn = ev.synthetic ? " (synthetic)" : "";
  switch (ev.type) {
    case "key":
      if (ev.state === "down") s.keysDown++;
      else if (ev.state === "up") s.keysUp++;
      else s.repeats++;
      break;
    case "mouse-button": s.buttons++; break;
    case "mouse-move": s.moves++; s.dx += ev.dx; s.dy += ev.dy; break;
    case "mouse-wheel": s.wheel += ev.vertical; s.hwheel += ev.horizontal; break;
    case "pointer-absolute": s.abs++; break;
  }
  if (args.json) {
    out(JSON.stringify(ev));
  } else {
    const dev = short(ev.device).padEnd(8);
    switch (ev.type) {
      case "key":
        out(`${stamp()} ${dev} key      ${ev.state.padEnd(6)} ${ev.name.padEnd(18)} code=${String(ev.code).padStart(3)} ` +
          `scancode=${ev.scancode !== undefined ? hex(ev.scancode, 2) : "-"} xkb=${ev.xkbKeycode}${syn}`);
        break;
      case "mouse-button":
        out(`${stamp()} ${dev} button   ${ev.state.padEnd(6)} ${ev.name.padEnd(18)} code=${hex(ev.button, 3)}` +
          `${ev.scancode !== undefined ? ` scancode=${hex(ev.scancode, 2)}` : ""}${syn}`);
        break;
      case "mouse-move":
        if (moveIntervalMs > 0) {
          const m = pendingMove.get(ev.device) ?? { dx: 0, dy: 0, n: 0 };
          m.dx += ev.dx; m.dy += ev.dy; m.n++;
          pendingMove.set(ev.device, m);
        } else {
          out(`${stamp()} ${dev} move     dx=${String(ev.dx).padStart(5)} dy=${String(ev.dy).padStart(5)}`);
        }
        break;
      case "mouse-wheel":
        out(`${stamp()} ${dev} wheel    vertical=${ev.vertical} horizontal=${ev.horizontal} ` +
          `(hi-res ${ev.verticalHiRes}/${ev.horizontalHiRes})`);
        break;
      case "pointer-absolute":
        out(`${stamp()} ${dev} absolute x=${ev.x} y=${ev.y} (${ev.nx.toFixed(3)}, ${ev.ny.toFixed(3)})`);
        break;
    }
  }
  if (ev.type === "key" && ev.code === Keys.KEY_C && ev.state === "down" &&
    (inputs.isKeyDown(Keys.KEY_LEFTCTRL) || inputs.isKeyDown(Keys.KEY_RIGHTCTRL))) {
    void stop("Ctrl+C");
  }
});
inputs.on("device-added", (d) => out(`${stamp()} + device ${describe(d)}`));
inputs.on("device-removed", (d) => out(`${stamp()} - device ${d.path} "${d.name}"`));
inputs.on("warning", (w) => { if (!inputs.startupWarnings.includes(w)) out(`${stamp()} ! ${w.message}`); });
inputs.on("error", (e) => out(`${stamp()} error: ${e.message}`));

// Without a grab the keystrokes also reach the focused window — this
// terminal. Raw mode keeps them from echoing or reaching the shell.
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (d: Buffer) => { if (d.includes(3)) void stop("Ctrl+C"); });
  process.stdin.resume();
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));
const durationTimer = durationS > 0 ? setTimeout(() => void stop(`${durationS}s elapsed`), durationS * 1000) : undefined;

let stopping = false;
async function stop(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearTimeout(durationTimer);
  clearInterval(moveTimer);
  flushMoves();
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
  await inputs.close();
  out(`\nstopped (${reason}). Summary:`);
  if (stats.size === 0) out("  no events received");
  for (const [dev, s] of stats) {
    out(`  ${short(dev).padEnd(8)} keys down=${s.keysDown} up=${s.keysUp} repeat=${s.repeats}  buttons=${s.buttons}  ` +
      `moves=${s.moves} (Σdx=${s.dx}, Σdy=${s.dy})  wheel=${s.wheel}/${s.hwheel}${s.abs ? `  absolute=${s.abs}` : ""}`);
  }
}
