import { it } from "vitest";
import { GIT_FIXTURE_TEST_TIMEOUT, git, initWorkspaceCheckout, tempDirSync } from "../../harness.js";
import { FIXTURE_WORKSPACE } from "../../registry-fixture.js";

// #3334: the git a test spawns —— a bare init, then a fresh checkout with a commit. Under an inherited GIT_DIR both land in it.
it("spawns git that writes a repo", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, async () => {
  const bare = tempDirSync("tidepool-3334-bare-");
  git(bare, "init", "--quiet", "--bare", bare);
  await initWorkspaceCheckout(tempDirSync("tidepool-3334-checkout-"), "checkout");
  // 親の test が、この run の fixture の在り処を読む
  console.log(`fixture workspace: ${FIXTURE_WORKSPACE}`);
});
