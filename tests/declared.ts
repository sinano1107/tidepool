import type { Declaration, Declarations } from "../src/memory.js";

/** テストの workspace の名前 `name` の今の宣言(ADR 0435 決定1): どの名前も自分の repo を宣言している。登録し直しを測るテストは自分で組む。 */
export const declared = (name: string): Declaration => ({ name, path: `/workspaces/${name}`, repo: `fixture/${name}` });

/** テストの盤面の今の宣言: どの名前も `declared` で登録されている。 */
export const DECLARED: Declarations = declared;

/** registry を `declared` で引く盤面(起草の口が受ける形)。 */
export const DECLARING_BOARD = { resolveWorkspace: (name: string | null) => declared(name ?? "tidepool") };
