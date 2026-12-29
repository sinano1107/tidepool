import { accessSync, constants, existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardStatePath } from "./board-state.js";
import type { ContainerRuntimeCapability } from "./process-container.js";
import { tryRead } from "./unattended-failure.js";

/** worker の区画の在り処(ADR 0477 決定4)。作るのは人間のホストの用意(`scripts/worker-area.sh`)で、同じ path を書く。
 *  `/tmp` と `/var/tmp` は Codex の `:slash_tmp` が閉じ、`OS_READ`(src/sandbox.ts)の下はどの worker にも開くので、どちらの下にも置かない。
 *  短く保つ: Claude の CLI は task temp の中に unix socket を作り、その path の上限は 107 文字(釘は tests/worker-adapter-contract.test.ts)。 */
const WORKER_AREA_PATH = "/srv/tidepool-worker";

/** 床が区画で縛る量(ADR 0477 決定3)。`disk` は byte、`inodes` はファイルの数。 */
export interface AreaAmounts {
  disk: number;
  inodes: number;
}

/** ADR 0477 決定6: 空きがこれを割った filesystem は尽きたと読む。ext4 は、まだ書き出していない分や予約のために statfs の空きが残っていても
 *  ENOSPC を返し、道具は失敗した書きかけを自分で消す —— 0 を待つと見落とす。 */
const EXHAUSTED_BELOW: AreaAmounts = { disk: 16 * 1024 ** 2, inodes: 16 };

type Usage = Record<"bsize" | "blocks" | "bavail" | "files" | "ffree", number>;

/** 空きの読みから、尽きている量。btrfs などは inode の数を持たず、files も ffree も 0 と答える。 */
export function exhaustedIn({ bsize, bavail, files, ffree }: Usage): keyof AreaAmounts | undefined {
  if (files > 0 && ffree < EXHAUSTED_BELOW.inodes) return "inodes";
  return bavail * bsize < EXHAUSTED_BELOW.disk ? "disk" : undefined;
}

/** worker の区画(GLOSSARY.md「床」): worker の形の process の session の置き場を全部置く、盤面の置き場と別の filesystem。
 *  `homeWorkerArea` が返す値では、`path` と `preflight` は家の領域のもの(大きさと空きは区画全体)。 */
export interface WorkerArea {
  path: string;
  /** 区画の前提検査(ADR 0477 決定7): 区画が在って書けることと、盤面のどの置き場とも別の filesystem であること。 */
  preflight(): ContainerRuntimeCapability;
  /** 区画の大きさ = ディスクの worker の取り分(ADR 0477 決定5)。session ごとには切らない。 */
  size(): AreaAmounts;
  /** 今、空きが尽きている量。読めない区画は尽きたとは言わない —— 無いことは前提検査が言う。 */
  exhausted(): keyof AreaAmounts | undefined;
}

/** kernel から読む値。既定は本番の区画と実カーネルで、テストは偽物を渡す。 */
interface AreaReads {
  path?: string;
  device?: (path: string) => number;
  usage?: (path: string) => Usage;
}

const unavailable = (reason: string): ContainerRuntimeCapability => ({
  available: false,
  reason: `${reason}. Worker pickup and Board calls stay stopped. "The worker area" in docs/mac-first-boot.md has the commands that make it`,
});

/** `boardPlaces` は区画と別の filesystem に在るべき盤面の置き場。ホストの一時置き場はここで足す。 */
export function workerArea(
  boardPlaces: readonly BoardStatePath[],
  { path = WORKER_AREA_PATH, device = (at) => statSync(at).dev, usage = statfsSync }: AreaReads = {},
): WorkerArea {
  return {
    path,
    preflight: () => {
      const writable = tryRead("workerAreaWritable", () => accessSync(path, constants.W_OK));
      if (!writable.ok) {
        return unavailable(`the worker area ${path}, which holds everything worker sessions and Board calls write, is missing or the board cannot write to it (${(writable.reason as Error).message})`);
      }
      const places = [{ label: "host's temporary directory", path: tmpdir() }, ...boardPlaces];
      const shared = places.find((place) => existsSync(place.path) && device(place.path) === device(path));
      if (!shared) return { available: true };
      return unavailable(
        `the worker area ${path} is on the same filesystem as the ${shared.label} (${shared.path}), so a worker that fills it would stop the board too — mount a filesystem of its own there`,
      );
    },
    size: () => {
      const { blocks, bsize, files } = usage(path);
      return { disk: blocks * bsize, inodes: files };
    },
    exhausted: () => {
      const exhausted = tryRead("workerAreaFree", () => exhaustedIn(usage(path)));
      return exhausted.ok ? exhausted.value : undefined;
    },
  };
}

/** `area` の中の、盤面の家1つの領域(ADR 0436 決定6): 区画はホストに1つで、2つの盤面が共有しうる。session の置き場はすべてこの下に作り、
 *  起動時の復旧もここだけを読む。大きさと空きは区画全体のもの。dir の名前は、`WORKER_AREA_PATH` の socket の上限に収めるため家の識別子の頭6文字。 */
export function homeWorkerArea(area: WorkerArea, homeId: string): WorkerArea {
  const path = join(area.path, homeId.slice(0, 6));
  return {
    path,
    preflight: () => {
      const whole = area.preflight();
      // 区画の検査が通ってから作る —— mount されていない mount point に dir を作らない
      if (!whole.available) return whole;
      const writable = tryRead("workerAreaWritable", () => {
        mkdirSync(path, { recursive: true });
        accessSync(path, constants.W_OK);
      });
      return writable.ok ? whole : unavailable(`the board cannot make or write to its own directory ${path} in the worker area (${(writable.reason as Error).message})`);
    },
    size: () => area.size(),
    exhausted: () => area.exhausted(),
  };
}
