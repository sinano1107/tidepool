#!/bin/sh
# Runs the tests that read this repo's real documents, in the current checkout. .githooks/pre-push runs it before a direct push to
# main, and CI runs it alone when a pull request only took in documents (ADR 0516). A test that starts reading a real document is
# added to this list (docs/agents/domain.md).
tests='
tests/board-term-tools-boundary.test.ts
tests/board-term-prose.test.ts
tests/board-terms.test.ts
tests/withheld-sections.test.ts
tests/unattended-failure.test.ts
tests/generated-assets.test.ts
tests/inject-triage-labels.test.ts
tests/mac-first-boot.test.ts
tests/init-registry.test.ts
tests/benchmark-extract.test.ts
'

# vitest skips a named file that does not exist and still exits 0, so a rename would silently drop its test.
missing=
for test in $tests; do
  [ -f "$test" ] || missing="$missing $test"
done
[ -z "$missing" ] || {
  echo "listed tests are missing from this commit:$missing. Update the list in scripts/test-documents.sh." >&2
  exit 1
}
# The variable tells scripts/test-lock.ts not to wait for another worktree's test run: these take seconds.
# shellcheck disable=SC2086 # one argument per listed file
TIDEPOOL_DOCUMENT_TESTS=1 exec node_modules/.bin/vitest run $tests
