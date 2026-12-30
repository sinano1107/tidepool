# work が立つのは帰り先のある系譜だけで、帰り先は1本の述語と1つの表で読み、床・cascade・verb・文・画面はすべてそれを読む

**Status 追記: 帰結が候補に挙げた閉じた根と revert は、決定1 (b) に足さない。閉じた根は GitHub で reopen して merge すれば着地するので死んでおらず、登録で拒むと、その出口の後に走る修理まで失う —— 立てて pickup が飛ばす([ADR 0265](0265-a-prs-outcome-is-recorded-on-the-root-that-opened-it-and-every-reader-goes-through-one-predicate.md) 決定6)。revert された根は着地したと読み、子孫は自分で根になって運ぶ([ADR 0500](0500-a-finished-landing-records-the-tip-that-landed-and-the-board-never-rereads-it-by-content-descendants-outside-that-tip-land-as-their-own-roots.md) 決定6)ので、帰り先は失われない。人間が着地を終えた根(出口は cancel だけ)の下の登録を拒むかは #4007 が決める(2026-12-31、issue #2163)。**

**Status 追記: 親が待つ子は親の生死に依る(決定4)の例外が1つ —— ブランチ外の作業の取り置きの question は親を塞ぐが、親の cancel を生き延びる([ADR 0481](0481-work-beyond-the-task-branch-is-named-at-the-gates-and-never-folded-silently-at-release.md) 決定5、2026-12-10、issue #3259)。**

**Status 追記: 下の追記の3つ目の種類は、終わりの記録より前に、その task 自身が内容の保護ブランチへの到達の記録を持つものを数えない。子は根の記録を継がない([ADR 0421](0421-the-delete-door-ends-the-landing-of-every-completed-task-it-leaves-under-the-name-and-refuses-while-the-board-still-has-something-to-carry.md) の Status 追記、2026-11-27、issue #3895)。**

**Status 追記: 帰り先の無い系譜に、3つ目の種類が加わる —— 削除の扉が着地を終えた task と、自分の系譜がそれを祖先に数える task。記録だけで読む。宛先がブランチに依存する task が立たず、依存しない task が立つ線は変えない([ADR 0421](0421-the-delete-door-ends-the-landing-of-every-completed-task-it-leaves-under-the-name-and-refuses-while-the-board-still-has-something-to-carry.md) 決定3、2026-11-26、issue #3890)。**

**Status 追記: 決定7 の「別 workspace への分解子(registry の編集の提案)も今は立たない」は置き換わる —— 別の workspace への分解は子でなく、分解した task を分解元に持つ根として登録され、根は自分の workspace の保護ブランチを帰り先に持つので、決定7 が理由に挙げた「帰り先を work 自身の workspace で読むか」は問う必要が無くなる。帰り先の無い系譜の RCA の下では、その根を立てる承認 question が決定2 の床で今どおり拒まれ、そこを開くかは #2510 が決める。決定4 の cascade は、計画の work の分解元の cancel で未決着の分解元つきの根も倒すが、理由は表の「宛先が親の生死に依るか」ではなく計画が死んだことで、done の根の付帯子は表のとおり倒れない。付帯子とその子孫が分解元の根は倒れない。先の Status 追記の「登録の床は、子が親と違う workspace の列を明示したとき子の系譜でも問う」は、子が workspace を入力に持たなくなったので当たる場面が無い([ADR 0384](0384-a-child-shares-its-parents-workspace-and-work-in-another-workspace-becomes-a-root-whose-origin-delegates-only-when-it-is-plan-work.md) 決定3〜5 と帰結、2026-11-19、issue #1796)。**

**Status 追記: 決定1 (b) の「成果が捨てられたとき」に項が1つ足される —— その task 自身か、系譜が数える祖先(ADR 0372 決定4)に、タスクブランチが失われて「死んだ」`done` の work があるとき(作成時から動いていないもの・内容が着地済みのものは「透明」で数えない)。この項は `parent_id` でなく系譜で読み、登録の床は、子が親と違う workspace の列を明示したとき子の系譜でも問う。cancelled の項は今どおり `parent_id` で読む。決定3 のとおり、床・cascade・verb の差し替え・画面の予告は同じ述語から読む。決定2 の表は変わらない([ADR 0375](0375-giving-up-lost-refs-also-settles-the-tasks-whose-branch-was-lost-a-task-whose-git-artifact-is-really-gone-counts-as-discarded-and-its-root-stops-landing.md) 決定4、[ADR 0380](0380-a-lost-task-branch-is-read-through-the-lineage-as-transparent-or-dead-the-board-fetches-the-lost-sha-from-origin-before-counting-and-the-cancel-term-stays-on-the-tree.md) 決定1・2・5・6、2026-11-15、issue #3178)。**

**Status 追記: 決定7 が理由に挙げた欠陥(系譜の読みが workspace を見ない、#2033)と、帰結が範囲の外に置いた #1827 は決まった —— 系譜はタスクブランチを持ち列が同じ workspace の祖先だけを数える(両 issue は #1796 の duplicate として close 済み)。決定7 そのもの(別 workspace への分解子は立たない)は変えていない —— #2510([ADR 0372](0372-the-workspace-column-holds-only-the-fact-that-a-place-was-fixed-a-pickup-also-fixes-its-unstarted-ancestors-and-lineage-counts-only-ancestors-that-have-a-task-branch-in-the-same-workspace.md) 決定4、2026-11-15、issue #1796 / #3178。実装は #1796)。**

2026-10-22 の grilling(issue #2505)で決定。Interview の root の下の RCA の所見の行への異議が work の修理子を立て、修理子は祖先に
work が無いので測っている repo の保護ブランチから fork して PR を開く —— 異議の門(ADR 0283 決定2)が理由を「行の主題」で書き、主題も
work の祖先も持たない Interview の木の RCA が漏れていた。洗い直しで、同じ形は異議の門の外にも出た: RCA 自身の分解(Interview の root・
meta-review の下)、祖先の cancel を生き延びた RCA が cancel の前に立てた分解子(cascade が RCA の下へ降りないので残り、pickup される)、
その下の承認 question(#2177)。原因は「ここに task が立ってよいか」を床・cascade・異議の門・画面がそれぞれ自前で判定していたこと。
測定の表と `file:line` は #2505 のコメントに置く。

## 決定

1. **帰り先の述語は1本 —— これから立つ子について、親と祖先で読む。** 帰り先が無いのは (a) 系譜のルートが保護ブランチを対象にする仕事
   —— work(受験者を除く)か独立監査(主題の無いルート review)—— でないとき(Interview の root、meta-review、受験者。新しいルートの
   種類も既定でこちら)と、(b) 親自身が cancelled(型を問わない —— ADR 0268 決定3)か、親と祖先に cancelled の work があって成果が捨てられたとき(ADR 0271 決定1)。work の祖先の有無は理由にならない ——
   独立監査の修理子は work の祖先を持たずに保護ブランチから切られ、それが正しい(CONTEXT.md「Review」/ ADR 0056)。
2. **帰り先の無い系譜に立たない task は性質で決める: 宛先がブランチに依存する task。** work、完了時レビュー・統合レビュー、人間の
   review 子、承認すると work を立てる question(答えで work を立てる種類は `approval` だけ)。それ以外 —— RCA、記憶・routing の修理子、
   出題の監査、meta-review の提案 question、失敗・escalate・probe 破綻の question —— は立つ。ADR 0271 決定3 の線「仕事の宛先が親の
   生死に依らない付帯子だけ残る」を、cancel のときだけでなく登録のときにも読む。
3. **全員がこの述語と表を読む。** 登録の床(扉を問わず拒む)、異議の門(修理子を飛ばし、帰責と RCA は立てる)、verb の差し替え(分解の
   verb を伏せる —— MCP の登録と Codex の宣言)、権限の文と当時版、`get_current_task`、cascade、cancel の面、直接 cancel の門、流し読みの
   予告と commit の文(人間の登録扉は床の拒否をそのまま返す)。今の門の3条件(Interview の root か・監査か・主題を持つか)と「異議された task 自身が
   cancelled」はこの1本に畳む。
4. **cascade は表から導き、付帯子で止まらない。** 表は性質を2つ1か所に持つ —— 宛先がブランチに依存するか(決定2)と、宛先が親の生死に
   依るか(ADR 0271 決定3: 親が待っている子と、RCA・修理子以外の付帯子 —— 提案 question を含む)。cancel された task の子は後者で倒れ(今どおり)、
   生き延びた付帯子の下では前者で倒れる —— RCA は残り、RCA の分解子とその下の承認 question は倒れ、RCA の escalate の question は残る。
   倒れた task の子にも同じ規則が掛かる。cancel の面の「捨てられる done の work」も同じ範囲を数える。床に乗る他の規則(受験者・親の
   実行の事実など)は cascade を動かさない。
5. **帰り先の無い系譜で reviewer の文を持って走る task には、権限について何も言わない。** RCA・出題の監査・Interview の root・meta-review
   は Authority 節も Roster 節も持たない —— 読み取り専用は床が担保し(道具を外し、書き込みを拒む)、修理という行為は知らせず、完了の仕方は
   完了 verb の説明が言う。分解を伏せた task では `complete_rca` の説明から「decompose で立てた repair task」の節を外し、`get_current_task`
   にも欄を足さない(今の捨てた成果の欄と監査の notice は外す)。当時版は spawn の時点の状態で選び、Authority 節が無かったことも写す
   ((b) は途中で変わる)。走行中に cancel が届いた review は止めず、分解を呼べば床の拒否で知る。
6. **画面の予告も同じ出所。** 判断の行への異議が work の修理子になる行で、帰り先が無い行すべてに「修理は立たない、帰責と RCA だけ」を
   出す(ADR 0268 決定6 の Interview の root の印を一般化)。commit 画面の文は例外を列挙せず性質で書く。
7. **別 workspace への分解子(registry の編集の提案)も今は立たない。** その work には帰り先(その workspace の保護ブランチ)があるが、
   帰り先を work 自身の workspace で読む形は系譜の読みが workspace を見ない欠陥(#2033)の後でしか決められない(#2510)。

## 退けた案

- **work の祖先を持つかで判定する**(issue の案)—— 独立監査の修理子と、その RCA の修理子を止める。
- **異議の門だけ直す** —— RCA の分解・人間の分解・cancel の前に立った分解子が残る。3つは1つの事態の出口なので事態の側で塞ぐ。
- **打ち消しの1行を足す / cancel で捨てた成果だけ打ち消しのまま残す** —— 同じ文面で「修理を振れ」と「修理は立たない」が食い違う
  (#2217 と同じ)。1行も spawn 時にしか組まれず、走行中の review が実際に知るのは床の拒否なので、残す理由が無い。
- **「読み取り専用・修理は立たない・所見は完了 verb で」の文に置き換える** —— 読み取り専用は床が担保し、修理は外した後の worker が
  知らない行為で、完了の仕方は verb の説明が言う。言うことが残らない(同じ形の文の総なめは #2512)。
- **cancel が届いた走行中の review を止める** —— 生き延びるのは RCA だけで、その仕事(帰責・起草・`complete_rca`)は cancel で変わらない。
- **人間の review 子を帰り先の無い系譜に立てる** —— 宛先の修理が着地せず、判断への不服は異議 → RCA の扉と重なる。失うのは Interview の
  root への second opinion で、採点への不服は root の行への異議で出す(ADR 0268 決定1 と同じ線)。

## 帰結

- 追記する ADR: 0283 決定2、0268 決定3・5・6、0271 決定2・3・4、0272 決定6、0273 決定4、0279 帰結。
- #2177 はこの決定に畳む(duplicate)。#2163 の閉じた根・revert は、決定1 の (b) の隣に足す候補になる。
- RCA の完了基準の文(「concrete diff (instruction/authority/template change)」)は、決定7 で塞いだ経路を指す —— #2308 で扱う。
- 他の agent 向け文面に残る、床・面が担保すること・伏せた verb・定数の打ち消しを言う文は #2512 で総なめする。
- 範囲の外: #1827(人間が担当する work のルート —— 決定1 では帰り先ありに数える)と #2033。実稼働の盤面は無いので、帰り先の無い系譜に
  既に立っている work の移行は要らない。

## 追記(2026-10-23、issue #2513 の実装)

決定1 (a) の「保護ブランチを対象にする仕事」に、親を持たない question(PR 昇格の retry・merge・local-merge・quarantine の確認・
cli-auth)を足す。決定1 はルートの question を列挙しておらず、「新しいルートの種類も既定でこちら」は既存のルートの question を
想定した文ではない。そのまま読むと、ルートの question の人間の判断の行への異議が、#2377 で決めた human 宛の work の修理子
(ADR 0237 決定3 —— 人間が自分の手でした判断への異議は元タスクを担った者に戻る。「question の行に修理子を立てない」は #2377 で
退けた)から帰責と RCA だけに変わる。question の回答は保護ブランチの扱いへの人間の判断で、修理子は人間自身が走らせる —— 人間が
担当する work のルートを帰り先ありに数えた(範囲の外の #1827)のと同じ線である。

## 追記(2026-10-23 の grilling、issue #2527 / ADR 0304)

決定4 の cascade は、倒す範囲に in_progress の task があれば倒さずに cancel 全体を拒む(ADR 0304 決定1)。表は変わらない —— 走っている task は、盤面が同じ行為でその session を終わらせる cancel(ADR 0305 の停止承認)でだけ範囲に入る。
