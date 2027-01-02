# worker が従う指示の file は、信頼できる書き手が書いた版だけである —— spawn の線が checkout の中身を確かめ、指示の file を変えてよいのは指示の保守役だけ

**Status 追記: 決定4 の戻す先に足す —— 系譜に信頼できる版が無く差分の始点の版へ落ちるとき、その path が機械的な merge で conflict していれば、保護ブランチの版へ戻す([ADR 0561](0561-a-task-diff-starts-from-the-mechanical-merge-of-every-board-vouched-value-the-tip-contains-not-from-the-nearest-one.md) 決定5、2027-01-02、issue #5897)。**

**Status 追記: 決定2・3 の決まりは、線・門・分解に当たる前に spawn の prompt でも伝える —— checkout に書く worker(work)と、分解で仕事を渡せる worker に、集合に当たる path・変えてよいのは指示の保守役だけであること・registry の保守役の名前・保守役でない worker の checkout では書けないことがあり、人間の答えでは書けるようにならないことを、どの Harness でも同じ文で言う。保守役が走らせる work には、自分が変えてよいと言う。決定8 の木には出さない(2027-01-01、issue #5751)。**

**Status 追記: 決定6・7 に例外を足す —— 解き手の merge で conflict した注入の skill と Codex の root の指示の file は、checkout の版でなく書く先の側の版(線が確かめた HEAD の版)から届ける([ADR 0536](0536-instructions-the-board-delivers-itself-come-from-the-write-target-side-when-the-merge-conflicted-them.md)、2026-12-28、issue #5269)。**

**Status 追記: 決定7 の注入の列の線「必ず読むものは注入する」は、「呼ばれなければ困ると定義の著者が判断したものを注入する」に改める。本文での名指しは呼べることだけを約束する([ADR 0513](0513-naming-a-skill-in-a-definition-body-promises-only-that-it-can-be-called-and-the-author-injects-what-must-not-be-skipped-including-tidepool-skills.md)、2026-12-18、issue #4841)。**

**Status 追記: 決定7 の写しを届けた名前の元と同梱の skill は、Claude では `skillOverrides` の `off` で閉じる(`Skill(名前)` の deny は写しも塞ぐ)** ([ADR 0501](0501-claude-closes-the-skills-its-allowlist-closes-with-a-skill-override-not-a-deny-and-the-init-surface-check-observes-the-skill-surface.md)、2026-12-15、issue #4597)。

**Status 追記: 決定7 の解錠の列は、盤面が写しとして届ける skill をすべて名指す列になる(`.tidepool/skills/` の skill を含む)。写しは許す鍵から `disable-model-invocation` を外した frontmatter を持ち、元はその Harness が読む置き場と `.tidepool/skills/` に限る。「名前が checkout に無ければ記録する」は、どの置き場にも無ければ組を止め、ある Harness の置き場に無いだけなら記録する形に改める。Codex にも写しを届ける** ([ADR 0497](0497-the-unlock-column-names-every-skill-the-board-delivers-as-a-copy-each-harness-copies-only-from-its-own-places-and-tidepool-skills.md)、2026-12-14、issue #4597)。

**Status 追記: 指示の file の集合(決定2)に `.tidepool/worker-instructions.yaml` と `.tidepool/skills/**` が入る。指示の保守役でない worker には、workspace が宣言した節を落とした版を checkout の file そのものとして渡し、決定6 の Codex への注入もその版を読む。決定8 は改める —— 出題の head から読む受験者の指示の file にも同じ除去を掛ける([ADR 0493](0493-the-board-gives-a-worker-the-instruction-files-with-the-sections-the-workspace-withholds-removed-and-worker-only-skills-live-in-tidepool-skills.md) 決定2・4・5・7、2026-12-12、issue #4526)。**

**Status 追記: 決定4 の rework の文は、ターンが走った spawn に渡ったときだけ渡ったとみなし、それまでは次の spawn へ持ち越す([ADR 0487](0487-a-zero-turn-session-did-not-run-for-the-sessions-after-it-the-exit-records-whether-a-turn-ran-and-unknown-leans-toward-telling-the-worker.md) 決定3、2026-12-10、issue #4406)。**

**Status 追記: 決定4 ①に足す —— ①の解放は完了の解放と同じく門の tip だけを残し、答えの時点で tip が動いていれば、信頼できない entry が残るかどうかに関わらず question を閉じて task を queue へ戻し、次の pickup の spawn line と完了の門に掛ける。実装が持っていた「動いた tip で判じ直して question を立て直す」形は退く([ADR 0483](0483-a-completion-stopped-for-instruction-approval-releases-like-a-completion-and-a-moved-tip-goes-back-to-the-queue.md) 決定1・2、2026-12-10、issue #4203)。**

**Status 追記: 完了の門(決定3 の保守役の門と決定4 ①)は、その task が変えた skill と command の frontmatter を盤面の許す鍵の集合でも検査し、違反なら ①の question より前に完了を拒んで worker に返す。決定7 の写しは frontmatter を外して作る(鍵を残さない)** ([ADR 0472](0472-a-checkout-skill-reaches-the-worker-only-when-its-frontmatter-carries-keys-the-board-allows.md)、2026-12-09、issue #4339)。

**Status 追記: 決定5 の「置き換えは解放の前に盤面が元に戻す」は置き換わる —— read-only 保証を運ぶ type の解放はタスクブランチに何も運ばないので、置き換えは戻さず、解放は checkout を置き換えた tree と比べて、盤面が書いたものを read-only の残り物に数えない([ADR 0463](0463-a-release-of-a-type-carrying-the-read-only-guarantee-carries-nothing-to-its-task-branch-and-records-what-it-left.md) 決定1〜3、2026-12-06、issue #4286)。**

**Status 追記: 決定4 の「approve は (path, blob) を承認済みにし、同じ workspace で同じ (path, blob) に当たる止まりをすべて通す」は改める —— 承認は版を最後に書いた commit に掛かり、一緒に通すのは同じ commit を運ぶ止まりだけである。決定3 の「人間名義の commit と承認済みの blob」と保守役の門の記録も commit に掛かり、「それ以後書き換えられていない」は同じ中身の書き戻しを新しい書き手の版とすることで満たす。決定1 の書き手は、盤面が作って記録した merge だけを親の書き手へ通し、それ以外の merge commit は merge 自身を書き手とする([ADR 0454](0454-instruction-file-trust-binds-to-the-commit-a-human-saw-not-to-its-content-and-only-board-made-merges-pass-a-writer-through.md) 決定1〜4、2026-12-02、issue #4132)。**

2026-11-28〜29 の grilling(issue #4046、#4038 / ADR 0446 の派生)で決定。Claude の worker は `--setting-sources project` で起動し、task の
checkout の CLAUDE.md と skill を CLI がそのまま読む。checkout は、再実行なら自分の `task/<id>` の tip、子なら決着していない祖先の work
branch にある。前の worker が commit した文が、後続の worker に正当な指示の顔で届く(code の読み。表は #4046 のコメント)。

読み込み元を checkout から切り離す形(全 worker を盤面が組む user 層で起動する)は、サブディレクトリの CLAUDE.md や rules を整えた repo で
全 spawn の判断を普段より悪くする。なので CLI の読み方は変えず、checkout にある指示の file が信頼できる書き手の版であることを spawn の前に
確かめる。ADR 0362 決定3 はこれらを「tidepool 自身の task が正当に編集する review の主題」としたが、盤面の worker が編集した記録は無く、
ADR 0446 決定3 が足した軸「後続の worker に届く」はこれらにも当たる。

## 決定

1. **spawn の線: checkout の指示の file は、その spawn にとって信頼できる書き手の版でなければならない。**
   - 誰にとっても信頼できるのは、木が分かれた時点の保護ブランチの版(task の tip と保護ブランチの tip の merge-base)・人間名義の
     commit・人間が承認した blob・盤面が戻す commit(戻す先は信頼できる版)。指示の保守役(決定3)の spawn では、指示の保守役の task が
     書いた変更も入る。
   - 書き手は git の author 欄でなく、盤面の記録(どの task のブランチで、どの門を通ったか)から引く。
   - 再実行も同じで、自分の前の session が書いた変更も、書き手が信頼できなければ止まる。
   - 線は床で、CLI に読ませる前に掛ける。読む位置を checkout と同じ時点にするので、コードと指示の時点は食い違わない。
   - 線が信頼した版(merge-base の sha と、通した承認)を spawn の記録に残す —— 後から何に従ったかを辿るため。
   - 書き手が信頼できない変更は、後続の worker に指示として届かず、checkout の file として残るだけである(issue の2つ目の問い)。
2. **指示の file の集合は1つで、完了の門と spawn の線が同じものを数える。**
   - 深さを問わない basename `CLAUDE.md`・`CLAUDE.local.md`・`AGENTS.md`・`AGENTS.override.md`、`.claude/skills/**`・`.agents/skills/**`・
     `.codex/skills/**`・`.claude/rules/**`・`.claude/commands/**`、checkout にあるどの版の CLAUDE.md が `@import` する file でも(盤面が辿って数える —— 未承認の CLAUDE.md が足した取り込みの先も
     同じ question に出すため)、
     workspace が宣言する指示の path(registry の workspace の entry ごとの欄で、その workspace だけに効く)、そのどれかの tree でない entry。
   - workspace の指示の path の列から外すのは危険な値の門を通る(`human_merge_paths` と同じ)。
   - この集合は ADR 0362 の人間しか書けない形に入り、指示の保守役でない Claude の worker には Edit を deny する(早めに知らせる面で、床は
     決定4 の門)。Codex には path ごとの書き込みの許可が無く、apply_patch の書式を盤面が解けば版ごとに追う写しになるので、門だけに任せる。
   - CLI の版を上げるたびに、project 層が読む file の種類に増減が無いかを確かめる —— 列挙から漏れた種類は線をすり抜ける。
3. **指示の file を変えてよいのは、registry の agent 定義が宣言する指示の保守役だけである。**
   - 宣言は危険な値の門を通る。Merge ダイヤルは問わない —— `external` でも merge には人の手か持ち主の選んだ自動化が要る。
   - 保守役の門が通した entry は、それ以後書き換えられていない限り、祖先のどの門と purely-local の取り込み(ADR 0371 決定5)も通す。
     人間名義の commit と承認済みの blob も同じ。
   - 指示の file の形に触れる PR は、ダイヤルに依らず merge question に倒れる(issue の3つ目の問いへの答え —— 判定は path)。
   - 例外は `.claude/agents/**` と settings には及ばない(ADR 0446 決定3 のまま)。
4. **線・門・分解に当たったら、拒まず承認 question に変える(ADR 0002 の形)。** 通すか戻すかを決めるのは人間で、戻す作業は盤面がする。
   - 当たるのは、①保守役でない worker の完了の門(その task 自身の差分)、②spawn の線で、その task のブランチにある変更(自分の前の session が書いたものと、子孫が
     merge back したもの)、③spawn の線で、祖先のブランチにある変更、④保守役でない agent への decompose で系譜に信頼できない変更があるとき。
   - 答えは approve・戻して進める・作り直させる。approve は (path, blob) を承認済みにし、同じ workspace で同じ (path, blob) に当たる
     止まりをすべて通す。戻して進める(①②)は、盤面がその path を直前の信頼できる版(系譜の中で最後に信頼できる書き手が書いた版、無ければ分かれた時点の
     保護ブランチの版)に戻す commit を盤面の名義で書き、完了を通す/spawn
     する。作り直させるは、①②では戻す commit を書いて worker を再開させ、③では分解の判断ごと abandon して親を計画に戻し、④では
     子を作らず親を計画に戻す。③④には「戻して進める」は無い(戻す対象がその task のブランチに無い)。
   - 作り直させるときの文は盤面が組む —— 書いてはいけない path と理由、その path を変えずに目的を果たすこと、どうしても要るなら
     escalate してよいこと、③④では割り当て直せる保守役の名前(`assignable_to` の外の保守役は、割り当てると承認 question になると
     添える)。人間は答えに任意の comment を添えられ、盤面の文の後に逐語で渡る。
   - question は path・書いた task・commit・差分を名指し、中身が同じで path だけが変わった指示の file は移動として示す。移動を含む
     question には「戻して進める」を出さない —— 中途半端な状態を作るだけだからである。移動も自動では通さない —— サブディレクトリの
     CLAUDE.md は効く範囲が、skill は効くかどうかが、場所で変わる。
   - 止める単位は task。worker は判断しない。①は未 commit の検査の後に掛け、worker には今の成功の応答を返す。①では tip を `task/<id>` に書き、task を承認待ちで止め、session と slot を解放する ——
     worker への応答は今のままで、worker は待たない。
5. **review type の task(完了時レビューと RCA を含む。出題の監査は面接室の木として決定8 に従う)は線に掛けず、作業ツリーの信頼できない指示の file を、spawn の前に直前の
   信頼できる版に置き換える。**
   - 置き換えた path だけを、変更後の版は diff で読めると1文で知らせ、0件なら文を入れない。起動は常に project 層。
   - 置き換えは解放の前に盤面が元に戻す —— review の解放の退避が置き換えた版を commit すれば、review のブランチが独自の commit を持つ
     (ADR 0053)。
   - read-only でも盤面には書く —— RCA は承認の要らない Knowledge を書き、レビューの判定は学習のラベルになる。
   - 書き込める付帯子(work と記憶の修理子)は線に掛かる。
6. **Codex には、盤面が checkout の root の `AGENTS.md` / `AGENTS.override.md`(線の後)を、ADR 0326 の user turn の盤面の文の後に
   持ち主の印を付けて置く。** project の trust が無いと Codex は読まず、trust は `-c` で渡せない。skill は今の `@workspace` のまま。
7. **skill は agent 定義の2つの列で扱う。**
   - 解錠の列: `disable-model-invocation` の skill を、frontmatter を外した写しとして盤面所有の置き場から呼べるように届ける。checkout
     には書かない。名前が checkout に無ければ何も届けず記録する。
   - 注入の列: 本文を spawn 時に盤面が prompt に入れる。必ず読むものは注入する(ADR 0180)。無ければ (agent, workspace) の組を止める —— 組の単位で止める機構は新しく作る(その組の pickup を止め、組ごとに question を1つ立て、fetch して検査し直して解く)。
   - 2つの列は重ねず、どちらの名前も `skills` に入っていなければならない。#132 の「装備は作らない」は注入の列について覆る —— 痛みが
     無いという理由は ADR 0447 の実装専門の agent で崩れた。
   - 定義本文は skill を `{{skill:<名前>}}` で書き、盤面が spawn 時にその Provider で呼べる名前に展開する。`skills` に無い名前は
     registry の書き込み(WebUI・管理 MCP)と読み込みで拒む。
8. **Interview の面接室の木(root・監査・受験者)は、この仕組みの外に置く。** 面接室は着地せず、受験者は記憶を書かない。root が組み
   監査が判定した出題の head が受験者の環境のすべてで(ADR 0276 決定2)、受験者はそれをそのまま読む。subagent 定義も出題の head から
   読む(#4047)。受験者の注入の列の skill が head に無ければ、その受験者を止めて人間に知らせる。

## 退けた形

- **全 worker を、盤面が保護ブランチから組む user 層で起動する** —— 特例は消えるが、サブディレクトリの CLAUDE.md と rules が全 spawn に
  届かず、それらを整えた repo の判断を毎回悪くする。
- **ADR 0362 決定3 のまま review の主題に残す / 人間が merge する path に足すだけ** —— 着地の前に子と再実行が読み、着地すれば正本になる。
- **保守役の変更なら名指されていない子にも読ませる** —— 人間がまだ見ていない文を、別の agent が指示として読む。
- **例外を authority に結ぶ** —— authority は task ごとの決裁権で、「指示文を書く職能」は agent の性質である。
- **レビュアーと RCA をその場面だけ user 層で起動する** —— 起動の形が2つになり、サブディレクトリの CLAUDE.md も届かない。置き換えと
  1文で同じ守りが得られる。
- **レビュアーと RCA に未承認の版をそのまま読ませる** —— Knowledge の書き込みが人間の merge を経ずに後続の全 worker へ届く。
- **指示の file だけを先に保護ブランチへ着地させる** —— 系譜の途中を部分的に着地させる機構が要り、人間が見る差分は承認と同じ。
- **受験者の指示の file を、root が読む workspace の保護ブランチの版に置き換える** —— 監査が判定した環境を盤面が書き換える。
- **解錠した skill を作業ブランチに書く / 本文を registry の定義に写す** —— 前者は差分に混ざり、後者は vendored skill の写しがずれる。

## 派生

- Status 追記: ADR 0291、ADR 0326、ADR 0335、ADR 0362 決定2・3、ADR 0371 決定5、ADR 0446 決定1・3・射程の境界、ADR 0447 決定2。
- subagent 定義を読む時点を木が分かれた時点に揃えるかは #4038 に渡す(ADR 0446 決定6 の止め方と一緒に決める)。
- tree の外を指す link と `@import` の先は tree の差分に現れず、線で確かめられない。#4051 が持つ(この grilling の途中で決めた「外を指す
  link は届けない」は、読み込み元を差し替える形が前提だった)。
- issue の実測2(plumbing)は置かない —— 線と門は tree の差分で判じ、結果で直し方が変わらない。
- 解錠の届け方(`--plugin-dir`)と、保守役が各形を実際に書けるか(ADR 0038 の追記: `acceptEdits` と `.claude/`)は受け入れで実測する
  (binary の読みは #4046 のコメント)。
- 実装は `/to-spec` → `/to-tickets`。

## 追記(2026-11-29 の grilling、issue #4049 / ADR 0449)

決定の「read-only でも盤面には書く —— RCA は承認の要らない Knowledge を書き」は、ADR 0449 決定1 で AI の Knowledge が candidate で始まり、
承認前は書き手の親の部分木にだけ届く形に改まった。それでも RCA を線に掛ける判断は変えない —— 部分木の中にはすぐ届き、レビューの判定は
学習のラベルになる。
