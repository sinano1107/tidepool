import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "runClaudeBoardCallText", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the usage type on a Board call that failed after it ran a turn" },
  { fn: "runClaudeBoardCallJson", sites: ["catch rewraps"], kind: "typesAtSource", reason: "puts the usage type on an answer that does not fit its schema" },
] satisfies Exception[];
