# 異議は学習する前に帰責され、cause の語彙は配分評価と共有する

**Status 追記: 決定2・3 の「commit 時」は、会話から異議を修理へ渡す時になる。判事に訊いてから束ねる順と、cause から立つものは変わらない([ADR 0552](0552-the-decision-log-is-read-as-one-conversation-per-root-whose-messages-are-written-when-a-session-ends-and-reading-advances-only-over-what-was-shown.md) 決定13、2026-12-30、issue #5247)。**

**Status 追記: RCA が `log_decision` の event id を記憶の出所に渡す形は RCA が移るまで変わらず、work の worker が作業中に書く記憶は、出所にメモを指せるようになる([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 帰結、2026-12-30、issue #5247)。**

**Status 追記: 決定2 の帰責は worker の MCP が書いた行への異議だけに付く(ADR 0437 決定2)** —— 人間・盤面が書いた行への異議は修理子だけを立てる。

**Status 追記: 決定1 の単位に「停止 / session」の行が並ぶ(ADR 0310 決定1)** —— 停止の帰責は行を名指さず、cause の語彙は共有のまま。

**Status 追記: 決定2 の入力に、異議されたエントリと同じ session の人間の停止と理由が自分の欄で加わる(ADR 0308 決定1)** —— decision log は worker の判断のまま。

**Status 追記: 第2回の帰責は撃てなかった・失敗したら盤面が撃ち直し、判断としての `uncertain` は第2回に残りうる(ADR-0164 決定1・6)** —— 決定2 の「`uncertain` は最終値にならない」は「初回の `uncertain` は第2回へ持ち越される」と読む。

2026-09-11 の grilling(issue #554)で決定。ADR 0083 は学習の入力を異議だけに絞り(決定7)、異議ごとに fix-forward RCA が
Behavior candidate を書く(決定9)と置いた。spec #541 は異議を routing 学習器の outcome(受理 / 異議 / Displayed)に数える。
しかし異議には「変数名はこちらが好み」「後から要件を変えた」「文脈を渡し損ねていた」「仕様に反した」が同じ重さで並び、全部を
worker の失敗として Behavior と実行設定の学習に流すと、記憶も学習器のセルも汚れる。一方で、異議そのものは観測であり、
記録の形は変えない —— 「判断種別の注釈で、観測と混ぜない」(ADR 0111 決定4)の線をそのまま異議に延ばす。

## 決定

1. **帰責(Attribution)は異議されたエントリごとの判断種別の注釈で、保存する値は `cause` 1つ。** 語彙は配分評価(ADR 0111
   決定4)と共有し、異議でしか見えない2値を足す: `capability` / `task_ambiguity` / `missing_information` / `environment` に
   `preference` / `requirement_change`。持ち主(worker / 登録者 / 人間 / 環境)は列ではなく cause からの読み方である。影響
   (cosmetic / rework / 不可逆)の軸は持たず散文の evidence にとどめる —— それで振る舞いを変える消費者がまだ無い。
   配分評価と帰責は同じ episode に別々に並び、契機(review 完了 / 異議)と単位(session / エントリ)が違い、語彙だけを共有する。

2. **帰責は Board call が、異議が束ねられる commit 時、RCA の前に付ける。** 入力は異議されたエントリ・steering・当時の
   decision log。self RCA は自己申告なので帰責の書き手にしない(ADR 0083 決定7)。人間が steering 時に選ぶ案は注意予算を使う
   ので退けた。判定できなければ `uncertain` で従来どおり RCA を立て、RCA 群の決着後に第2の Board call が findings を証拠に
   確定させる —— `uncertain` は最終値にならない。人間の上書きの扉は誤判定が観測されてから。

3. **commit 時に立つものは cause の集合で決まる。** RCA を要する cause(`capability` / `task_ambiguity` /
   `missing_information` / `uncertain`)が1つでもあれば従来どおり 修理 + self RCA(該当エントリの worker 分)+ auditor RCA。
   `preference` は修理 + Board call が steering の文言から Behavior candidate を直接起草する(人間の明示指示は1回で候補化、書き手
   は AI なので承認 question は経由 —— ADR 0083 決定9 そのまま。宛先 worker / 全員も文言から判断、既定は worker)。
   `requirement_change` / `environment` は修理だけ。self RCA は「なぜ自分はそう判断したか」を問うので、worker に落ち度が無い
   cause では問いが空である。

4. **学習の行き先は cause から導出し、ADR 0083 決定9 の第1段だけを改める。** `capability` → Behavior、宛先 worker /
   `task_ambiguity` → Behavior、宛先は登録者(agent のとき。人間登録なら書かない)/ `missing_information` → 欠けていた事実を
   Knowledge(出所は異議 event)+ 登録者が agent なら Behavior / `preference` → Behavior / `requirement_change`・
   `environment` → 書かない。「異議ごとに candidate」は「帰責が学習に向く異議ごとに」になる。繰り返しの判断(meta-review)と
   人間承認の2段は不変。回避可能性は cause が含意し、一般化可能性は meta-review の仕事なので、列にしない。

5. **routing 学習器は outcome の生の記録を変えず、帰責で条件づける。** `preference` / `requirement_change` / `environment` の
   異議は実行設定セルの負の信号に数えない —— 配分評価の cause で環境要因を除くのと同じ機構に乗る(spec #541 に1行足す)。
   「worker の評価」「maturity」は概念として立てない。異議率(Displayed が分母)の定義も動かさない。

## 退けた案

- **帰責を RCA の後に置く** —— findings を証拠に読めるが、1異議 = self + auditor の2 session を好みの異議にも払う。
  証拠が足りないときだけ後段に回す(決定2)。
- **candidate は常に書き、帰責を添えて meta-review が捨てる** —— 「要件が変わったとき、…」という Behavior は書きようが
  なく、書けば meta-review の読み物が汚れる。門は起草時に引く。
- **異議用に別の cause 語彙を立てる** —— 「なぜ外れたか」の分類が2本あると必ず漂流する。

## 追記(2026-09-28 の triage、issue #1051)

**`missing_information` の Knowledge の出所は異議 event ではなく、RCA 自身の decision(推論)。** 決定4 は「欠けていた事実を
Knowledge(出所は異議 event)」と置いたが、その本文を書くのは RCA(LLM)であり、帰責 event を出所にすると出所の種別が事実
(記録の引用)になって、worker には記録を引用した Knowledge と同じ重みで届く。meta-review が合成する Knowledge は自身の
decision を出所にして推論と表示される(ADR 0120 決定1(c)、ADR 0122 決定1)ので、RCA だけが規則の外にいた。RCA は `log_decision`
で findings を記し、その event id を Knowledge の出所に渡す(`fold_memory` の `based_on_decision` と同じ形)。Behavior candidate
の出所は帰責 event のまま —— case 描画が指す記録であって、本文の証拠ではない(ADR 0153 決定3 の線)。

出所の種別は状態ではない(ADR 0083 追記3): 推論を事実に切り替える操作は無く、人間がその内容を保証するなら人間名義の Knowledge
で置き換える(出所 = 自身の宣言 = 事実、ADR 0083 追記5 / ADR 0162 決定1)。帰責からの由来は Knowledge → RCA の decision →
RCA task → 親の異議エントリで辿れ、人間の一覧の `cause` 列(出所が帰責 event のときだけ埋まる)はこの Knowledge では空になる。

退けた案: **出所は帰責 event のまま、種別の導出だけを「判定 event も推論」に変える** —— 出所の型1本(commit / event = 事実、
decision = 推論)に event 種別の例外が入り、同じ帰責 event を出所に持つ Behavior の case 描画と食い違う。**今のまま「事実 = 記録の
引用、検証済みの意味ではない」と明記する** —— meta-review の合成と RCA の合成で印が違う理由を説明で温存することになる。

## 追記(2026-09-28 の grilling、issue #1063 / ADR 0168)

決定2 の「判定できなければ `uncertain` で従来どおり RCA を立て」は判断としての `uncertain` の話で、Board call を撃てなかった・
失敗した entry は `uncertain` を書かず**未帰責のまま**同じく RCA に倒す。未帰責は RCA の門と第2回の門で `uncertain` と同じに読む。

## 追記(2026-10-08 の grilling、issue #1602 / ADR 0213)

決定1 の `environment` は worker の外側の事情(盤面の道具・網・sandbox の故障も上流の変化も)を指す1値で、判断がその時の入力に
対して妥当だったときだけ付く —— 壁への応じ方自体が異議の対象なら `capability`。決定3 の「`environment` は修理だけ」はそのままだが、
修理タスクの purpose が帰責の判定(cause と evidence)を運び、持続する盤面側の故障は修理子の escalate で人間に届く(ADR 0213)。

## 追記(2026-10-16 の grilling、issue #2109 / ADR 0268)

決定3 の「commit 時に立つもの」は cause に加えて異議された task で決まる —— 直す成果が盤面に残らない task(cancelled の task、Interview の
root の出題・採点)には修理子を立てず、帰責と RCA(と起草)だけが立つ。受験者のエントリには異議そのものを受け付けない(ADR 0268 決定1・3)。

## 追記(2026-10-21 の grilling、issue #1601 / ADR 0291)

決定1 の語彙に `agent_definition`(従った registry の当時版が誤っていた)と `workspace_document`(仕事の対象に置かれた skill・文書が
誤っていた)が加わる。どちらも異議でしか現れず、決定3・4・5 では `memory` と同じ列 —— 修理だけ、candidate 無し、負の信号に数えない。
盤面の protocol 文と `@host` の skill の誤りは `environment` の読みの中(ADR 0213 決定1)。

## 追記(2026-12-30 の triage、issue #5570)

**`preference` と `requirement_change` は、後の task の worker に使い道があるかで分ける。** `preference` は、人間がこの先の仕事で望むやり方のうち、
worker に渡したものに書かれておらず、worker の選択も妥当だったもの。規約も好みもここに入り、言い方は問わない。`requirement_change` は、後から変えた・足した、
その task の成果だけの要件。決定1 の「人間の好み」と「後からの要件変更」では、「このプロジェクトでは〜してほしい」がどちらにも読め、`requirement_change` に
倒れると何も学習されなかった。2つの扱いの違いは起草するかどうかだけ(決定3・4・5)なので、起草する理由の有無で分ける。1回限りの好み(「この関数を
改名して」)は `requirement_change` になり、candidate にならない。測った結果は issue #5570 に置く。

記憶を無効にする理由の `requirement_change` は、今までどおり「要件が変わって古くなった」を指し、この線では狭まらない。

退けた案: **「この先も教えるか」を cause とは別の欄に持つ** —— cause 1つが「誰の落ち度か」と「教えるか」の2つに答えているのは確かだが、欄を分けて得をするのは、
落ち度と規約を1件に混ぜた異議(`capability` になり、規約を書くかは RCA しだい)にほぼ限られる。その形で規約が学ばれなかった例が盤面で出たら分ける。
後から空を許す欄として足せるので、待っても過去の記録は作り直しにならない。
