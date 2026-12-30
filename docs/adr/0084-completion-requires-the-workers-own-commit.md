# 完了は worker 自身のコミットを門で要求する — 盤面は本文を起草しない

**Status 追記: 決定1 の拒否文が求める「何を・なぜ変えたかが git 履歴だけで読める本文」は「何が変わったか」だけになる —— 「なぜ」は作業記録に書く。盤面は commit の末尾に task の id の印を付け、そこから作業記録を引く。worker 自身に commit させることと決定4 は変わらない([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 決定2・10、2026-12-30、issue #5247)。**

**Status 追記: 決定1 の「門が worker MCP の verb 側に立つ」は置き換わる —— tip を判じる順は `task/<id>` に書く口が、完了だけに要る判定と記録の順は完了の門の module が持つ。verb に残るのは、走る場所を導くことと、拒否か回収かの分岐である。人間の経路と共有する `completeTask` に門を置かないこと(退けた形 (c))は変わらない([ADR 0539](0539-the-mouth-that-writes-a-workers-tip-owns-what-is-judged-and-in-what-order-and-the-completion-gate-module-returns-only-how-to-record-the-completion.md) 決定1・2、2026-12-28、issue #5043)。**

**Status 追記: 決定4 の、WIP コミットの subject に添える task title は、GitHub の参照を包んで添える(ADR 0462 決定1 の包み)。題は外さない([ADR 0471](0471-agent-text-the-board-embeds-in-a-commit-is-wrapped-and-the-merge-check-counts-the-boards-own-commits.md) 決定1、2026-12-08、issue #4379)。**

**Status 追記: 決定2 の review の完了の「生成物が残っていれば従来どおり WIP へ退避される」は置き換わる —— read-only 保証を運ぶ type の解放はタスクブランチに何も運ばず、残っていた変更は read-only の残り物として記録して checkout を消す([ADR 0463](0463-a-release-of-a-type-carrying-the-read-only-guarantee-carries-nothing-to-its-task-branch-and-records-what-it-left.md) 決定1・2、2026-12-06、issue #4286)。**

**Status 追記: 決定1 の理由と退けた形 (c) の「人間タスクの完了はワークスペースを持たず、コミットを求める相手もいない」は、タスクブランチを持たない(`task_branch_created` の無い)人間担当の task に限られる —— タスクブランチを持つ人間担当の work の完了は、人間の完了の扉が作業台の tip を検査してから取り込み、作業ツリーが tip と違えば拒む。worker の `complete_task` の門はそのまま([ADR 0374](0374-a-human-assigned-work-has-a-task-branch-its-completion-door-takes-the-workbench-tip-in-and-fires-the-merge-back-and-a-human-root-always-lands-through-a-merge-question.md) 決定1・6、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の「workspace が解決できない → 門をスキップ」も task の checkout には掛からない —— 名前の場所の解決は門の一部で、解けなければ ADR 0359 決定1 の拒否([ADR 0363](0363-drift-is-observed-by-the-pickup-gate-before-running-and-by-teardown-after-and-the-completion-gate-rejects-an-unresolvable-name.md) 決定1、2026-11-09、issue #3094)。**

**Status 追記: 決定2 の「ツリーを観測できないタスクは素通し」は task の checkout には掛からない —— 完了の門は worker の tip が名前の場所の `task/<id>` になるまで `done` にせず、名前の場所の側で書けなければ拒む([ADR 0359](0359-the-completion-gate-lands-the-tip-in-the-record-before-done-and-a-completed-release-carries-only-the-recorded-tip.md) 決定1、2026-11-08、issue #3053)。**

**Status 追記: 決定2 の「観測に失敗したら `false`」は git が即座に失敗した場合に限る —— 盤面の view の git が上限で止まった手は観測の失敗ではなく worker の repo の故障で、門は開かず session を倒す([ADR 0357](0357-the-boards-git-on-a-workers-tree-is-bounded-and-expiry-is-a-worker-repo-failure.md)、2026-11-07、issue #2966)。**

**Status 追記: 決定2 の「quarantine 中のタスク — 門をスキップ」は ADR 0350 決定1 で覆った —— 門の述語は task の種別だけを読み、workspace の Quarantine 中でも掛かる(2026-11-02、issue #2910)。**

issue #240 / #367 バケット B(2026-08-17)で決定。友人の repo にタスクの実行結果が git 履歴として残る形が、
実環境動作確認の第一印象に直結することが契機である。

## 破れの形 — 退避コミットが唯一の履歴になっていた

盤面がタスク workspace に作るコミットは slot-release tree rule の退避1種類しかなく、どの解放でも同じ機械
処理が走る。worker が一度も commit しなければ**成果の全量がこの無内容な1コミットに退避され**、git 履歴からは
何を・なぜ変えたのかが一切読めない。worker は commit する能力を既に持っており(名義も固定済み)、欠けていた
のは能力ではなくコミットを**要求する場所**だった。現行実装の調査は issue #240 が持つ。

## 決定1: work タスクの完了はツリーが clean であることを要求する

worker MCP の `complete_task` は、work タスクのワークスペースに未コミットの変更(untracked を含む)が
残っていれば、**完了させずに拒否する**。ツール結果は「未コミットの変更がある。何を・なぜ変えたかが git
履歴だけで読める本文を付けてタスクブランチにコミットしてから呼び直せ」を英語で伝える。

これは handoff doc の欠落を返すのと同じ形の **domain error** であって、プロトコルエラーではない。拒否の
瞬間にセッション・slot・作業ツリーのどれも動かない —— 「domain error は session を生かす」の既存の線を
そのまま延長したもので、worker は同じセッションの中でコミットして呼び直せる。

門を機械で閉じるのは、**protocol 文の指示は追従されるとは限らず、字数にも限界がある**からである。protocol
には1行だけ触れる(コミットしてから完了しろ、と予告する)が、それを完了扱いの根拠にはしない。

門が `completeTask`(ドメイン層)ではなく worker MCP の verb 側に立つのは、`completeTask` を人間経路
(/api・管理MCP)と共有しているためである。人間タスクの完了はワークスペースを持たず、コミットを求める
相手もいない。

## 決定2: 掛からない場所を先に決める

- **review の完了** — review は書けない(ADR 0013 の床)。生成物が残っていれば従来どおり WIP へ退避される。
- **escalate / decompose** — どちらも「作業が終わっていない」解放なので、退避が正しい姿である。
- **workspace が無い / 解決できない / quarantine 中のタスク** — 門をスキップして現行どおり。
- **ツリーを観測できないとき**(git repository 自体が壊れている等)— 門は素通しする。「commit してから
  呼び直せ」は worker に実行不能なことを求める指示になり、直後の解放で tree rule 自身が同じ git に躓いて
  quarantine へ落ちる。盤面の資源の故障は完了を止めずに封じ込めへ回す、という `releaseWorkspace` の線を
  ここでも切らない。

## 決定3: dirty の判定は tree rule と同じ基準を1点から読む

ADR 0069 の3条件 —— 既知パスリストに一致し、untracked で、0 バイト —— をすべて満たす sandbox shadow 残骸
だけは dirty に数えない。判定を2箇所に複製すると、片方だけが残骸を数えて無実の拒否か取りこぼしを生む。
tree rule の退避除外と門の dirty 判定は同じ関数を読む(観測コマンドの綴りは issue #240)。

## 決定4: 盤面はコミット本文を起草しない

LLM で本文を書く処理は入れない。理由は2つで、**財布**(退避は毎回の解放で走る機械処理であり、トークンを
焚く場所ではない)と**隔離境界**(tree rule は盤面が worker の外で撃つ最小の機械処理であり、そこに
モデル呼び出しという新しい失敗様式を持ち込まない)である。handoff doc や decision log からの起草も同じ
理由で採らない。

残る WIP コミットの subject には task title を添える。完了の門が入って以降 WIP が残るのは完了**以外**の
解放だけなので、履歴を読む人間には「どのタスクの途中なのか」が id だけでは足りない。issue-backed タスクの
stored title はプレースホルダのままなので(本物は使用の瞬間に解決される)、その場合は id だけの形に落ちる
—— 退避は同期の機械処理であり、GitHub を叩かない(綴りは issue #240)。

merge-back のコミットは変更しない。

## Considered options

- **(a) worker protocol に「必ずコミットしろ」と書くだけ** — 指示は追従されるとは限らない。守られたか
  どうかを盤面が観測しないので、破れは静かに履歴の質として現れる。
- **(b) 盤面が完了時に handoff doc から本文を起草してコミットする** — 履歴は埋まるが、書いたのは worker では
  ないので「何を・なぜ変えたか」は成果物ではなく報告の写しになる。財布と隔離境界の両方を削る。
- **(c) 門を `completeTask`(ドメイン層)に置く** — 人間経路の完了まで巻き込む。人間タスクにはワークスペースも
  コミットを求める相手も無い。
- **(d) 完了時も dirty を許し、退避コミットの本文だけを厚くする** — 「盤面が書いたコミット」が成果の唯一の
  記録である状態は変わらない。誰の判断でその変更が入ったのかが履歴から消えたままになる。
