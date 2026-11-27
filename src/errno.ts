const names: Record<number, string> = {
  1: "EPERM", 2: "ENOENT", 4: "EINTR", 5: "EIO", 9: "EBADF", 11: "EAGAIN", 12: "ENOMEM", 13: "EACCES",
  16: "EBUSY", 19: "ENODEV", 22: "EINVAL", 24: "EMFILE", 25: "ENOTTY",
};

export function errnoName(errno: number): string {
  return names[errno] ?? `errno ${errno}`;
}

/** Errors that mean "this user lacks permission", as opposed to a broken device. */
export const isPermissionError = (name: string) => name === "EACCES" || name === "EPERM";
