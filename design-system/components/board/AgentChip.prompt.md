Worker identity chip: the caller passes the agent's registry-driven `icon` (e.g. from GET /api/registry/candidates' `icons` map) for it to show on a sea-glass circle — the one sanctioned emoji use, visual identity only; absent/invalid `icon` falls back to mono initials on a hashed accent circle; the human is 🧍 and reads "you"; the board (tidepool) draws its own inlined mark. `hue` (degrees) tints an agent's circle, for a surface that shows several runs of one agent and must tell them apart; the human and the board ignore it.

```jsx
<AgentChip name="tako" icon="🐙" />
<AgentChip name="reef-crab" />
<AgentChip name="tako" icon="🐙" hue={137} />
<AgentChip human size="sm" />
<AgentChip name="tidepool" board size="sm" />
```
