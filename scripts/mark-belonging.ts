/** `npm run mark-belonging -- <path>` — 名前の場所に、この盤面の家の所属の印を置くか付け替える(ADR 0436 決定3: 付け替えるのは人間だけ)。
 *  `npm run mark-belonging -- --registry` — 家の registry clone の origin の main から印の commit を作り、新しいブランチへ push する。
 *  正本は origin の保護ブランチなので、main へは人間の merge を通して入れる(ADR 0052 決定1)。
 *  走っている盤面の横でも打てるよう、家の lock は取らない。付け替えは前の家の識別子を書く前に表示する。 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { markNamedPlace, readRegistryMark, writeRegistryMark } from "../src/belonging-mark.js";
import { requireBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { REGISTRY_BRANCH } from "../src/registry.js";

/** 人間の git(人間の身元と credential、init-registry と同じ)。 */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}

function markRegistry(registryDir: string, identifier: string): void {
  if (!existsSync(registryDir)) throw new Error(`no registry clone at ${registryDir}`);
  // origin が無ければ git の失敗がそのまま出る —— 盤面が読むのは origin の main だけ
  git(registryDir, "fetch", "--quiet", "origin");
  const base = git(registryDir, "rev-parse", "--verify", `refs/remotes/origin/${REGISTRY_BRANCH}`);
  const previous = readRegistryMark(registryDir, base);
  if (previous === identifier) {
    console.log(`the registry's ${REGISTRY_BRANCH} already carries the belonging mark of board home ${identifier}; nothing to do`);
    return;
  }
  if (previous !== undefined) console.log(`the registry's ${REGISTRY_BRANCH} carried the belonging mark of board home ${previous}`);
  const tree = mkdtempSync(join(tmpdir(), "tidepool-registry-mark-"));
  git(registryDir, "worktree", "add", "--quiet", "--detach", tree, base);
  try {
    git(tree, "add", writeRegistryMark(tree, identifier));
    git(tree, "commit", "--quiet", "-m", `Mark this registry for board home ${identifier}`);
    const markCommit = git(tree, "rev-parse", "HEAD");
    // commit ごとの名前 —— merge の前に打ち直しても前のブランチとぶつからない
    const branch = `board-home-mark/${markCommit.slice(0, 12)}`;
    git(tree, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    console.log(
      `pushed the mark commit to branch ${branch} on origin. The board reads the registry only from ${REGISTRY_BRANCH}: ` +
        `a human merges ${branch} into ${REGISTRY_BRANCH}, and the board uses the registry once it is merged.`,
    );
  } finally {
    // worktree の add が通った後だけ —— add の失敗を remove の失敗で隠さない
    git(registryDir, "worktree", "remove", "--force", tree);
  }
}

const [path] = process.argv.slice(2);
try {
  if (!path) throw new Error("give the named place's path, or --registry: npm run mark-belonging -- <path> | --registry");
  const { home, registryDir } = resolveBoardPlaces(process.env);
  const identifier = requireBoardHome(home);
  if (path === "--registry") {
    markRegistry(registryDir, identifier);
  } else {
    const place = resolve(path);
    markNamedPlace(place, identifier, (previous) => console.log(`${place} carried the belonging mark of board home ${previous}`));
    console.log(`${place} now carries the belonging mark of board home ${identifier} (${home})`);
  }
} catch (err) {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
