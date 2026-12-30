import type { Declarations } from "./declarations.js";
import type { EventRow, RefWriteReason } from "./events.js";
import { git } from "./git.js";
import { tryRead } from "./unattended-failure.js";

/** The hands that carry a session's own work onto its task branch. */
const WORKER_WRITES: readonly RefWriteReason[] = ["completion_gate", "conflict_handoff", "release"];

/** What `sessionCommits` means by null, for the readers of its answer. */
export const COMMITS_NULL = "null when the board has not taken the session's work yet, left work of it off the task branch, or could not read the commits";

/** The release found work that it did not carry onto the task branch, so the branch does not say whether the session made commits. */
const leftOffBranch = ({ payload }: EventRow) =>
  payload.kind === "task_checkout_beyond_branch_kept" ||
  payload.kind === "task_checkout_held" ||
  (payload.kind === "task_checkout_read_only_residue" && payload.observation !== "uncommitted");

/** The subjects of the commits the session `spawned` put on its task branch, oldest first (ADR 0551 決定10: read off the board's own record of the
 *  ref writes, along the first parents, so that what a merge brought in is not the task's). `[]` only when the session made none as far as the
 *  board knows; null is `COMMITS_NULL`. `events` are the task's.
 *  shortcut: a merge of `main` that fast-forwards the branch, or a rebase onto a newer `main`, counts the commits of `main` as the task's; tell
 *  them apart if workers start doing that. */
export function sessionCommits(declarations: Declarations, events: readonly EventRow[], spawned: EventRow): string[] | null {
  const nextPickup = events.find((e) => e.kind === "task_picked_up" && e.id > spawned.id)?.id ?? Number.POSITIVE_INFINITY;
  const session = events.filter((e) => e.id > spawned.id && e.id < nextPickup);
  const branch = `refs/heads/task/${spawned.task_id}`;
  const ranges: Array<{ workspace: string; old: string; new: string }> = [];
  for (const { payload } of session) {
    if (payload.kind !== "ref_written" || payload.ref !== branch || !WORKER_WRITES.includes(payload.reason)) continue;
    const last = ranges.at(-1);
    // a write that starts where the last one ended is read with it as one range, so that a commit amended in between is not listed
    if (last?.workspace === payload.workspace && last.new === payload.old) last.new = payload.new;
    else ranges.push({ workspace: payload.workspace, old: payload.old, new: payload.new });
  }
  if (ranges.length === 0 && !session.some((e) => e.kind === "task_checkout_released")) return null;
  const read = tryRead("sessionCommits", () =>
    ranges.map(({ workspace, old, new: tip }) => {
      const place = declarations(workspace);
      return place && old && tip ? git(place.path, "log", "--first-parent", "--reverse", "--format=%s", `${old}..${tip}`, "--").split("\n").filter(Boolean) : null;
    }),
  );
  if (!read.ok || read.value.some((subjects) => subjects === null)) return null;
  const subjects = read.value.flat() as string[];
  return subjects.length === 0 && session.some(leftOffBranch) ? null : subjects;
}
