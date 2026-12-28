# merge で conflict した指示を盤面が自分で届けるときは、書く先の側の版から届ける

2026-12-28 の triage(issue #5269)で決定。解き手の checkout は merge の途中で開く([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定6)ので、同じ file が
解く対象と worker への指示の出所を兼ねる。解く対象には conflict の印が要り、指示には印があると困る。
[ADR 0531](0531-what-a-spawn-is-judged-on-is-the-tree-the-board-opened-in-the-checkout-and-mid-merge-that-is-the-merge-result.md) は判定が読む tree を揃えたが、この2つを分けていなかった。そのため、印と両側の文が prompt に入り、写しを作れない skill では解き手が
起動せず、Codex では「skill が無い」と数えて agent と workspace の組を止めた。実測は #5269 のコメントに置く。

## 決定

1. **盤面が自分で届ける指示は、conflict していれば書く先の側の版から届ける。** 書く先の側の版とは、merge を始める前の、解き手のブランチの版
   (checkout の HEAD)である。当たるのは、注入の列の本文、解錠の列の写し、Codex の user turn に置く root の指示の file の3つ。skill の有無と
   名前の判定も同じ版で行う。どちらの列にも無く定義の本文だけが名指す skill は、盤面が届けないので checkout の版のまま判じる。checkout の file は印のまま残す —— 解き手はそれを解く。
2. **skill は dir ごと1つの版にする。** dir の中の1つの file が conflict していれば、SKILL.md も添付の file も書く先の側から取る。本文と添付の版を
   混ぜない。conflict したかは、名指された path でなく link を解いた先で見る。
3. **書く先の側にその版が無ければ、checkout に残った版を届ける。** 片側が消し、もう片側が変えた conflict では、残った file に印は無い。
   conflict していない指示は、ADR 0531 決定1 のとおり merge の結果から届ける。
4. **書く先の側から届けた root の指示の file からは、節を落とさない。** 節の宣言は merge の結果のもので、書く先の側の版と見出しが合うとは
   限らない。その解き手に節が見えることは、ADR 0531 決定3 で受け入れている。
5. **代えたことを spawn の記録に残し、解き手にも1文で知らせる。** checkout の版と届いた版が違うので、何に従ったかを後から辿るには記録が要る。
   解き手には、代えた path と、届けた本文が merge を始める前の自分のブランチの版であることを伝え、0件なら文を入れない(review の置き換えを
   知らせる ADR 0448 決定5 と同じ形)。見出しが名乗る path の file は印の付いた別の中身で、届いた本文は conflict の答えではないからである。

書く先の側を選ぶのは、spawn の線([ADR 0448](0448-a-worker-follows-only-instruction-files-a-trusted-writer-wrote-a-spawn-line-checks-the-checkout-and-only-instruction-maintainers-change-them.md) 決定1)がどの解き手でも確かめた版だからである。相手側は、保護ブランチなら信頼できるが、merge back の子の
ブランチなら線が見ていない(#5253)。書く先の側は相手側より古いことがあるが、効くのは conflict を解く間だけで、解決の内容は決めない。

## 退けた形

- **起動せずに作業台へ倒す** —— skill が conflict するたびに人間を待ち、日常の conflict を人間なしに解く ADR 0482 に反する。
- **conflict した skill を渡さない** —— 注入の列は、呼ばれなければ困ると定義の著者が判断したもの([ADR 0513](0513-naming-a-skill-in-a-definition-body-promises-only-that-it-can-be-called-and-the-author-injects-what-must-not-be-skipped-including-tidepool-skills.md))で、欠けたまま走らせない。
- **conflict の有無に依らず、解き手には全部を書く先の側から届ける** —— 相手側で新しく入った skill が「無い」と数えられ、今は走る spawn が止まる。

## この ADR の外

- Harness の CLI が checkout から直接読む file(Claude の CLAUDE.md、checkout の skill の元)は、盤面が分けられないので、印の付いたまま届く
  (ADR 0531 決定3)。注入の列の skill も、worker が元を自分で呼べば印の付いた本文を読む。Claude では、frontmatter が読めない元は
  [ADR 0472](0472-a-checkout-skill-reaches-the-worker-only-when-its-frontmatter-carries-keys-the-board-allows.md) 決定4 のとおりその spawn で閉じる。
- 相手側が skill を消し、conflict なしに merge されたときの組の停止と、その `recheck`(#5342)。
