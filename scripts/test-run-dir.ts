import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "../src/remove-tree.js";

// vitest の globalSetup: この run だけの dir を作り、worker が受け継ぐ env で渡し、run の終わりに消す。テストファイルをまたいで共有する
// fixture(tests/registry-fixture.ts)はこの下に置く —— 固定名の dir だと、前の run が残した壊れた状態を次の run が使う。
// 受け継いだ値は必ず上書きする: 入れ子の run が使い回すと、その後始末が親の fixture を消す。
export default function makeTestRunDir(): () => void {
  // 実体のパスで持つ(macOS の tmpdir は symlink)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tidepool-test-run-")));
  process.env.TIDEPOOL_TEST_RUN_DIR = dir;
  return () => removeTree(dir);
}
