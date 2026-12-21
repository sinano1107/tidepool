// Shared by `npm test`'s preflight and vitest's globalSetup, so `npx vitest run <file>` stops with the same message.
import net from "node:net";
import { boardNodeMismatch, declaredBoardNode } from "../src/board-node.ts";

// Printed and exited rather than thrown: vitest reports a globalSetup throw under "No test files found", which misleads.
function exitWith(problem) {
  console.error(problem);
  process.exit(1);
}

// ADR 0520 決定3: the tests exercise the board's own code, so they run on exactly the board's declared Node
export function exitOnWrongNodeVersion() {
  const mismatch = boardNodeMismatch(
    process.versions.node,
    declaredBoardNode(),
    "Install and switch to the declared version (`nvm install && nvm use` in the checkout), then run the command again.",
  );
  if (mismatch !== null) exitWith(mismatch);
}

function exitOnRefusedLocalhostBind() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error) => {
      // #4593: board workers read this and cannot raise their permissions, so it states the fact and asks for no escalation
      if (error.code === "EPERM") {
        exitWith(
          "Tidepool tests bind HTTP and MCP listeners on 127.0.0.1, and this environment refused the bind (EPERM). " +
            "The test suite is not broken; it cannot run where localhost binds are refused.",
        );
      }
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => server.close(resolve));
  });
}

// vitest's globalSetup
export default async function checkTestRuntime() {
  exitOnWrongNodeVersion();
  await exitOnRefusedLocalhostBind();
}
