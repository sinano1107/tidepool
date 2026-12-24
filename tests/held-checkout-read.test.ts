import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { countHeldCheckout, listHeldCheckout, readHeldFile } from "../src/held-checkout.js";
import { tempDir } from "./temp-dir.js";

// ADR 0485 決定3: 盤面が持つ checkout は、盤面が lstat で読んだ file の一覧と中身として見せる —— 上限と拒否はここ(読みの module)で言う。

it("一覧は lstat で歩き、symlink を辿らず、本体と入れ子の .git の下を出さない", async () => {
  const checkout = await tempDir("tidepool-held-list-");
  mkdirSync(join(checkout, ".git"));
  writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(checkout, "page.html"), "<p>\n");
  symlinkSync("/etc/hosts", join(checkout, "outside"));
  mkdirSync(join(checkout, "nested", ".git"), { recursive: true });
  writeFileSync(join(checkout, "nested", ".git", "config"), "[core]\n");
  writeFileSync(join(checkout, "nested", "kept.txt"), "kept\n");

  expect(listHeldCheckout(checkout)).toEqual({
    complete: true,
    entries: [
      { path: "outside", size: "/etc/hosts".length, kind: "symlink" },
      { path: "page.html", size: 4, kind: "file" },
      { path: "nested/kept.txt", size: 5, kind: "file" },
    ],
  });
});

it("一覧は 5,000 件で止まり、数えは下限になる", async () => {
  const checkout = await tempDir("tidepool-held-list-limit-");
  for (let i = 0; i <= 5_000; i++) writeFileSync(join(checkout, `f${i}`), "x");

  const { entries, complete } = listHeldCheckout(checkout);

  expect(entries).toHaveLength(5_000);
  expect(complete).toBe(false);
  expect(countHeldCheckout(checkout)).toEqual({ files: 5_000, bytes: 5_000, at_least: true });
});

it.each([["一覧できない", 0o000], ["中を引けない", 0o444]])("%s dir があれば、読めた分だけを出して一覧を下限にする", async (_, mode) => {
  const checkout = await tempDir("tidepool-held-list-unreadable-");
  writeFileSync(join(checkout, "README.md"), "readme\n");
  const dir = join(checkout, "notes");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.txt"), "a\n");
  chmodSync(dir, mode);
  onTestFinished(() => chmodSync(dir, 0o755));

  expect(listHeldCheckout(checkout)).toEqual({ complete: false, entries: [{ path: "README.md", size: 7, kind: "file" }] });
});

it("中身は binary なら大きさだけ、UTF-8 でない byte は置き換え文字、256 KiB を超えれば先頭だけ", async () => {
  const checkout = await tempDir("tidepool-held-read-");
  writeFileSync(join(checkout, "page.html"), "<script>alert(1)</script>\n");
  writeFileSync(join(checkout, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  writeFileSync(join(checkout, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  writeFileSync(join(checkout, "large.txt"), "a".repeat(256 * 1024 + 10));

  expect(readHeldFile(checkout, "page.html")).toEqual({ path: "page.html", size: 26, binary: false, truncated: false, content: "<script>alert(1)</script>\n" });
  expect(readHeldFile(checkout, "image.bin")).toEqual({ path: "image.bin", size: 4, binary: true, truncated: false });
  expect(readHeldFile(checkout, "latin1.txt").content).toBe("caf�\n");
  expect(readHeldFile(checkout, "large.txt")).toEqual({ path: "large.txt", size: 256 * 1024 + 10, binary: false, truncated: true, content: "a".repeat(256 * 1024) });
});

it("中身は一覧が出した regular file の path だけを受ける —— symlink、.git の下、checkout の外、一覧に無い path は拒む", async () => {
  const checkout = await tempDir("tidepool-held-refuse-");
  writeFileSync(join(checkout, "README.md"), "readme\n");
  symlinkSync("/etc/hosts", join(checkout, "outside"));
  mkdirSync(join(checkout, "nested", ".git"), { recursive: true });
  writeFileSync(join(checkout, "nested", ".git", "config"), "[core]\n");

  for (const path of ["outside", "nested/.git/config", "../README.md", join(checkout, "README.md"), "missing.txt"]) {
    expect(() => readHeldFile(checkout, path), path).toThrow("is not a regular file in the list of the held task checkout");
  }
});
