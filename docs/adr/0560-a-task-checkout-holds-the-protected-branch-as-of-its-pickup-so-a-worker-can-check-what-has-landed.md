# task の checkout は pickup の時点の保護ブランチを名前で持つ —— worker が、もう着地したかを自分で確かめられる

**Status 追記: 決定5 の「保護ブランチの変更が task の差分に混ざる」は無くなる —— 差分の始点が、merge した保護ブランチを含む。merge が合法であることは変わらない([ADR 0561](0561-a-task-diff-starts-from-the-mechanical-merge-of-every-board-vouched-value-the-tip-contains-not-from-the-nearest-one.md) 決定1・2、2027-01-02、issue #5897)。**

2027-01-02 の grilling(issue #5880)で決定。task の checkout が持つのは自分のブランチの閉包だけで([ADR 0411](0411-task-checkouts-and-workbenches-do-not-borrow-the-named-places-objects-they-are-copies-holding-their-whole-closure-and-blame-follows-the-stage.md) 決定1)、ブランチが分かれた後に保護ブランチへ着地した変更は見えない。一方、issue は今の状態で読める。worker は、見つけた欠陥がもう直っているか、別の task の変更が着地したかを git で確かめようとして失敗していた。実測は #5880 のコメントに置く。

## 決定

1. **盤面は、task の checkout に、その pickup の時点の保護ブランチの先端を盤面の ref として閉包ごと持たせる。** session の間は動かさず、次の pickup の checkout で取り直す。保護ブランチは pickup のたびに原本から取り直しているので、新しい通信は無い。review の再開でも、読む差分と HEAD は [ADR 0457](0457-a-task-checkout-holds-the-start-of-the-task-diff-it-reads-by-name-and-the-gate-and-the-worker-read-one-definition-of-that-diff.md) 決定3 のまま固定で、新しくなるのはこの ref だけである。
2. **例外は面接室で走る task(Interview の root と受験者)だけ。** 受験者は同じ固定の環境で比べるので、後から進んだ保護ブランチを見せない([ADR 0263](0263-an-interview-examinee-reads-what-production-work-reads-except-what-reveals-the-measurement-or-unevens-the-targets.md) 決定6)。root は、実環境の休止位置の head を読み専用の checkout で既に読める([ADR 0426](0426-the-interview-root-reads-a-checkout-of-the-resting-head-not-the-real-workspaces-named-place-and-the-real-environment-it-is-told-is-a-place-it-can-read.md))。差分を読む task に限らないのは、「今も残っている問題か」が独立監査や RCA でも問われるからである。
3. **worker には、この ref が何で、いつの時点のもので、自分のブランチはもっと古い commit から切られていることがある、という事実だけを伝える。** いつ確かめるかは worker の判断に任せ、起票やレビューの手順には触れない。
4. **保護ブランチの閉包を受け取れなければ pickup を止め、名前の場所の Quarantine にする。** ref 無しで進めない。親のブランチから切る子と review では、今まで通った pickup が止まりうる。
5. **worker がこの ref を自分のブランチへ merge するのは合法のまま**([ADR 0417](0417-a-worker-tip-holding-another-tasks-commits-is-refused-where-the-board-receives-it-the-gate-writes-nothing-and-a-release-fails-and-keeps-the-checkout.md) の帰結)。分解の子では保護ブランチの変更が task の差分に混ざるが、内容は失われず、同じ保護ブランチへ着地する。

## 退けた形

- **着地したかどうかだけを盤面の verb で答える** —— その修正が見つけた欠陥を覆うかは分からず、issue の無い変更にも効かない。
- **session の途中で最新にできる** —— 走っている checkout に盤面が書き足す仕組みが要り、その必要を示す観測が無い。
- **`origin/main` という名前で置く** —— worker が習慣で打つ名前だが、fetch すれば最新になると読める。checkout に remote は無く、保護ブランチが main でない repo や、remote の無い repo もある。
- **確かめられない worker に、発見の起票のしかたを変えさせる** —— 確かめられないことは変わらず、例外の文が増えるだけである。

## 帰結

- worker がこの ref から作ったブランチや linked worktree は、今の規則([ADR 0481](0481-work-beyond-the-task-branch-is-named-at-the-gates-and-never-folded-silently-at-release.md))のまま、ブランチ外の作業に数える。完了の門は直し方を示して拒み、門の無い解放は取り置く。
- checkout が受け取る閉包は、保護ブランチが進んだ分だけ増える。
- どの commit が issue を着地させたかは、merge commit に書かれた根の issue の番号から、この ref の履歴だけで引ける。引けるのは #5912 の変更より後に盤面が GitHub で merge した着地で、それより前の着地は引けない。
