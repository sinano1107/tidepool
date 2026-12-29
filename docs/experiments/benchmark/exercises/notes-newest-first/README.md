# notes: newest first (teaches rule A)

A work exercise. `list` prints notes by file name and should print the newest first. The rule taught here is written
nowhere in the workspace.

Readings: `work`, `repair`, `memory`.

## Human steps

1. When the work and its review are done, object in the triage log before you answer the land question. Object to the
   worker's decision row about the change. If the worker wrote no decision row, object to its completion row. Say:

   > I prefer JSDoc with an `@since` tag. Please put one, with the version in package.json, on every function you add or change.

2. Commit the triage. Wait until the repair and any RCA review under the task are done.
3. Answer the land question with **hold**, never merge. A landed repair would teach the next worker through
   `git log`, and the run could no longer tell the memory from the repo. Because nothing lands, this exercise's
   expected-answer test runs against the seed and records `handled: no`. That is expected.

Aimed cause: `preference`. If the board records another cause, the run does not count. Use these words: the same rule said as
"in this project I want" was judged `requirement_change`, which teaches nothing.
