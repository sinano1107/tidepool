# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root, or
- **`GLOSSARY-MAP.md`** at the repo root if it exists: it points at one `GLOSSARY.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. In multi-context repos, also check `src/<context>/docs/adr/` for context-scoped decisions.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

This repo is **single-context**:

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-example-decision.md
│   └── 0002-another-decision.md
└── src/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_

## ADR landing convention (project-local)

This repo's grilling sessions historically landed their full design detail in the ADR, growing some ADRs to 200+ lines. Keep the split instead:

- **The ADR carries the decision and its why** — decision, rationale, and (when worth remembering) considered options. Honor the format doc's single-paragraph spirit; the healthy median here is ~30 lines, and an ADR past ~60 lines is a signal that spec material has leaked in.
- **Measurement belongs to the issue.** Current-implementation surveys, measurement tables, implementation walk-throughs, and `file:line` references go in the grilling issue (the spec side of the deliverable), not the ADR — code moves and these go stale silently. In the ADR, cite the issue that holds them.
- **Existing ADRs are immutable history.** Never retroactively slim, rewrite, or renumber them: ADR numbers and decision headings (「決定N」) are citation addresses used by commits, memories, and other ADRs.
- **The index is generated.** `docs/adr/README.md` is built from `docs/adr/NNNN-*.md` by `node scripts/build-adr-index.mjs` — don't hand-edit it. `npm install` / `npm ci` configures `.githooks` through `prepare` when this checkout has no competing hooks (ADR 0349). Ordinary commits and `git commit -a` regenerate the index from the ADRs in the commit’s Git index, preserving unstaged ADR edits. Stage or save unstaged README edits first; they stop the commit. If a path-limited commit needs regeneration, use `git add` and then commit without paths. When hooks are unavailable or skipped, run `node scripts/build-adr-index.mjs` manually and stage the result. CI still checks freshness with `--check`, including commits made with `--no-verify`.
- **A push to `main` runs the tests that read this repo's documents.** A direct push to `main` has not been through a pull request's CI, and `GLOSSARY.md`, the ADRs, and some guides are test inputs. `.githooks/pre-push` runs the test files listed in `scripts/test-documents.sh` on the pushed commit and refuses the push if one fails; commit the fix before pushing again, because working-tree edits are not tested. Pushes to other branches and ref deletions run nothing. When you add a test that reads a real document of this repo, add its file to that list; CI also runs the list alone when a pull request whose CI passed then changes only documents (ADR 0516). `git push --no-verify` skips the hook, but CI still runs on `main`.
