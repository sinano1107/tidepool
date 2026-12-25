import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "onWorkbench", sites: ["catch reads UnreadableRefError; rewraps; rethrows"], kind: "typesAtSource", reason: "puts the workbench's type on a git that ended with an exit code, and on a ref it could not read; the rest is rethrown" },
] satisfies Exception[];
