# 盤面は workspace が宣言した節を落とした指示の file を worker に渡し、worker だけが要る skill は `.tidepool/skills/` から届ける

**Status 追記: 節を落とす元と上書きの比較は、盤面がその checkout に開いた tree で行う(解き手なら merge の結果)。merge で conflict した指示の file からは節を落とさず、落とさなかったことを spawn の記録に残す —— 決定4・5・8 に加わる([ADR 0531](0531-what-a-spawn-is-judged-on-is-the-tree-the-board-opened-in-the-checkout-and-mid-merge-that-is-the-merge-result.md) 決定1・3、2026-12-26、issue #5196)。**

**Status 追記: 決定3 の Quarantine は保護ブランチの宣言の壊れ(pickup の門の項)に限る。task 自身の commit が壊した宣言は完了の門が拒み、出題の head の宣言は出題の時点で拒み、spawn の時点で初めて合わないものは task の失敗にする([ADR 0498](0498-a-stop-raised-by-checking-a-tree-belongs-to-where-a-fix-makes-the-check-pass-the-named-place-the-writer-or-the-task.md)、2026-12-14、issue #4622)。**

**Status 追記: 決定6 の名指しは定義の `skills` ではなく解錠の列で行う(`skills` にも名前を入れる)。写しは許す鍵から `disable-model-invocation` を外した frontmatter を持つ。名指した skill が写しの元になるどの置き場にも無ければ組を止め、ある Harness の置き場に無いだけなら記録する。重なりの Quarantine は checkout の skill との重なりに限る** ([ADR 0497](0497-the-unlock-column-names-every-skill-the-board-delivers-as-a-copy-each-harness-copies-only-from-its-own-places-and-tidepool-skills.md)、2026-12-14、issue #4597)。

**Status 追記: 決定6 の「注入はしない」は取り消す。`.tidepool/skills/` の skill も注入の列に入れられ、飛ばされたら困る skill は定義の著者が注入する —— 名指しは呼べることだけを約束する([ADR 0513](0513-naming-a-skill-in-a-definition-body-promises-only-that-it-can-be-called-and-the-author-injects-what-must-not-be-skipped-including-tidepool-skills.md)、2026-12-18、issue #4841)。**

2026-12-12 の triage と grilling(issue #4526、#4284 の派生)で決定。repo の `CLAUDE.md` / `AGENTS.md` には、人間が手元で動かす agent の
session を前提にした行がよくある(tidepool では `gh` を使え・label の対応表・`workflow.md` への誘導・権限を上げて再実行)。盤面はそれを
そのまま worker に渡していた(ADR 0448 で、CLI の読み方を変えないとした)。行を手で別の file に分けると、普段の session のたびに別の
仕組みを踏むことになり、`setup-matt-pocock-skills` が書く雛形の行は上流の更新に追従できなくなる。文の中に「人間の session なら」と
書く形は、worker に毎回どちらの session かを判断させるので採らない。実測(CLI の読み込み・定義の文の依存)は #4526 のコメントに置く。

## 決定

1. **worker 用の指示の file の版は、repo の宣言から盤面が spawn のたびに作る。** 生成物は commit しない。どの workspace にも効く盤面の
   機能で、宣言の無い workspace では今と同じ。
2. **宣言は `.tidepool/worker-instructions.yaml` に置き、file の path と見出しの節の組で落とすものを名指す。** 名指せるのは指示の file の
   集合に入る md の regular file だけで(symlink を辿って書かない)、単位は見出しの節だけ。落とすだけで、文字列の置き換えも代わりの文も持たない —— worker の環境の事実
   (GitHub の口・network・権限)は盤面が自分の文で session ごとに言う。置き換えの文は verb が隠された session で偽になる。
3. **宣言が合わなければ workspace を Quarantine にする。** 名指した file や見出しが無い、宣言が読めない、範囲の外を名指している、の
   どれでも。壊れるのはほとんど保護ブランチの宣言で、task ごとに止めると同じ question が並ぶ(ADR 0274)。
4. **落とした版は task の checkout の file そのものを書き換えて作る(Claude も Codex も)。** Codex の worker は prompt の版とは別に
   指示の file を自分で開いて読み、Claude の CLI はサブディレクトリの file と `@import` を自分で辿るので、prompt に入れる版だけでは
   足りない。書き換えは task のブランチに運ばず、門で worker の変更として数えず、git の変更として見せず、worker が git で戻せない形に
   する。履歴から元の版を読むことは止めない —— 読めても指示として届いたことにはならない。
5. **書き換えは指示の保守役の spawn には掛けない。** 保守役は元の file を編集する役で、落とした版からは正しく編集できない。それ以外の
   すべての spawn に掛け、Interview の出題の head から読む経路にも掛ける —— 受験者に見えるものを実際の worker に見えるものと揃える
   (ADR 0448 決定8 を改める)。
6. **worker だけが要る skill は `.tidepool/skills/` に置き、盤面が自分の置き場から frontmatter を外した写しとして届ける。** 届け方は
   解錠の列(ADR 0448 決定7、#4060)と同じで、checkout には書かない。どのスコープ語にも「*」にも入らず、定義の `skills` が名前で
   名指したときだけ開く。worker が必要なときに自分で呼ぶもので、注入はしない(毎回要るものではない)。名指した skill が workspace に
   無ければ、注入の列と同じく (agent, workspace) の組を止める —— 名前でしか開かないので、名指しは在庫の主張である。他の skill と
   名前が重なれば workspace を Quarantine にする。
7. **`.tidepool/worker-instructions.yaml` と `.tidepool/skills/**` は指示の file の集合に入る(ADR 0448 決定2)。** `.tidepool/` 全体は
   入れない —— 保守役の例外を agent の定義に及ぼさない ADR 0448 決定3 を、#3759 の移設より先に崩さないため。
8. **spawn の記録に、使った宣言の版と落とした節(file の path と見出し)を残す。** 盤面が判定に使う tip の tree には元の file が
   残るので、tree から「worker が何を読んだか」を組み立てる人間には落とした節が見えたように映る(帰責の判事は
   worker が引用した文書だけを見て、届いた版は transcript に残るので、判事の材料は足さない)。ADR 0448 決定1 が線の信頼した版を残すのと同じ。

## 採らなかった案

- **worker 用の file(`tidepool.md` など)を repo が持ち、make で生成する** —— 生成と commit が人間の手順に残り、回し忘れると古い版が届く。
- **指示の file の中に目印(HTML コメント)を書く** —— 守りたい雛形の中に書くことになり、雛形の書き直しで消えても気づけない(fail-open)。
- **宣言を registry の欄に置く** —— 名指す見出しと同じ commit で変わらず、ずれる。
- **type ごとの宣言、`@tidepool` のスコープ語** —— 需要が観測されていない。どちらも宣言や語を足すだけで、既存の形を壊さずに後から足せる。
- **`.agents/skills/` に worker 用の skill を置く** —— 人間が手元で動かす session の skill の一覧に漏れる。ADR 0447 が退けた「worker 用の
  `/implement` の双子」は、盤面が持つ段取りの写しだった。ここで置くのは盤面が持たない repo の手順(verb で書いた起票の手順)で、別の話である。
