# 盤面は worker に届くものを記録(tip の tree)で判定し、checkout は自分の隠しの検証にだけ読む —— 隠せない形は書き手の軸で止める

**Status 追記: 決定1 の「tip の tree」は、盤面がその checkout に開いた tree に改まる —— 解き手の checkout では HEAD と記録した相手側の merge の結果である。checkout の git の状態を判定の入力にしないことは変わらない([ADR 0531](0531-what-a-spawn-is-judged-on-is-the-tree-the-board-opened-in-the-checkout-and-mid-merge-that-is-the-merge-result.md) 決定1・2、2026-12-26、issue #5196)。**

**Status 追記: 決定3 の書き手の軸は、盤面が tree を検査して立てる止まりの一般則の1例になった —— 理由は「worker の仕業」ではなく「直せば通る所」で揃える([ADR 0498](0498-a-stop-raised-by-checking-a-tree-belongs-to-where-a-fix-makes-the-check-pass-the-named-place-the-writer-or-the-task.md) 決定1、2026-12-14、issue #4622)。**

**Status 追記: 決定4 の隠せない `.claude` の形の検査は、完了の門だけでなく、門の無い解放が `task/<id>` へ書く直前にも同じ1つを呼び、当たれば作業を取り置く([ADR 0491](0491-a-release-without-a-gate-keeps-work-whose-entries-the-completion-gate-refuses-instead-of-carrying-it-onto-the-task-branch.md) 決定1〜3、2026-12-11、issue #4567)。**

**Status 追記: #3111 の追記の「運ばない path を記録の tip から導く」の読む先は、盤面所有の写しの中の worker の tip になる。名前の場所の ref が worker の tip より先にあるときだけ、今どおり名前の場所の ref から導き、その entry を index に重ねる —— WIP には記録の値が残る([ADR 0412](0412-the-boards-view-over-a-task-checkout-borrows-the-board-owned-copy-of-the-workers-tip-and-paths-the-worktree-does-not-supply-keep-the-recorded-value.md) 決定2・3、2026-11-24、issue #3139)。**

**Status 追記: 決定2 の「sandbox の読み path は Interview の役から導く」は、名前の場所の objects についてはどの役でも開かない形になる —— task の checkout は名前の場所を借りない([ADR 0411](0411-task-checkouts-and-workbenches-do-not-borrow-the-named-places-objects-they-are-copies-holding-their-whole-closure-and-blame-follows-the-stage.md) 決定1、2026-11-24、issue #3734)。**

**Status 追記: purely-local の封じ込めの回答は、取り込む tree を保護ブランチへ書く前に検査し、通った tip だけを取り込む。「取り込んでから検査する」は、ref を書いた後に検査するという意味ではない。Claude の組は取り込みの手順の中で隠せない形を読み、書く前に拒む。Codex の組は作業台の tip の使い捨ての checkout を検査し、検査の間に tip が動けば拒んで何も書かない(issue #3289)。**

**Status 追記: 決定3 の回答時の撃ち直しは、先頭と fetch の後に全 ref を基準と比べ、違えば拒んで workspace の Quarantine を立てる([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定10)。purely-local の workspace では作業台の tip を取り込んでから保護ブランチを `ls-tree` する —— 取り込んだ後の tree に隠せない形が残るなら書く前に拒み、取り込むものが無ければ今の検査だけを通す([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定6、2026-11-15、issue #3178)。決定3 の書き手の軸は Codex の組にも当たる —— 保護ブランチの tip で落ちれば (codex, workspace) の組の停止、task の checkout でだけ落ちれば task の失敗で推奨は abandon、面接室の root・受験者は常に task の失敗。Codex の組が読むのは `ls-tree` でなく、保護ブランチの tip の使い捨ての checkout に撃つ `skills/list`([ADR 0379](0379-the-codex-containment-check-reads-the-record-through-a-throwaway-checkout-of-the-protected-tip-and-a-spawn-failure-stops-the-pair-only-when-that-tip-fails-too.md)、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の view の sparse policy(と #3075 の追記で足した鍵 `sparse.expectFilesOutsideOfPatterns=true`)は pathspec 除外に置き換わる —— 「worker に読ませない」(task の checkout の sparse)と「盤面が運ばない」(view)は目的が違い、sparse の seed は hidden path にディレクトリがあると `add -A` が throw し `status` が配下を名指した。view は sparse で seed せず、運ばない path(記録の tip から導く hidden settings と ADR 0069 の shadow 残骸)を1つの関数で作り、`add` と `status` の両方に `:(exclude,literal)<path>` で渡す。その path が無い・ディレクトリ・0 byte の stub・書き換えられた中身のどれでも、tree には seed の blob が残り status に出ない。Codex の pickup で hidden settings を含めない分岐(決定1・2)は残す。ADR 0069 の既知パスは `settingsDenyWrite` の2 path も含む —— tip に無い settings の path の 0 byte の stub も運ばず名指さない。task の checkout の sparse と worker の git env の鍵、名前の場所の `boardReadTree` は変えない(2026-11-10、issue #3111)。**

**Status 追記: 決定2 の sparse policy で seed する view(完了の門・退避・完了後の観測・出題の写し)は、worker の git env と同じ鍵 `sparse.expectFilesOutsideOfPatterns=true` で hidden path を読む —— 既定の検査では sandbox の stub(background の Bash が生きている間 host に見える 0 byte のファイル)や worker の中身で S bit が落ち、門はその path を名指すのに退避の `add -A` は運ばず、worker からは commit するものが無い。隠した entry は誰がバイトを置いても運ばない。policy の無い view(Codex の pickup、settings の無い tree)と名前の場所の `boardReadTree` は変えない(2026-11-09、issue #3075)。**

**Status 追記: 決定2 の「盤面が worker の repo に撃つのは tip の fetch とこの検証だけ」の fetch も消える —— tip の fetch は worker の `.git` の中で upload-pack を走らせていた。盤面は regular file だけを写し、盤面所有の repo から fetch する([ADR 0364](0364-the-board-never-opens-the-workers-git-as-a-repository-and-fetches-the-tip-from-a-board-owned-copy-of-its-regular-files.md)、2026-11-09、issue #3097)。**

**Status 追記: 派生の行(worker が settings の blob を変えた tip が landing 後に人間の CLI に届く)は [ADR 0362](0362-the-workspaces-claude-settings-are-human-only-paths-in-the-record-and-the-completion-gate-rejects-a-tip-whose-entries-differ-from-the-fork-source.md) で決着 —— 2 path は記録の中で人間しか書けず、完了の門が fork 元との merge-base と entry を比べて拒む。決定4 と同じ「直して commit し直せ」の型で、決定3 の spawn 時の停止は足さない(2026-11-09、issue #3078)。**

**Status 追記: 「記録で判定する」は門の無い解放の2段目にも延びる —— worker の `.git` が読めないとき、1段目が worker の tip から得る判定の材料は記録の親で代用し、隠した entry は記録の親の entry のまま入れる([ADR 0509](0509-the-second-stage-of-a-release-runs-the-first-stages-judgment-with-the-recorded-parent-standing-in-for-what-only-the-workers-git-could-tell.md)、2026-12-16、issue #4810)。**

2026-11-08 の grilling(issue #3074、#3032 のレビューの派生)で決定。盤面が「worker の CLI に settings が届くか / 自分が隠したか」を
決める3箇所(spawn 前の組の検査、退避と完了の門の board view、組の question の回答時)が、判定の持ち主である記録(名前の場所の
`task/<id>` の tip の tree)ではなく派生物である task の checkout の状態 —— fs の `lstat`、checkout の index(`ls-files`)、worker が書ける
`.git/info/sparse-checkout` —— を読んでいた。しかも fs の鍵(中間の symlink を辿る)と git path の鍵が混ざり、`.claude` を symlink として
commit した tree では `lstat` は在ると言い index は無いと言う。固定版 2.1.286 の実測で、symlink の `.claude` 越しの `settings.json` の
`env` は worker の CLI に届き、盤面の行 `!/.claude/settings.json` はその symlink に効かない。「記録を読む」に置き換えるだけでも
`ls-tree tip -- .claude/settings.json` は空なので fail-open になる。実測の表と `file:line` は #3074 のコメントに置く。

## 決定

1. **判定の入力は記録だけ。** 名前の場所で tip の tree を `ls-tree` し、`.claude/settings.json` / `.claude/settings.local.json` の entry が
   あれば種類を問わず sparse で worker session 中だけ外す。祖先 `.claude` が tree object でない(symlink・gitlink・blob)tree は盤面が隠せない
   形として止める。ADR 0346 決定2 の tracked / untracked / 読めない の分類は消える —— fetch した checkout に Git 共有されていないものは無い。
2. **checkout は盤面自身の実体化の検証にだけ読む。** spawn の前に `.claude/settings.json` / `settings.local.json` が `lstat` で無いことを、
   隠したか否かに依らず常に確かめる —— 決定1 の tree の模型が見落とした形を fail-closed に受ける最後の行で、当たれば盤面自身の実体化の
   失敗(今日と同じ workspace の quarantine)。task の checkout の `.git` は判定の入力にしない —— index も `info/sparse-checkout` も
   alternates の存在も読まず、盤面が worker の repo に撃つのは tip の fetch(ADR 0356 決定3)とこの検証だけ。view の sparse policy は
   「tip の tree に entry がある」から、sandbox の読み path は Interview の役から導く。
3. **止める軸は書き手。** 隠せない形が保護ブランチの tree にあれば (claude-code, workspace) の組の停止で、回答時の撃ち直しは名前の場所の
   保護ブランチを `ls-tree` する(ADR 0259 決定5 の読む tree)。task branch の tree にだけあれば worker(plumbing で disk に無い symlink も
   commit できる)の仕業なので task の失敗 —— ADR 0118 の族の failure question に path と形を名指し、**推奨は abandon**(ADR 0118 決定4 の
   retry 推奨は一過性の fs / git の失敗の線で、同じ tree を読む pickup には当たらない)。親が形を commit して decompose した子の branch は
   全部その形を継ぐが、question は1枚で足りる —— failure question の held は同じ分解判断の兄弟に及び、abandon はその範囲を倒す
   (ADR 0048)。面接室には人間の書き手が居ないので、root・受験者の形は常に task の失敗。
4. **完了の門は隠せない形の tip を拒み、path を名指す**(ADR 0359 決定1 の門、「commit せよ」と同じ型)。非完了の解放は tip をそのまま記録へ
   引き、子は決定3 で止まる。
5. **登録の門は保護ブランチの `ls-tree` で隠せない形を live-checkout 信号として提示する**(拒まない —— ADR 0352 / 0354 決定3 の線)。

## 退けた形

- **symlink の `.claude` を `!/.claude` で丸ごと外して走らせる**(実測では消えて届かなくなる)—— skills・agents・commands が道連れになり、
  人間が置いた定義を worker が黙って持たない session になる。止めて名指すほうが fail-closed で説明も1行。
- **判定の入力を index から tree に替えるだけ** —— 祖先の型を見ないので symlink の形で fail-open。
- **task branch だけの形も組の停止** —— 同じ workspace の clean な branch を巻き込み、人間が名前の場所で直せるものが無い。

## 派生

- Status 追記: ADR 0346 決定2、0356 決定3、0259 決定5、0293 追記。GLOSSARY.md: Workspace containment の Claude の契機、task の checkout。
- worker が `.claude/settings*.json` の blob を plumbing で変えた tip は worker には隠れるが landing 後に人間の CLI に届く —— worker の
  封じ込めの外(review / landing の門)なので派生 issue。実装は複数 slice(`/to-spec` → `/to-tickets`)。
