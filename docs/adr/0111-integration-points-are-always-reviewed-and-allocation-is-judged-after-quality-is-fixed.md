# 統合点のレビューは必須、配分の評価は品質判定を固定した後に別の呼び出しで行う

**Status 追記: 統合レビューの決定2 の「見届け」は、指摘1件ごとに直ったか・不採用の理由があるかを確かめ、修理の差分に指摘の外の変更が無いかを読むことで、3観点で一から見直す再レビューではない。食い違いは findings に書き、新しい修理子は立てない([ADR 0455](0455-the-implementation-review-is-a-dedicated-reviewer-named-in-review-by-not-a-shadowed-auditor-and-what-the-board-must-guarantee-is-built-as-mechanism-not-written-into-agent-bodies.md) 決定6、2026-12-04、issue #4034)。**

**Status 追記: 決定6 の handoff doc は、完了報告と木の文脈の2つの記録として読む([ADR 0453](0453-the-handoff-splits-into-a-completion-report-a-tree-context-and-a-pr-body-and-a-workspace-declares-the-shape-of-the-latter-two.md) 決定1、2026-12-02、issue #4141)。**

**Status 追記: 追記2 の「registry diff が1種増える」は撤回 —— agent の既定ティアの引き下げは盤面設定の diff で、承認は回答と同じ transaction で盤面に書く。根拠の規則(床を agent の既定ティアが決めた episode)はそのまま([ADR 0410](0410-an-agents-default-tier-is-held-by-the-board-and-lowering-or-renaming-a-tier-writes-nothing-to-the-registry.md) 決定2・4、2026-11-24、issue #3758)。**

**Status 追記: 決定1 の「human task は対象外」、追記7 の「assignee が human の work task も今は完了時レビューを立てない」、追記8 の「flag を外す・human に渡す操作が『レビューしない』意思そのもの」は、タスクブランチを持たない(`task_branch_created` の無い)人間担当の task に限られる —— タスクブランチを持つ人間担当の work は、agent と同じ統合点で完了時レビューが立つ。追記8 の「サーバーの拒否・完了時の起票・WebUI の欄の出し分けは、同じ述語を使う」は、人間担当の task では起票だけが分かれる —— 起票は完了の扉がタスクブランチの有無で決め、reviewer の指名も扉だけで受けて列に保存しない。追記8 の拒否の2項と、WebUI が値を消して送る動作はそのまま。決定2 の「誰を付けるかの学習は登録者…の Behavior」の登録者は、人間担当の task には当たらない —— 付けるのは完了する人間である([ADR 0374](0374-a-human-assigned-work-has-a-task-branch-its-completion-door-takes-the-workbench-tip-in-and-fires-the-merge-back-and-a-human-root-always-lands-through-a-merge-question.md) 決定14・15、2026-11-15、issue #3178)。**

**Status 追記: 追記4 の「Provider は `anthropic` 固定のまま残す」は ADR 0296 決定2 で置き換え** —— 振り返り Board call の Provider は判断の段の隣の欄が名指す(2026-10-21 の grilling、issue #456)。

**Status 追記: 決定6 の「review type のルート task」は ADR 0273 決定2 で第5の task type `interview` に置き換え** —— 権限面が review と違う(実環境を読み、面接室にだけ書く)(2026-10-18 の grilling、issue #2184 / ADR 0273)。

2026-09-10 の grilling(issue #238 / #357)で決定。実行設定の選択(ADR 0110)を学習するには、全 task に一貫した受理ラベルが要る。
review flag による opt-in は「必須ではない」とだけ記録されており(ADR 0021 は付ける方向の権限を扱う)、opt-in を守る根拠は無かった。
一方で「子のレビューは統合点に委譲」「修理はそれを生んだレビューが見届ける」の線は既にあり、必須化の形を先に決めていた。
測定・実装の割り付けは #238 の spec issue に置く。

## 決定

1. **統合点でレビューは必須。** ルートの work task と、risk flag の子(親の完了前に外部影響を持つ)は登録者の宣言によらず完了時に
   レビューされる。review / question / human task は対象外。**review は終端** — findings への異議が review のレビューであり、
   review type への `review_flag` は登録時に拒否する(不発の値を受け取らない)。second opinion は人間のルート review(既存の道)。
   status は増やさない — 「受理」は統合点レビューの完了から導出される(Settled と同じ派生)。review flag は「非ルートの子を統合点を
   待たず個別に見る」の意味に狭まり、`review_by` は flag への同乗をやめて task の独立フィールド(list)になる。

2. **reviewer は agent、Auditor は「review_by 無し」の受け皿。** 観点を持つ reviewer(security、standards、UX …)は agent 名 =
   専門性(ADR 0019)で表し、read-only は type が保証する(ADR 0013)。`review_by` が list になり、1つの統合点に複数の review task が
   立ち、全部の完了(修理の見届け込み)で受理。誰を付けるかの学習は登録者(decompose する親)の Behavior であり、selector は
   「誰」を選ばない。既定 agent / Auditor のポインタは「書かなかった人間」の受け皿として残る。組み込み化は別 issue。

3. **review の実行設定は表からのみ、学習器は触れない。** 解決順は登録者の `review_tier`(task に1つ)> reviewer agent の `tier` >
   盤面既定。判定者が学習器に選ばれる輪をここで切り、判定者が一定であることが受理ラベルの一貫性になる。証拠に応じた深さの
   可変は先送り(レビュー費用が痛みとして観測されたら)。

4. **配分評価(Phase 2)は品質判定を固定した後、Board call で行う。** review session は成果物が受理可能かだけを判定し、モデル名・
   価格・routing を入力に持たない。盤面はその verdict + findings に実行設定・telemetry・Precedent の行動列(相談マーカー含む)を
   組み合わせ、盤面設定で Provider / ティアを固定した Board call に `allocation`(appropriate / underpowered / overpowered /
   uncertain)と `cause`(capability / task_ambiguity / environment / missing_information)を問う。出力は episode への**判断種別**の
   注釈で、観測と混ぜない。cause が無いと学習器は環境や情報不足の失敗を「モデルが弱い」と読み、overpowered は成功 episode からの
   唯一の下方向信号。

5. **meta-review は主題ごとに別 task。** 1つの周期(ADR 0083 決定9)が Behavior meta-review と routing meta-review を別々に登録する
   (主題ごとに未決着1本まで、積み上げない)。routing 側は shadow と実際の乖離・配分評価の分布・新セルの有無を読み、表の diff と
   Interview の提案を承認 question に出す。「同じモデルが評価した」かは Precedent から読め、禁じるのではなく偏りの手がかりにする。

6. **Interview は review type のルート task。** 発火は事象駆動(新セルの出現、meta-review / 人間の要求)で閾値は置かない。提案は
   escalation → 承認 question → 人間名義で登録(review type の登録は agent に開かれていない、ADR 0021)。その review task が probe +
   rubric を先に decision log に書き(機械 timestamp が「回答前に確定」の証拠)、候補セルごとに work type の子を使い捨てブランチで
   走らせ(PR 無し、ブランチは残す)、統合復帰後に agent / model を伏せた handoff を採点する。結果は子 episode に interview 種別の
   outcome として乗る。probe の著者は常に agent — 人間は発火の承認だけ。

## 退けた案

- **全 task(葉ごと)にレビュー** — 統合点で判断するのが最良という既存の線に反し、セッション数が倍になる。
- **Phase 2 を review session の第2段(tool call)で行う** — 観点の混在。固定入力に tools は要らず、Board call なら判定モデルを
  selector の外に置ける。
- **1つの meta-review に読み物を足す** — 主題が混ざると判断が鈍る。周期は1つのまま task を分ける。
- **Auditor を pin して全レビューを固定設定に** — `/implement-tidepool` の「review 強度を issue ごとに決める」が再現できない。
- **Interview の作問者と判定者を別 task に** — HTML の検討では「検討する」止まり。rubric の先行確定で偏りを抑え、task を増やさない。
- **不確実性の閾値で Interview を自動発火** — ADR 0083 決定9 の線。

## 追記(2026-09-13 の triage、issue #582)

決定4 の「overpowered は成功 episode からの唯一の下方向信号」の読み手は **routing meta-review(決定5)であり、学習器の推薦ではない**。
決定4 の「学習器」は routing の学習ループ全体(学習器 + meta-review)を指す。学習器(ADR 0110 決定4)は `overpowered` を受理率に
混ぜず、その episode は受理として数える —— 成果物は受理されたので、走ったセルは受理を得ている。

理由は2つ。`overpowered` は「走っていない安いセルでも同じ結果だった」という反実仮想で、セルは観測された具体 id(ADR 0110
決定4)なので未観測セルへ疑似観測を書くのは退けた案「一様事前分布」と同じ形になる。そして効かせる場所が無い —— 候補は要求
ティアの行だけ(ADR 0114 決定3)で、`quality` では安い行を上げると登録者の優先順位に背き、`cost` では価格が既に第1鍵である。
`overpowered` が指すのは「行の分類が誤り」ではなく「**要求ティアの申告が高すぎた**」なので、meta-review の提案先は agent.md の
既定 `tier`(registry diff)か登録者のティア申告(Behavior)になる。#549 の提案種別にその枠が無い点は派生 issue #583 に置く。

退けた案: **同ティアの安い行を `overpowered` で上げる**(上記)。**ティアをまたいで下げる** —— ADR 0114 退けた案「優先順位で
ティアを下回る」で既に却下(申告を濁す)。

## 追記2(2026-09-13 の triage、issue #583)

決定5 の routing meta-review の提案に **registry diff が1種増える: agent.md の既定 `tier` の引き下げ**。根拠は配分評価の `overpowered`
のうち `worker_spawned.source.tier = agent` の分 —— 床を決めたのが agent の既定ティアだった episode。ADR 0031 の「meta-review が
registry diff として蒸留する」と同じ形で、適用は表 diff の盤面適用(#549)ではなく authority の変更と同じ registry への diff
(承認 question 経由、#358 / ADR 0020 の正規経路)に乗る。読み物は `overpowered` を出所と agent で割る。

他の出所は**読み物のみ**: `task` は登録者の申告で、人間なら報告が答え、decompose の親 agent なら Behavior の領分だが入力が異議で
ない(ADR 0083 決定7)ので #584 の判断を待つ。`board` は既定 = `economy` で下げる先が無く、economy 内の安い行は表 diff か
`cost` 優先順位の領分。

## 追記3(2026-09-23 の grilling、issue #549 / ADR 0150)

決定6 の「提案は escalation → 承認 question → 人間名義で登録」は、meta-review 発の Interview には成り立たない —— pending child は
decompose 専用で type が work 固定・親の子固定なので、root review を人間名義で立てられない。meta-review の Interview 提案は
ADR 0120 の付帯子 question(`question_proposal` の種別)に揃え、approve が人間名義の root review を登録する(ADR 0150 決定6)。
決定5 の「同じモデルが評価したかは Precedent から読める」は `allocation_reviewed` が judge を持たず成り立っていなかったので、
event に judge を足す(ADR 0150 決定8)。

## 追記4(2026-09-25 の triage、issue #914)

決定4 の「盤面設定で Provider / ティアを固定」は実装されず、`anthropic × frontier` がコードに固定されていた。**ティアを盤面設定に
移し、配分評価・帰責の判定・Behavior candidate の起草の3用途(振り返り Board call)で1つの欄を共有する**。未設定は `frontier`。
3用途は同じ値をコードで共有していたので、配分評価だけを設定に移すと同じ枠の中に設定とコードの食い違いを作る。起草を裁く側と
別のモデルにしたい場面が観測されたら欄を分ける。

**Provider は `anthropic` 固定のまま残す。** 答えを取りに行く Board call の client は Claude しか無く、Provider を選べる欄は
`anthropic` 以外を受け取れない。Codex 版の client と用途ごとの Provider の宣言は #456 の範囲で、その時に欄を足す。

## 追記5(2026-10-05 の triage / grilling、issue #1347 / ADR 0199)

決定6 の「候補セル」は **Interview の対象** —— (provider, model, effort, tier) で、表の行でなくてよい(ADR 0199 決定1・2)。
advisor は名指さず本番と同じ規則で導出する。root review が対象の一覧を欄で持ち、子が走れるのはその一覧の対象だけである
(決定3)。発火事象の「新セルの出現」は外れた: 行が具体 id になってから未知の id は観測されず(ADR 0182)、meta-review の
提案は根拠の episode から出て、対象は表にある model の別の effort か別のティアに限る(ADR 0199 決定5)。

## 追記6(2026-10-05 の triage / grilling、issue #1346 / ADR 0200)

追記2 の「`task` 出所は読み物のみ」と、追記4 の「未設定は `frontier`」を置き換える。床を決めたのが task の申告だった配分評価は、
**段の説明の書き換え**の提案の根拠になる —— 段の定義は説明が持ち、書き手が人間でも数える(ADR 0200 決定7)。特定の workspace や
書き手に偏った分は Behavior の領分のままで、入力の問いは #584 に残る。振り返り Board call の段は盤面設定が指し、未設定という
状態は無い(種は `frontier`)。周期 meta-review も同じ設定を読む(ADR 0200 決定4)。

## 追記7(2026-10-07 の triage、issue #1502 / #1467 / #1490)

決定1 の「不発の値を受け取らない」は、review type への `review_flag` に限らず、**完了時レビューを決して立てない値**すべてに及ぶ。
判定の鍵には、登録後に変わらない性質(type と、ルートかどうか)だけを使う。

- `review_flag`: work でない type(review / question)への flag と、ルートへの flag を、登録時と Edit で拒否する。ルートは flag によらずレビューされる(#1467)。work でない type への拒否は `review_by` と同じ線(#1501)。
- `review_by`: work でない type への空でない list を、登録時と Edit で拒否する(#1490 / #1498)。

assignee が human の work task も今は完了時レビューを立てない。ただ、assignee は Edit で変えられるので、拒否の条件には入れない。

## 追記8(2026-10-07 の grilling、issue #1514)

追記7 の最後の段落(assignee は Edit で変えられるので拒否の条件に入れない)を置き換える。決定1 の「不発の値を受け取らない」の鍵は、
**変更後の状態で完了時レビューが立つか**である。登録後に変わる性質(assignee、flag)も鍵に入れ、変わるたびに検査し直す。
サーバーの拒否・完了時の起票・WebUI の欄の出し分けは、同じ述語を使う(ADR 0209)。

- `review_flag`: 変更後の状態で意味を持たないなら、登録時と Edit で拒否する。work でない type・ルートに加えて、assignee が human の task への flag も拒否する。
- `review_by`: 変更後の状態で完了時レビューが立たないのに空でない list が残るなら、登録時と Edit で拒否する。保存済みの list を残したまま flag を外す・risk flag を下ろす・assignee を human に変える Edit も拒否の対象になる。分解の子の指定は、承認待ちの question にする前に同じ検査にかける。
- `review_tier`: 登録時に、完了時レビューが立たないなら拒否する。review task 自身の `review_tier` は、その review が走るティアであって完了時レビューの要求ではないので、この検査にかけない(完了時の起票と meta-review が review task に付けて登録する、issue #1553)。Edit で後から立たなくなったときに残る値の扱いは、review_tier を Edit で変えられるようにするかと合わせて派生 issue で決める。

WebUI の Edit で人間の操作により欄が隠れたとき(flag を外す、human に渡す)は、保存済みの `review_by` / `review_flag` を WebUI が消して送る。
flag を外す・human に渡す操作が「レビューしない」意思そのものだからである。消えたことは Edit のイベントに残る。WebUI が消したのか人間が外したのかは区別しない。
同じ Edit の行に、原因の変更が並ぶからである。

退けたのは、追記7 のまま変わらない鍵だけで拒否する案である。この案の利点は「human が担当している間に reviewer を先に決めておく」使い方が残ることだけで、
その指名は agent に渡すときにすれば足りる。

## 追記9(2026-10-08 の grilling、issue #1552)

追記8 が派生 issue に回した、review_tier の Edit を閉じる。あわせて、要求の2列(tier / priority)も Edit で変えられるようにする。
3つとも #130 で Edit の範囲が決まった後に足された列で、編集できない理由はどこにも記録されていなかった。

- **tier / priority**: Edit で変えられる。登録時と同じ検査(段が生きている・priority の値)をかける。要求は pickup で消費され、
  spawn は走った段を自分で持つ(ADR 0210 決定1・2)。そのため、書き換えは次の spawn にだけ効き、spawn 済みの episode には漏れない。
  旧値は Edit のイベントに残る。Edit の範囲は文面の書き手が人間の task なので(ADR 0211 決定1)、申告者は書き換えの前後とも人間で、
  学習の宛先も変わらない。編集できないままだと、要求を間違えた人間は cancel して登録し直すしかない。そうすると記録が2行に割れ、
  申告を直したという事実もどこにも残らない。
- **段の説明の提案の根拠**(ADR 0200 決定7)は、「その task がこの段を要求したか」を task のいまの要求ではなく、spawn が走った段で読む。
  Edit の範囲には spawn 済みで todo に戻った task(retry、cap による中断、escalate、分解の後)も入る。いまの要求で読むと、書き換えた task の
  根拠が、走った段では拒否され、書き換えた先の段で通ってしまう。出所が task の要求である spawn では、走った段が当時の要求そのものである。
- **review_tier**: Edit で変えられ、扱いは `review_by` と同じにする。変更後の状態で完了時レビューが立たないのに値が残る Edit は拒否する。
  保存済みの値を残したまま flag を外す・risk flag を下ろす・human に渡す Edit も拒否の対象になる。WebUI は欄が隠れたら値を消して送る。
  効かない値は無害ではない。未決着の task が要求している段は削除できないので、残った値が段の削除を誤って塞ぐ。
  review task 自身の値は自分が走る段なので、この検査にかけずに編集できる(追記8 の登録時の線と同じ)。
- **未指定へ戻す**: 3つとも Edit で未指定に戻せる。戻し方は assignee / workspace と同じ印に従う。未指定と既定の選択は記録の上で
  区別するので、戻せないと「盤面に任せる」が「既定の段を選んだ」に化ける。

review task の tier / priority が、効かない値でも登録時に黙って通ること、および空を許す欄に空白だけの値が来たときの扱いは、この追記では決めない。
それぞれ派生 issue で決め、Edit は登録時と同じ検査、assignee / workspace と同じ扱いに従う。

## 追記10(2026-10-08 の grilling、issue #1594)

追記9 が派生 issue に回した、review task の tier / priority を閉じる。review task の要求は `review_tier` だけである(ADR 0114 退けた案の前提、
CONTEXT.md「要求」)。selector は review task の `tier` を読まず、`priority` は `review_tier` が無いときだけ読んでいた。この非対称はどこにも
記録されていなかった。

- **review task の `tier` / `priority` は、登録時と Edit で拒否する。** 決定1 の「不発の値を受け取らない」と同じ線である。効かない `tier` は
  無害ではない。未決着の task が要求している段は削除できないので、残った値が段の削除を誤って塞ぐ(追記9 の `review_tier` と同じ害)。
  WebUI は review task に tier / priority の欄を出さず、Tier の選択を `review_tier` として扱う。登録フォームは既にこの形で、Edit も揃える。
- **review task は、盤面設定の review 用の優先順位の既定(`review_priority`、種 `quality`)で並べる。** `review_tier` の有無で並べ方は
  変わらない。work 用の既定(`priority`)とは別の値である。優先順位が変えるのは Provider の選び方だけで、品質の床は段が持つ。
  ただし既定の reviewer である組み込みの Auditor は provider 省略で全 Provider に展開されるので(ADR 0116 / ADR 0117)、優先順位は
  いまも判定者の Provider を動かす。1つの既定を共有すると、運用者が work の費用のために `cost` にしたとき、review について何も選んで
  いないのに判定者が最安の Provider へ移る。分ければ、判定者が変わるのは運用者が review の既定を変えたときだけになり、決定3 の
  「判定者が一定」と合う。名前は task の列の規約(接頭辞なし = 自身、`review_` = review 用)に揃える。振り返り Board call は
  anthropic 固定(追記4)なので、この値を読まない。

退けた案:
- **review task は常に `quality`。** 「review も安い Provider で」を望む運用者が、組み込みの Auditor を shadow するしかなくなる。
- **review task も work と同じ盤面既定に従う。** 上記のとおり、work の費用のつまみが判定者を動かす。
- **review task の `tier` を `review_tier` の別名として受ける。** 同じ値に綴りが2つできる。読み替えは WebUI の中に留める。
- **Meta-review だけ別の既定にする。** 観測された要求が無い(#1596 で観測を待つ)。

## 追記11(2026-10-14 の triage / grilling、issue #1901 / ADR 0253)

決定6 の「probe + rubric を先に decision log に書き、候補セルごとに work type の子を走らせ」は ADR 0253 に置き換わった ——
root は分解せず、出題の1回で probe・完了基準・rubric を盤面が型つきの event として確定し、対象ごとの子は盤面が立てる。
rubric は受験者に伏せる。「probe の著者は常に agent」は不変条件になり、人間の扉は Interview の root を分けない。

## 追記12(2026-10-15 の grilling、issue #2008 / ADR 0263)

決定6 の「ブランチは残す」は ADR 0263 決定5 に置き換わった —— 決着した pin の子のブランチは後から走る兄弟の checkout に残さず、
head を記録に残す。全 pin の子は出題が記録した保護ブランチの head から分岐する(同 決定6)。
