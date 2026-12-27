# 解錠の列は盤面が写しとして届ける skill をすべて名指し、写しの元はその Harness が読む置き場と `.tidepool/skills/` に限る

**Status 追記: 決定3 の写しの元に例外を足す —— 解き手の merge で conflict した skill は、置き場は同じまま、checkout の版でなく書く先の側の版から写す。決定4 の在否もその版で判じる([ADR 0536](0536-instructions-the-board-delivers-itself-come-from-the-write-target-side-when-the-merge-conflicted-them.md)、2026-12-28、issue #5269)。**

**Status 追記: 決定5・7 の「閉じる」は、Claude では `Skill(<名前>)` の deny でなく `skillOverrides` の `off` で行う(deny は写し `repo:<名前>` も塞ぐ)。許可リストが閉じるものもすべて `off` で閉じ、init 行の面の検査が一覧に許可の外の名前が無いことを確かめる** ([ADR 0501](0501-claude-closes-the-skills-its-allowlist-closes-with-a-skill-override-not-a-deny-and-the-init-surface-check-observes-the-skill-surface.md)、2026-12-15、issue #4597)。

**Status 追記: 決定5 の重なりの Quarantine は保護ブランチの tree にある重なりに限り、pickup の門で検査して回答で撃ち直す。その task 自身の commit が作った重なりは完了の門が拒み、残りは task の失敗にする([ADR 0498](0498-a-stop-raised-by-checking-a-tree-belongs-to-where-a-fix-makes-the-check-pass-the-named-place-the-writer-or-the-task.md) 決定6、2026-12-14、issue #4622)。**

2026-12-14 の triage と grilling(issue #4597、#4592 の ticket)で決定。ADR 0493 決定6 は、worker だけが要る `.tidepool/skills/` の skill を
「定義の `skills` が名前で名指したときだけ開き、無ければ (agent, workspace) の組を止める」とした。しかし `skills` は列挙を絞る欄で、
どこにも解けない名前は黙って閉じる(ADR 0025 決定2・ADR 0335)。そのため「workspace に無い」と typo を見分けられず、止める根拠が作れない。
届け方(盤面の置き場に写しを置く)は解錠の列(ADR 0448 決定7)と同じで、許可リストにも写しを通す口がある。加えて実測で、frontmatter を
全部外した写しは、Claude では model が見つけられず(init の `skills` に載らない)、Codex では一覧に載らなかった。ADR 0493 決定6 の
「worker が必要なときに自分で呼ぶ」は、その形では成り立たない。実測の表は #4597 のコメントに置く。

## 決定

1. **解錠の列は、盤面が置き場から写しとして届ける skill をすべて名指す列とする。** `disable-model-invocation` の skill 専用ではない。
   `.tidepool/skills/` の skill もこの列で名指し、`skills` にも名前を入れる(ADR 0448 決定7 のまま)。`skills` の意味は変えない。
2. **写しの frontmatter は、ADR 0472 の許す鍵のうち元が持つものから `disable-model-invocation` を外したものにする。** 集合の外の鍵は
   落として spawn の記録に残す。Codex の `agents/openai.yaml` は `policy.allow_implicit_invocation` だけを外す。外すのは閉じる鍵だけで、
   説明・引数の鍵は model が見つけて呼ぶのに要る。ADR 0472 決定2 の「許す鍵で組み直した写しは作らない」は、解錠の列の写しには掛けない
   (決定3 の「解錠の列が名指す skill は停止の条件から外す」はそのまま —— 写しでは集合の外の鍵は効かない)。
3. **写しと注入の元は、その Harness が自分で読む置き場と `.tidepool/skills/` に限る。** もう一方の Harness の置き場へは探しに行かない。
   どの Harness に何を渡すかは workspace の置き場が決め、盤面はそれを越えない。Codex にも写しを届ける(今は何も置かず、checkout の skill を
   CLI に直接読ませていた)。
4. **解錠の列の名前が、写しの元になるどの置き場(各 Harness の置き場と `.tidepool/skills/`)にも無ければ、注入の列と同じく組を止める。**
   ある Harness の置き場に無いだけなら、workspace が選んだ分け方として記録して走らせる。注入の列は「必ず読む」ものなので、その Harness に
   無ければ今のとおり止める。修理後の検査は解錠の列の名前も読む。
5. **`.tidepool/skills/` の skill と checkout の skill(どちらの Harness の置き場でも)が同じ名前なら、workspace を Quarantine にする。**
   Harness の同梱の skill と名前が重なっても衝突にせず、写しを届けた spawn で同梱の側を閉じる —— 同梱の一覧は CLI の版上げで workspace と
   無関係に増える。ホストの人間の設定・plugin の skill は、もともと許可の外にある(ADR 0335)。
6. **完了の門の鍵の検査(ADR 0472 決定5)は、`.tidepool/skills/**` にも掛ける。**
7. **写しを届けた名前は、どちらの Harness でも、その spawn で checkout の元の skill を閉じる。** 同じ名前の skill が2つ開かないようにする。
8. **Claude の写しの plugin 名は `repo` とする。** 呼び名は `repo:<名前>`。worker に出所が読める名前にする。`workspace` は、ADR 0025
   決定2 が退けた「`workspace:*` が `@workspace` と区別できない」曖昧さを戻すので採らない。

agent の定義を repo の `.tidepool/` に移す構想(#3759)では、決定4 の止める単位と「片方の Harness に無いだけなら記録」を見直す。

## 採らなかった案

- **決定6 の文面どおり `skills` で名指す** —— 在庫の主張を持たせるには、専用の書き方を足すか、解けない名前をすべて止めることになる。
  前者は解錠の列の重複で、後者は複数の workspace をまたぐ定義の「この workspace に無い」を壊す(ADR 0025 決定2)。
- **欠けた名前は Harness ごとに止める** —— Claude と Codex の両方で走る agent が `.claude/` にしか無い skill を名指すと、Codex 側の
  pickup のたびに止まり、置き場で両者を分ける運用と両立しない。
- **欠けた名前は記録だけ(ADR 0448 決定7 の元の形)** —— 起票の skill が消えても worker は黙って走り、`gh` を使う文書へ戻る。
- **別 Harness の置き場からも写す(今の実装の fallback)** —— `.claude/` にだけ置いて Codex に渡さない、という workspace の分け方を盤面が越える。
- **同梱の skill との重なりも Quarantine** —— CLI の版上げだけで、workspace が何も変えていないのに止まる。
