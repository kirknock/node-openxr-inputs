// Reader thread. Owns every evdev fd in one epoll set, together with an
// inotify watch on /dev/input (hotplug) and an eventfd the main thread writes
// to when it has queued a command. It blocks in epoll_wait — on this thread
// only — so the main thread's event loop and the libuv threadpool stay free.
import { receiveMessageOnPort, workerData, type MessagePort } from "node:worker_threads";
import { AbsAxes, Keys } from "./codes.js";
import { FrameDecoder, type AxisRange } from "./decoder.js";
import { DEV_INPUT, bufferBits, describeDevice, eventNodes, isEventNode, isWanted } from "./device.js";
import {
  CLOCK_MONOTONIC, EAGAIN, EBUSY, EFD_CLOEXEC, EFD_NONBLOCK, EINTR, ENODEV, ENOENT, EPOLLERR, EPOLLHUP, EPOLLIN,
  EPOLL_CLOEXEC, EPOLL_CTL_ADD, EPOLL_CTL_DEL, EPOLL_DATA_OFFSET, EPOLL_EVENT_SIZE, EVIOCGABS, EVIOCGKEY,
  EVIOCGRAB, EVIOCSCLOCKID, INPUT_EVENT_SIZE, IN_ATTRIB, IN_CLOEXEC, IN_CREATE, IN_DELETE, IN_NONBLOCK, O_CLOEXEC,
  O_NONBLOCK, O_RDONLY, SyscallError, libc,
} from "./native/libc.js";
import { errnoName } from "./errno.js";
import type { ToMain, ToWorker, WorkerConfig } from "./protocol.js";
import type { InputDeviceInfo, InputEvent } from "./types.js";

const { port, config } = workerData as { port: MessagePort; config: WorkerConfig };
const c = libc();
const post = (msg: ToMain) => port.postMessage(msg);
const now = () => Number(process.hrtime.bigint()) / 1e6; // CLOCK_MONOTONIC, like the events

interface OpenDevice {
  fd: number;
  info: InputDeviceInfo;
  decoder: FrameDecoder;
  accepted: boolean;
  grabbed: boolean;
}

const devices = new Map<number, OpenDevice>();
const byPath = new Map<string, OpenDevice>();
/** Nodes that failed to open with a permission error; retried on IN_ATTRIB. */
const denied = new Set<string>();
let wantGrab = config.grab;

const KEY_BITMAP_BYTES = (Keys.KEY_MAX >> 3) + 1;
const keyBuf = Buffer.alloc(KEY_BITMAP_BYTES);
const readBuf = Buffer.alloc(INPUT_EVENT_SIZE * 256);
const MAX_EPOLL = 64;
const epollBuf = Buffer.alloc(EPOLL_EVENT_SIZE * MAX_EPOLL);

function check(ret: number, syscall: string, detail?: string): number {
  if (ret < 0) throw new SyscallError(syscall, c.errno(), detail);
  return ret;
}

const epfd = check(c.epollCreate1(EPOLL_CLOEXEC), "epoll_create1");
const wakeFd = check(c.eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC), "eventfd");
const inotifyFd = config.hotplug ? check(c.inotifyInit1(IN_NONBLOCK | IN_CLOEXEC), "inotify_init1") : -1;

function epollAdd(fd: number): void {
  const ev = Buffer.alloc(EPOLL_EVENT_SIZE);
  ev.writeUInt32LE(EPOLLIN, 0);
  ev.writeUInt32LE(fd, EPOLL_DATA_OFFSET);
  check(c.epollCtl(epfd, EPOLL_CTL_ADD, fd, ev), "epoll_ctl");
}

function absRange(fd: number, axis: number): AxisRange | undefined {
  // struct input_absinfo { s32 value, minimum, maximum, fuzz, flat, resolution; }
  const buf = Buffer.alloc(24);
  if (c.ioctlPtr(fd, EVIOCGABS(axis), buf) < 0) return undefined;
  return { min: buf.readInt32LE(4), max: buf.readInt32LE(8) };
}

