"""Runs a command in a new pseudo-terminal (its controlling terminal) with stdin reopened from
/dev/tty, as the installer starts dl. Prints its output, then STILL_RUNNING when it is still up
after SECONDS (it is then stopped), else its exit status.

    python3 pty-run.py SECONDS command [args...]
"""
import os, select, signal, sys, time

seconds = float(sys.argv[1])
command = sys.argv[2:]
pid, fd = os.forkpty()
if pid == 0:
    os.execvp("sh", ["sh", "-c", 'exec "$@" </dev/tty', "sh", *command])
deadline = time.time() + seconds
out = b""
status = None
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            chunk = b""
        if chunk:
            out += chunk
            # Answer a cursor-position query so a full-screen program keeps going.
            if b"\x1b[6n" in chunk:
                os.write(fd, b"\x1b[1;1R")
    done, raw = os.waitpid(pid, os.WNOHANG)
    if done:
        status = raw
        break
while status is not None:
    ready, _, _ = select.select([fd], [], [], 0.2)
    try:
        chunk = os.read(fd, 65536) if ready else b""
    except OSError:
        chunk = b""
    if not chunk:
        break
    out += chunk
sys.stdout.write(out.decode("utf8", "replace"))
if status is None:
    print("\nSTILL_RUNNING")
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    sys.exit(0)
print(f"\nEXITED {os.waitstatus_to_exitcode(status)}")
sys.exit(1)
