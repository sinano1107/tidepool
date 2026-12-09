# 着地は運ぶ前と記録を書く前に名前の場所の全 ref を基準と比べる —— 受理が見せていない移動を受け入れる穴は、人間の内容の扉の設計に渡す

**Status 追記: 決定6 の保存の問いは決着した —— 門の tip は `task_completed` が持ち、盤面の ref の書き込みは event に残る([ADR 0478](0478-the-baseline-only-compares-the-current-value-and-past-facts-are-written-as-events-in-the-transaction-where-they-happen.md)、2026-12-10、issue #3156)。**

**Status 追記: 下の追記の「対象が無くなる」は、削除の扉が残す根についての文である。扉が registry の commit を待つ間に登録・完了した task は、扉の transaction の後に、基準の行の無い名前の着地の候補になりうる。決定1 の末尾の経路は消さずに残す(issue #3322 の窓、2026-11-27、issue #3895)。**

**Status 追記: 決定1 の末尾「基準の行が無い workspace(削除して再登録した後に、PR の根・hold した根・断念した根が残る)」は対象が無くなる —— 削除の扉が、通すときにその名前の着地が終わっていない完了 task の着地を終える([ADR 0421](0421-the-delete-door-ends-the-landing-of-every-completed-task-it-leaves-under-the-name-and-refuses-while-the-board-still-has-something-to-carry.md) 決定1、2026-11-26、issue #3890)。**

**Status 追記: 決定1 の例外「取り残された子の告知は比べずに書く」は対象が無くなる —— 告知は ref を読まなくなった([ADR 0413](0413-the-notice-of-a-blocked-root-does-not-count-its-children-and-the-row-and-the-task-say-why-a-child-does-not-run.md) 決定1、2026-11-24、issue #3703)。**

**Status 追記: 決定1 の比較が git の失敗で読めないときも、根ごとの失敗ではなく、その workspace の Quarantine で止まる。立てるのは ref 検査そのもので、2つの merge の tick も同じである([ADR 0403](0403-a-landing-roots-failure-always-reaches-a-human-and-an-unreadable-resource-stops-once-on-its-own-axis.md) 決定4、2026-11-23、issue #3554)。**

**Status 追記: 決定1 の例外「hold・断念の head の記録は比べずに書く」は、回答の時点から question を立てる時点へ移る —— 断った内容は question を立てた時点の tip で、それは着地で運ぶ値ではなく人間に見せたものの記録なので、基準と比べずにタスクブランチの値を読む(昇格失敗の question は ref 検査の失敗からも立つので、比べると読めない)([ADR 0394](0394-a-merge-question-carries-what-it-asks-about-an-answer-executes-only-on-that-and-a-hold-or-abandon-declines-that-through-one-record.md) Consequences、2026-11-21、issue #3402)。**

**Status 追記: 決定1 の「基準の行そのものが無い workspace では、着地が pickup と同じ手続きで最初の撮りをする」には確認が掛かる —— 基準の行を持つ workspace が全部、引けて基準どおりであるときだけ撮る。止まったときに Quarantine が立つのは欠けた名前の側で、出口はそこにある。「残る穴と根」の受理の穴は閉じる —— 受理は全 ref が基準と同じであることを確かめ、全撮りをしない([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定1・7・13、2026-11-15、issue #3178)。**

**Status 追記: 決定7 の3手(retry が拒まれる → Quarantine に回答 → もう一度 retry)は無くなる —— 文面は名前の場所での手の merge を求めず、作業台の path とそこで打つ merge を言い、答え直した回答がその tip を取り込む。人間は名前の場所の ref を動かさないので、決定1 の比較に当たらない。ADR 0242 決定4 の「捨てる」手順は作業台の merge commit に替わる。「残る穴と根」が #3158 に渡した扉のうち、人間が書く場所と取り込みはここで決まった([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定1・2・10・11、2026-11-15、issue #3178)。**

2026-11-11 の grilling(issue #3151、#3147 の派生)で決定し、翌日、同じ grilling の見直しで縮めた。ADR 0351 決定2 は「基準は切れない」を
pickup と解放の2つの時点の比較に載せたが、名前の場所の ref を読んで運ぶ操作はその外にもあった。着地の収束は比べずに今の `task/<id>` を
push し、Quarantine も回答も無いまま PR に届く —— poll は収束を pickup より先に走らせるので、pickup の比較が気づくのは push の後である。
Quarantine の受理は比べずに今の `task/<id>` を merge back し、全撮りで基準を上書きする —— 別の理由で立った Quarantine に回答すると、
門を通っていない commit が親のブランチに入り、本文には移動が出ない。どちらも実測した(表は #3151 のコメント)。

最初の版は、比較を名前の場所を読む全操作の最初に置く規則と、受理が「見せた値」だけを受け入れる層まで決めた。見直しで、その規則と層は
既存の決定と食い違い(下の「退けた形」)、未決の点を多く残すと分かったので取り下げた。決定の番号は引用先として残す。

## 決定

1. **着地が名前の場所の ref を読んで、運ぶか書き込みを決めるとき、その読みは、同じ同期区間の頭で全 ref を基準と比べた後のものに限る。**
   await をまたいだら比べ直す(確かめた値を await の後に運ぶのは構わない)。ref の読みから決まる書き込みはどれも対象で、次は例で
   ある: 運ぶ手(push、local 着地の merge、追いつきの merge)、event(`nothing_to_land` / `landing_finished` / `landing_deferred`)、
   question の登録と引退(失敗 question、local merge question、断念・hold した根の問い直し)、GitHub の merge とキューの取り下げを決める
   積み残しの読み(PR の merge の回答と無人 merge の tick)、根かどうかを決める lineage の読み。比較器は pickup と同じ1つ、範囲は全 ref
   (ADR 0351 決定2、ADR 0064 決定1)。比較が落ちた根は、その回 workspace の Quarantine で止まる —— ref を読んだ根は門が閉じていても
   同じで、「門は quarantine より先に読む」(ADR 0241 決定3)はこの場合に限って譲る(ref を読まずに門で返る、親の無い断念・hold の根は
   今どおり門で待つ)。tick で落ちた PR はキューに残す(ADR 0229 決定1 の残し方)。動いた ref は、新しく立つ Quarantine の理由が名指し
   する。既に開いていれば question は増えず、回答の拒否文が名指しする。着地は人間の内容の入口ではないので、着地が読む ref の帯域外の
   移動は違反で、新しい状態を足さずに今の Quarantine で止まる(走っている session は止めない。受理は session が終わるまで拒まれる)。
   比較は、盤面が落ちた後に残った2値行を ref の側へ畳むので、tick と回答の経路でも基準を書く。
   - ref を読まない手は対象でない: GitHub の PR の状態の観測と、GitHub が報告する PR の head(ローカルの ref ではない —— ADR 0242 決定1)。
     同じ読みを使う表示と扉(着地を待つ task の数え上げ、削除の扉)は着地ではないので、ここでは変えない。
   - 例外は2つで、比べずに書く: hold と断念の head の記録(何も運ばず、head が読めなくても hold を拒まない今の振る舞いを保つ)と、
     閉じた PR の下に取り残された子の告知(何も運ばない1度きりの知らせで、やり直しが無い —— 比較で落とすと失われる)。
   - workspace の Quarantine が開いているだけでは、local 着地と PR の merge の回答は今どおり拒まない(ADR 0289 決定2)。tick と retry も
     今のコードどおりである(retry は、運ぶ内容があって門が開いていれば Quarantine で拒まれる)。比較は Quarantine の有無によらず走る。
   - 基準の行そのものが無い workspace(削除して再登録した後に、開いた question もキューの行も持たない PR の根・hold した根・断念した根が残る)では、着地が pickup と同じ
     手続きで最初の撮りをする(ADR 0351 決定2)。違反として止めると出口が無い: 受理は行を作らず、pickup は収束の後にしか来ない。再登録
     した checkout をそのまま信じるのは最初の pickup と同じで、今は止まる local 着地の回答が通るようになる。ADR 0103 決定1 の
     「行が無いときも不一致」は、基準はあるがその ref の行が無い場合に限る。
   - pickup・解放・verb・受理ほかの読み手の比較の置き場所は、ここでは変えない。
2. (決定1 に畳んだ)運ぶ値も、記録を決める読みも、決定1 の同じ同期区間の比較が縛る。push の後の積み残しの読み直し(ADR 0241 決定7)は
   残り、それも決定1 に従う。
3. (取り下げ)受理は比べてから、見せた移動だけを受け入れる。
4. (取り下げ)見せた値を書くのは、名指しの文が人間に届く2箇所だけ。
5. (取り下げ)完了の門を通った `done` の task の `task/<id>` は、届いていない内容を落とす移動を見せた後でも受理しない。
6. (取り下げ)門の tip を基準の行と別には記録しない。保存の問いは #3156 が単独で持つ。
7. **着地の拒否文は、手の書き込みが確認の question を経ることを告げる。** 積み残しの merge back、追いつきの conflict、local 着地の
   conflict、外の push が落とした内容(ADR 0242 決定4)の文面に従った手の merge は ref を動かすので、retry や回答し直しは決定1 の比較に
   当たり、workspace の Quarantine を1枚経てから、もう一度 retry が要る。今は retry と、次の pickup で立つ Quarantine の2手で、それが
   「retry が拒まれる → Quarantine に回答 → もう一度 retry」の3手になる —— 比べずに運んでから気づくのをやめる費用として払う。
   ADR 0242 決定4 の「捨てる」手順は、名前の場所の HEAD が保護ブランチに居る(ADR 0356 決定1)今は `reset --hard` がローカルの保護
   ブランチを動かすので、文面を直すときに手順ごと直す。

## 残る穴と根

受理の穴は残る: Quarantine が開いている間に動いた ref は、見せられないまま受け入れられ、merge back で親のブランチへ運ばれる。根は、人間が
書いた内容を記録に入れる正規の扉が無く、Quarantine の受理 —— 故障の封じ込めの解除 —— がその入口を兼ねていることである。手で書かせる
決定(ADR 0064 決定7、ADR 0239 帰結、ADR 0240 決定4、ADR 0242 決定4 ほか)は、名前の場所が盤面の記録になる(ADR 0356)より前のもので、
回答は意図を運ばない。受理だけを直すには、意図した修理と誤操作を意図を知らずに見分けることになる。扉の設計は #3158 で、門(#1879)の
前に置く。「門を通った内容を回答1つで落とせない」をその要件として渡す。

## 退けた形

- **比較を、名前の場所を読む全操作の最初に置く**(最初の版の決定1・2)—— 「最初に」は名指しした操作の中でも成り立たない: pickup は
  比較の前に述語と面接室の開きが ref を読み(ADR 0329 追記 決定10)、解放は比較の前に自分の ref を読み書きする(ADR 0064 決定5、
  ADR 0369 決定7)。verb は比べないと決めてあり(ADR 0359 決定4)、一覧の外の読み手が 10 箇所以上あった。読み手の全件は #3158 に置く。
- **受理が見せた値だけを受け入れる**(同 決定3・4)—— 見せた値は workspace の行の2つ目の帳簿になる(ADR 0137 決定3 が状態を question に
  寄せ、ADR 0243 が2つ目の帳簿を退けた)。同時の回答に守りが無く、見せた値の形・寿命・比較の位置が決まらない。
- **内容を落とす移動を述語で拒む**(同 決定5)—— 祖先で測ると盤面自身が指示する巻き戻し(ADR 0242 決定4)を拒み、届いたかで測ると
  回答2回で抜けられ、path の差し替え(ADR 0351 決定7)は測れずに拒む。
- **受理の範囲から `done` の task の `task/<id>` を外す** —— ADR 0240 決定4 の手の merge は帰り先に書き、帰り先は `done` の work で
  ありうる。
- **受理の merge back を門の tip に固定する** —— 門の後に子孫から届いた内容を落とす。
- **収束が workspace ごとに回の最初に1度だけ比べる** —— 収束は根を順に処理して GitHub の await をまたぐので、後の根の読みと記録は比較の
  後に動いた ref から決まりうる。ref を読まない根(閉じた PR の観測)まで止める。
- **着地が運ぶ読みの直前で、読む ref だけを比べる** —— 着地は運ぶ前に、今の ref から `nothing_to_land` / `landing_finished` を1度きりの
  event として書く。運ぶ手前だけ守ると、比べていない ref で決めた記録が残る。

## 影響

- Status 追記: ADR 0351 決定2・7、ADR 0064 決定6、ADR 0073、ADR 0103 決定1・4、ADR 0105 決定2、ADR 0225 決定2、ADR 0229 決定1、
  ADR 0231 決定3、ADR 0240 決定4、ADR 0241 決定3、ADR 0242 決定1・4、ADR 0265 決定3・6、ADR 0289 決定2・3、ADR 0366 決定4、ADR 0369 決定3。
- GLOSSARY.md: Quarantine(契機と、受理に残る穴)、Branch discipline、着地、Workspace。
- 実装の spec は #3166(元の issue は #3151)。ADR 0369 の実装(#3152)とは受理のコードを共有しなくなった。spec で実測する点(収束ごとの比較の費用、収束が
  await をまたぐ間の盤面自身の書き込み、帯域外の移動が無人 merge まで届かないことの回帰 test)は #3151 のコメントに置く。
