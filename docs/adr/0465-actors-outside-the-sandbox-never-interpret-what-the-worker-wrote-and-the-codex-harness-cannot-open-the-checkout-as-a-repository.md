# sandbox の外の主体は worker の書いたものを解釈しない —— Codex harness の env では checkout を repo として開けなくし、vendor の防御に乗る枝は版上げの門で確かめる

**Status 追記: 決定3 の閉じ方は決まった —— 盤面は task の checkout を、記録に無い作業を記録に入れてからでなければ消さず、入れられなければ壊れたものの持ち主(名前の場所なら Quarantine の受理、それ以外は人間の答え)がやり直すまで持ち、在り処は人間に見せない([ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1〜3、2026-12-10、issue #4340)。**

2026-12-06 の grilling(issue #4345、#4341 の族の根)で決定。#4341 で、Codex の worker が `.git/commondir` か worktree に置いた入れ子 repo の config に書いた `filter.*.clean` を、Codex harness 自身の `git status --porcelain` が sandbox の外で実行した。harness は `core.hooksPath` と `core.fsmonitor` を `-c` で塞いでいるが、filter は覆っていない。tidepool も Codex の profile で `.git/hooks` と `.git/config` だけを読むだけに戻していた(#849)。git の設定面を列挙で塞ぐ防御は、主体ごとに漏れ続けてきた。実測の表は #4341・#4346・#4347・#4348 のコメントに置く。

## 決定

1. **sandbox の外の主体(GLOSSARY.md)は、spawn の後に worker が書いたものを設定やコードとして解釈しない。** 主体は盤面・Harness 自身・残った checkout を開く人間の3つ。ADR 0364 決定1(盤面は worker の `.git` をリポジトリとして開かない)は、この線の盤面の場合になる。ADR 0341(probe は姿勢を名指す)と ADR 0354 決定2(checkout の subagent 定義を拒む)も、主体ごとの場合である。
2. **Codex harness の env では、task の checkout を git の repo として開けなくし、worker の shell にだけ戻す。** harness が git を撃つ呼び出し箇所に依らずに効くからである。`.git` の書き込み(#849)は今のまま残す。
3. **人間も主体に含める。閉じ方は #4340 が決める。** 人間が残った checkout で git を撃つのは盤面の動作ではないので、門を止めない。ただ、主体から外すと #4340 の直し方を測る物差しが無くなる。
4. **vendor の挙動で閉じている枝は、版上げの門の行で確かめる(#4349)。** 行は、無害な marker を仕込み、sandbox の外で書かれないことを測る形にする。呼び出し箇所の列挙は行にしない(上流の実装の写しになる)。決定2 の効き目も行にする。
5. **上流には報告しない。** 既定の profile での再現を測れない。`commondir` の経路は tidepool が `.git` を開けた設定に固有で、openai/codex#40685・#49303 は別件である。

## 退けた案

- **Codex の profile で `.git/commondir` を読むだけに戻す / `.git` の下を正の集合で開ける / `.gitattributes` 側を塞ぐ** —— worktree の入れ子 repo(gitlink + `sub/.git/config`)は `.git` を通らずに同じことを起こす。index・lock file・`.gitattributes` は worker が commit するために書ける必要がある。
- **読まれる config を env で固定する(`GIT_COMMON_DIR` と `diff.ignoreSubmodules`)** —— worktree の `.gitmodules` の `ignore` が env の既定に勝つ。また `GIT_COMMON_DIR` は、worker が作る別の repo の object を task の `.git` に入れて壊す。
- **Claude にも env の分離を入れる** —— Claude CLI には、CLI 自身の env と Bash の env を分ける設定が見当たらない(推論、測っていない)。今は CLI 自身の防御(`--ignore-submodules=dirty` と `-c` の組、sandbox の書き込み拒否、symlink への書き込み拒否)で閉じているので、決定4 の行で確かめる。

## 帰結

- 決定2 は Codex が自分の git に codex の process の env を継がせることと、shell の env の除外が効くことに乗る。どちらも版で変わりうるので、決定4 の行に入れる。
- session の開始時の読みが今は当たらないのは、前の session から運ばれるのが tree だけだからである(ADR 0356 決定2、ADR 0367、ADR 0365 決定3)。それらを変えるときは、この線を読み直す。
