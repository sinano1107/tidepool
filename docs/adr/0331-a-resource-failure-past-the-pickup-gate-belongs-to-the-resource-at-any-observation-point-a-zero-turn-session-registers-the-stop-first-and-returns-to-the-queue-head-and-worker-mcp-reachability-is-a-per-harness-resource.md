# pickup の gate を抜けた資源の故障は観測点によらず資源に帰属し、0ターンで終わった session は資源の停止を先に登録して先頭へ戻る —— Worker MCP 到達性は Harness ごとの資源

**Status 追記: 決定9 が `pickup_stopped` を流用しない理由(後始末が「process を持たなかった」と読み、checkout に退避・tree rule・休止位置を当てなくなる)は成り立たなくなった(2026-12-28、issue #2789)** —— 触っていない checkout の保証は開いた event が持ち([ADR 0356](0356-the-workers-bench-and-the-boards-record-are-different-git-directories.md) 決定2)、後始末の決着は表示にしか効かない。kind は分けたまま畳まない —— 名前で読み分ける読み手が無く、畳めば溜まった events 行の読み替えだけが要る。

**Status 追記: 決定2・9 の例外が1つある —— 取り分に当たった session は、ターンが走っていても failure question を立てずに `session_stopped_by_resource` を刻んで `todo` へ戻る([ADR 0477](0477-the-floor-bounds-how-much-a-worker-consumes-and-an-allotment-hit-stops-pickup-once.md) 決定6、2026-12-20、issue #4475)。** task の失敗かどうかを、人間が停止の question で決めるからである。

**Status 追記: 帰結の「session の途中の sandbox の失敗」と同じ形の観測に、Claude の worker の session の途中の skill の発見(spawn の後に CLI が command の一覧を変えたと知らせること)が加わる** —— 資源は Claude の Harness の封じ込め能力で、ターンは走っているので決定2 のうち2枚の側に当たる([ADR 0473](0473-a-skill-the-claude-cli-discovers-mid-session-stops-the-harness-and-the-vendors-withholding-is-the-ordinary-path-not-the-floor.md)、2026-12-09、issue #4432)。

**Status 追記: 決定8 の probe は、id を `?probe=` に載せる代わりに、合札と同じ経路(spawn の env と `Authorization: Bearer`)で送る([ADR 0439](0439-a-worker-mcp-call-is-the-workers-only-with-its-spawns-tally-and-the-tally-never-reaches-the-workers-tools.md) 決定4、2026-11-27、issue #3978)** —— probe が成り立つことが、その CLI で合札が届くことの検査になる。

**Status 追記: 決定3 の署名に、exit 時の app-server probe の構造化 `unauthorized`(Codex の 401)が加わる —— 列挙は既に probe 由来の cap を持ち、「transcript の行か exit の事実」の括弧の根拠(復旧が同じ読み手で読む)は帰結「復旧は分類を撃ち直さない」で効いていない。probe の結果から資源の停止を導く持ち主は観測点に依らず1つ([ADR 0348](0348-the-openai-probe-results-resource-stop-has-one-owner-at-any-observation-point-and-the-exit-reread-only-withholds-throttle-writes.md) 決定1・3、2026-11-02、issue #2792 / #2776)。**

**Status 追記: 決定1 の「資源の署名を持たない throw は盤面のバグ」の線に、記録の器の署名(SQLite の code)が加わる —— その throw は資源にも task にも帰属せず、process を終える([ADR 0342](0342-a-record-write-the-board-db-refuses-ends-the-process-from-the-floor-and-a-board-bug-in-a-teardown-step-is-a-failed-teardown.md) 決定1・2、2026-11-01、issue #2837)。**

**Status 追記: 決定2・9 の0ターン復帰を盤面へ届ける形は ADR 0338 で exit の通知の束に乗った(2026-11-01、issue #2791)** —— 資源の停止を先に登録する条件と event kind は変わらない。

**Status 追記: 決定2・4 の「todo の先頭へ戻す」は ADR 0333 で置き換え(2026-10-31、issue #2780)** —— 0ターンで終わった session の task は位置を変えずに `todo` へ戻る。資源の停止を先に登録する条件は変わらない。

2026-10-30 の grilling(issue #2700、族の根。member は #2701 / #2702 / #2703)で決定。pickup の gate は資源の可用性を**代理の述語**で見る(moonshot の鍵はファイルの存否、sandbox の proxy は `socat` の有無、盤面の Worker MCP は検査なし)のに対し、spawn と走行は**実使用**で見る(鍵を読んで空でない、proxy が起動する、init で接続する)。2つの述語の同一性を担保する構造は無く、gate を抜けた資源の故障は観測点ごとに別の記録(`spawn_failed` / 報告なき exit / watchdog の底)に落ち、どれも task 単位の failure question(retry 推奨)になる。資源は止まらないので retry が同じ故障を踏む。ADR 0118 決定4 の「決定的な失敗は gate が先に弾く二重防御であり、届いたら盤面のバグ」はこの同一性を前提にしていた。実測の表と `file:line` は #2700 のコメントに置く。

## 決定

1. **gate を抜けた資源の故障は、観測点によらず資源に帰属し、資源の停止(Quarantine か除外)を先に登録する。** ADR 0118 決定4 の2文目を置き換える。ADR 0274 決定1 が spawn の前に引いた線 ——「task に帰属しうるか資源に帰属するかの線で、観測点の数ではない」—— を spawn の後まで延ばす。残る「盤面のバグ」は資源の署名を持たない throw(fs / git の一過性の失敗)だけで、そちらは `spawn_failed` → failure question のまま。
2. **task 側は「ターンが走ったか」で分かれる。** root がモデルの応答を1つも出さずに終わった session(0ターン)は、資源の停止を登録したうえで failure question を立てず todo の先頭へ戻す(ADR 0274 / ADR 0184 決定4 の形)。ターンが走った session は ADR 0145 のまま —— 途中の成果がありうるので retry / abandon に判断価値があり、資源の question と2枚になる(ADR 0145 決定5)。2つの条件はどちらも必須で、資源の停止を登録せずに先頭へ戻すと毎 poll 同じ故障を黙って踏む。ADR 0145 決定1「走った時間では切らない」とは矛盾しない —— 切るのは時間ではなくターンの有無である。
3. **0ターンの exit を資源へ返す鍵は、記録から読める資源の署名である。** 今ある3本(401 → Provider 認証、404 → 行、cap)に、init 行の `mcp_servers[].status` と Codex の `required` な MCP の起動時 exit を足す(後者の署名は member issue #2701 で実測)。Claude の proxy の起動失敗は0ターンの exit にならないので、ここには入らない(帰結の #2703 を参照)。署名を持たない0ターンの exit は資源を名指せないので ADR 0145 のまま —— fail-closed 側で、人間に届く。署名は transcript の行か exit の事実にあるものに限る(起動時の復旧が同じ読み手で読める形、ADR 0316 決定1)。
4. **既存の 401 と drift にも決定2 を当てる。** どちらも最初のターンの前に決着する(401 は最初の API 呼び出し、drift は init 行の強制回収)ので、資源の停止 + 先頭復帰、question 無し。ADR 0145 の退けた案が「今回は決めない」と保留した問いの答えである。session 途中の失効はターンが走っているので2枚のまま。
5. **spawn の前に実使用の読みが手元にある資源は、gate がその読みをそのまま使う(1つの関数)。** moonshot の「不在」(ADR 0116 決定4)は「鍵ファイル無し」から「読めて空でない鍵が無い」に改める。openai は ADR 0098 決定5 が `auth.json` の中身を読まないので存否のまま。`socat` は binary の有無までしか spawn 前に読めないので対象外。
6. **Claude の init 行の欠落側を観測し、`tidepool` が `failed` なら最初のターンの前に強制回収する。** 実測(CLI 2.1.314、pin 2.1.286 は未確認): 到達不能な URL を渡すと init 行に `{name:"tidepool", status:"failed"}` が載り、CLI は exit せず1ターン完走する。channel の無い worker は作業できても報告できず、watchdog の時間制限まで slot を握る。Codex の `mcp_servers.tidepool.required=true` はこの決定が根拠。`status` は server 名で振り分ける —— `tidepool` は決定7 の資源、代理 MCP(ADR 0327)の名前はそのサーバの故障(ADR 0327 決定7)。
7. **Worker MCP 到達性(Worker MCP reachability)を Quarantine の9種目の資源にする。単位は Harness ごと。** 封じ込め能力には入れない —— 封じ込めは「worker が閉じ込められているか」(安全)、到達性は「worker が盤面に報告できるか」(報告可能性)で、別の性質である。ADR 0039 決定3 が欠落側を外した理由(「盤面の MCP が落ちている」が封じ込めの不成立に化ける)はこの分離で消える。盤面全体にしないのは、経路が Harness の sandbox の loopback 許可と CLI の MCP client で決まり、止められるより狭い資源が存在するから。listener は盤面と同じ process なので、両 Harness が同時に止まるのは同じ原因で止まった集積(封じ込め能力と同じ読み)。
8. **解放の検証は受理時だけの実接続 probe。** 盤面が持つ probe 名義の固定の `--mcp-config` でその Harness の sandbox から listener へ繋ぎ、init 行の `status`(Codex は起動の成否)を読む。MCP router に probe の帰属を受ける扉が1つ要る(盤面が probe ごとに発行する使い捨ての帰属で、task の帰属とは別)。経路は Harness の sandbox の中にあるので、probe は sandbox の profile も運ぶ —— probe 名義の一時 dir を workspace にした固定の profile。ADR 0108 決定3 / ADR 0039 が probe に `--mcp-config` と `--settings` を運ばせなかったのはどちらも「task 単位の生成物」だからで、probe 名義の固定設定はその線の外。読みは fail-closed で、`tidepool` の status が接続済みを示す値でなければ観測値を理由に載せて止める(ADR 0039 の「unknown is not safe」)。起動時と pickup ごとには撃たない —— 実 session の init 行が毎 spawn 観測しており、封じ込めの正本が pickup ごとに撃つのは実 session では手遅れになる安全の問いだからである。
9. **spawn 後の0ターン復帰は新しい1つの event kind を刻む**(`ResourceStop` の payload + `worker_spawned_event_id`)。`pickup_stopped` は流用しない —— 後始末の導出が「process を持たなかった」と読み(ADR 0274 決定3)、task ブランチに用意済みの checkout に退避・tree rule・休止位置を当てなくなる。

## 退けた案

- **0ターンの exit を一律に先頭へ(資源の停止なし)** —— 毎 poll 同じ故障を黙って踏む。今より悪い。
- **資源の停止 + failure question の2枚を0ターンにも残す(ADR 0145 決定5 のまま)** —— 判断の無い question が立つ。ADR 0274 が spawn 前で退けた形。
- **Worker MCP 到達性を Harness の封じ込め能力の6つ目の問いにする** —— 封じ込めに問題が無いのに「封じ込め不成立」が立ち、listener が別ホストへ動けば(ADR 0327 の host relay の延長)到達性は封じ込めの性質ですらなくなる。
- **盤面全体の停止(ADR 0266 の形)** —— 別 Harness の worker まで止める。
- **空鍵を spawn に通して 401 で失効にする** —— 1 spawn 分のトークンと「置いていない鍵を壊れたと言う」文面を払う。

## 帰結

- #2703(proxy 起動失敗)の資源はその Harness の封じ込め能力(gate の `socat` と同じ)。**2026-10-31 追記(#2703 の実測、pin 2.1.286):** 起動時 exit でも egress 無しでもなかった。`failIfUnavailable` が起動時に見るのは依存検査(socat / bwrap の有無)だけで、そこは pickup の gate が先に塞ぐ。sandbox は最初の Bash の時に遅延して初期化されるので、host 側の bridge が起動に失敗すると、session は exit 0・result `success` のまま走り、Bash だけが `echo` まで `Sandbox is required but failed to initialize: …` で拒否される。署名は transcript の tool_result の行で、そこまでにターンが走っているので、決定2 のうちターンが走った側(2枚)に当たる。観測点は #2746 が決めた —— その tool_result を見た時点で強制回収する。Write / Edit だけで作業して検証なしに完了を報告させないためである。受理の検査が bridge の起動を見ない件は #2770、sandbox 内の socat だけが死んで egress が黙って欠ける形は #2769。
- Codex の `required=true` が本当に起動時 exit かは未実測。走り続けるなら Codex 側の観測点は #2701 が決める。
- 再起動を跨いだ0ターンの exit は、復旧が分類を撃ち直さない(401 / 404 も同じ)ので署名なし側に落ちる。既存の非対称で、ここでは変えない。
- 学習器・配分評価は0ターンの session を分母に入れない(404 の既存規則)。pin の子(Interview の受験者)が資源の停止に当たれば skipped の待ちで、`target_refused` ではない —— 資源は回復する。
- session 途中の MCP 不通は verb の失敗 → escalate か報告なき exit で ADR 0145 のまま。
- spec #2710 の代理 MCP の故障は決定6 の振り分けに乗る。
