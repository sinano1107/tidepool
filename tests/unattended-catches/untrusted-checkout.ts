import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "asUntrustedFailure", sites: ["read GitOutOfSpaceError", "read CheckoutUnreadableError", "read WorkerTreeGitTimeoutError", "read CheckoutHostError"], kind: "typesAtSource", reason: "the shared body of the untrusted checkout's typing: lets a type already put on through and puts one on the rest (ADR 0357 決定2 / ADR 0364 決定2)" },
] satisfies Exception[];
