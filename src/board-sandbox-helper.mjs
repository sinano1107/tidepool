// Makes one board sandbox with sandbox-runtime and stays as its parent (ADR 0556 決定4). sandbox-runtime keeps its state per process, so each
// session's sandbox has a process of its own. It runs outside the sandbox in a directory a worker can write (the checkout, or the sandbox's own
// temporary directory), so it is plain JavaScript started by `node` alone: `--import tsx` would read a tsconfig.json there.
import { spawn } from "node:child_process";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { tellRefusals } from "./board-sandbox-refusals.mjs";

const { config, command, filter } = JSON.parse(process.argv[2]);
const refused = tellRefusals();
// sandbox-runtime asks about a destination no rule matches. The answer is always no, and it takes a throw here as a no too. The reason is the one
// it gives without this callback: with a bare false, the program in the sandbox would read that a user denied it
await SandboxManager.initialize(config, async ({ host }) => {
  refused(host);
  return { allow: false, reason: "host is not on the allow list" };
});
// setpriv puts the socket filter on before bubblewrap starts, so everything in the sandbox inherits it; a host whose setpriv cannot load one
// (util-linux before 2.41) makes no sandbox. `sh -c`: wrapWithSandbox answers a shell command line. The runner inside talks to the board over
// this process's stdin and stdout
const child = spawn("setpriv", ["--no-new-privs", "--seccomp-filter", filter, "/bin/sh", "-c", await SandboxManager.wrapWithSandbox(command)], {
  stdio: ["inherit", "inherit", "pipe"],
});
// Why it did not start reaches the board; what a program writes there afterwards must not flood the board's log
let room = 10_000;
child.stderr.on("data", (chunk) => {
  if (room > 0) process.stderr.write(chunk.subarray(0, room));
  room -= chunk.length;
});
child.on("close", (code) => process.exit(code ?? 1));
