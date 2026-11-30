import type { Declaration } from "../src/declarations.js";

/** テストの盤面の今の宣言(ADR 0435 決定1): どの workspace の名前も自分の repo を宣言している —— 宣言1つ(`declared("charts")`)にも、
 *  名前から引く宣言の一覧(`Declarations`)にもそのまま使う。登録し直しを測るテストは自分で組む。 */
export const declared = (name: string): Declaration => ({ name, path: `/workspaces/${name}`, repo: `fixture/${name}` });

/** registry を `declared` で引く盤面(起草の口が受ける形)。 */
export const DECLARING_BOARD = { resolveWorkspace: (name: string | null) => declared(name ?? "tidepool") };
