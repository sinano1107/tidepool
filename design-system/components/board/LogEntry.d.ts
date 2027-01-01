/**
 * One record of the decision log. Silence = approval; tapping a clickable
 * row's body (onObject given) opens what the surface puts behind it — a
 * conversation's panel with the record and the objection — and works on touch,
 * no hover required. Completions get a grass fill.
 */
export interface LogEntryProps {
  entry?: {
    kind?: 'decision' | 'completion';
    /** Objection comment(s) not handed over to repair yet, rendered as a coral annotation. */
    objection?: string;
    /** Objection comment(s) already handed over to repair, rendered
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
     *  each rendered as a link on its own line below the record. */
    memoryEntries?: number[];
  };
  /** Tap/click handler — `children` become the Object affordance (a button,
   *  Enter/Space).
   *  The objection annotations sit outside it, so tapping them does nothing. */
  onObject?: () => void;
  /** A `causeEntries` or `memoryEntries` link was followed; it never triggers the row's Object. */
  onOpenMemoryEntry?: (id: number) => void;
  /** What the two objection annotations call themselves; "objection" and
   *  "bundled" when omitted. */
  objectionLabels?: { pending?: string; bundled?: string };
  /** The record itself, laid out by the surface. */
  children?: React.ReactNode;
  style?: React.CSSProperties;
}
export declare function LogEntry(props: LogEntryProps): JSX.Element;
