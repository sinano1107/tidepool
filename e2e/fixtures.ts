import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import type { WorkspaceConfig } from "../src/workspace.js";
import {
  type BootOptions,
  bootstrapUrl,
  bootTidepool,
  initWorkspaceCheckout,
  type Tidepool,
} from "../tests/harness.js";

// Playwright から使う bootTidepool の口。事前起動したインスタンスを配るのでは
// なく `boot(opts)` 関数を配るのは、画面ごとに要る seam が違うから(skills
// ピッカーは hostSkills、settings は agentAdmin、…)。テストは必要な seam だけ
// フェイクで差してボードを一台起こす。起こした台は fixture 側で全部 stop する。
type Fixtures = {
  boot: (opts?: BootOptions) => Promise<Tidepool>;
  workspace: (name: string) => Promise<WorkspaceConfig>;
};

export const test = base.extend<Fixtures>({
  // 外へ出られない環境でも同じ結果にする(#4933)。`page` でなく `context` に張るのは、
  // spec が開いた別のページにも効かせるため。他の外への要求は、欠陥を隠さないよう止めない。
  context: async ({ context }, use) => {
    for (const [host, contentType] of [
      ["fonts.googleapis.com", "text/css"],
      ["fonts.gstatic.com", "font/woff2"],
    ]) {
      await context.route(`https://${host}/**`, (route) =>
        route.fulfill({ contentType, headers: { "x-tidepool-e2e": "google-fonts" }, body: "" }),
      );
    }
    await use(context);
  },
  // 起こした台の bootstrap まで fixture が済ませる(issue #153 / ADR 0036): 人間面は
  // credential を要求するので、素の `page.goto(t.baseUrl)` は盤面ではなく 401 の
  // token 入力ページに着地する。vitest 側で `api()` が bearer を付けているのと同じ
  // 判断 — spec 本文は認証の存在を知らないままでよい。無認証の見え方そのものを
  // 確かめたい spec だけが、この前に `page.context().clearCookies()` する。
  boot: async ({ page }, use) => {
    const booted: Tidepool[] = [];
    await use(async (opts) => {
      const t = await bootTidepool(opts);
      booted.push(t);
      // cookie はオリジン単位。台ごとに1回ここを踏めば以後の遷移は cookie で通る
      await page.goto(bootstrapUrl(t.baseUrl));
      return t;
    });
    for (const t of booted) await t.stop();
  },
  // `tests/harness.ts` の `makeWorkspace` の Playwright 版(issue #1307)。あちらの
  // 後始末は vitest の `onTestFinished` なので Playwright の spec からは呼べない。
  // 中身(git init + 最初の commit)は同じ関数を使い、後始末だけ fixture が持つ。
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires the first fixture argument to be a destructuring pattern
  workspace: async ({}, use) => {
    const dirs: string[] = [];
    await use(async (name) => {
      const dir = await mkdtemp(join(tmpdir(), `tidepool-${name}-`));
      dirs.push(dir);
      return initWorkspaceCheckout(dir, name);
    });
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  },
});

/** ADR 0082 決定1: 一覧の読み口は基点ディレクトリを属性として一緒に返す。
 *  spec 側はその値に用が無いので、workspace 配列だけを渡せば済むようにこの1枚を
 *  挟む —— 基点そのものを見る spec は、この helper を通さず自分で組む。 */
export function workspaceList(workspaces: unknown[]) {
  return { workspaces, workspacesBaseDir: { path: "/mnt/workspaces", source: "configured" } };
}

/** 指の操作を送る。`points` は、touchStart と touchMove ではいま触れている指の全部、touchEnd では離れる指(空なら全部)。 */
export async function touchSender(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", points: Array<{ x: number; y: number; id?: number }>) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, id) => ({ id, ...p })) });
}

/** `open` を押して会話を開き、その中の記録 `entry` に異議を打って閉じる。 */
export async function objectInConversation(page: Page, open: Locator, entry: string, comment: string): Promise<void> {
  await open.click();
  await page.getByRole("button", { name: entry }).click();
  await page.getByRole("textbox", { name: "異議" }).fill(comment);
  await page.getByRole("button", { name: "異議を送る" }).click();
  await expect(page.getByText(`修理へ渡す前 · ${comment}`)).toBeVisible();
  await page.getByRole("button", { name: "会話を閉じる" }).click();
}

export { expect };
