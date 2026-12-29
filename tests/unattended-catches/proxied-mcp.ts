import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readNamedValues", sites: ["catch rewraps"], kind: "typesAtSource", reason: "names the file that cannot be used without copying its contents, which can be credentials; `readProxiedEndpoints` receives it" },
  { fn: "readProxiedEndpoints", sites: ["catch folds"], kind: "ownedByAnotherAdr", reason: "a spawn reads it too: a server this board has no usable setting for is absent, not a stop (ADR 0327 決定7), and the reason is logged" },
  { fn: "endingWithNotice>chunks", sites: ["catch folds"], kind: "typesAtSource", reason: "a proxied call or listing whose stream broke: the reason goes into the notice that fails the waiting request" },
  { fn: "withUpstream>upstreamFetch", sites: ["catch folds; rethrows"], kind: "typesAtSource", reason: "a refused resumption becomes the notice that fails the waiting request; the rest is rethrown" },
  { fn: "withUpstream", sites: ["catch rewraps", ".catch folds"], kind: "typesAtSource", reason: "restates the upstream's failure with its cause and without the credential, for `callUpstreamTool` or the spawn's `upstreamToolList` read to receive; ending the upstream's session is best effort" },
  { fn: "callUpstreamTool", sites: [".catch rewraps"], kind: "agentVerb", reason: "a failed exchange with the upstream goes back to the worker as a tool error (ADR 0442 決定3)" },
] satisfies Exception[];
