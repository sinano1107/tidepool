# Interview は、実環境を読む root が面接室に組んだ環境で測る —— root は第5の task type `interview` で、採点は学習器の観測ではなく事前分布の種である

**Status 追記: 決定10 の「Interview ごとのグループ」は、root ごとの会話になる —— 題は今と同じ probe の題と実環境の名前で、受験者の行は出さない。workspace のグループは無くなる([ADR 0552](0552-the-decision-log-is-read-as-one-conversation-per-root-whose-messages-are-written-when-a-session-ends-and-reading-advances-only-over-what-was-shown.md) 決定1・3、2026-12-30、issue #5247)。**

**Status 追記: 決定2 の「実環境を読みに開ける」と追記(#2223)の休止位置は、root が名前の場所を開くのではなく、盤面が休止位置の head を fetch した読み専用の checkout を読む —— 他の task のブランチは読まない。envelope の `real_environment` は root にはその checkout、監査にはその cwd を指す([ADR 0426](0426-the-interview-root-reads-a-checkout-of-the-resting-head-not-the-real-workspaces-named-place-and-the-real-environment-it-is-told-is-a-place-it-can-read.md) 決定1〜3、2026-11-26、issue #3865)。**

**Status 追記: 決定3 の出題の写しは、面接室へ入れた直後に、盤面が root の作業ツリーから staging repo に書いた object が面接室で欠けも破損も無く読めて済む —— 欠ければ pack を直に入れ直し、揃わなければ面接室へ運ぶ段の失敗である([ADR 0388](0388-carrying-into-the-named-place-is-done-only-when-the-objects-the-carried-place-holds-read-whole-there-and-later-outside-damage-is-not-guarded.md) 決定1・2、2026-11-21、issue #3222)。**

**Status 追記: 決定8 と追記(#2265)の「受験者は面接室だけ」は改める —— 停止の門はどの task でも `workspace` 列の名前を数え、受験者は面接室と実環境の名前で止まる。封じ込めの組も同じ集合と比べる([ADR 0368](0368-a-resource-stop-returns-a-pickup-to-todo-only-when-the-stop-gate-holds-that-task-and-an-examinee-is-also-stopped-by-its-workspace-column.md) 決定3・4、2026-11-10、issue #3144)。`workspace` 列が層と許可ドメインの出所であること、走る場所が面接室であることはそのまま。**

**Status 追記: 決定4・9 の「面接室を読む」(監査・RCA・人間登録の review 子、retry の root の旧い面接室)は、面接室の `.git` を開くのではなく、盤面が出題の head だけを fetch した読み専用の checkout を読む —— 名前と停止の単位(決定8 / 追記 #2265)はそのまま([ADR 0361](0361-interview-readers-read-a-checkout-of-the-posed-head-not-the-rooms-git-and-the-answers-stay-in-the-room.md)、2026-11-09、issue #3071)。**

**Status 追記: 決定1 の「root はそこ(面接室)を cwd にして組む」は [ADR 0356](0356-the-workers-bench-and-the-boards-record-are-different-git-directories.md) 決定1 で「面接室から開いた task の checkout で組み、面接室は盤面だけが書く」に変わった(2026-11-07、issue #2956 / #3031)。決定3 の出題の写しは root の checkout の作業ツリーを盤面の view で面接室の objects に作る(同 決定3・6)。面接室を決着後も消さないこと、決定8 の止める単位(root id)はそのまま。**

**Status 追記: 決定1 の「受験者はここ(面接室)で解く」は [ADR 0276](0276-an-interview-examinee-solves-in-its-own-checkout-fetched-from-the-posed-head-and-a-settled-examinees-checkout-stays-as-the-record.md) で「出題の head から fetch した自分の checkout で解く」に変わった(2026-10-19)。root が面接室で組むこと、面接室を決着後も消さないこと、決定8 の止める単位(root id)はそのまま。**

**Status 追記: 決定7 の種は、routing meta-review の材料の節と `list_routing_cells` に表の行の有無を問わず出る(issue #2594 / ADR 0319)。** 対象は表に無いセルが前提(ADR 0199 決定5)なので、行のある種だけを出すと種が review に届かなかった。学習器が行のある (セル, 段) の種だけで移る規則(spec #2190)は変えない。

2026-10-18 の grilling(issue #2184 —— #2011 / #2091 / #921 の根、#1898 もここで決着)で決定。Interview は盤面全体の主張
「この model はこの段の品質を満たすか」を測るのに、乗り物は本番の workspace 1つで、受験者は root の workspace を写して走って
いた(ADR 0253 決定1 / ADR 0267 決定5)。門の盤面では本番の workspace が tidepool 自身1つしか無く、受験者は checkout から測られて
いると読め(#2011)、別の workspace を選ぶ材料も盤面に無かった。「root は受験者と同じ場所にいる」はどの ADR の決定でもなく、
コードの写しだった。実装の照合と読み口の表は #2184 のコメントに置く。

## 決定

1. **受験者は面接室で解く。** 面接室は Interview ごとに盤面が作るまっさらな git リポジトリで、registry の Workspace ではない。
   root の workspace は実環境のまま(ADR 0258 は保つ)で、root は実環境を読み、probe に過不足のない環境を面接室に組む ——
   実環境の写しではなく、盤面の語・盤面を説明するファイル・実環境を名指す名前を含まない匿名化した再現。過不足と匿名化は
   Interviewer の本文(ADR 0269)が持つ規律で、盤面は検査しない。面接室は root の決着後も消さない(監査・異議・retry が環境を読む)。
2. **root は第5の task type `interview`。** 権限面は「実環境について盤面が持つものを読める(読めないのは答案と対象の結びつきを
   明かすものだけ)、書けるのは面接室だけ」で、review(読むだけ)とも work とも違う(ADR 0272 の基準)。登録は人間の扉と提案の
   approve だけ。組み込み agent は review と interview を走らせる。床は OS レベル —— cwd を面接室にし実環境を読みに開ける ——
   で、Claude / Codex とも組み合わせは未実測なので最初の ticket で Lima VM で測り、崩れたら退けた案3に落とす。
   (追記 2026-10-19、issue #2223)root が読む実環境は、pickup の直前に remote へ追従させた休止位置である(ADR 0052 決定1・2・7 の適用)。
3. **出題は、面接室の写しを盤面名義で commit して分岐元の head にし、監査の review を立てる。** root の session の HEAD と作業
   ツリーは動かさない(ADR 0064)。受験者を登録するのは監査の受理で、却下なら root は findings を受けて出題し直す。受験者が
   1人も立っていないあいだは出題をやり直せ、立った後は1回(ADR 0245 決定3 / ADR 0253 決定1 を改める)。#2182 はこれで消える。
4. **監査は `review` type の1種別(RCA と同じ位置)。** 既定は Auditor が root と同じ段で走り、実環境と面接室を読んで、環境・probe・
   rubric がその段の説明の言う仕事を1つ下の段では足りない形で問うているかを判定し、値で残す。付帯子の review は親の読みの面を
   継ぐ、という1規則で読める。監査が review の床(読み + task temp)の外の書きか読みを要したとき、`interview` 側の type に分ける。
5. **採点の後の review は置かない。** 採点の重みは種1件分(決定7)で、行を足す判断は findings を読む人間が持つ(ADR 0199 決定6)。
   「分けたか」は採点の分布として結果に出し、採点の誤りは root の採点の行への異議で受ける。
6. **段は Interview 1件の属性。** 対象は (provider, model, effort) の3欄で、同じ probe で比べられるのは同じ段の対象だけ(段違いは
   Interview を2件)。root と監査が走る段は、盤面の判断の段(ADR 0200 決定4)と測る段の高い方で、人間は登録時に測る段以上へ上げ
   られる —— 対象より下の段の採点者は構成で付かない。表の形が変わる(対象の段の列を root へ)。
7. **採点は観測ではなく事前分布の種。** 表の事前分布(受理1件分)をそのセル・その段で置き換え、学習器が移れる「観測あり」にする
   が、本番の episode と同じ重みでは足さない(ADR 0181 決定4 / ADR 0210 決定4 を改める)。種は受理1件分と出所の event で、却下は
   種にならず、強さのノブは出さない。**人間も行を足す扉で種を置ける**(明示、根拠は編集の記録)。段をまたいで種は写さない。
8. **受験者の `workspace` 列は実環境の名前で、層と許可ドメインの出所。走る場所は面接室。** quarantine と封じ込めの検査は走る
   場所の単位で、受験者は面接室だけ、root は両方を見る。slot は盤面に1つのまま。
9. **登録の欄は仮説(必須)・測る仕事(任意)・根拠の task(人間は任意、提案は必須)で、free text の purpose は持たない。** 人間の
   面では workspace の欄を「実環境(root が読む workspace)」と呼び、受験者の行は「面接室」と出す。root の詳細に面接室の在り処と
   出題の head を出す(ADR 0082 の線)。retry の新しい root は旧い面接室も読める。root の読み口の verb 一覧は spec で応答の形を
   実測して決め、段の説明と実環境の宣言のうち受験者に効く部分は注入する。
10. **流し読みは Interview ごとのグループに root と監査の行を束ね、workspace のグループには出さない。** 見出しは probe の題と実環境の
    名前。グループの単位は判断の産物がある場所で、本番の work は workspace、Interview は面接室である。異議の意味と効果は変えず、
    ADR 0268 決定6 の印は見出しに昇格する。受験者の行は出さないまま(ADR 0268 決定1)。

## 退けた案

1. **人間が用意した固定 repo を土台にする** —— root が実環境を見ずに probe を書き、環境に合った問題が作れない。土台の中身の選択が人間に残る。
2. **本番の workspace のまま、選ぶ材料と移る根拠を足す** —— 門の盤面では結局 tidepool でない workspace を1つ足すことになり、それは面接室である。
3. **空の土台に、scaffold を出題の verb の payload で運んで盤面が commit する** —— root が scaffold を動かして確かめられず、分量が verb に縛られる。床の実測が崩れたときの代案として残す。
4. **cwd を実環境のまま、面接室への書きを権限で足す** —— review の床は permission 層の `manual` で、Bash を自動許可に戻した瞬間に cwd も書ける(ADR 0033 追記 / ADR 0035)。
5. **採点を同じ重みの観測として数え続ける** —— 匿名化した再現環境の rubric 採点を本番の受理と並べる根拠が無い。数えないと死に行の穴(ADR 0181 決定1)が戻るので種にした。
6. **監査を別の type にする / 採点の後にも review を置く / 面接室に実環境と byte 同一のファイルがあれば出題を拒む / 複数の段を1回の登録で展開する** —— いずれも今日の差や観測が無く、条件は派生 issue に置く。
7. **Interview 専用の別盤面** —— 学習器が別 DB になり知見が戻らない(#2011 のコメント)。

## 帰結

- ADR 0258 決定1〜4 はそのまま。「probe はその checkout の上で解かれる」の一文だけが面接室に移る。
- ADR 0263 決定2 の前提「checkout が盤面自身を説明しない」は面接室と規律に置き換わり、決定6 / 追記4 の head の読み方は面接室の出題の commit になる。ADR 0266 の答案の後始末は面接室の中で同じく要る。
- #2091 は決着(採点は実環境の層と盤面全体の層の種)。#1898 の3つの問いはここで決まった(段の移動、root の段、段の説明の注入)。
- 実装は `/to-spec` → `/to-tickets`。表の形が変わるので priority:high のまま。

## 追記(2026-10-18 の grilling、issue #2209 / ADR 0275)

決定1 の「過不足と匿名化は Interviewer の本文が持つ規律」は、運び手が `interview` type の spawn 注入に変わる(ADR 0275 決定3)。
「盤面は検査しない」はそのまま。決定2 の「組み込み agent は review と interview を走らせる」に memory_repair が加わる(ADR 0275 決定1)。

## 追記(2026-10-19 の grilling、issue #2265)

決定8 の「quarantine と封じ込めの検査は走る場所の単位」は、**task が開く場所すべての名前の単位**に広がる —— 走る場所と
`workspace` 列に加えて、読みだけ開く場所(root の他に読める面接室、root 配下の review —— 監査・RCA・人間登録の review 子 ——
が読む root の面接室と他に読める面接室)。受験者(面接室の名前だけ)と root の実環境・自分の面接室はそのまま。根拠は2つ:
Quarantine は「実行に必要な資源が実行不能と判明したときの封じ込め」で、監査・RCA の実行に必要な資源は読む面接室そのもの
(境界テストの実測で、面接室の quarantine が開いたまま監査が拾われ走った)。もう1つは ADR 0274 決定1「workspace の停止なら
修復まで候補から外れる」が、読む場所で立つ停止には効いておらず、#2223 が準備の範囲を remote 正本のある場所に絞ったことで
届かないだけだったこと。門が比べるのは名前で、面接室の在り処の有無は見ない —— 面接室が作れずに quarantine が立った状態でも
root 配下の review は止まる。代償として、受験者の checkout の失敗で root id が止まっている間は、同じ Interview の RCA・人間登録の
review 子・その面接室を読む retry の root も止まる(範囲は Interview 1件、解除は同じ回答)。

退けた案: **今のまま(走る場所 + `workspace` 列)を決定にする** —— 壊れた面接室を読んで出した判定を盤面が受理する形が残り、
ADR 0274 決定1 を「読む場所の準備で quarantine を立てない」という約束で守ることになる。

## 追記(2026-10-20 の triage、issue #2337)

決定4 の帰結を1行で明示する。**root 配下の review(監査・RCA・人間登録の review 子)のタスクブランチは、走る場所である実環境に立つ。**
fork 元は ADR 0053 決定1 の review の規則(親のタスクブランチ、無ければ保護ブランチ)で、root のブランチは面接室にあって実環境には
無いので保護ブランチから切られ、commit を持たないまま ADR 0064 決定2 で決着後も残る。本番の完了時レビュー・RCA が実環境に残す空の
`task/<id>` と同じもので、Interview 固有の残り物ではない。決定2 の「書けるのは面接室だけ」は root の権限面の文で、盤面が review の
ために立てるタスクブランチを禁じていない。#2226 の受け入れ行「実環境の checkout に、branch / reflog / 書き込みが残らない」は #2192 の
受け入れ(ADR 0266 の後始末が実環境に触れない —— ADR 0276 決定4 で機構ごと消えた)の書き換えで、決定ではなかった。

## 追記(2026-10-22 の grilling、issue #2505 / ADR 0301)

決定4 の監査に注入する1行(と Interview の root の1行、#2211)は、reviewer の定数「修理を振れ」を打ち消す形をやめ、監査と root は
Authority 節も Roster 節も持たない(ADR 0301 決定5 —— 読み取り専用は床が担保し、完了の仕方は完了 verb の説明が言う)。監査は帰り先の無い系譜にも立つ
付帯子である(同 決定2 —— 宛先は受験者の登録の門で、ブランチに依存しない)。
