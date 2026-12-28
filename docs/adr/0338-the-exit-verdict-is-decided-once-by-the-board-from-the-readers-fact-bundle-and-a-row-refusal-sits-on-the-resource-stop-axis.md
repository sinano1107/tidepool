# exit の決着は読み手の事実の束から盤面が1箇所で1度決め、行の拒否は資源の停止と同じ軸に乗る

**Status 追記: 決定2 の順に、人間の停止と停止の間に「取り分に当たったこと」が加わる —— 当たった session の task は、ターンが走っていても `todo` へ戻り、failure question は立たない([ADR 0477](0477-the-floor-bounds-how-much-a-worker-consumes-and-an-allotment-hit-stops-pickup-once.md) 決定6、2026-12-20、issue #4475)。**

**Status 追記: 決定5「ターンが走ったかは記録に書かない」は覆った —— `worker_exited` が記録し、前の session の文と1度だけ渡す文が読む([ADR 0487](0487-a-zero-turn-session-did-not-run-for-the-sessions-after-it-the-exit-records-whether-a-turn-ran-and-unknown-leans-toward-telling-the-worker.md) 決定4、2026-12-10、issue #4406)。**

**Status 追記: 決定1 の束の停止は、非同期の出所(Codex の exit 時の probe)からも届く —— 分類の Promise は真偽値ではなく probe から分かる事実(上限到達・停止)で解決し、盤面は解決した停止を読む([ADR 0348](0348-the-openai-probe-results-resource-stop-has-one-owner-at-any-observation-point-and-the-exit-reread-only-withholds-throttle-writes.md) 決定4、2026-11-02、issue #2792 / #2776)。**

**Status 追記: 決定4 の登録の持ち主は変えないまま、adapter の鎖の中の書き込み(`closeSession`・資源の停止の登録)は書く行為を束の step として盤面へ渡し、watchdog の後始末の runner が撃つ —— 書き込みの throw を盤面が受けて撃ち直せるようにするため([ADR 0342](0342-a-record-write-the-board-db-refuses-ends-the-process-from-the-floor-and-a-board-bug-in-a-teardown-step-is-a-failed-teardown.md) 決定6、2026-11-01、issue #2837 / #2822)。**

**Status 追記: 決定4 の「資源の停止の登録は観測点(adapter)」は、観測だけが adapter に残る —— adapter は停止を値で返し、盤面の module が登録する([ADR 0544](0544-the-board-owns-the-order-of-a-worker-session-once-and-the-harness-adapter-answers-with-values-and-writes-nothing.md) 決定2、2026-12-28、issue #664)。行の Quarantine の持ち主は変わらない。**

2026-11-01 の triage → grilling(issue #2791、#2776 の根)で決定。root の exit を受けた盤面の決着は、adapter が `onRowRefused` /
`onSessionStoppedByResource` を `onWorkerExited` より**先に**撃ち、先に `todo` と後始末の印を置いた handler が勝って報告なき exit の
決定(ADR 0145)が再観測で黙って退く、という呼び順の契約で成り立っていた。ADR 0309 決定1 が cap について廃止した形(「分類を exit より先に
撃つ」)を、ADR 0331 の実装(#2742)が資源の停止で再導入し、#2776 の直しが4箇所目になるところだった。順序の根拠は実装の comment と
呼び順の釘1件だけで、ADR 0184 / 0331 のどの決定も callback の形は決めていない。束の各欄は Claude では既に読み手(`StreamObservation`、
ADR 0316 決定1)の出力で、adapter は何も足していなかった。`file:line` と釘の表は #2791 のコメントに置く。

## 決定

1. **adapter は exit の通知に、帰結に要る事実の束を添える** —— ターンが走ったか、停止(1 session に1つ: 登録済みの資源の停止か、未登録の
   行の拒否の事実)、上限到達の分類(値か Promise、ADR 0309 決定1 のまま)。盤面へ別口で先に届ける callback と呼び順の契約は廃止する。
   ADR 0309 決定1 の「分類」はこの束に広がり、ADR 0316 決定1 の「分類は呼び手が足す」は「読み手の出力のうち帰結に要る事実を呼び手が束にして
   渡す」になる。Claude の束は読み手の出力の転送、Codex は読み手(ターン)・process の事実(MCP の起動時 exit)・probe(cap)の3出所を同じ束にする。
2. **盤面は束が揃ってから1度だけ決め、順を明文にする**: 人間の停止 > 停止(ターンが走っていない)> 上限到達 > 時間制限の停止の梯子 >
   報告なき exit の failure question。停止があってターンが走った session は梯子か failure question へ落ち、資源の question と2枚になる
   (ADR 0145 決定5 / ADR 0331 決定2)。Claude では停止と上限到達は同じ result 行の1つの status で排他で、この順は型のためにある。Codex では MCP 起動時 exit の停止と
   `turn.failed` の probe が重なる経路は未実測で、重なればこの順が答えである。slot・後始末・
   status の再観測は残す —— exit より前に決めた主体(人間の停止、ADR 0149 決定4 の一撃、封じ込め drift の回収)のためのもので、
   廃止するのは同じ exit 処理の中の呼び順だけである。
3. **行の拒否は資源の停止と同じ軸に乗る。** `todo` へ戻るのはターンが走っていない session に限る。ADR 0184 決定4 の「1ターンも走っておらず」は
   前提から門になり、ターンが走った後の 404 は行の Quarantine の question と failure question の2枚になる(ADR 0331 決定4 が 401 と drift に
   延ばした線を 404 に延ばす)。
4. **登録の持ち主は変えない。** 資源の停止は観測点(adapter —— init 行の途中の回収は adapter しか見られない)、行の Quarantine と
   表の行でない Interview の対象の分岐(ADR 0199)は盤面の決定の枝(task と pin を読む)。「停止を登録せずに戻さない」(ADR 0331 決定1)は、
   盤面側の登録と `todo` への復帰を同じ transaction に置くことで保つ。
5. **ターンが走ったかは記録に書かない。** 読み手は盤面の決定1つで、復旧は帰結を撃たない(ADR 0316 決定3)。

## 退けた案

- **上限到達を停止より先に置く**(#2791 本文の箇条)—— 排他なので型のためだけの順で、今の挙動(0ターンの停止は `todo`)を変えずに
  畳む側に置けば既存の釘がそのまま守る。
- **行の拒否を別の slot のまま残す** —— 順序契約が1本残り、404 だけターンの門が無い非対称も残る。
- **盤面が記録(transcript)から分類し直す** —— ADR 0316 決定3 が決めた線の反転。再起動を跨いだ0ターンの exit を復旧が分類し直さない
  非対称は ADR 0331 の帰結のまま。
- **`turnRan` を `worker_exited` に書く** —— 読み手が無い(ADR 0316 の読み手の規則)。

## 帰結

- ADR 0309 決定1・2、ADR 0316 決定1、ADR 0331 決定2・9、ADR 0184 決定4 に Status 追記で指す。GLOSSARY.md の行の拒否の段落を決定3 に揃える。
- 「資源の停止を先に登録する」(ADR 0331 決定1)、0ターンの event kind(ADR 0331 決定9)、復旧の非対称(ADR 0331 帰結)は変わらない。
- 実装は1 slice(#2791 のコメントが仕様)。#2776(Codex の0ターンの 401)はこの後、束の停止に1つ署名を足す形になる。
