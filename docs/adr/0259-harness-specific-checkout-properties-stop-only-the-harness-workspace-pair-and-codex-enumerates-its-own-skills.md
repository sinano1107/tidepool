# checkout の Harness 固有の性質は (Harness, workspace) の組で止め、Codex の skill は Codex 自身に列挙させる

**Status 追記: purely-local の封じ込めの回答は、取り込む tree を保護ブランチへ書く前に検査し、通った tip だけを取り込む。「取り込んでから検査する」は、ref を書いた後に検査するという意味ではない。Claude の組は取り込みの手順の中で隠せない形を読み、書く前に拒む。Codex の組は作業台の tip の使い捨ての checkout を検査し、検査の間に tip が動けば拒んで何も書かない(issue #3289)。**

**Status 追記: 決定3 の「そうでなければ組を不成立にする」は2段になる —— task の checkout の検査が落ちたら、同じ検査を保護ブランチの tip の使い捨ての checkout に当て直し、そこでも落ちたときだけ組の不成立で、通れば task の失敗(`spawn_failed` の族、推奨は abandon)。Interview の root と受験者は当て直さず、常に task の失敗。決定5 の撃ち直しが Codex の組で読むのは `ls-tree` でなく、保護ブランチの tip(remote-backed は origin から引いてから)の使い捨ての checkout に撃つ `skills/list` で、名前の場所の作業ツリーは読まない。受理は先頭と fetch の後に全 ref を基準と比べ(ADR 0373 決定10)、purely-local の workspace では検査の前に作業台の tip を取り込む —— 取り込むものが無ければ検査だけ(ADR 0371 決定6)。決定2・3 の「task の workspace」は task の checkout(ADR 0356)と読む([ADR 0379](0379-the-codex-containment-check-reads-the-record-through-a-throwaway-checkout-of-the-protected-tip-and-a-spawn-failure-stops-the-pair-only-when-that-tip-fails-too.md)、2026-11-15、issue #3178)。**

**Status 追記: 決定5 の撃ち直しが読むのは名前の場所の working tree でなく保護ブランチの tree(`ls-tree`)—— Claude の組の停止は保護ブランチの tree にある形だけが立て、task branch にだけある形は task の失敗([ADR 0360](0360-the-board-judges-what-reaches-the-worker-from-the-recorded-tree-reads-the-checkout-only-to-verify-its-own-hide-and-stops-unhideable-shapes-on-the-writers-axis.md)、2026-11-08、issue #3074)。**

**Status 追記: 決定3 の「すべて `enabled: false`」は ADR 0337 決定3 で「盤面が閉じた path がすべて `enabled: false`」に** —— allowlist が開いた path は封じ込めの性質に数えない。決定2 の「Codex 自身に列挙させる」は不変で、翻訳は同じ列挙の `scope` から引く(2026-11-01、issue #2689)。

**Status 追記: 2026-10-21 の追記の developer 指示の marker への差し替えは ADR 0326 決定3 の配置に追随する** —— skill の観測は本文に依らず同じ設定を当てる線を保ち、盤面の文が developer 層に載ることを worker の要件にしない(2026-10-29、issue #2692)。

**Status 追記: 決定3 の「観測と spawn は同じ設定」から、Hook の台帳の置き場だけが外れる** —— 観測は placeholder の台帳を宣言し、spawn は session の台帳を宣言する。session の台帳の名前は `worker_spawned` の id から来て([ADR 0469](0469-codex-tool-calls-the-stream-drops-are-recovered-from-a-hook-ledger-not-the-rollout.md) 決定2)、観測はその event より前に撃つ。観測は道具を呼ばないので台帳に書かず、skill の列挙にも効かない(2026-12-08、issue #4370)。

2026-10-14 の grilling(issue #1948)で決定。Codex の封じ込め能力の preflight は、起動時に固定した既定の workspace でしか組まれて
いなかった。workspace の層を観測する probe(ADR 0206 決定3)は、その1つの checkout しか見ていない。一方で `skillConfig()` が閉じる
のは skill root の直下にある実ディレクトリだけで、Codex 0.147.0 の探索(深さ 6 までの再帰、ディレクトリの symlink を辿る、親
repo の root から cwd までの `.agents/skills`)と食い違っていた。既定以外の workspace に入れ子・symlink・祖先の skill があると、
それは worker に有効なまま載る(0.147.0 で実測)。逆向きの止めすぎもあった。`.claude/settings*.json` の quarantine は Claude worker
の起動時に workspace 資源へ立つので、同じ workspace の Codex の task まで止める。ADR 0037 は Codex worker(#453)より前の決定で、
ADR 0158 の退けた案が守った「Codex agent が担当なら動く workspace」と、ADR 0098 決定6 の「止められる最も狭い資源」の両方に
反していた。実測の表と経路の調査は #1948 のコメントに置く。

## 決定

1. **checkout の Harness 固有の性質は、(Harness, workspace) の組を資源にして止める。** 新しい Quarantine 資源の名前は Workspace
   containment(workspace の封じ込め)である。止まるのはその組の task だけで、同じ workspace の別の Harness の task も、別の
   workspace の同じ Harness の task も流れ続ける。`.claude/settings*.json` の契機(ADR 0037 / 0158)は workspace 資源からここへ移す。
   封じ込め能力はホストの性質だけを答える。
2. **Codex の skill を閉じるときの列挙は、Codex 自身の `skills/list`(`cwds` に task の workspace)に任せる。** 返った path を
   すべて `enabled=false` にする。readdir による列挙と system skill の固定リストは捨てる。探索の規則は版に従属するので、写すと版を
   上げるたびに写し直すことになる。実際に 0.162 では探索のモードが足され、`plugin-creator` が system skill から消えていた。
   `review-agent`(暗黙の呼び出しを許さない system skill)は固定リストから漏れていて、今の worker では有効のまま残っていた。
   ADR 0147 決定3 の「探索 root を全部覆う」は、この形で置き換える。
3. **workspace ごとの観測は、worker の起動時にその task の workspace で行う。** spawn の設定を当てた `skills/list` が報告する
   skill がすべて `enabled: false` であることを確かめ、そうでなければ組を不成立にする。止めた組は次の pickup から候補を外れる。
   prompt-input の一覧は観測に使わない。暗黙の呼び出しを許さない skill が載らないうえ、書式も版で変わる(0.162)。
4. **Harness 単位の preflight は、どの workspace の checkout も cwd にしない。** prompt-input と features list は空の cwd で走らせる。
   permission の canary は、盤面が使い捨てに作るディレクトリを workspace に見立てて走らせる。これで起動時に固定した既定の workspace
   は preflight から消え、「Codex の preflight 用の workspace が無い」という不成立も消える。
   ADR 0206 決定3 の「workspace を cwd にする preflight の probe は workspace の層を観測するのが仕事なので動かさない」は、この形に
   改める。workspace の層は決定3 の観測が受け持つ。
5. **組の question への回答は、その組の検査をもう一度走らせて成立したときだけ受理する。** 封じ込め能力・動力の認証・表の行と
   同じ門である。
6. **`skills/list` による列挙そのものの失敗は、組の不成立ではなく spawn_failed にする。** worker が1度も走らなかった pickup の族
   (ADR 0118)に入り、failure question(retry / abandon)が人間に届く。Claude の skill 列挙の失敗(ADR 0025 第6項)と同じ形で
   ある。一時的な失敗で、その組の task すべてに人間の回答を求めることはしない。

## 退けた案

- **workspace ごとに観測し、不成立なら workspace 資源の quarantine にする** —— settings の止めすぎを逆向きに作るだけである。
- **封じ込め能力の鍵を (Harness, workspace) に広げる** —— ホストの性質まで workspace ごとに綴ることになり、起動時の検査には
  答えるべき workspace が無い。
- **Harness 単位の観測のまま、`skillConfig()` を vendor の探索に合わせる** —— 写しが版に従属する(決定2)。既定以外の workspace
  では、構成がずれたときの安全網が無いままになる。
- **`skills.include_instructions=false`** —— 一覧の block を消すだけで探索は止まらず、観測も常に空になって意味を失う。
- **pickup の門で組を判定する** —— head ごとに app-server を起こすことになり、slot に入らない行の分まで撃つ。

## 追記(2026-10-21 の grilling、issue #2374 / ADR 0295)

決定3 の観測が当てる config は、`developer_instructions`(盤面の本文)だけを決定4 の permission canary と同じ marker に差し替える。
本文は `worker_spawned` の id を Executor の読みの区切りに持つので event の後にしか描けず、Codex adapter の順は確認 → event → 描画 →
spawn になる(ADR 0295 決定4)。観測の主題は skill の閉じ方で、本文は skill の設定に関わらない。
