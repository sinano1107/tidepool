import { QueueItem } from 'tidepool-design-system';

// Stacked, not a wide row — queue rows already read full-width in the app;
// a column keeps the card from cropping. Wider than FieldRow's 360 since
// the title needs room before it truncates.
const column = { width: 440, display: 'flex', flexDirection: 'column' as const, gap: 10 };

// A real queue slice — head row draggable + reorderable, position order.
export const Queue = () => (
  <div style={column}>
    <QueueItem position={1} task={{ id: 'tp-0144', title: 'Write board schema DDL', assignee: 'reef-crab' }} isHead draggable onFront={() => {}} />
    <QueueItem position={2} task={{ id: 'tp-0145', title: 'Add usage-limit gate', assignee: 'anemone' }} draggable onFront={() => {}} />
    <QueueItem position={3} task={{ id: 'tp-0146', title: 'Migrate registry loader off the flat map', assignee: 'reef-crab', risk: true }} draggable onFront={() => {}} />
  </div>
);

// Same "↑ front" action, two meanings: tide-filled "run now" on the true
// head, tide-outlined plain reorder on every other row.
export const HeadVsReorder = () => (
  <div style={column}>
    <QueueItem position={1} task={{ id: 'tp-0144', title: 'Write board schema DDL', assignee: 'reef-crab' }} isHead onFront={() => {}} />
    <QueueItem position={2} task={{ id: 'tp-0145', title: 'Add usage-limit gate', assignee: 'anemone' }} onFront={() => {}} />
  </div>
);

// Skipped rows render dashed — skipReason names the resource holding this row
// and the question to answer, or what the row waits for; providers join with
// "or", since any one coming back is enough. It wraps when long.
// Omit it and the row says just "skipped".
export const Skipped = () => (
  <div style={column}>
    <QueueItem position={1} task={{ id: 'tp-0147', title: 'Backfill the registry index', assignee: 'reef-crab' }} skipped skipReason="workspace reef is stopped (question 3f2a91c4 needs an answer)" />
    <QueueItem position={2} task={{ id: 'tp-0148', title: 'Add usage-limit gate', assignee: 'anemone' }} skipped skipReason="anthropic usage cannot be read, or openai opens 14:20" />
    <QueueItem position={3} task={{ id: 'tp-0149', title: 'Docs sweep for the settings drilldown', assignee: 'shako' }} skipped />
  </div>
);

// Triage's pending list — front-inserted this session, no drag handle or
// front action (read-only preview of what's about to land).
export const FrontInserted = () => (
  <div style={column}>
    <QueueItem position={1} task={{ id: 'tp-0150', title: 'Fallback throws on empty input', assignee: 'anemone' }} frontInserted />
    <QueueItem position={2} task={{ id: 'tp-0151', title: 'Migration window needs a human call', assignee: 'shako' }} frontInserted />
  </div>
);
