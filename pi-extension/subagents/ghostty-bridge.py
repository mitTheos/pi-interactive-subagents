#!/usr/bin/env python3
"""Run an interactive shell inside an existing Ghostty split.

Usage: ghostty-bridge.py <state-dir> <paused-shell-pid> <tty> <cwd> <title>

Ghostty cannot be told what to run in a new split, so the extension pauses the
split's own (idle) shell and this process drives the split's tty instead: it
runs a fresh shell on an inner pty and relays bytes both ways.

State directory:
  input   FIFO; bytes written here are typed into the inner shell
  output  recent raw output, used for screen reads
  pid     this process; written last, so its presence means "ready"
"""

import fcntl
import os
import pty
import select
import shutil
import signal
import sys
import termios
import time
import tty

KEEP = 256 * 1024
# Ghostty keeps a pane open with an error if its command exits too quickly
# (abnormal-command-exit-runtime, 250ms by default).
MIN_RUNTIME = 0.6
HUP_BIT = 1 << (signal.SIGHUP - 1)


def winsize(fd):
    return fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\0" * 8)


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data):]


def hangup_requested(pid):
    """True if the paused shell is gone or has a SIGHUP waiting.

    Closing a split sends SIGHUP to its shell. A stopped process cannot act on
    it, so we have to notice and resume the shell or the close would stall.
    """
    try:
        with open(f"/proc/{pid}/status") as status:
            for line in status:
                if line.startswith("State:") and line.split()[1] in "ZX":
                    return True
                if line.startswith(("SigPnd:", "ShdPnd:")) and int(line.split()[1], 16) & HUP_BIT:
                    return True
    except OSError:
        return True
    return False


def release(pid):
    for sig in (signal.SIGHUP, signal.SIGCONT):
        try:
            os.kill(pid, sig)
        except OSError:
            pass


def stop(*_):
    raise SystemExit(0)


def relay(outer, inner, control, shell_pid, output):
    size = None
    next_check = 0.0
    while True:
        now = time.monotonic()
        if now >= next_check:
            next_check = now + 0.2
            if hangup_requested(shell_pid):
                return
            current = winsize(outer)
            if current != size:
                fcntl.ioctl(inner, termios.TIOCSWINSZ, current)
                size = current

        ready, _, _ = select.select([outer, inner, control], [], [], 0.2)
        if outer in ready:
            data = os.read(outer, 65536)
            if not data:
                return
            write_all(inner, data)
        if control in ready:
            write_all(inner, os.read(control, 65536))
        if inner in ready:
            data = os.read(inner, 65536)
            if not data:
                return
            write_all(outer, data)
            output.write(data)
            if output.tell() > 4 * KEEP:
                output.seek(-KEEP, os.SEEK_END)
                tail = output.read()
                output.seek(0)
                output.truncate()
                output.write(tail)


def main():
    state, shell_pid, tty_path, cwd, title = sys.argv[1:6]
    shell_pid = int(shell_pid)
    started = time.monotonic()
    child = None
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop)
    try:
        outer = os.open(tty_path, os.O_RDWR | os.O_NOCTTY)
        tty.setraw(outer)
        termios.tcflush(outer, termios.TCIFLUSH)
        safe_title = "".join(c for c in title if c.isprintable())
        write_all(outer, b"\x1b[2J\x1b[H\x1b]2;" + safe_title.encode() + b"\x07")

        fifo = os.path.join(state, "input")
        os.mkfifo(fifo, 0o600)
        # O_RDWR keeps the FIFO from reporting EOF between writers.
        control = os.open(fifo, os.O_RDWR | os.O_NONBLOCK)
        output = open(os.path.join(state, "output"), "w+b", buffering=0)

        shell = os.environ.get("SHELL") or "/bin/sh"
        size = winsize(outer)
        child, inner = pty.fork()
        if child == 0:
            try:
                for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
                    signal.signal(sig, signal.SIG_DFL)
                fcntl.ioctl(0, termios.TIOCSWINSZ, size)
                os.chdir(cwd)
                os.execvp(shell, [shell, "-i"])
            finally:
                os._exit(127)

        with open(os.path.join(state, "pid"), "w") as pid_file:
            pid_file.write(str(os.getpid()))
        relay(outer, inner, control, shell_pid, output)
    except OSError as error:
        # EIO is the normal end of either pty.
        if child is None:
            print(f"ghostty bridge failed: {error}", file=sys.stderr)
    finally:
        for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, signal.SIG_IGN)
        if child:
            try:
                os.killpg(child, signal.SIGHUP)
            except OSError:
                pass
        time.sleep(max(0, started + MIN_RUNTIME - time.monotonic()))
        release(shell_pid)
        shutil.rmtree(state, ignore_errors=True)


if __name__ == "__main__":
    main()
