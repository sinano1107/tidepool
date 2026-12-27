# 保護ブランチの CI が赤ければ、盤面は1回再実行し、それでも赤なら question 1枚で人間に知らせる —— 夜でも送る

2026-12-28 の triage(issue #4624)で決定。[ADR 0516](0516-a-red-ci-on-the-boards-pr-is-rerun-once-checked-against-main-and-then-repaired-by-the-roots-executor-at-most-twice.md) 決定3 は、保護ブランチの CI が緑と読めない間、CI の赤い PR を待たせる。その待ちには知らせる口が無く、
#5237 は人間が CI を見に行くまで黙って止まっていた。[ADR 0529](0529-a-merge-is-pinned-to-the-head-and-protected-branch-its-ci-tested-and-a-stale-pair-is-caught-up-and-retested.md) が盤面の merge による赤を防いだ後も、直接 commit、人間が GitHub で押す merge、
外の変化、flaky による赤は残る。観測と測定は #4624 に置く。

## 決定

1. **赤が確定したら、workspace ごとに1枚の確認 question で知らせる。盤面は保護ブランチを直さず、pickup も止めない。** 直し方には判断が要り、
   直す task は人間の session の修正と重なる(#4618 / #4620 / #4621)。形は issue 展開の連続失敗([ADR 0328](0328-a-transient-issue-expansion-failure-excludes-github-reading-tasks-from-the-poll-and-raises-a-question-after-ten-minutes-and-per-task-gates-walk-with-the-head.md))と同じで、Quarantine の機構だけを
   借りる。緑を読めば回答なしで閉じ、回答は CI を読み直して、まだ赤なら拒む。
2. **読むのは、未決着か未着地の task がある workspace の保護ブランチで、待つ PR の有無に依らない。** PR が待ち始めてから知らせると、PR の CI の
   分だけ遅れる。task の無い workspace は、赤くても止まるものが無いので読まない。ただし question が開いている間は、閉じるために読み続ける。
   赤か緑かは、結果の出ている最新の commit で決める。cancel・未報告・実行中の commit は飛ばし、1つも無ければ前の状態を保つ。
3. **知らせる前に、赤い run の失敗したジョブを1回だけ再実行する(ADR 0516 決定3 の「`failure` なら再実行しない」を置き換える)。** flaky の赤は
   人間なしで緑に戻り、それを base に持つ PR の待ちも解ける。無人の夜に効くのは、知らせよりこちらである。再実行できない赤 —— GitHub が
   断った run、Actions の外の status —— は、その時点で確定とする。確定を待ち続ければ、知らせが出ない。
4. **赤でない待ちも、同じ question で知らせる。** 保護ブランチの CI が cancel か未報告のために PR が待ち、盤面にできること(cancel された run の
   1回の再実行、未報告の猶予、実行中の後の commit の結果待ち)が尽きたときである。赤だけを知らせれば、同じ黙った待ちが残る。待つ PR が
   無ければ知らせず、待つ PR が無くなれば閉じる。
5. **この question は Quiet hours の中でも即時に送る。** 寝る直前の直接 commit や merge が赤くしたときが、人間がまだ起きていて一番直しやすい。
   [ADR 0070](0070-cli-auth-uses-a-setup-token-and-its-death-halts-the-board.md) 決定7 の「夜間の失効は朝に届く」は変えない。盤面全体の停止なども夜に送るかは、その決定の見直しになるので issue #5340 で決める。
6. **夜に送った question が朝もまだ開いていれば、Digest の件数にも数える。** Digest は朝に要る仕事の見積りであり、夜の1通は寝ていれば見逃される。

## 引き受けること

- 外の変化で赤くなった夜は、CI の赤い PR が、人間が直すまで待つ。知らせは待ちを短くするが、無くさない。
- 本物の赤の知らせは、再実行の分だけ遅れる。
- 保護ブランチがずっと赤い repo では、直すまで question が開いたままになる。そこでは CI の赤い PR も同じく進まない。

## 退けた形

- **保護ブランチを直す task を盤面が立てる** —— 決定1 の理由。
- **赤い間は pickup を止める** —— flaky の1回で委任が止まる。
- **PR が待ち始めたときだけ知らせる** —— 決定2 の理由。
- **1回の赤で知らせる** —— flaky のたびに夜も鳴る。
