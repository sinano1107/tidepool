import { expect, it } from "vitest";
import { localhostBindProblem, nodeVersionProblem } from "../scripts/test-runtime-check.mjs";

it("a Node other than 22 is refused with one command to rerun", () => {
  expect(nodeVersionProblem("v20.11.0")).toBe(
    "Tidepool tests require Node 22.x; found v20.11.0. Rerun with `nvm use && npm test` (see .nvmrc).",
  );
  expect(nodeVersionProblem("v22.17.1")).toBeUndefined();
});

// #4593: the message reaches board workers that cannot raise their permissions, so it states the fact and asks for no escalation
it("a refused localhost bind is explained as the environment's refusal, not a broken suite", () => {
  expect(localhostBindProblem(Object.assign(new Error("listen EPERM"), { code: "EPERM" }))).toBe(
    "Tidepool tests bind HTTP and MCP listeners on 127.0.0.1, and this environment refused the bind (EPERM). " +
      "The test suite is not broken; it cannot run where localhost binds are refused.",
  );
  expect(localhostBindProblem(Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }))).toBeUndefined();
});
