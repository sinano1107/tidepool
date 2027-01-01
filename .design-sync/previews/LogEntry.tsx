import { LogEntry } from 'tidepool-design-system';

const column = { width: 420, display: 'flex', flexDirection: 'column' as const };

export const Kinds = () => (
  <div style={column}>
    <LogEntry entry={{ kind: 'decision' }}>picked esbuild over rollup — smaller config surface</LogEntry>
    <LogEntry entry={{ kind: 'completion' }}>criteria met — PR #58</LogEntry>
  </div>
);

// Objected to: before the objection is handed over to repair, and after it with the attribution.
export const Objected = () => (
  <div style={column}>
    <LogEntry entry={{ objection: 'the fallback path still throws on empty input' }} onObject={() => {}}>kept the fallback path</LogEntry>
    <LogEntry entry={{ bundledObjection: 'squash the commits', cause: 'memory', causeEntries: [41], causeEvidence: 'followed the stale note' }} onObject={() => {}}>left the commits as they were</LogEntry>
  </div>
);

// A memory write links the entries it touched.
export const MemoryWrite = () => (
  <div style={column}>
    <LogEntry entry={{ memoryEntries: [41, 42] }} onObject={() => {}}>wrote knowledge #42, dropped #41</LogEntry>
  </div>
);
