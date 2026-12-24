import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "raisedRegistryStop", sites: ["read RegistryUnreadableError"], kind: "notMoved", ticket: 5096, reason: "the shared test for a raised registry stop; #5096 deletes it once no catch asks it" },
] satisfies Exception[];
