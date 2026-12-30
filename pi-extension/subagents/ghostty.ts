/**
 * Ghostty backend (Linux/GTK).
 *
 * Ghostty can open splits over D-Bus but cannot run a command in one, type into
 * it, or read it. So we open a split, pause its idle shell, and let
 * ghostty-bridge.py drive the split's tty. See that file for the other half.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "ghostty:";
const BRIDGE = join(dirname(fileURLToPath(import.meta.url)), "ghostty-bridge.py");

export type GhosttySplit = "left" | "right" | "up" | "down";

interface Shell {
  pid: number;
  ghosttyPid: number;
  surfaceId: string;
}

export interface TtySize {
  rows: number;
  cols: number;
}

/** Surfaces this pi has opened, oldest first. */
let opened: string[] = [];
/** Last window object that turned out to hold a given surface. */
const windowBySurface = new Map<string, string>();

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor<T>(timeoutMs: number, probe: () => T | null | undefined | false): T | null {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    sleep(20);
  }
}

function stateRoot(): string {
  const root = process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, "pi-ghostty")
    : join(tmpdir(), `pi-ghostty-${process.getuid?.() ?? "user"}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

const surfaceIdOf = (surface: string) =>
  surface.startsWith(PREFIX) ? surface.slice(PREFIX.length) : surface;
const stateDir = (surface: string) => join(stateRoot(), surfaceIdOf(surface));

// --- /proc -----------------------------------------------------------------

function readEnviron(pid: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** Shells started directly by Ghostty: exactly one per surface. */
function listShells(): Shell[] {
  const shells: Shell[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // Fields after the parenthesised command name: state, ppid, ...
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (ppid <= 1 || !/ghostty/.test(readFileSync(`/proc/${ppid}/comm`, "utf8"))) continue;
      // Forked but not yet exec'd: still looks like Ghostty itself.
      if (/ghostty/.test(readFileSync(`/proc/${name}/comm`, "utf8"))) continue;
      const surfaceId = readEnviron(Number(name)).GHOSTTY_SURFACE_ID;
      if (surfaceId) shells.push({ pid: Number(name), ghosttyPid: ppid, surfaceId });
    } catch {
      // Exited, or not ours.
    }
  }
  return shells;
}

function findShell(surface: string): Shell | undefined {
  const id = surfaceIdOf(surface);
  return listShells().find((shell) => shell.surfaceId === id);
}

function ttyOf(shell: Shell): string {
  const path = readlinkSync(`/proc/${shell.pid}/fd/0`);
  if (!/^\/dev\/pts\/\d+$/.test(path)) throw new Error(`Unexpected Ghostty tty: ${path}`);
  return path;
}

function ttySize(path: string): TtySize {
  const [rows, cols] = execFileSync("stty", ["-F", path, "size"], { encoding: "utf8" })
    .trim()
    .split(" ")
    .map(Number);
  return { rows, cols };
}

function closeShell(shell: Shell): void {
  // Ghostty keeps panes open with an error if their command exits within 250ms.
  sleep(400);
  for (const signal of ["SIGHUP", "SIGCONT"] as const) {
    try {
      process.kill(shell.pid, signal);
    } catch {}
  }
}

// --- D-Bus -----------------------------------------------------------------

function busName(): string {
  return process.env.PI_SUBAGENT_GHOSTTY_CLASS || "com.mitchellh.ghostty";
}

function gdbus(...args: string[]): string {
  return execFileSync("gdbus", args, {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function activate(path: string, action: string, parameters = "[]"): void {
  gdbus(
    "call", "--session", "--dest", busName(), "--object-path", path,
    "--method", "org.gtk.Actions.Activate", action, parameters, "{}",
  );
}

const appPath = () => `/${busName().replace(/\./g, "/").replace(/-/g, "_")}`;

function focusSurface(surfaceId: string): void {
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(surfaceId)) {
    throw new Error(`Unexpected Ghostty surface ID: ${surfaceId}`);
  }
  activate(appPath(), "present-surface", `[<uint64 ${surfaceId}>]`);
}

export function parseGhosttyWindows(introspection: string): string[] {
  return [...new Set(introspection.match(/\/[\w/]+\/window\/\d+(?=\s*\{)/g) ?? [])];
}

function listWindows(): string[] {
  return parseGhosttyWindows(
    gdbus("introspect", "--session", "--dest", busName(), "--object-path", appPath(), "-r"),
  );
}

function assertSameInstance(ghosttyPid: number): void {
  const reply = gdbus(
    "call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus",
    "--method", "org.freedesktop.DBus.GetConnectionUnixProcessID", busName(),
  );
  if (Number(reply.match(/uint32 (\d+)/)?.[1]) !== ghosttyPid) {
    throw new Error(
      `pi is running in a different Ghostty instance than the one at ${busName()}. ` +
        "If you use a custom `class`, set PI_SUBAGENT_GHOSTTY_CLASS to it.",
    );
  }
}

// --- Splitting -------------------------------------------------------------

/** Only one pi may split at a time, or they would mistake each other's shells. */
function withLock<T>(callback: () => T): T {
  const lock = join(stateRoot(), "lock");
  const acquired = waitFor(15000, () => {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const owner = Number(readFileSync(lock, "utf8"));
        if (owner && !existsSync(`/proc/${owner}`)) rmSync(lock, { force: true });
      } catch {}
      return false;
    }
  });
  if (!acquired) throw new Error(`Timed out waiting for another pi to finish splitting (${lock})`);
  try {
    return callback();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Split the pane holding `target` and return the new split's paused shell.
 *
 * D-Bus does not say which window holds a surface, so we check that the target
 * pane really shrank; if not, we undo the split and try the next window.
 */
function splitPane(target: Shell, direction: GhosttySplit): Shell {
  const targetTty = ttyOf(target);
  const known = windowBySurface.get(target.surfaceId);
  const windows = listWindows().sort((a, b) => Number(b === known) - Number(a === known));

  for (const window of windows) {
    focusSurface(target.surfaceId);
    sleep(250);
    const before = ttySize(targetTty);
    const existing = new Set(listShells().map((shell) => shell.surfaceId));
    activate(window, `split-${direction}`);

    const added = waitFor(3000, () => {
      const shells = listShells().filter((shell) => !existing.has(shell.surfaceId));
      return shells.length > 0 && shells;
    });
    if (!added) continue;
    if (added.length > 1) {
      throw new Error("Several Ghostty panes opened at once; not sure which is the subagent's. Try again.");
    }

    const [shell] = added;
    process.kill(shell.pid, "SIGSTOP");
    const shrank = waitFor(1000, () => {
      const now = ttySize(targetTty);
      return now.rows < before.rows || now.cols < before.cols;
    });
    if (shrank) {
      windowBySurface.set(target.surfaceId, window);
      windowBySurface.set(shell.surfaceId, window);
      return shell;
    }
    closeShell(shell);
    waitFor(1000, () => !existsSync(`/proc/${shell.pid}`));
  }
  throw new Error("Could not split pi's Ghostty pane (no window responded, or the pane is too small).");
}

function startBridge(shell: Shell, name: string): string {
  const surface = PREFIX + shell.surfaceId;
  const dir = stateDir(surface);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The paused shell's environment is what a normal shell in this split gets.
  const child = spawn(
    "python3",
    [BRIDGE, dir, String(shell.pid), ttyOf(shell), process.cwd(), name],
    { detached: true, stdio: "ignore", env: readEnviron(shell.pid) },
  );
  child.on("error", () => {});
  child.unref();
  if (!waitFor(5000, () => existsSync(join(dir, "pid")))) {
    throw new Error("The Ghostty pane bridge did not start.");
  }
  return surface;
}

export function createGhosttySplit(
  name: string,
  direction: GhosttySplit,
  fromSurface?: string,
): string {
  const own = process.env.GHOSTTY_SURFACE_ID;
  if (!own) throw new Error("GHOSTTY_SURFACE_ID not set");
  return withLock(() => {
    const target = findShell(fromSurface ?? own);
    if (!target) throw new Error("Could not find the Ghostty pane to split.");
    assertSameInstance(target.ghosttyPid);
    let shell: Shell | null = null;
    try {
      shell = splitPane(target, direction);
      const surface = startBridge(shell, name);
      opened.push(surface);
      return surface;
    } catch (error) {
      if (shell) closeShell(shell);
      throw error;
    } finally {
      try {
        focusSurface(own);
      } catch {}
    }
  });
}

/** Stack onto the tallest open subagent, or start the column on the right. */
export function planGhosttySplit(
  panes: Array<{ surface: string; size: TtySize }>,
  nested: boolean,
): { direction: GhosttySplit; from?: string } {
  if (panes.length === 0) return { direction: nested ? "down" : "right" };
  const tallest = panes.reduce((a, b) => (b.size.rows > a.size.rows ? b : a));
  return { direction: "down", from: tallest.surface };
}

export function createGhosttySurface(name: string): string {
  const panes: Array<{ surface: string; size: TtySize }> = [];
  for (const surface of opened) {
    const shell = isGhosttySurfaceAlive(surface) ? findShell(surface) : undefined;
    if (!shell) continue;
    try {
      panes.push({ surface, size: ttySize(ttyOf(shell)) });
    } catch {}
  }
  opened = panes.map((pane) => pane.surface);
  // A subagent's own pane is already half width, so its children go below it.
  const plan = planGhosttySplit(panes, !!process.env.PI_SUBAGENT_SURFACE);
  return createGhosttySplit(name, plan.direction, plan.from);
}

// --- Pane I/O --------------------------------------------------------------

function bridgePid(surface: string): number | null {
  try {
    const pid = Number(readFileSync(join(stateDir(surface), "pid"), "utf8"));
    return pid && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("ghostty-bridge.py")
      ? pid
      : null;
  } catch {
    return null;
  }
}

export function isGhosttySurfaceAlive(surface: string): boolean {
  return bridgePid(surface) !== null;
}

export function writeGhostty(surface: string, data: string): void {
  if (!isGhosttySurfaceAlive(surface)) throw new Error(`Ghostty pane ${surface} is closed`);
  const fd = openSync(join(stateDir(surface), "input"), constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export function stripTerminalCodes(raw: string): string {
  return raw
    .replace(/\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC, DCS, APC, PM, SOS
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\x1b[ -/]*[0-~]/g, "") // other escapes
    .replace(/\r+\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Recent output as plain text. Not a rendered screen: TUI redraws repeat. */
export function readGhostty(surface: string, lines: number): string {
  const text = stripTerminalCodes(readFileSync(join(stateDir(surface), "output"), "utf8"));
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

export function closeGhosttySurface(surface: string): void {
  opened = opened.filter((candidate) => candidate !== surface);
  const pid = bridgePid(surface);
  if (pid) {
    process.kill(pid, "SIGTERM");
    return;
  }
  // Bridge already gone: normally the split is too, but never leave it paused.
  const shell = findShell(surface);
  if (shell) closeShell(shell);
  rmSync(stateDir(surface), { recursive: true, force: true });
}
