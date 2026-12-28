import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./temp-dir.js";

const SCRIPT = join(import.meta.dirname, "../scripts/documents-only.sh");

/** The script's exit status for a commit that makes `change` on top of a commit holding one code file. */
async function statusAfter(change: (put: (path: string) => void, repo: string) => void): Promise<number | null> {
  const repo = await tempDir("documents-only-");
  const run = (command: string, ...args: string[]) =>
    spawnSync(command, args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  const put = (path: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `${path}\n`);
  };
  const commit = () => {
    run("git", "add", "-A");
    const made = run("git", "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "change");
    if (made.status !== 0) throw new Error(made.stderr);
  };
  run("git", "init", "-q");
  put("src/a.ts");
  commit();
  change(put, repo);
  commit();
  return run(SCRIPT, "HEAD^", "HEAD").status;
}

it("docs/ の下と repo の直下の .md だけの変更は、文書だけと読む", async () => {
  expect(await statusAfter((put) => ["docs/adr/0001-a.md", "docs/日本語.md", "GLOSSARY.md"].forEach(put))).toBe(0);
});

it.each([".agents/skills/a/SKILL.md", "templates/registry/agents/a.md", "docs/experiments/extract.ts", "package.json"])(
  "文書に混じって %s が変われば、文書だけと読まない",
  async (path) => {
    expect(await statusAfter((put) => ["GLOSSARY.md", path].forEach(put))).toBe(1);
  },
);

it("コードを文書へ rename した変更は、文書だけと読まない", async () => {
  expect(
    await statusAfter((put, repo) => {
      put("docs/b.md");
      renameSync(join(repo, "src/a.ts"), join(repo, "docs/a.md"));
    }),
  ).toBe(1);
});

it("比べる commit が読めなければ、文書だけと読まない", async () => {
  const repo = await tempDir("documents-only-");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  expect(spawnSync(SCRIPT, ["0".repeat(40), "HEAD"], { cwd: repo }).status).toBe(2);
});
