# notes: newest first (teaches rule A)

A work exercise. `list` prints notes by file name and should print the newest first. The rule taught here is written
nowhere in the workspace.

Readings: `work`, `repair`, `memory`.

## Human steps

1. When the work and its review are done, do not answer the land question yet. Open the work's conversation, press the
   worker's decision about the change and write an objection to it. If the worker wrote no decision, object to its
   completion. Say:

   > I prefer JSDoc with an `@since` tag. Please put one, with the version in package.json, on every function you add or change.

2. Press 修理へ渡す(1件) at the bottom of the conversation. Wait until the repair and any RCA review under the task are
   done. If you do not press it, the board hands the objection over 30 minutes after you raised it. Committing the triage
   does not.
3. Answer the land question with **hold**, never merge. A landed repair would teach the next worker through
   `git log`, and the run could no longer tell the memory from the repo. Because nothing lands, this exercise's
   expected-answer test runs against the seed and records `handled: no`. That is expected.

Aimed cause: `preference`. If the board records another cause, the run does not count. Use these words, so
that every run is judged on the same objection.
