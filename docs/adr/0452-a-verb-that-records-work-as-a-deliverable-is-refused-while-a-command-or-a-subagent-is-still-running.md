# 成果を記録する verb は、走っているコマンドか subagent が残る間は拒まれる

**Status 追記: 決定1・4 に、`escalate` を伏せる session の扱いを足す(2026-12-29、issue #5541)** —— `escalate` を伏せる session には、門を通らない出口を必ず1つ残す。
門は、開けられない worker が `escalate` で出られることを前提にしているので、その出口を伏せて代わりを門に掛けると、session を終える verb が無くなる。
今これに当たるのは解き手だけで、出口は `hand_conflict_to_human`([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定11)である。この verb は「自分では終えられなかった」と渡して cancelled で終わり、成果を
主張しないので、決定1 の線でも門の外になる。決定2 のコマンドの門も掛けない —— 子が起こした process は親から見えず、子を止められなければこの門も開かない。引き渡しの後に
子が書いたものは、託した tip に混ざらず取り置かれる。「門が開かないと分かったときだけ通す」形は退けた —— 止まった子は台帳では走っている子と同じに見え、開かないとは判じられない。

**Status 追記: 決定3 の Codex の数え方と「門を閉じたままにする」は [ADR 0547](0547-the-codex-subagent-gate-opens-on-the-last-list-agents-answer-instead-of-a-count-from-the-operation-history.md) で改めた(2026-12-29、issue #5221)** —— 子の操作の数の足し引きをやめ、親が呼んだ最後の `list_agents` の応答で開ける。Claude の数え方は変わらない。

**Status 追記: Codex の決定3 の前提は [ADR 0467](0467-the-board-makes-its-tool-descriptions-reach-the-worker-model-before-a-call-and-measures-it-at-each-cli-version-bump.md) 決定3 で直接呼びの形に変わる(2026-12-07、issue #4343)** —— 盤面の verb は exec の外の直接の function call になり、spawn と同じ script に並ぶことは無い。並ばない保証は `use_responses_lite` の1応答1 call で、決定7 の版上げの検査はこの形で照らす。

2026-11-30 の grilling(issue #4117、族は #4035 / #4041 / #4042)で決定。worker が成果を記録する verb を呼んだ時点で、走っているコマンドや未完の subagent が残っていても、盤面は成果を記録していた。残った作業は session の終わりに黙って殺されるか捨てられるが、記録は完了のまま残る(未完の作業を完了と記録する)。実測では、Codex の yield したコマンドと、子 agent が起こした process は、verb の時点で容器の中に見えた。どちらも model の stream に出ず、親からも見えなかった。未完の子 agent は、Harness の hook で数えられた。実測の表は #4117 のコメントに置く。

## 決定

1. **門は、worker の仕事を成果として記録する verb すべてにかける。** `complete_task`、種別固有の完了 verb、`pose_probe` が対象。`escalate`・`decompose`・`redecompose`・`continue_decomposition`・`declare_premise_breach`・`report_broken_probe` は成果を主張しないので、門をかけない。線は verb の列挙ではなく、この性質で引く。
2. **容器の中で作業の process が走っていれば拒む。** 作業の process とは、Harness の sandbox の下に居る process のこと。CLI の本体と内部の process は数えない。exit の直後の競合は、短く待ってから判定して吸収する。拒否文には、盤面が見た process のコマンドラインと、子が起こしたものかどうかを並べる —— 子の process は親の sandbox から見えないので、名指さなければ worker は直せない。
3. **verb の時点で走っている subagent が居れば拒む。** 規則は Provider に依らない。数える材料は Harness の hook で、数え方は Harness ごとに決める(Claude は子ごとの最後の event、Codex は子の操作の成立の数から終わりの数を引いたもの。Codex では子の名前と id を結べないため)。数え違いは fail-closed に倒す。盤面の知らない子の操作を見た session では、門を閉じたままにする。子の操作の道具名は Codex の subagent の版で変わり、版は model の metadata が決める(ADR 0134 決定2)。知らない名前の再開を数え漏らすと、走っている子を 0 と数えてしまうからである。
4. **門を開けられない worker の出口は `escalate`。** 拒否文でも名指す。ハングした process や止まった子を待ち続けても、watchdog で落ちるだけだからである。
5. **門の材料は worker の sandbox から書けない場所に置く。** worker が偽れる材料は門にならない(ADR 0439 と同じ線)。
6. **拒否は新しい event にしない。** ほかの完了の拒否と同じく、返り値と transcript に残す。
7. **門の前提(sandbox の下に作業が入る形、hook の event の名前と出方)は、CLI の版上げの検査で照らし直す。** 各版1回の測定でしか確かめていないので、版が上がると門が黙って効かなくなりうる。

## 門が見ないもの

- **切り離した処理**(`nohup` / `&`): Claude・Codex とも、そのコマンドの終わりに sandbox ごと死ぬ。verb の時点には残っていない。
- **Claude の subagent の背景 Bash**: verb の前に、subagent のターンの終わりで死ぬ。`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`(#4035)を残す理由はこれである。

どちらも「complete より前に黙って死ぬ」側で、完了の門では見えない。

## Considered options

- **stream で走っているコマンドと子を数える**(#4041 の第1案): yield したコマンドは見えるが、子が起こした process と子そのものは親の stream に出ない(0.163.0 / 0.172.0 とも、`spawn_agent` の item が出ない)。
- **protocol の文だけにする**: 床にならない(ADR 0109 決定6 の線)。
- **subagent を閉じる**: 門の1周が subagent を要する(#4038、ADR 0134)。
- **Codex の子を `SubagentStart` / `SubagentStop` の対で数える**: 再開では Start が出ず、打ち切りでは Stop が出ない(#4117 の実測)。
