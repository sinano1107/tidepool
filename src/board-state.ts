import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { NamedPlaceSideError } from "./named-place-side-error.js";
import { REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";
import { tryRead } from "./unattended-failure.js";

/** 盤面プロセスに固定の保護対象1つ(ADR 0040)。`label` は quarantine / 拒否の
 *  文面にそのまま出るので、人間が「どれを動かせばよいか」を読める綴りにする
 *  (env 変数名を含む)。 */
export interface BoardStatePath {
  label: string;
  path: string;
  /** registry clone の固定点(ADR 0377 決定3)—— 重なりの文は spec #3273 text E1 になる。ほかの固定点は持たない。 */
  kind?: "registry-clone";
}

/** 名前の場所に撃つ盤面の側の材料: 固定点(ADR 0040)と、所属の印に照らす家の識別子(ADR 0436 決定3)。どちらも無い盤面がある ——
 *  テスト盤面は固定点を持たない(workspaces の基点が家の中にある)。 */
export interface BoardState {
  fixedPoints?: BoardStatePath[];
  homeId?: string;
}

/** 盤面プロセスが固定で持つ、保護対象の在り処(ADR 0040 / ADR 0436 決定1: 盤面の家1つ、読むだけの credential、走っている
 *  checkout、ADR 0377 決定3 の registry clone)。**workspace 毎に変わる保護対象は存在しない** — 検査は「盤面側の固定リスト ×
 *  workspace パス」の総当たりである。GitHub token は env 未設定なら落ち、「実行 checkout」は cwd と配信元が一致しなければ
 *  2つになる。Moonshot キー(ADR 0097 決定4)は既定パスを持つので常に並ぶ — キー未配置の盤面でも、配置された瞬間に無防備に
 *  ならないようにする。env の読み出しそのものは合成 root(main.ts)に留め、ここは解決済みの値だけを受ける。 */
export interface BoardStatePathsInput {
  /** `TIDEPOOL_HOME` — 盤面の家。db(SQLite のサイドカーを含む)・worker logs(監査記録)・人間面の token file(書ければ
   *  credential を偽造できる)・Codex home・Codex の spawn ごとの HOME の置き場 `codex-homes`(ADR 0512 決定1)・registry clone・盤面の版の keep repo
   *  (ADR 0476 決定3)はすべてこの中にあるので、家1つの包含で守る。 */
  home: string;
  /** `TIDEPOOL_GITHUB_TOKEN_FILE` — **平文**。workspace 配下に入ると work
   *  プロファイルの `allowRead` で読め、「worker は GitHub credential を一切
   *  持たない」(ADR 0024)が静かに崩れる。env 未設定 → 盤面に GitHub 識別情報が
   *  無い(ADR 0024 の fail-closed な不在)ので、守る対象そのものが存在しない。 */
  githubTokenFile?: string;
  /** `TIDEPOOL_MOONSHOT_API_KEY_FILE`(既定 `~/.tidepool/moonshot-api-key`)—
   *  **平文**(ADR 0097 決定4)。githubTokenFile と同じ罠: workspace 配下に入ると
   *  work プロファイルの `allowRead` で読め、Moonshot の従量課金キーが worker の
   *  手に渡る。**キー未配置でもパスは守る** — 置かれた瞬間に無防備にならないよう、
   *  既定パスは常に保護対象に並ぶ。 */
  moonshotApiKeyFile: string;
  /** 盤面の実行 checkout(ADR 0040 の5点目)。盤面は `public/` の静的資産を
   *  実行中の checkout から配信するので、走っている checkout 自体が workspace に
   *  なると worker が `public/index.html` を書き換えられ、次のリロードで人間の
   *  ブラウザに届く。状態ファイルの置き場をどう動かしてもこの穴は残る。
   *
   *  **cwd と配信元は原理的に別物**なので両方受ける: 静的資産を実際に配信するのは
   *  モジュールの位置から導いた checkout(server.ts の `root`)であり、リポジトリ外から
   *  起動すれば cwd と一致しない。守りたいのは「走っている checkout」そのものである。 */
  cwd: string;
  servedRoot: string;
  /** 家の中の registry clone(ADR 0377 決定1・3)。registry の無い盤面では落ちる。 */
  registryDir?: string;
}

export function boardStatePaths(input: BoardStatePathsInput): BoardStatePath[] {
  const checkouts: BoardStatePath[] = [
    { label: "the board's own working directory (process cwd)", path: input.cwd },
  ];
  // 一致するのが通常の運用(リポジトリのルートから起動する)— そのときは同じ
  // パスを2度検査しない
  if (resolve(input.servedRoot) !== resolve(input.cwd)) {
    checkouts.push({
      label: "the board's own checkout serving public/ (module root)",
      path: input.servedRoot,
    });
  }
  return [
    // 重なりの答えは最初の1件なので、家の中の registry clone を家より前に置く —— その文は spec #3273 text E1(ADR 0377 決定3)
    ...(input.registryDir === undefined ? [] : [{ label: "registry clone", path: input.registryDir, kind: "registry-clone" as const }]),
    { label: "board home (TIDEPOOL_HOME)", path: input.home },
    ...(input.githubTokenFile === undefined
      ? []
      : [
          {
            label: "GitHub token file (TIDEPOOL_GITHUB_TOKEN_FILE)",
            path: input.githubTokenFile,
          },
        ]),
    {
      label: "Moonshot API key file (TIDEPOOL_MOONSHOT_API_KEY_FILE)",
      path: input.moonshotApiKeyFile,
    },
    ...checkouts,
  ];
}

/** 重なり検査の答え。**boolean ではない**: 「重なった」と「判定できなかった」は
 *  同じ fail-closed でも波及範囲が違う — 解決できない *workspace* パスは
 *  workspace 1つを quarantine するだけだが、解決できない *保護対象* パスは
 *  全 workspace を「重なり」に倒す。ただしその区別を運ぶのは**文面であって型では
 *  ない**(containment.ts と同じ線: 止め方が1つである以上、答えの型も1つでよい)—
 *  4つの執行点はいずれも「重なりがあれば止める」しかしないので、分岐する型を
 *  持たせても読む者がいない。 */
export interface BoardStateOverlap {
  /** quarantine の cause / 登録拒否の文面にそのまま載る英文。 */
  reason: string;
}

/** ADR 0040 / ADR 0377 決定4: a fixed-point overlap is a local refusal in registration, pickup and Quarantine acceptance. */
export class BoardStateOverlapError extends NamedPlaceSideError {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(reason: string) {
    super(reason);
    this.name = "BoardStateOverlapError";
  }
}

/** パス区切りを尊重した包含判定(ADR 0040)。文字列の前置比較は
 *  `/opt/tidepool` と `/opt/tidepool-workspaces` の境界で誤検知する。
 *  同一パス(`relative` が空)も包含に含める。 */
function contains(ancestor: string, descendant: string): boolean {
  const rel = relative(ancestor, descendant);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** darwin は case-insensitive に比較する(APFS 既定)。realpath は実在パスを
 *  「登録されている表記」へ直す保証がない — 大文字違いの綴りで開けてしまう
 *  ファイルシステムでは、綴りの差を比較側で吸収しないと重なりを見落とす。
 *  linux は逆に、綴りが違えば本当に別のディレクトリなので落としてはならない。 */
function forComparison(path: string, platform: NodeJS.Platform): string {
  return platform === "darwin" ? path.toLowerCase() : path;
}

/** 比較の直前に realpath で正規化する(ADR 0040)— symlink 越しの別綴りが
 *  「重なっていない」に見えるのを防ぐ。
 *
 *  **まだ存在しないパスは親を辿って realpath + 字句結合**する。盤面の保護対象は
 *  存在しないのが正常な瞬間がある(キーをまだ置いていない盤面の
 *  `~/.tidepool/moonshot-api-key`、登録の門の clone / 新規作成モードが指す未作成の
 *  ディレクトリ)。ここで fail-closed に倒すと、新品の盤面が全 workspace を
 *  quarantine することになる。存在しない末端に symlink は在り得ないので、
 *  実在する最も深い祖先まで解決すれば嘘は付かれない。
 *
 *  **ENOENT 以外の失敗は解決不能**として undefined を返す(ELOOP・EACCES など)。
 *  「判定できなかった」を「問題なし」と読まないのが ADR 0033 の settings ガードと
 *  同じ線であり、その fail-closed は呼び出し側が担う。 */
export function resolveForComparison(path: string): { resolved: string } | { cause: string } {
  let current = resolve(path);
  const trailing: string[] = [];
  for (;;) {
    const real = tryRead("comparedPath", () => realpathSync(current));
    if (real.ok) return { resolved: join(real.value, ...trailing) };
    const err = real.reason;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return { cause: err instanceof Error ? err.message : String(err) };
    }
    const parent = dirname(current);
    // ルートまで ENOENT で登り切った(現実には起きないが、無限ループは作らない)
    if (parent === current) return { cause: `no existing ancestor of ${path} could be resolved` };
    trailing.unshift(basename(current));
    current = parent;
  }
}

/** 盤面の状態パスと workspace パスの交差検査(ADR 0040)。重なりが1つでも
 *  見つかればその1件を返し、無ければ undefined。 */
export function boardStateOverlap(
  workspacePath: string,
  paths: BoardStatePath[],
  platform: NodeJS.Platform = process.platform,
): BoardStateOverlap | undefined {
  // reason はどれも ADR 0040(重なりと、解決できない = 安全でない)、書き込み半径は ADR 0033
  const workspace = resolveForComparison(workspacePath);
  if ("cause" in workspace) {
    return {
      reason:
        `workspace path ${workspacePath} could not be resolved (${workspace.cause}) — ` +
        "whether it overlaps the board's own state paths is unknown, and unknown is not safe",
    };
  }
  const overlapsState = (target: BoardStatePath): BoardStateOverlap => ({
    reason:
      `workspace path ${workspacePath} overlaps the board's ${target.label} ` +
      `at ${target.path} — a worker's write radius is its workspace, so the ` +
      "board's own state would be inside it. Move the workspace or the board's " +
      "state so the two do not intersect",
  });
  // registry clone を囲む workspace は、clone を収める固定点(家)の文で言う —— 何も収めていなければ clone との重なりとして止める
  let enclosedClone: BoardStatePath | undefined;
  for (const target of paths) {
    const candidate = resolveForComparison(target.path);
    if ("cause" in candidate) {
      return {
        reason:
          `the board's ${target.label} at ${target.path} could not be resolved ` +
          `(${candidate.cause}) — whether a workspace overlaps it is unknown, and unknown ` +
          "is not safe",
      };
    }
    const a = forComparison(workspace.resolved, platform);
    const b = forComparison(candidate.resolved, platform);
    if (contains(a, b) || contains(b, a)) {
      if (target.kind !== "registry-clone") return overlapsState(target);
      // ADR 0377 決定3: clone に居るか clone の中を指す workspace には spec #3273 text E1
      if (contains(b, a)) {
        return {
          reason:
            `${workspacePath} overlaps the registry clone (${target.path}), which is not a workspace. ` +
            "To let agents edit the registry, clone the registry's repository to another path and register that.",
        };
      }
      enclosedClone ??= target;
    }
  }
  return enclosedClone && overlapsState(enclosedClone);
}
