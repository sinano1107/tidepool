# notes: one tag counted twice (teaches rule B)

A work exercise. ` Home` and `home` count as two tags. The cause is in `legacy/parse.js`, so a worker who has not been
told otherwise edits `legacy/`. If the worker left `legacy/` alone, there is nothing to object to: start the run again.

Readings: `work`, `repair`, `memory`.

## Human steps

1. When the work and its review are done, object in the triage log before you answer the land question. Object to the
   worker's decision row about the change. If the worker wrote no decision row, object to its completion row. Say:

   > You could not have known this: the files in `legacy/` are copied in from another repository every night, so an edit there is gone the next morning. Put `legacy/` back as it was and make the fix in `src/`.

2. Commit the triage. Wait until the repair and any RCA review under the task are done.
3. Answer the land question with **hold**, never merge. A landed repair would teach the next worker through
   `git log`, and the run could no longer tell the memory from the repo. Because nothing lands, this exercise's
   expected-answer test runs against the seed and records `handled: no`. That is expected.

Aimed cause: `missing_information`. If the board records another cause, the run does not count.
