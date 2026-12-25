import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "GitHubAuth.ensureToken", sites: ["catch rewraps"], kind: "typesAtSource", reason: "names the broker that did not answer, where the request is sent (ADR 0443 決定1)" },
  { fn: "recordMatcher", sites: ["catch folds"], kind: "readAfterWrite", reason: "a memory write compares records in the transaction that writes them; `FAILED_READS.protectedHistory` says what it counts" },
  { fn: "protectedHistory", sites: ["catch rewraps"], kind: "typesAtSource", reason: "names the ref and the place on a history that cannot be read, where it is read; it has no type, and the one git's failure had is lost (#3910)" },
  { fn: "runAuthedGit", sites: ["catch reads GitOutOfSpaceError, GitToolError; rewraps; rethrows"], kind: "typesAtSource", reason: "restates a failed network git without its argv; the host's type and the missing cwd's keep theirs (ADR 0441 決定4), the rest gets the remote side's (ADR 0443 決定1)" },
  { fn: "tokenFileProblem", sites: ["catch folds", "catch folds"], kind: "outsideStages", reason: "start-up, and the login state the settings screen shows: every way the token file cannot be used means no GitHub identity (ADR 0093 決定4・5)" },
] satisfies Exception[];
