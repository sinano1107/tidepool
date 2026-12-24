import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { removeTree } from "../src/remove-tree.js";
import { tempDir } from "./temp-dir.js";

// ADR 0486 決定2: 盤面がディレクトリの木を消す手。mode のせいで消せなければ木の中のディレクトリに所有者の rwx を足して消し直す。

/** `dir` を `mode` にし、テストの終わりに戻す —— `tempDir` の削除より先に走る(`onTestFinished` は登録の逆順)。 */
function lock(dir: string, mode: number): void {
  chmodSync(dir, mode);
  onTestFinished(() => {
    if (existsSync(dir)) chmodSync(dir, 0o755);
  });
}

/** `base` の下に、中身のあるディレクトリを持つ木を作る。 */
function tree(base: string): string {
  const root = join(base, "tree");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "out.txt"), "generated\n");
  return root;
}

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}

const mode = (path: string) => statSync(path).mode & 0o7777;

it("木の根が 0555 でその下に中身のあるディレクトリがあっても、木を消す", async () => {
  const root = tree(await tempDir("remove-tree-"));
  lock(root, 0o555);

  removeTree(root);

  expect(existsSync(root)).toBe(false);
});

it("木の中に mode 000 のディレクトリがあっても、木を消す", async () => {
  const root = tree(await tempDir("remove-tree-"));
  lock(join(root, "sub"), 0o000);

  removeTree(root);

  expect(existsSync(root)).toBe(false);
});

it("木の中の symlink は辿らない —— 木は消え、symlink の先の mode を落としたディレクトリの mode と中身は変わらない", async () => {
  const base = await tempDir("remove-tree-");
  const root = tree(base);
  const outside = join(base, "board-side");
  mkdirSync(outside);
  writeFileSync(join(outside, "kept.txt"), "the board's\n");
  lock(outside, 0o500);
  // 書き込めないディレクトリの中に置く —— 1度目の削除が先に symlink を外すと、権限を足す手がそれを見ない
  symlinkSync(outside, join(root, "sub", "link"));
  lock(join(root, "sub"), 0o555);

  removeTree(root);

  expect(existsSync(root)).toBe(false);
  expect(mode(outside)).toBe(0o500);
  expect(readdirSync(outside)).toEqual(["kept.txt"]);
});

it("木の中の hard link の先のファイルの mode は変えない —— 木は消え、盤面側のファイルは同じ mode で残る", async () => {
  const base = await tempDir("remove-tree-");
  const root = tree(base);
  const outside = join(base, "board-side.txt");
  writeFileSync(outside, "the board's\n");
  chmodSync(outside, 0o400);
  // 書き込めないディレクトリの中に置く —— 1度目の削除が先に hard link を外すと、権限を足す手がそれを見ない
  linkSync(outside, join(root, "sub", "hard"));
  lock(join(root, "sub"), 0o555);

  removeTree(root);

  expect(existsSync(root)).toBe(false);
  expect(mode(outside)).toBe(0o400);
});

it("木の親が 0555 なら今どおり投げ、親の mode は変えず、根には所有者の rwx だけを足す(group と other は変えない)", async () => {
  const parent = join(await tempDir("remove-tree-"), "parent");
  mkdirSync(parent);
  const root = tree(parent);
  lock(root, 0o055);
  lock(parent, 0o555);

  expect(() => removeTree(root)).toThrow(expect.objectContaining({ code: "EACCES" }));

  expect(mode(parent)).toBe(0o555);
  expect(mode(root)).toBe(0o755);
});

it("木の親が 000 で権限も足せなければ、足す手の失敗でなく削除の失敗を投げる", async () => {
  const parent = join(await tempDir("remove-tree-"), "parent");
  mkdirSync(parent);
  const root = tree(parent);
  lock(parent, 0o000);

  const removal = thrown(() => rmSync(root, { recursive: true, force: true }));
  const adding = thrown(() => lstatSync(root));
  expect(adding.message).not.toBe(removal.message);

  expect(thrown(() => removeTree(root)).message).toBe(removal.message);
});
