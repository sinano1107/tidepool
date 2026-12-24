# 盤面自身の ref の書き込みは、書く前に基準へ予告し、書いた後に畳む

**Status 追記: 決定2 の2択の畳みは、ref を読み返せたときに限る —— 読み返せなければ畳まずに投げ、2値の行を残して次の比較に畳ませる([ADR 0526](0526-an-unreadable-ref-is-a-git-tool-failure-no-ref-is-absent-while-another-is-unreadable-and-a-write-whose-read-back-failed-keeps-its-announcement.md) 決定4、2026-12-25、issue #3913)。**

**Status 追記: 決定2 の「保護ブランチの ff 先は人間が承認した tip か盤面が `commit-tree` で作った merge commit」は、purely-local では後者だけになる —— 着地は ff しない([ADR 0418](0418-a-purely-local-landing-never-fast-forwards-it-always-writes-a-merge-commit-whose-first-parent-is-the-old-protected-value.md)、2026-11-25、issue #3646)。予告と畳みの規則は変わらない。**

**Status 追記: 背景の「盤面が死んでも子の push は完走して写しを動かす(Mac で実測)」は偽になった —— 写しは盤面が push の後に別に書く(ADR 0052 Status 追記、#2827)ので、push の最中に死ぬと remote に載り、写しは旧い値に畳まれる。決定1・2 の予告と畳みの規則は変わらない([ADR 0401](0401-a-death-between-an-outside-write-and-its-record-needs-only-the-post-crash-minimum-fail-closed-no-wrong-record-and-a-named-exit.md) 帰結、2026-11-22、issue #3515)。**

**Status 追記: 決定3 の対象の列挙から registry の fetch と registry 到達性 quarantine の受理検査の fetch が外れ、決定4 の「盤面の ref の書き込みはすべてこの口を通る」は名前の場所の ref に限る(列挙の「registry の `update-ref`」も外れる)—— registry clone は workspace にならず、予告する基準を持たない。registry の fetch に「値を先に知る」形を残すかは決めていない([ADR 0377](0377-the-registry-clone-is-not-a-workspace-it-is-a-fixed-point-no-workspace-may-overlap-and-the-registry-floor-is-keyed-by-repository-identity.md) 決定1・8、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の「タスクブランチの写しは誰も読まず」と決定6 の「読み手はゼロになった」は偽になる —— PR が無いか未記録の根では、収束が写しを「盤面が最後に push した値」として読む。決定2 が写しの窓を無害とした論は「誰も読まない」でなく、名前の場所の ref を書くのは盤面だけであること(ADR 0356 決定1)に乗る —— ADR の読みで、測っていない。決定2 の畳みの規則と、決定6 の「見張りから外さない」は変わらない([ADR 0376](0376-convergence-reads-the-github-head-before-it-pushes-the-board-never-merges-outside-commits-itself-and-on-a-remote-backed-workspace-human-only-paths-enter-through-origin.md) 決定3、2026-11-15、issue #3178)。**

**Status 追記: 決定1・2 の「2値」は1回の書き込みの形で、落ちて残った行に次の予告が重なると行は3値以上になる。Quarantine の選択肢「基準へ戻す」は、ref がどの値とも違う行を、予告の前に行が持っていた値へ戻す。決定2 の「基準の行に入る値は pickup で撮った値と盤面が予告した値だけ」に、「失われた ref を諦めて基準へ戻す」が入れる今の値が足される([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定3・5、2026-11-15、issue #3178)。**

**Status 追記: 決定4 の走行中 / 休止中の2形は消え、名前の場所の merge は常に `merge-tree` + `commit-tree` + `update-ref` + worktree の追従([ADR 0356](0356-the-workers-bench-and-the-boards-record-are-different-git-directories.md)、2026-11-07、issue #2956)。**

**Status 追記: 決定5 の「落ちて残った2値行は次の pickup の全撮りで消えるに任せる」は [ADR 0351](0351-the-checkout-is-the-boards-territory-from-the-first-pickup-and-the-ref-baseline-never-breaks.md) 決定4 で「次の比較で ref が持つ側に畳む」に置き換わった(2026-11-02、issue #2911)—— 基準は切れないので全撮りは来ない。決定4 の口を通る書き込みに pickup の fetch・park・タスクブランチの作成・checkout、release の merge back の fetch、読む場所の fetch・park が加わる(同 決定3)。**

**Status 追記: 決定4 の口を通る書き込みに、盤面自身の checkout(HEAD の移動 —— 後始末と quarantine 受理の merge back の帰り先、休止位置)が加わる([ADR 0345](0345-a-teardown-step-is-idempotent-or-skipped-from-the-record-and-the-boards-own-head-move-goes-through-the-ref-gate.md) 決定2、2026-11-01、issue #2889)。基準に HEAD の行を持ち、予告→checkout→畳む。**

**Status 追記: Considered options の「落ちた後に書けたかは GitHub の PR では分からない」は狭まった —— merge した名義を読めば盤面自身の merge は見分けられる(ADR 0265 決定5)。予告の形は ref の書き込みに残る**

2026-10-13 の grilling(issue #1848、発端は #1841 の実装で見つかった #1846)で決定。ADR 0064 決定4 は、盤面が
session の最中に同じ checkout の ref を書いたとき、**書いた後に**基準(pickup で撮った全 ref のスナップショット)の
その行だけを撮り直して「盤面がやった」と説明する。git の書き込みと DB の書き込みは1つにできないので、撮り直す前に盤面が
落ちると説明が失われ、再起動後の後始末が盤面自身の push を worker の違反と読む(#1846)。説明が足りない形も同じ族である
(#304 / ADR 0081)。盤面の git は `execFileSync` で、kill -9 / OOM / 電源断で盤面が死んでも子の push は完走して写しを
動かす(Mac で実測)。書く箇所の表と窓の実測は #1848 に置く。

## 決定

1. **予告→書く→畳む。** 盤面が session 中に ref を書くときは、書く前に基準のその行を `<old>|<new> <refname>` の2値に
   し、git を書き、書いた後に1値へ畳む。比較は2値のどちらとも一致で通す。書く前に新しい値を知らない書き込みはしない。
2. **畳みは ref を読み返した2択である。** `new` と一致すれば `{new}`、違えば `{old}` に戻す。読み返した値を基準に入れる
   ことは無く、基準の行に入る値は pickup で撮った値と盤面が予告した値だけである。窓で worker が偽造して通るのは盤面が
   書こうとした値そのものだけで、どの箇所でも無害(タスクブランチの写しは誰も読まず — ADR 0242、保護ブランチの ff 先は
   人間が承認した tip か盤面が `commit-tree` で作った merge commit、fetch の予告は原本が言った値)。ADR 0064 決定4 の「成功したときにしか撮り直してはならない」は
   この規則に置き換わる —— 失敗時も畳むが、迎え入れる値は無い。**基準を読む側はすべて2値のどちらとも一致で通す** ——
   解放時の比較だけでなく、着地の帯域外判定(ADR 0103 決定1 の「記録した保護ブランチの位置」)も同じ。落ちて残った2値行
   の上で人間が merge question に答え直したとき、帯域外と読んで quarantine に落とすのは、この決定が消そうとした誤検知
   そのものである。
3. **fetch は値を先に知る形に分ける。** `ls-remote` で sha を知って予告し、その sha を fetch し(`refs/` には書かない)、
   `update-ref` で写しを書く。網は1往復増える。対象は registry の fetch、収束の保護ブランチの fetch、registry 到達性
   quarantine の受理検査の fetch。
4. **口は1つで、新しい値を引数に要求する。** 盤面の ref の書き込みは**すべて**この口を通る —— push・fetch・ff / merge・
   fork 元への追いつき・publish・registry の `update-ref`・後始末と quarantine 受理の merge back。merge は走行中も休止中も
   `merge-tree --write-tree` → `commit-tree` で merge commit を**書く前に**作り(ADR 0103 決定3 の plumbing)、ref の
   動かし方だけが2つある: 走行中は `update-ref`(worker の作業ツリーに触れない)、休止中は `merge --ff-only <その sha>`
   (checkout ごと動かす。reset の手当ては要らない)。conflict は merge-tree の段階で分かるので中断状態は残らず、dirty な
   ツリーは ff が拒んで何も残さない。
   (2026-10-13 に #1871 で書き直し。旧文は「checkout を動かす書き込み(休止中の merge・受理の merge back)は session 中に
   起きえないので口を通らず説明も持たない —— 次の pickup の全撮りが基準を作り直す」だった。基準の読み手は解放時の比較だけ
   ではなく着地の帯域外判定(ADR 0103 決定1)もあり、後者は次の pickup を挟まずに読む —— 直列の2件目の merge 回答は
   1件目の着地の直後に来る。「読み手が無い行だけ外す」線は読み手の列挙になり、ADR 0064 決定1 が退けた形である。)
5. **落ちて残った2値行は、次の pickup の全撮りで消えるに任せる。** 残っている間に通るのは `new` への移動だけで無害。
6. **タスクブランチの写しは見張りから外さない。** 読み手はゼロになった(ADR 0242)が、窓そのものが消えるので外す動機が
   無く、外せば ADR 0064 決定1 の「列挙は黙って古くなる」への例外になる。

## Considered options

- **今の形のまま、落ちるたびの誤検知を引き受ける**(ADR 0064 決定3 の線) — 決定3 の「30秒」は動かしたのが人間自身の
  場面の見積りで、ここでは `origin/task/<別の id>` を名指しされた人間が盤面の push を推理する。Pi は無人である。
- **写しは原本と照合する**(後始末で `ls-remote`) — 写し4箇所しか覆わず、後始末が網に出て、worker が fetch / push
  できないことが前提に入る(github.com が `allowed_domains` に無いことは未検証)。
- **fetch に「どんな値でも」を予告する** — 保護ブランチの写しの偽造が基準に入り、ADR 0064 が閉じた潜在バグが戻る。
- **休止中の merge は口を通さず、次の pickup の全撮りに任せる**(2026-10-13 の初版が採った形) — 「merge の綴りを増やす」
  が理由だったが、走行中の plumbing をそのまま使い最後の1手だけが違うので綴りは増えない(#1871 の実測)。
- **帯域外判定の記録を基準と別に持つ** — 帳簿が2つになり、それぞれに落ちる窓ができる。
- **休止中だけ書いた後に ref を読み返して基準へ写す**(PR #1873 が一時的に採った形) — 決定2 の例外になる。
- **起動時に2値行を畳む** — 機構が1つ増え、残っても無害。
- ADR 0241 が退けた「作る前に作成中を記録する」との違い: 2値行は消し忘れうる印ではなく(次の全撮りで必ず消え、残っても
  無害)、落ちた後に書けたかは ref を読めば分かる(GitHub の PR と違う)。

## 帰結

- ADR 0064 決定4 に Status を追記した。決定1〜3・5〜7 はそのまま。ADR 0066 決定4(publish の N 本)は予告 N 行として
  同じ口を通る。
- #1846 は、この窓を塞ぐ実装 PR が併せて閉じる。
- 決定4 の書き直しで、ADR 0103 決定3 に Status を追記した。保護ブランチの休止中の merge は #1871、merge back は
  #1874(#1871 に blocked-by)が実装する。