function readKeyBits(fd: number) {
  keyBuf.fill(0);
  c.ioctlPtr(fd, EVIOCGKEY(KEY_BITMAP_BYTES), keyBuf);
  return bufferBits(keyBuf);
}

function openDevice(path: string): void {
  if (byPath.has(path)) return;
  const info = describeDevice(path);
  if (!info || !isWanted(info.capabilities, config.selection)) return;
  const fd = c.open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) {
    const errno = c.errno();
    if (errno === ENOENT || errno === ENODEV) return; // vanished between event and open
    if (!denied.has(path)) {
      denied.add(path);
      post({ t: "denied", info, error: errnoName(errno) });
    }
    return;
  }
  denied.delete(path);
  // Kernel timestamps on CLOCK_MONOTONIC, the clock OpenXR runtimes use.
  c.ioctlInt(fd, EVIOCSCLOCKID, CLOCK_MONOTONIC);
  const caps = info.capabilities;
  const decoder = new FrameDecoder(path, {
    hiResWheel: caps.hiResWheel,
    ...(caps.absolutePointer ? { absX: absRange(fd, AbsAxes.ABS_X), absY: absRange(fd, AbsAxes.ABS_Y) } : {}),
  });
  // Keys already held (the Enter that started the app) are state, not events.
  decoder.seed(readKeyBits(fd));
  const dev: OpenDevice = { fd, info, decoder, accepted: false, grabbed: false };
  devices.set(fd, dev);
  byPath.set(path, dev);
  epollAdd(fd);
  post({ t: "probe", info });
}

function closeDevice(dev: OpenDevice, notify: boolean): void {
  c.epollCtl(epfd, EPOLL_CTL_DEL, dev.fd, null);
  if (dev.grabbed) c.ioctlInt(dev.fd, EVIOCGRAB, 0);
  c.close(dev.fd);
  devices.delete(dev.fd);
  byPath.delete(dev.info.path);
  if (notify && dev.accepted) post({ t: "removed", path: dev.info.path, events: dev.decoder.releaseAll(now()) });
}

/**
 * Grabbing while a key is held would leave the desktop with a key that is
 * never released (an endlessly repeating Enter in the terminal), so a grab
 * waits until nothing on the device is pressed.
 */
function updateGrab(dev: OpenDevice): void {
  if (!dev.accepted || dev.grabbed === wantGrab) return;
  if (wantGrab) {
    if (dev.decoder.pressed.size > 0) return;
    if (c.ioctlInt(dev.fd, EVIOCGRAB, 1) < 0) {
      const errno = c.errno();
      post({ t: "warning", kind: "grab", device: dev.info.path, message: `cannot grab ${dev.info.path} (${dev.info.name}): ${errnoName(errno)}${errno === EBUSY ? " — another process holds an exclusive grab" : ""}` });
      return;
    }
    dev.grabbed = true;
  } else {
    c.ioctlInt(dev.fd, EVIOCGRAB, 0);
    dev.grabbed = false;
  }
  post({ t: "grabbed", path: dev.info.path, grabbed: dev.grabbed });
}

function readDevice(dev: OpenDevice, out: InputEvent[]): void {
  for (;;) {
    const n = c.read(dev.fd, readBuf, readBuf.length);
    if (n < 0) {
      const errno = c.errno();
      if (errno === EAGAIN) break;
      if (errno === EINTR) continue;
      if (errno !== ENODEV) post({ t: "warning", kind: "device", device: dev.info.path, message: `read ${dev.info.path}: ${errnoName(errno)}` });
      closeDevice(dev, true);
      return;
    }
    if (n === 0) break;
    const events = dev.accepted ? out : [];
    dev.decoder.feed(readBuf, n, events);
    if (dev.decoder.needsResync) dev.decoder.resync(readKeyBits(dev.fd), now(), events);
  }
  updateGrab(dev);
}

