import type { Declarations } from "./declarations.js";
import type { EventRow, RefWriteReason } from "./events.js";
import { git } from "./git.js";
import { tryRead } from "./unattended-failure.js";

/** The hands that carry a session's own work onto its task branch. */
const WORKER_WRITES: readonly RefWriteReason[] = ["completion_gate", "conflict_handoff", "release"];

/** The subjects of the commits the session `spawned` put on its task branch, oldest first (ADR 0551 決定10: read off the board's own record of the
 *  ref writes, along the first parents, so that what a merge brought in is not the task's). null when the board has not taken the session's
 *  work yet, or cannot read it any more. `events` are the task's.
 *  shortcut: a merge of `main` that fast-forwards the branch counts as the task's commits; tell them apart if workers start doing that. */
export function sessionCommits(declarations: Declarations, events: readonly EventRow[], spawned: EventRow): string[] | null {
  const nextPickup = events.find((e) => e.kind === "task_picked_up" && e.id > spawned.id)?.id ?? Number.POSITIVE_INFINITY;
  const session = events.filter((e) => e.id > spawned.id && e.id < nextPickup);
  const branch = `refs/heads/task/${spawned.task_id}`;
  const writes = session.flatMap(({ payload }) => (payload.kind === "ref_written" && payload.ref === branch && WORKER_WRITES.includes(payload.reason) ? [payload] : []));
  if (writes.length === 0) return session.some((e) => e.kind === "task_checkout_released") ? [] : null;
  const read = tryRead("sessionCommits", () =>
    writes.map(({ workspace, old, new: tip }) => {
      const place = declarations(workspace);
      return place && old && tip ? git(place.path, "log", "--first-parent", "--reverse", "--format=%s", `${old}..${tip}`, "--").split("\n").filter(Boolean) : null;
    }),
  );
  return read.ok && read.value.every((subjects) => subjects !== null) ? read.value.flat() : null;
}
