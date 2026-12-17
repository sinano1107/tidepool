---
name: file-an-issue
description: File or comment on an issue in this task's repository. Use when you find something outside your task worth recording, or when filing an issue to confirm that a symptom observed in the real environment is gone.
---

# File an issue

The rules this skill follows live in `docs/agents/triage-labels.md` at the root of the checkout. Read the paragraphs named below there.

1. **Search.** Call `gh_issue_list` with `state: all` and `search` set to words of the finding (GitHub's issue search syntax).
2. **Read each hit** with `gh_issue_view` by `number`.
3. **Decide the outcome** by the paragraph of `triage-labels.md` that opens "Before filing, search existing issues": a comment on a match, a new issue, or nothing filed. When it sends you from a match to another issue, read that one with `gh_issue_view` and decide again. `gh_issue_list` and `gh_issue_view` report an issue's state only as open or closed, not the reason it was closed (completed, not planned, duplicate).
4. **Comment:** call `gh_issue_comment` with the match's `number` and a `body` adding what you found.
5. **New issue:** call `gh_issue_create` with `title`, `body` and `label`. Choose the labels by `triage-labels.md`:
   - the state label: the paragraph opening "An issue filed for something found along the way", which also covers a confirmation issue for a symptom observed in the real environment, with the section "Verification labels";
   - one `priority:*` label: the section "Priority labels".

   When the finding depends on another issue, name that issue in the body. `gh_issue_create` refuses labels the repository does not have.

Done when you can name the number of the issue the finding landed on (the commented match or the new issue), or, when nothing was filed, the match that ruled it out.
