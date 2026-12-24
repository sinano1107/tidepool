import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "assertRegistryAgent", sites: ["catch rewraps"], kind: "humanDoor", reason: "a change of the execution settings checks that the agent exists" },
] satisfies Exception[];
