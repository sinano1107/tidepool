import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "onWorkbench", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the workbench's type on a git that ended with an exit code; the rest is rethrown" },
] satisfies Exception[];
