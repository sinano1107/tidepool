# 着地済みは履歴ではなく内容で測り、fork 元に先立たれた根は merge で追いついてから PR を開く

**Status 追記: 決定2 の「全 PR の base を追いつかせる形にはしない」に、merge の直前の PR という例外が加わる —— CI が試した保護ブランチが古ければ取り込んで走らせ直す([ADR 0529](0529-a-merge-is-pinned-to-the-head-and-protected-branch-its-ci-tested-and-a-stale-pair-is-caught-up-and-retested.md)、2026-12-26、issue #4625)。**

**Status 追記: 決定2 の「追いつきは fork 元に先立たれた根だけ」に、ブランチを切った後に依存が解けた未決着の task が加わる([ADR 0528](0528-a-task-waits-for-the-open-dependencies-of-its-issue-read-live-and-the-board-carries-what-it-waited-for-into-its-branch.md) 決定3、2026-12-26、issue #4735)。**

**Status 追記: 決定1 の内容の述語は、片方が盤面の外で書かれうる値(保護ブランチ・PR の head)と比べるときに限られる —— 比べる2つがどちらも盤面が書く値(名前の場所のタスクブランチ・盤面が最後に push した値)なら、届いたかは履歴で読む。書く先の側だけを残す解き手の解決は書く先と同じ tree になり、内容では届いたと読まれていた([ADR 0507](0507-arrival-is-read-by-history-between-board-written-values-and-by-content-against-values-written-outside-the-board.md) 決定1〜3、2026-12-16、issue #4762)。**

**Status 追記: 決定2 の「撃つのは fork 元に先立たれた根だけで、全 PR の base を追いつかせる形にはしない」を上書きする —— GitHub が保護ブランチとの conflict と言う PR の根にも盤面が追いつきを撃ち、conflict すれば解き手が解く([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定2・9、2026-12-10、issue #3189 / #3478)。**

**Status 追記: 決定2 の「追いついてから PR を開く」の前に段が1つ足される —— 順は 人間の tip の取り込み → 追いつき → push。origin のブランチに盤面の知らない commit があれば、盤面は自分では merge も push もせず、人間が作業台で merge を commit して retry と答える。追いつきを撃つ条件は変わらない([ADR 0376](0376-convergence-reads-the-github-head-before-it-pushes-the-board-never-merges-outside-commits-itself-and-on-a-remote-backed-workspace-human-only-paths-enter-through-origin.md) 決定4・8、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の「人間がセッション外で手で解決すれば通る」と、下の追記の「workspace の Quarantine を1枚経てから、もう一度 retry で通る」は置き換わる —— 盤面は昇格の失敗の時点で作業台を開き、人間はそこで merge を commit して retry と答える。回答がその tip を取り込むので、人間は名前の場所の ref を動かさず、Quarantine は経ない([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定1・2・7・11、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の「人間がセッション外で手で解決すれば通る」は、解決が名前の場所の ref を動かすので、retry が着地の比較に当たって workspace の Quarantine を1枚経てから、もう一度 retry で通る —— 文面はそれを告げる([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1・7、2026-11-12、issue #3151)。**

**Status: 決定4 は ADR 0217 で広げられた — merge の瞬間には門に加えて着地の面(保護・ダイヤル・risk flag)も読み直し、面が変わった PR はキューから外れる**

issue #504 の grilling(2026-08-29)で決定。#400 のトリアージが切り出したケース — W の PR が open の
間に `task/W` から fork した修理 P の完了より先に W の PR が merge されると、P は系譜規則(ADR 0053)
により死んだ `task/W` へ merge back され、W の着地再発火は merge 済み PR の前で**無言で**止まる。
トリアージの静的確認で範囲が絞れた: 盤面自身の merge は常に merge commit なので、fetch 後の
`rev-list` が収束して P は自分で PR を開く(ADR 0053 根拠2 どおり)。座礁するのは**盤面の外で squash /
rebase merge されたとき**だけで、内容は着地しているのに履歴が収束しないことが原因である。測定と
`file:line` は #504 にある。

## 決定

1. **「着地済み」は履歴ではなく内容で測る。** 系譜規則(ADR 0053 決定1)の「候補へ未着地の独自
   コミットを持つ」を「候補へ運ぶ内容を持つ」に置き換える — 祖先のブランチを候補へ merge しても候補の
   木が変わらないなら運ぶものは無い。merge commit / squash / rebase を区別せず、GitHub への問い合わせも
   盤面の記録も要らないので `external` の merge にも効く。fork 時と完了時の両方に同じ述語を使う
   (「着地は fork 元の双対」は維持)。ADR 0073 の「運ぶものが無い完了」も同じ述語で測る — 同一内容が
   既に着地していれば、独自コミットがあっても PR は開かない。
2. **fork 元に先立たれた根は、保護ブランチを Tidepool 名義で merge して追いついてから PR を開く。**
   走行中に fork 元が盤面の外で squash / rebase merge されたタスクは、完了時の規則が保護ブランチを指す
   ので根になるが、履歴に fork 元の元コミットを抱えており、そのまま PR を開くと差分に fork 元の全体が
   重複して載る。盤面は PR を開く前に保護ブランチをそのタスクブランチへ merge し、差分をそのタスクの分
   だけにする。ADR 0103 決定2 の対称形 — タスクブランチは rebase しない。撃つのは系譜の下りで「内容は
   着地済みだが履歴は未収束」の work 祖先を見たときだけで、全 PR の base を追いつかせる形にはしない。
   合わなければ PR は開かず、既存の PR 昇格失敗 question に落ちる(資源は無傷なので quarantine では
   ない — ADR 0103 決定4 の型)。retry は同じ経路を再走するので、人間がセッション外で手で解決すれば通る。
3. **修理が無言で消える経路は残さない。** 内容で測っても「運ぶ内容あり」と読まれる祖先(着地後に
   保護ブランチ側が同じ行を書き換えた)へ merge back した修理が merge 済みの PR に行き当たったときは、
   同じ PR 昇格失敗 question を立てる。立てるのは祖先のブランチがまだ運ぶ内容を持つときだけ — 盤面の外で
   merge された後にレビュー子が決着しただけの再発火は、運ぶものが無いので今日どおり黙って通る。
4. **`auto_if_ci_green` の無人 merge は merge の瞬間にも門を読み直す。** ADR 0092 決定3 の「条件は
   起動の瞬間に読み直す」を、キュー投入時だけでなく merge 実行の直前にも適用する。読む条件は人間の
   merge 回答が回答時に検証されるもの(ADR 0092 決定5 — 未決着の付帯子ゼロ かつ 未束ねの異議ゼロ)と
   同一で、満たさなければ CI を読まずに行を残して次 tick へ。merge commit なので座礁はしないが、修理中の
   成果を無人で運ぶのは ADR 0092 が止めたかった形そのものであり、無人 merge だけが回答時検証を持たない
   面だった。

## Considered options

- **GitHub に live で merge 状態を訊く**(remote-backed では `pr_number` を持つ祖先に `isPullRequestMerged`)
  — 正確だが、同期の系譜規則の外で先に解決して渡す配線が要り、purely-local と規則が二股になる。決定3 の
  残余ケース(squash + 同一行の後続書き換え + 走行中の修理)を根の側で捕まえられる利点はあるが、三重条件で
  しか起きないので、無言を止める最小の手で足り、痛みが観測されたら上乗せする。
- **盤面の記録(`pr_merged` / `pr_merge_observed`)で測る** — `external` の merge は記録が無いので単独では
  成立しない。
- **差分の重複を受け入れてそのまま PR を開く** — GitHub の merge 自体は同一 hunk で自動解決されるので
  座礁はしないが、PR の粒度 = 説明責任の単位(ADR 0073)が崩れ、レビュアーは fork 元の差分をもう一度読む。
- **追いつき merge を slot 解放時に checkout で撃つ** — 綴りは既存の merge back と同じだが、conflict の
  行き先が quarantine の try に入り、決定2 の「資源は無傷 → question」と食い違う。再発火は別セッションの
  走行中にも走るので、checkout に触れない plumbing で着地時に撃つ。
- **無人 merge の門を付帯子だけにする** — 束ね待ちの異議がある間に無人 merge が抜ける。人間回答と同じ
  述語にすれば、異議が立った瞬間から止まる。
