// Shared by `npm test`'s preflight and vitest's globalSetup, so `npx vitest run <file>` stops with the same message.
import net from "node:net";

// Pinned to CI's Node: a test once passed on another local version and failed on CI.
const EXPECTED_NODE_MAJOR = 22;

// Printed and exited rather than thrown: vitest reports a globalSetup throw under "No test files found", which misleads.
function exitWith(problem) {
  console.error(problem);
  process.exit(1);
}

export function exitOnWrongNodeVersion() {
  if (Number(process.versions.node.split(".")[0]) === EXPECTED_NODE_MAJOR) return;
  exitWith(
    `Tidepool tests require Node ${EXPECTED_NODE_MAJOR}.x; found ${process.version}. Rerun with \`nvm use && npm test\` (see .nvmrc).`,
  );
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
