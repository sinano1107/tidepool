// review の書き込み系 Bash パターン。**この配列の役割は ADR 0035(issue #144)
// で変わった。**
//
// 当初(ADR 0013 追記 / issue #59)これは書き込み床そのもののつもりだった。
// それは失敗している — `--disallowedTools` は `Bash(<prefix>*)` の前置一致で、
// リダイレクト(`>`)はコマンドではないので原理的にパターンが書けず、
// インタプリタとラッパは無限にある。床は permission 層(review spawn の
// `--permission-mode manual`)へ移った。
//
// 今この配列が担うのは3つ:
//
//  1. **明確な拒否**。`git commit` や `rm` は、承認要求という形の暗黙の拒否では
//     なく名指しで断る — エージェントに早い段階で境界を伝える UX。
//  2. **`review_allowed_commands` の天井**。deny は allow に常勝する(ADR 0033
//     実験2、manual 下でも実測)ので、registry がここに挙がるコマンドを開くこと
//     はできない。ただし天井が覆うのは**ここに挙がっているものだけ**である。
//     インタプリタもラッパも挙がっていないので、registry に `sh -c` と書けば
//     文法検証を通り `Bash(sh -c*)` として実際に開く。これは穴ではなく設計上の
//     線引き — 列挙で塞ぐ試みは上のとおり失敗したので、`review_allowed_commands`
//     の門は機械ではなく値を読む人間である(ADR 0035 / ADR 0061 —— 人間面の
//     credential と危険な値の明示の確認。「門は保護 workspace の人間 merge」と
//     書かれていた時期があるが、人間発の registry 変更は WebUI / 管理MCP から
//     保護ブランチへ直接コミットされ、PR を通らない)。
//
//  3. **許可リストの拒否の数え方の既定**(ADR 0490 決定3 / #4565)。CLI が拒否の分類(`tool_result_meta`)を
//     付けなかった Bash の拒否は、ここに挙がる前置のどれかを持てば値を足しても開かないので数えない。
//
// 読み取りコマンド(cat/ls/grep 等)は対象外。パターン形式(`Bash(<prefix>*)`)
// はインストール済み CLI の --help(2.1.214)の例("Bash(git *) Edit")で確認済み。
// この配列を編集したら
// tests/review-tool-denials.test.ts の arrayContaining リストも手で合わせる
// こと — テスト側はこの配列を import せず独立した literal で書いている
// (tdd スキルの「期待値は独立した情報源から」の線: import して比較すると
// コードが計算する通りに期待値も計算するトートロジーになる)。
export const REVIEW_BASH_WRITE_DENIALS = [
  "Bash(git commit*)",
  "Bash(git push*)",
  "Bash(git add*)",
  "Bash(git merge*)",
  "Bash(git rebase*)",
  "Bash(git reset*)",
  "Bash(rm*)",
  "Bash(mv*)",
  "Bash(cp*)",
  "Bash(mkdir*)",
  "Bash(touch*)",
  "Bash(sed -i*)",
  "Bash(tee*)",
  "Bash(chmod*)",
  "Bash(chown*)",
];
