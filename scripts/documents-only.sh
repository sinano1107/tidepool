#!/bin/sh
# documents-only.sh <before> <after>: exits 0 when the two commits differ only in documents, and names the first other path when not.
# A document is a .md file under docs/ or at the repo root. Other .md files are inputs of the product or of tests outside
# scripts/test-documents.sh (skills, templates, the design system), and docs/ also holds code (docs/experiments/).
# --no-renames lists both sides of a move, so code renamed to a document still counts as code.
paths=$(git -c core.quotePath=false diff --name-only --no-renames "$1" "$2" --) || exit 2
other=$(printf '%s\n' "$paths" | grep -vE '^((docs/.+|[^/]+)\.md)?$' | head -n 1)
[ -z "$other" ] || {
  echo "not only documents: $other"
  exit 1
}