function readInotify(): void {
  const buf = Buffer.alloc(4096);
  for (;;) {
    const n = c.read(inotifyFd, buf, buf.length);
    if (n <= 0) break;
    // struct inotify_event { int wd; u32 mask; u32 cookie; u32 len; char name[len]; }
    for (let off = 0; off + 16 <= n; ) {
      const mask = buf.readUInt32LE(off + 4);
      const len = buf.readUInt32LE(off + 12);
      const name = buf.toString("latin1", off + 16, off + 16 + len).replace(/\0+$/, "");
      off += 16 + len;
      if (!isEventNode(name)) continue;
      const path = `${DEV_INPUT}/${name}`;
      if (mask & IN_DELETE) {
        denied.delete(path);
        const dev = byPath.get(path);
        if (dev) closeDevice(dev, true);
      } else if (mask & (IN_CREATE | IN_ATTRIB)) {
        // udev applies group/ACL just after the node appears, hence IN_ATTRIB.
        openDevice(path);
      }
    }
  }
}

/** Returns false once a close command was received. */
function handleCommands(): boolean {
  const tmp = Buffer.alloc(8);
  c.read(wakeFd, tmp, 8);
  for (let m = receiveMessageOnPort(port); m; m = receiveMessageOnPort(port)) {
    const msg = m.message as ToWorker;
    switch (msg.t) {
      case "accept": {
        const dev = byPath.get(msg.path);
        if (dev) {
          dev.accepted = true;
          updateGrab(dev);
        }
        break;
      }
      case "reject": {
        const dev = byPath.get(msg.path);
        if (dev) closeDevice(dev, false);
        break;
      }
      case "grab":
        wantGrab = msg.value;
        for (const dev of devices.values()) updateGrab(dev);
        break;
      case "close":
        return false;
    }
  }
  return true;
}

function shutdown(): void {
  for (const dev of [...devices.values()]) closeDevice(dev, false);
  c.close(wakeFd);
  if (inotifyFd >= 0) c.close(inotifyFd);
  c.close(epfd);
}

function run(): void {
  epollAdd(wakeFd);
  if (inotifyFd >= 0) {
    epollAdd(inotifyFd);
    check(c.inotifyAddWatch(inotifyFd, DEV_INPUT, IN_CREATE | IN_ATTRIB | IN_DELETE), "inotify_add_watch", DEV_INPUT);
  }
  post({ t: "ready", wakeFd });
  for (const path of eventNodes()) openDevice(path);
  post({ t: "scanned" });

  for (;;) {
    // The timeout only bounds how long a process exit can wait for this
    // thread; normally the eventfd wakes it immediately.
    const n = c.epollWait(epfd, epollBuf, MAX_EPOLL, 500);
    if (n < 0) {
      const errno = c.errno();
      if (errno === EINTR) continue;
      throw new SyscallError("epoll_wait", errno);
    }
    const out: InputEvent[] = [];
    for (let i = 0; i < n; i++) {
      const flags = epollBuf.readUInt32LE(i * EPOLL_EVENT_SIZE);
      const fd = epollBuf.readUInt32LE(i * EPOLL_EVENT_SIZE + EPOLL_DATA_OFFSET);
      if (fd === wakeFd) {
        if (!handleCommands()) {
          if (out.length) post({ t: "events", events: out });
          shutdown();
          post({ t: "closed" });
          return;
        }
      } else if (fd === inotifyFd) {
        readInotify();
      } else {
        const dev = devices.get(fd);
        if (!dev) continue;
        if (flags & EPOLLIN) readDevice(dev, out);
        else if (flags & (EPOLLERR | EPOLLHUP)) closeDevice(dev, true);
      }
    }
    if (out.length) post({ t: "events", events: out });
  }
}

try {
  run();
} catch (err) {
  post({ t: "fatal", message: err instanceof Error ? err.message : String(err) });
  try {
    shutdown();
  } catch {
    // best effort
  }
}
