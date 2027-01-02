# 完了を出したことと task の完了は別の記録にする —— 完了を出すたびに `completion_reported` を書き、`task_completed` は状態の移り変わりだけを持つ

**Status 追記: 決定1 の `completion_reported` が持つ完了報告と木の文脈は、作業記録になる。完了を出すことと task の完了を分けることは変わらない([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 決定1・5、2026-12-30、issue #5247)。**

**Status 追記: 決定1 が挙げる完了報告が任意の経路から、タスクブランチを持たない人間の task が外れる —— 結論が必須になる([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 帰結、2026-12-30、issue #5247)。**

**Status 追記: 決定2 の「tip が動いて承認 question を立て直すときも書き直さない」は、立て直しそのものが無くなった —— tip が動いていれば question を閉じて task を queue へ戻す。`completion_reported` を盤面が書かない点は保つ([ADR 0483](0483-a-completion-stopped-for-instruction-approval-releases-like-a-completion-and-a-moved-tip-goes-back-to-the-queue.md) 決定2、2026-12-10、issue #4203)。**

**Status 追記: 決定2 の `task_completed` は、`fork_source` と対に門の tip も持つ —— 門が判じた値で、通す出口のすべてで書く([ADR 0478](0478-the-baseline-only-compares-the-current-value-and-past-facts-are-written-as-events-in-the-transaction-where-they-happen.md) 決定5、2026-12-10、issue #3156)。**

**Status 追記: 後の worker が読む history では、決定9 の事実は、通らなかった完了も含めて、それが従った完了の行に付く —— 決定9 の「session の読み手には届かない」と帰結の「決定ログの行が運ぶ session の報告には付けない」は、この読み手には当たらない([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 決定5、2026-12-31、issue #5671)。**

**Status 追記: 帰結の「1つの描画を通す」から、PR の本文とコメントが外れる —— 作業記録から組み、決定9 の節は自分で持つ([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md)、2026-12-31、issue #5674)。**

**Status 追記: 決定6 が task の行へ写すのは完了報告だけになり、写すのは作業記録を書かない種類の task の完了だけである —— 木の文脈は無くなり、作業記録で完了した task の中身は event の記録だけが持つ。帰結の「1つの描画」は、決定9 の事実を task の行から載せる1つの helper になる([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 決定1・5、2027-01-01、issue #5682)。**

2026-12-06 の triage の grilling(issue #4342、#4311 を畳む)で決定。ADR 0448 決定4 の完了の門が worker の完了を承認 question で止めると、`task_completed` は session の exit の後に盤面の名義で書かれ、どの session の窓にも入らない。Episode・meta-review の材料・帰責の入力・case 描画・過去の事例は「完了報告なし」と読み、完了の行への異議は盤面の行として帰責から外れる。根は、`task_completed` 1つが「完了を出した」(worker の行為と完了報告、session の中の事実)と「task が完了した」(盤面の状態)の2つを兼ねていたことである。普段の完了では両者は同時に起きるが、門がそれを時間で分けた。読み手の表は issue #4342 にある。

決定8 の言い直しと決定9 は、同日の grilling(issue #4350)で足した。revert and continue で通った task では、完了報告が戻される前の成果物を書いたまま、task の成果として読まれていた。届いていたのは根が直接通ったときの完了時レビューだけで、それも承認 question から推論する形だった。統合に戻った親・兄弟の子・PR・Interview の root には届かなかった。根は、task が何を届けたかの記録に worker が書いた欄しか無いことである。実測と描く所の表は issue #4350 にある。

## 決定

1. **完了を出すたびに、経路を問わず `completion_reported` を書く。** 完了報告・木の文脈(書いたときの欄名つきの構造)・出した主体を持つ。session の読み手は、木の文脈も task の行でなくこの記録から読む —— task の行は止まっている間は空で、rework を挟めば別の session の中身になるからである。完了報告が任意の経路(RCA・meta-review の verb・タスクブランチを持たない人間の task)でも、完了報告を null にして書く —— 行為の有無を経路で変えない。「完了を出す」は盤面が完了の呼び出しを受け取ったことで、完了の門が止めた呼び出しも含み、拒んだ呼び出し(未 commit の作業、ref の lock など)は含まない。
2. **`task_completed` は task が完了した状態の移り変わりだけを持つ。** 普段の完了では同じ transaction で両方を書く。完了の門が止めたときは、`completion_reported` だけを session の中で先に書き、通す出口(approve / revert and continue)で盤面が `task_completed` だけを書く。盤面は `completion_reported` を書かない —— tip が動いて承認 question を立て直すときも書き直さない。
3. **読み手は意味で1つの kind だけを読む。** 完了を出した行為と完了報告の中身(session の完了、決定ログ、異議、帰責、記憶の case、過去の事例、実行の事実)は `completion_reported` を、task の状態(祖先の完了、fork 元の凍結、landing が PR に足す順、配分評価)は `task_completed` を読む。
4. **決定ログに出して異議を受けるのは `completion_reported` だけである。** `task_completed` は決定ログに出さない。
5. **実行の事実は、最新の `completion_reported` の主体、無ければ pickup である。** ADR 0054 の順の「最新の `task_completed`」を置き換える。盤面は `completion_reported` を書かないので、ADR 0295 Status 追記の「盤面が書いた完了は飛ばす」は規則でなく記録の形で成り立つ。
6. **task の行の完了報告と木の文脈は、task が完了した側で、通した記録から写す。** 門で止まっている間は空のまま、rework を挟めば通した後の中身が入る。
7. **通ったかどうかは Episode に持たせない。** exit の時点ではまだ決まっておらず、今それで読み方を変える読み手も無い。要る読み手が現れたら、読む時点で盤面の記録から読む。
8. **revert and continue でも完了報告は変えない。** 完了報告は書いた後に変えない記録である。戻した事実の正本は `instruction_reverted` で、決定6 と同じ通す出口で task の行の成果の側へ写す(決定9)。
9. **報告の後に盤面が成果物を変えたら、その事実は完了報告に付いて回る。** 完了報告が task の成果として届くところへは必ず一緒に届く。報告そのものは変えない。決定3 の session の読み手には届かない —— そこが読むのは session が出した報告で、session は戻される前の成果物について書いたからである。「報告の後」は最後の `completion_reported` より後を指す。なので rework と spawn の前に戻す枝は当たらない —— 戻した後の session が報告を書くからである。今これに当たるのは、完了の門の revert and continue が書く戻す commit だけである。

## 退けた案

- **読み手の側で直す**(窓の外の盤面の完了と承認 question の記録を読み手ごとに引き、Episode を approve の後に作り直す) —— 同じ欠けを読み手ごとに埋めることになり、`sessionOf` の読み手が増えるたびに漏れる。#4311 の Status 追記はこの形だった。
- **止めたときだけ新しい kind を足す** —— 約30の読み手に「worker が書いた `task_completed` か新しい kind を読み、盤面の行は飛ばす」という規則が広がる。
- **`task_completed` の意味を「完了を出した」に入れ替える** —— 状態を読む側がすべて新しい kind へ移るだけで、名前が中身と逆になる。
- **完了の門から revert and continue を外し、戻すときは作り直させるに一本化する**(#4350) —— 報告と成果物の食い違いは生まれないが、戻すだけで済む場面でも毎回 session を1つ走らせ直し、token と時間を払う。症状を避けるだけで、成果の記録に worker の欄しか無いという根は残る。
- **読み手に承認 question から推論させる**(#4350 の時点の形) —— 承認 question は task の直接の子なので、1段上から読む親・兄弟の子・PR には載らない。

## 帰結

- rework と queue に戻す枝の session も完了報告を持つ。通らなかった完了を読み分ける必要は決定7 で扱う。
- task の行の成果(決定6 で写した完了報告と木の文脈)を描く所は、1つの描画を通す。agent に届く面、PR の本文とコメント、WebUI で完了の行を開いたときの展開がこれに当たる。決定9 の事実を描き漏らさないためである。決定ログの行が運ぶ session の報告には付けない。実装は #4351 に畳み、根が書く PR 本文(未実装)に節を足すことは #4144 に渡した。
- ADR 0453 決定6・7 の PR 本文とコメントは、決定9 の節を持つ(0453 の Status 追記)。
