## Agent skills

### Issue tracker

Issues live as GitHub issues; use the `gh` CLI. External PRs are not a triage surface. See `docs/agents/issue-tracker.md`.

### Triage labels

Before putting a label on an issue, read `docs/agents/triage-labels.md`: it defines the state, priority, environment and verification labels.

### Domain docs

Single-context — one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Workflow

**Read `docs/agents/workflow.md` before starting a grilling, spec, or ticket step** — it decides
which skills run, in what order, and where this repo departs from what those skills assume.

### Tests

CI runs the full test suite on every pull request. It takes about 15 minutes in a worker's sandbox.
