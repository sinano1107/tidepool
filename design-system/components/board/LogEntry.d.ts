/**
 * One decision-log line for the morning skim. Silence = approval; tapping a
 * clickable row's body (onObject given) opens what the surface puts behind
 * it — the skim's objection composer, or a conversation's panel with the
 * record — and works on touch, no hover required. Completions get a grass fill.
 */
export interface LogEntryProps {
  entry?: {
    /** "07:14" */
    time?: string;
    taskId?: string;
    agent?: string;
    /** The user — 🧍, labeled "you" (issue #261). */
    human?: boolean;
    kind?: 'decision' | 'completion' | 'escalation' | 'objection';
    text?: string;
    /** Commit-pending objection comment(s), rendered as a coral annotation. */
    objection?: string;
    /** Already-bundled objection comment(s) from a closed session, rendered
     *  as a dimmed annotation with a "bundled" label (ADR 0085). Renders
     *  after `objection` when both are present. */
    bundledObjection?: string;
    /** Latest attribution beside the objection annotation. `uncertain` is
     *  rendered as explicitly not yet determined. Read-only. */
    cause?: 'capability' | 'task_ambiguity' | 'missing_information' | 'environment' | 'preference' | 'requirement_change' | 'memory' | 'agent_definition' | 'workspace_document' | 'uncertain';
    /** With cause `memory`: the ids of the memory entries the attribution
     *  named, each rendered as a link beside the cause. */
    causeEntries?: number[];
    /** The latest attribution's evidence, rendered beside the cause. */
    causeEvidence?: string;
    /** A memory write row: the ids of the entries it created or dropped,
     *  each rendered as a link on its own line below the text. */
    memoryEntries?: number[];
    /** Teal unread bar (entries since last skim). */
    unread?: boolean;
  };
  /** Tap/click handler — the row's time, agent, task id, text and
   *  "objecting…" marker become the Object affordance (a button, Enter/Space).
   *  The objection annotations sit outside it, so tapping them does nothing. */
  onObject?: () => void;
  /** Completion tree-context toggle, kept separate from the row's Object affordance. */
  onExpand?: () => void;
  /** A `causeEntries` or `memoryEntries` link was followed; it never triggers the row's Object. */
  onOpenMemoryEntry?: (id: number) => void;
  /** What the two objection annotations call themselves; "objection" and
   *  "bundled" when omitted. */
  objectionLabels?: { pending?: string; bundled?: string };
  /** Replaces the heading line and the text inside the Object affordance, for
   *  a surface that lays out the record itself (a conversation's message). */
  children?: React.ReactNode;
  /** Objection composer open for this row (coral tint + "objecting…" marker). */
  active?: boolean;
  style?: React.CSSProperties;
}
export declare function LogEntry(props: LogEntryProps): JSX.Element;
