// A stand-in for Claude Code: a Bun program that puts its terminal in raw mode and watches
// stdin, which is what fails with "EINVAL: invalid argument, kqueue" on /dev/tty.
import { fstatSync } from "node:fs";
process.stdout.write(`agent stdin rdev=${fstatSync(0).rdev} isTTY=${process.stdin.isTTY}\n`);
process.stdin.setRawMode?.(true);
process.stdin.on("data", () => {});
process.stdin.resume();
setTimeout(() => {
  process.stdin.setRawMode?.(false);
  process.stdout.write("AGENT_OK\n");
  process.exit(0);
}, 2000);
