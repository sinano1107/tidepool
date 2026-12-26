import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "onWorkbench", sites: ["catch reads UnreadableRefError; rewraps; rethrows"], kind: "typesAtSource", reason: "puts the workbench's type on a git that ended with an exit code, and on a ref it could not read; the rest is rethrown" },
  { fn: "originsOf", sites: ["catch reads CheckoutUnreadableError, WorkbenchGitError, asUntrustedFailure; rewraps"], kind: "typesAtSource", reason: "puts the unreadable workbench's type on what reading its git files threw; host failures and the time limit keep theirs (ADR 0364 決定2)" },
] satisfies Exception[];
