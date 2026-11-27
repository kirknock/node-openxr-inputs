// libc bindings via koffi: the only native surface of the package. Every
// call here is a plain Linux syscall wrapper, so nothing beyond glibc is
// needed at run time (no libinput, libevdev or libudev).
import koffi from "koffi";

export const O_RDONLY = 0;
export const O_NONBLOCK = 0o4000;
export const O_CLOEXEC = 0o2000000;

export const EAGAIN = 11;
export const EINTR = 4;
export const ENODEV = 19;
export const EACCES = 13;
export const EPERM = 1;
export const ENOENT = 2;
export const EBUSY = 16;

export const EPOLL_CLOEXEC = O_CLOEXEC;
export const EPOLL_CTL_ADD = 1;
export const EPOLL_CTL_DEL = 2;
export const EPOLLIN = 0x001;
export const EPOLLERR = 0x008;
export const EPOLLHUP = 0x010;

export const IN_NONBLOCK = O_NONBLOCK;
export const IN_CLOEXEC = O_CLOEXEC;
export const IN_ATTRIB = 0x004;
export const IN_CREATE = 0x100;
export const IN_DELETE = 0x200;

export const EFD_NONBLOCK = O_NONBLOCK;
export const EFD_CLOEXEC = O_CLOEXEC;

export const CLOCK_MONOTONIC = 1;

// Generic ioctl request encoding (asm-generic/ioctl.h; same on x86_64 and
// aarch64).
const IOC_WRITE = 1;
const IOC_READ = 2;
export function IOC(dir: number, type: number, nr: number, size: number): number {
  return ((dir << 30) | (size << 16) | (type << 8) | nr) >>> 0;
}
const E = 0x45; // 'E', the evdev ioctl type

export const EVIOCGKEY = (len: number) => IOC(IOC_READ, E, 0x18, len);
export const EVIOCGABS = (abs: number) => IOC(IOC_READ, E, 0x40 + abs, 24);
export const EVIOCGRAB = IOC(IOC_WRITE, E, 0x90, 4);
export const EVIOCSCLOCKID = IOC(IOC_WRITE, E, 0xa0, 4);

/** sizeof(struct input_event) on 64-bit Linux: timeval(16) + u16 type + u16 code + s32 value. */
export const INPUT_EVENT_SIZE = 24;

// struct epoll_event is packed on x86_64 (12 bytes) but naturally aligned on
// aarch64 (16 bytes).
export const EPOLL_EVENT_SIZE = process.arch === "x64" ? 12 : 16;
export const EPOLL_DATA_OFFSET = process.arch === "x64" ? 4 : 8;

type Fn = (...args: unknown[]) => number;

export interface Libc {
  open(path: string, flags: number): number;
  close(fd: number): number;
  read(fd: number, buf: Buffer, count: number): number;
  write(fd: number, buf: Buffer, count: number): number;
  /** ioctl with a pointer argument (buffer the kernel reads or fills). */
  ioctlPtr(fd: number, request: number, buf: Buffer): number;
  /** ioctl with an int argument passed by value (EVIOCGRAB). */
  ioctlInt(fd: number, request: number, value: number): number;
  epollCreate1(flags: number): number;
  epollCtl(epfd: number, op: number, fd: number, ev: Buffer | null): number;
  epollWait(epfd: number, events: Buffer, maxEvents: number, timeoutMs: number): number;
  inotifyInit1(flags: number): number;
  inotifyAddWatch(fd: number, path: string, mask: number): number;
  eventfd(initval: number, flags: number): number;
  errno(): number;
  strerror(errnum: number): string;
}

let cached: Libc | undefined;

/** Loads libc once per thread (koffi is safe to use from worker threads). */
export function libc(): Libc {
  if (cached) return cached;
  if (process.platform !== "linux") {
    throw new Error("@kirknock/node-openxr-inputs reads Linux evdev and only runs on Linux");
  }
  const lib = koffi.load("libc.so.6");
  const fn = (decl: string) => lib.func(decl) as Fn;
  const open = fn("int open(const char *path, int flags, ...)");
  const close = fn("int close(int fd)");
  const read = fn("long read(int fd, _Out_ void *buf, size_t count)");
  const write = fn("long write(int fd, const void *buf, size_t count)");
  const ioctl = fn("int ioctl(int fd, unsigned long request, ...)");
  const epollCreate1 = fn("int epoll_create1(int flags)");
  const epollCtl = fn("int epoll_ctl(int epfd, int op, int fd, void *event)");
  const epollWait = fn("int epoll_wait(int epfd, _Out_ void *events, int maxevents, int timeout)");
  const inotifyInit1 = fn("int inotify_init1(int flags)");
  const inotifyAddWatch = fn("int inotify_add_watch(int fd, const char *path, uint32_t mask)");
  const eventfd = fn("int eventfd(unsigned int initval, int flags)");
  const strerror = lib.func("const char *strerror(int errnum)") as (e: number) => string;

  cached = {
    open: (path, flags) => open(path, flags),
    close: (fd) => close(fd),
    read: (fd, buf, count) => read(fd, buf, count),
    write: (fd, buf, count) => write(fd, buf, count),
    ioctlPtr: (fd, request, buf) => ioctl(fd, request, "void *", buf),
    ioctlInt: (fd, request, value) => ioctl(fd, request, "int", value),
    epollCreate1: (flags) => epollCreate1(flags),
    epollCtl: (epfd, op, fd, ev) => epollCtl(epfd, op, fd, ev),
    epollWait: (epfd, events, maxEvents, timeoutMs) => epollWait(epfd, events, maxEvents, timeoutMs),
    inotifyInit1: (flags) => inotifyInit1(flags),
    inotifyAddWatch: (fd, path, mask) => inotifyAddWatch(fd, path, mask),
    eventfd: (initval, flags) => eventfd(initval, flags),
    errno: () => koffi.errno(),
    strerror: (e) => strerror(e),
  };
  return cached;
}

/** Error carrying the errno of a failed syscall. */
export class SyscallError extends Error {
  constructor(
    readonly syscall: string,
    readonly errno: number,
    detail?: string,
  ) {
    super(`${syscall}${detail ? ` ${detail}` : ""}: ${libc().strerror(errno)} (errno ${errno})`);
    this.name = "SyscallError";
  }
}
