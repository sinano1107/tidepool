/** `npm run mark-belonging -- <path>` — 名前の場所に、この盤面の家の所属の印を置くか付け替える(ADR 0436 決定3: 付け替えるのは人間だけ)。
 *  `npm run mark-belonging -- --registry` — 家の registry clone の repo に印の commit を作る。origin があれば新しいブランチへ push し、
 *  保護ブランチへは人間の merge を通して入れる(ADR 0052)。origin が無ければ local の main へ直接置く(打った人間が merge する人)。
 *  走っている盤面の横でも打てるよう、家の lock は取らない。付け替えは前の家の識別子を書く前に表示する。 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { markNamedPlace, readRegistryMark, writeRegistryMark } from "../src/belonging-mark.js";
import { requireBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { REGISTRY_BRANCH } from "../src/registry.js";
import { syncCheckoutIfOnBranch } from "../src/registry-write.js";

/** 人間の git(人間の身元と credential、init-registry と同じ)。 */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}

function markRegistry(registryDir: string, identifier: string): void {
  if (!existsSync(registryDir)) throw new Error(`no registry clone at ${registryDir}`);
  let hasOrigin = true;
  try {
    git(registryDir, "remote", "get-url", "origin");
  } catch {
    hasOrigin = false;
  }
  if (hasOrigin) git(registryDir, "fetch", "--quiet", "origin");
  const base = git(registryDir, "rev-parse", "--verify", hasOrigin ? `refs/remotes/origin/${REGISTRY_BRANCH}` : `refs/heads/${REGISTRY_BRANCH}`);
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
    const mark = git(tree, "rev-parse", "HEAD");
    if (hasOrigin) {
      // commit ごとの名前 —— merge の前に打ち直しても前のブランチとぶつからない
      const branch = `board-home-mark/${mark.slice(0, 12)}`;
      git(tree, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
      console.log(
        `pushed the mark commit to branch ${branch} on origin. The board reads the registry only from ${REGISTRY_BRANCH}: ` +
          `a human merges ${branch} into ${REGISTRY_BRANCH}, and the board uses the registry once it is merged.`,
      );
    } else {
      git(registryDir, "update-ref", `refs/heads/${REGISTRY_BRANCH}`, mark, base);
      syncCheckoutIfOnBranch(registryDir, REGISTRY_BRANCH, base, mark);
      console.log(`committed the belonging mark of board home ${identifier} onto the registry's ${REGISTRY_BRANCH} (${mark})`);
    }
  } finally {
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
