// ADR 0462 / ADR 0471: commit message に入った GitHub の参照 —— 包まれていない参照を持つ agent と盤面の commit を数える。

import { TIDEPOOL_BOT_NOREPLY_EMAIL, workerRepoGitWithoutHistoryOverrides } from "./git.js";
import { REFERENCE, unwrappedReferences } from "./github-body.js";
import { shellWord } from "./shell-command.js";

/** 盤面が worker に渡す agent の身元のメールの domain(`<agent>@tidepool.invalid`)。書き手は worker.ts の `writeAgentGitConfig`、読み手は
 *  この module の agent の commit の見分け方(ADR 0462 決定3)。worker.ts でなくここに置くのは、この module が commit-msg hook を生成し
 *  workspace.ts から読まれるから —— worker.ts から読むと、hook の生成が worker.ts の依存(registry.ts)を引く。 */
export const AGENT_EMAIL_DOMAIN = "tidepool.invalid";

/** worker の指示文と hook の知らせが同じく言う1文 —— 片方だけ変わらないよう1つに持つ。 */
export const NO_REFERENCES_IN_COMMIT_MESSAGES = "Leave issue and pull request references and @mentions out of commit messages.";

export type CommitWithReferences = { sha: string; subject: string; references: string[] };
export type MergeReferenceWarning = { digest: string; text: string };

/** 数える commit の作者の身元 —— agent は注入した `<agent>@tidepool.invalid`、盤面は名義を注入する側と同じメール。 */
export type CountedIdentity = "agent" | "board";
const IDENTITY_OF: Record<CountedIdentity, (email: string) => boolean> = {
  agent: (email) => email.endsWith(`@${AGENT_EMAIL_DOMAIN}`),
  board: (email) => email === TIDEPOOL_BOT_NOREPLY_EMAIL,
};

/** ADR 0462 決定3: checkout の `tip` から辿れる commit のうち、作者が `identities` のどれかで、`bases` のどれからも到達できず、包まれていない
 *  参照を message に持つもの(新しい順)。人間の身元の commit は数えない —— 人間の参照は意図した文。 */
export function commitsWithUnwrappedReferences(checkout: string, tip: string, bases: readonly string[], identities: readonly CountedIdentity[]): CommitWithReferences[] {
  const fields = workerRepoGitWithoutHistoryOverrides(checkout, "log", "--no-show-signature", "-z", "--format=%H%x00%ae%x00%s%x00%B", tip, "--not", ...bases, "--").split("\0");
  const commits: CommitWithReferences[] = [];
  for (let at = 0; at + 3 < fields.length; at += 4) {
    const [sha, email, subject, message] = fields.slice(at, at + 4) as [string, string, string, string];
    if (!identities.some((identity) => IDENTITY_OF[identity](email))) continue;
    const references = unwrappedReferences(message);
    if (references.length > 0) commits.push({ sha, subject, references });
  }
  return commits;
}

/** ADR 0462 決定2: task の checkout に置く `commit-msg` hook —— message の参照を backtick で包んで commit を通し、包んだら stderr に1行出す。
 *  worker の sandbox からは盤面のソースが読めないので、参照の定義を埋め込み、包む手順は `wrapReferencesInBackticks` を写して持つ(同じ出力に
 *  なることはテストが言う)。起動できない hook では git が commit を止めるので、入口は /bin/sh で必ず exit 0。`nodePath` は盤面の node で、
 *  PATH の node には落ちない(ADR 0520 決定2)—— 失敗は stderr に名指す。message は bytes のまま(latin1)読み書きし、包めた後に別のファイルから置き換える:どこで落ちても message は書いたまま。 */
export function commitMsgHook(nodePath: string): string {
  return `#!/bin/sh
# Placed by tidepool in this task checkout. It wraps GitHub references (#N, GH-N, owner/repo#N, issue and pull request
# links, @mentions) in the commit message in backticks so they do not link or close anything. If it fails, the message
# is left as written and the commit goes through.
node=${shellWord(nodePath)}
"$node" - "$1" >&2 2>/dev/null <<'TIDEPOOL_COMMIT_MSG'
const fs = require("node:fs");
const file = process.argv[2];
const written = fs.readFileSync(file, "latin1");
const reference = new RegExp(${JSON.stringify(REFERENCE.source)}, ${JSON.stringify(REFERENCE.flags)});
let text = written;
for (let match = reference.exec(text); match; match = reference.exec(text)) {
  const end = match.index + match[0].length;
  if (text[match.index - 1] === "\`" && text[end] === "\`") continue;
  text = text.slice(0, match.index) + "\`" + match[0] + "\`" + text.slice(end);
  reference.lastIndex = end + 2;
}
if (text !== written) {
  fs.writeFileSync(file + ".tidepool", text, "latin1");
  fs.renameSync(file + ".tidepool", file);
  console.log(${JSON.stringify(`tidepool wrapped the GitHub references in this commit message in backticks so they do not link or close issues. ${NO_REFERENCES_IN_COMMIT_MESSAGES}`)});
}
TIDEPOOL_COMMIT_MSG
status=$?
[ "$status" -eq 0 ] || echo "tidepool's check of this commit message for GitHub references did not finish: '$node' failed with exit status $status. The message is left as written." >&2
exit 0
`;
}
