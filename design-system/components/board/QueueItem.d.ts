/**
 * One row of the TODO queue — position, task, assignee, and an optional drag handle.
 * "Run now" (tide-colored) is only the head row's action; every other row's
 * "↑ front" reorders to the head without triggering an immediate poll.
 * Skipped rows render dashed — this row alone cannot be picked up right now.
 */
export interface QueueItemProps {
  /** 1-based queue position. */
  position?: number;
  task?: { id?: string; title?: string; assignee?: string; assigneeIcon?: string; risk?: boolean };
  /** A reason of this row's own keeps it from being picked up right now — a stopped resource, or something it
   *  waits for, such as a dependency. Dashed, with the skip label under the first line. */
  skipped?: boolean;
  /** Optional reason appended after `skipped ·` on the skip label, which wraps
   *  when the reason is long. Omit it when the reason already lives elsewhere on the screen; the
   *  row then just says `skipped` rather than claiming a cause it doesn't know. */
  skipReason?: string;
  /** This row waits on an ancestor's open question (held), named by this reason —
   *  not a resource stop, so it keeps a solid edge and says `held · <reason>` on the second line. */
  heldReason?: string;
  /** Highlighted: placed at front by this triage session. */
  frontInserted?: boolean;
  /** One-time background flash (just moved) — driven by transient state, not persisted data. */
  flash?: boolean;
  /** True queue head (by id, not rendered position) — colors the "↑ front"
   *  action as "run now" instead of plain reorder. */
  isHead?: boolean;
  /** Shows the drag handle when this row can be reordered. */
  draggable?: boolean;
  /** The handle was pressed — start the drag here. Nothing else on the row starts one. */
  onHandlePointerDown?: (e: React.PointerEvent<HTMLSpanElement>) => void;
  /** Shows the hover "↑ front" action. */
  onFront?: () => void;
  style?: React.CSSProperties;
}
export declare function QueueItem(props: QueueItemProps): JSX.Element;
