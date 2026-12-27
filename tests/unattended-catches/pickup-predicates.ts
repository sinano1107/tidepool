import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "namedPlaceDiskStep", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the named place's type on a file system step the place refused, and the host's on a full disk; the rest is rethrown (ADR 0433 決定4・5)" },
  { fn: "originUrl", sites: ["catch folds"], kind: "humanDoor", reason: "the doors that publish and register a workspace" },
] satisfies Exception[];
