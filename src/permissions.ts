// Human-readable diagnosis of why evdev nodes cannot be opened.
import fs from "node:fs";
import os from "node:os";

/** Groups of the current process (from /proc, so it reflects a pending re-login correctly). */
function processGroups(): number[] {
  try {
    const line = fs.readFileSync("/proc/self/status", "utf8").split("\n").find((l) => l.startsWith("Groups:"));
    return line ? line.slice(7).trim().split(/\s+/).filter(Boolean).map(Number) : [];
  } catch {
    return [];
  }
}

function groupId(name: string): number | undefined {
  try {
    const line = fs.readFileSync("/etc/group", "utf8").split("\n").find((l) => l.startsWith(`${name}:`));
    return line ? Number(line.split(":")[2]) : undefined;
  } catch {
    return undefined;
  }
}

function groupMembers(name: string): string[] {
  try {
    const line = fs.readFileSync("/etc/group", "utf8").split("\n").find((l) => l.startsWith(`${name}:`));
    return line ? (line.split(":")[3] ?? "").split(",").filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** One-line advice for EACCES on /dev/input/event*. */
export function permissionHint(): string {
  const user = os.userInfo().username;
  const gid = groupId("input");
  if (gid !== undefined && groupMembers("input").includes(user) && !processGroups().includes(gid)) {
    return `"${user}" was added to the "input" group but this session predates it: log out and back in (or run "newgrp input")`;
  }
  return 'grant read access to input devices: install the udev uaccess rule from docs/udev/70-openxr-inputs.rules, or "sudo usermod -aG input $USER" and log in again (see README "Permissions")';
}
