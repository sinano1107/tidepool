# 既定への参照は pickup で終わり、解決した名前をタスクに書く

**Status 追記: 範囲の子(既存の成果物を続ける・直す子)は空のまま登録されず、担い手の名前と系譜から写した由来が登録の記録に残る —— 決定4 の「名前の出どころ」は登録の側にも1つ増える。空の列の読み方(決定1・3)は変わらない。未着手の親の assignee の編集は、写した名前を持つ未着手の子にも及ぶ([ADR 0459](0459-a-child-that-continues-or-repairs-an-artifact-defaults-to-that-artifacts-executor-and-a-copy-that-cannot-take-asks-a-human-instead-of-falling-to-the-default.md) 決定1〜3、2026-12-05、issue #4249)。**

**Status 追記: 子は workspace を入力に持たない —— 決定2 の「子タスクへの写し」と決定5 の「空に戻す」は子には当たらず、子は親に従い、workspace を選べるのは根だけになる([ADR 0384](0384-a-child-shares-its-parents-workspace-and-work-in-another-workspace-becomes-a-root-whose-origin-delegates-only-when-it-is-plan-work.md) 決定1、2026-11-19、issue #1796)。**

**Status 追記: 決定2 の列の書き込み点に、人間の「書き始める」が加わる —— pickup と同じ固定の瞬間として自分の空の `tasks.workspace` を書き、未着手の祖先も固定する(祖先が人間担当でも同じ規則)。`tasks.assignee` を書くのは pickup のまま。決定5 の「空に戻すことは許す」は、assignee では `task_work_started` を持つ task にも当たらない([ADR 0374](0374-a-human-assigned-work-has-a-task-branch-its-completion-door-takes-the-workbench-tip-in-and-fires-the-merge-back-and-a-human-root-always-lands-through-a-merge-question.md) 決定2〜4、2026-11-15、issue #3178)。**

**Status 追記: 決定1 の workspace の側(「既定への参照は pickup で終わる」「タスクブランチも PR も pickup で解決した workspace にしか無く」)、決定2 の「付帯子や子タスクへの写し」と書き込み点が自分の pickup 1つという前提、決定5 の「既定への参照に戻り」、追記4 の「一度も pickup されていない task に限る」は置き換わる —— 列は登録時に親から写さず、空の列は列が埋まっている最も近い祖先 → 既定と読み、子孫の pickup が未着手の祖先の列とタスクブランチも書き、workspace は `task_branch_created` を持つ task でも空に戻せない。決定4 の記録は `task_branch_created` にも足される。既定 agent と assignee の側、「書くのは空の列だけ」、追記2 の受験者の列はそのまま([ADR 0372](0372-the-workspace-column-holds-only-the-fact-that-a-place-was-fixed-a-pickup-also-fixes-its-unstarted-ancestors-and-lineage-counts-only-ancestors-that-have-a-task-branch-in-the-same-workspace.md) 決定1〜5、2026-11-15、issue #1796 / #3178。実装は #1796)。**

2026-10-10 の grilling(issue #1728、#1738)で決定。workspace 未指定・assignee 未指定のタスクは、完了した後も着地のたびに
その時の既定へ解決されていた。既定を差し替えて再起動すると、無人 merge の tick は新しい既定の repo で同じ番号の PR の
CI を読んで merge しうる。ダイヤルも新しい既定 agent の profile から読む。旧既定の削除の扉と agent の着地待ちの数えも、
そのタスクを数えなくなる。再起動で中断したタスクの後始末は新しい既定の checkout で走り、無関係な workspace を quarantine
に落とす。retry は旧 workspace のタスクブランチから切り離される。再現と読み手の全件は #1728 に置く。

## 決定

1. **既定への参照は pickup で終わる。** 既定 workspace と既定 agent の両方に当てはまる。タスクブランチも PR も pickup で
   解決した workspace にしか無く、走ったのも解決した agent である。既定を差し替えて付いてくるのは、一度も pickup されて
   いないタスクだけである。retry などの再 pickup も、最初の pickup で解決した先に従う。
2. **pickup の瞬間に、解決した名前を `tasks.workspace` と `tasks.assignee` に書く。** 書くのは空の列だけで、指定済みの
   名前は書き換えない(ADR 0012)。着地・後始末・削除の扉・付帯子や子タスクへの写しは、列を読むだけで「走った先」を
   読む。issue-backed タスクの workspace を登録時に焼き込む先例(ADR 0016)と同じ形で、焼き込む時点が pickup になる。
3. **review の空の assignee は書かない。** これは既定 agent ではなく Auditor ポインタへの参照で、独立レビューであること
   を表す。review は着地を持たず、作業途中の内容も持たないので、同じ穴は無い。review の workspace は書く。
4. **既定から解決して書いた列と名前を、pickup の event に記録する。** 登録の event は assignee も workspace も記録しない
   ので、列を書けば「未指定で登録された」事実が消える。ADR 0012 が pickup の上書きを退けた理由(記録は何も消えない)は
   ここにも当たる。
5. **人間の編集で空に戻すことは許す。** 空に戻したタスクは既定への参照に戻り、次の pickup で解決し直される。既定へ
   付け替えるという明示の操作であって、既定の差し替えに黙って付いていくこととは違う。

## Considered options

- **着地の記録(PR を開いた時点)に書く** — PR を開く前の経路(local merge question、PR 昇格の retry)、後始末、付帯子
  の写しを覆わず、読み手ごとに分岐が要る。
- **assignee は event log の Executor を読み、workspace だけ列に書く** — workspace には Executor に当たる記録が無く、
  両者が揃わない。数えの SQL も event との join を要する。
- **path を pin する(ADR 0009 が退けた案)とは別物である。** 書くのは名前で、path は今も使うたびに registry から解決する
  ので、repo の移設には追従する。

## 追記(2026-10-16 の grilling、issue #2109 / ADR 0269)

決定3 の「review の空の assignee は Auditor ポインタへの参照」に例外が1つ —— Interview の root の空の assignee は Interviewer ポインタ
`TIDEPOOL_INTERVIEWER`(既定 `suzumedai`)への参照(ADR 0269 決定2)。列を書かない線は同じ。

## 追記2(2026-10-18 の grilling、issue #2184 / ADR 0273)

追記1 の「Interview の root の空の assignee は Interviewer」は、root が type `interview` になったので type で引ける。受験者の `workspace` 列は root の workspace(実環境)の名前で、層と許可ドメインの出所であって走る場所(面接室)ではない(ADR 0273 決定8)—— 決定2 の「列は走った先」の唯一の例外。

## 追記3(2026-10-21 の grilling、issue #1737 / ADR 0290)

付帯子の review に例外が2つ。決定2 の「写しは列を読むだけ」は pickup 前には当たらず、付帯子の review の列は pickup まで NULL で、
pickup 前の読み手は最も近い固定済みの祖先から導く(ADR 0290 決定1・5)。決定5 の「`""` で空に戻せる」は付帯子の review では拒む
(ADR 0290 決定3)—— 既定への参照を持たないので、戻す先が無い。

## 追記4(2026-10-21 の grilling、issue #2369 / ADR 0292)

決定5「人間の編集で空に戻すことは許す」は、一度も pickup されていない task に限る。pickup の event を持つ task の `assignee` と `workspace` は Edit で変えられず、空に戻すこともできない(ADR 0292 決定1)。決定1「再 pickup も最初の pickup で解決した先に従う」を Edit の側からも守る門で、決定2 の読み手が列を「走った先」として読める前提になる。
