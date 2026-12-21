# 盤面の PR の CI が赤いときは、main を確かめ、失敗したジョブを1回再実行し、それでも赤なら root の Executor に修理を2回まで立てる

2026-12-21 の grilling(issue #4251)で決定。[ADR 0455](0455-the-implementation-review-is-a-dedicated-reviewer-named-in-review-by-not-a-shadowed-auditor-and-what-the-board-must-guarantee-is-built-as-mechanism-not-written-into-agent-bodies.md) 決定8(CI が Red のときは盤面が実装者に修理 task を立てる)の機構を決める。
門 #4463 で最初に数えた委任の PR #4907 は CI が赤く、盤面には人間の `hold` しか残らなかった。`escalate` の盤面は人間が `merge` と答えるまで CI を読まず、`auto_if_ci_green` は赤を読むと question に倒すだけだった。
盤面は放置して回すことが前提なので、赤の扱いに人間の操作を挟まない。今の仕組みの調査は issue #4251 にある。

## 決定

1. **盤面は、tick が読んでいる PR —— 無人 merge のキュー、merge question の開いている PR、`external` の PR —— の CI を、ダイヤルに依らず読む。** 保護 workspace の PR も含む。直すことと、誰が merge を決めるかは別の軸である。人間が `hold` で断った PR は読まない。断った内容を盤面が直し続ける理由が無いからで、[ADR 0394](0394-a-merge-question-carries-what-it-asks-about-an-answer-executes-only-on-that-and-a-hold-or-abandon-declines-that-through-one-record.md) 決定7 の問い直しとも交わらない。
2. **扱うのは、盤面が最後に push した head の `failure` だけである。** 外の head は人間の内容なので今の `ci_red` の question のまま。猶予の後の `unreported` はコードの失敗ではないので今の question のまま。conflict で CI が走らない PR は追いつき([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定9)が受け持ち、push で head が変われば改めてここへ入る。
3. **赤を読んだら、まず main を確かめる。** 読む対象は、PR の赤を読んだ時点の保護ブランチの commit に固定し、後から来た commit を追わない(記録物の直接 commit で main は頻繁に進む)。`success` なら次へ進む。`failure` なら再実行も修理も question もせず、main の後の commit が緑になるまでその PR の赤への対応を待たせ、緑になったら PR の CI を走らせ直す(これを決定4の1回の再実行に数え、赤なら決定5へ進む) —— PR の赤をその変更のせいと読む前提は main が緑のときにしか立たず、main を直すのは別の誰かなので、この PR が人間を待つ理由は無い。待つ間も escalate の question とキューの行はそのまま残り、CI が赤いので merge はされない。待つ理由は盤面の表示に出す。実行中なら次の tick で読み直す。`cancelled` ならその run を1回だけ再実行して待ち、また cancel されたら(cancel するのは PR の CI のために mac の枠を空ける人間で、止めてほしいという意図ではない)再実行も question もせず、固定した commit より後の main の commit の結果を待つ。同じ commit の再実行は PR の数に依らず1回にまとめる。祖先の緑をたどる形は、単独では緑の PR 同士の組み合わせが main を赤くした場合(#4621)を見落とすので採らない。
4. **次に、同じ head で失敗したジョブだけを1回再実行する。** flaky を修理の session でなく CI の時間で払うためである。これと決定3の再実行には盤面の App に `actions: write` が要る。
5. **それでも赤なら、root の下に `work` の付帯子 —— CI 修理子 —— を立てる。** 担当は系譜の既定([ADR 0459](0459-a-child-that-continues-or-repairs-an-artifact-defaults-to-that-artifacts-executor-and-a-copy-that-cannot-take-asks-a-human-instead-of-falling-to-the-default.md))で root の Executor に、人間が実装した root なら人間になる。止め方は着地の門(付帯子の未決着)に任せ、push の後の読み直しは既存の仕組み(開いたままの question、キューの行)に任せる。異議の修理と違い、root の `review_by` を引き継いで完了時レビューと見届けを通す。子のレビューの既定は根の `review_by` を継がず Auditor に落ちる(ADR 0455 決定6)が、CI 修理子はその例外である —— CI を緑にする最も安い手は assertion を緩めることで、CI はそれを捕まえず、`auto_if_ci_green` では無人で merge される。
6. **CI 修理子は同じ head につき1つ、PR 1つにつき2つまで。** 修理が commit せずに完了したときや完了せずに決着(cancel・失敗)したときに head が赤のまま残ったときも、上限を超えたときも、`ci_red` の question に倒す。その question は「CI が赤い間は盤面は merge しない。flaky なら GitHub で再実行して緑になれば merge できる」と読める文にする(issue #3568 を寄せる)。猶予後の `unreported` で人間が merge を選べる違い([ADR 0227](0227-an-empty-check-rollup-is-not-green-and-waits-a-grace-from-the-boards-own-push.md))は残す。`external` の PR には question が立たないので、倒れる時点で修理を止め、そのことを PR のコメントで GitHub に書く —— merge を決める人間が読む面は GitHub である。
7. **失敗の詳細は盤面が取って purpose に入れる。** 失敗したジョブごとのエラー箇所 —— テストなら失敗したテストごとのエラーの塊、`check` のジョブなら lint・typecheck のエラー —— と、そのジョブの OS・shard を、agent 向けの文と分けた引用のデータとして渡す。手元で再現できなければログから直し、確かめは CI に任せ、再現しなかったことを完了報告に書く。worker に CI を読む verb は足さない —— 要るのは「どこが落ちたか」だけで、verb は [ADR 0450](0450-a-worker-files-and-reads-issues-through-board-github-verbs-and-what-it-may-reach-is-the-intersection-of-its-request-its-authority-ceiling-and-its-roles-ceiling.md) の上限の面を1つ増やす。抜粋で足りない修理が観測されたら、そのとき起票する。
8. **root は「CI の赤を追わない」を持てる。** 既定は追う。付いた root の PR は、赤を読むと再実行も修理もせず question に倒す(`external` なら決定6と同じく PR のコメントに書く)。赤と分かっているのは変更ごとの知識なので workspace でなく root に置き、PR が開いた後も編集で付け外しできる。

## 退けた形

- **worker に suite 全体を走らせて PR の前に捕まえる。** [ADR 0155](0155-the-full-suite-is-checked-on-ci-for-ubuntu-and-macos-not-in-the-local-implementation-flow.md) と #4880 の線を戻すことになり、OS の差と flaky は結局 CI でしか捕まらない。
- **人間の cancel や再実行に任せる。** 盤面は放置が前提である。
