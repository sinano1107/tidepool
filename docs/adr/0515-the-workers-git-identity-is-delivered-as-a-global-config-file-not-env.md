# worker の git の身元は env でなく global config のファイルで渡す

**[ADR 0071](0071-board-git-author-identity-is-pinned-by-env-injection.md) の worker 側の前提を置き換える。** 盤面自身の commit の名義を env の注入で固定する決定はそのまま。

2026-12-21 の triage(issue #4881)で決定。worker の sandbox の中でテストを走らせると、CI では通るテストが落ちた。
原因は、盤面が spawn 時に worker の env へ入れる agent の身元の4変数(`GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL`、issue #53)である。
git は env の身元を `-c` にも repo の config にも優先する。worker がその中で走らせるものは、どの repo のテストでもこの env を受け継ぐ。
そのため、fixture の中で自分の身元を設定する普通の書き方のテストが、agent の身元で commit してしまう。
ADR 0071 は worker の env の注入を、盤面の注入と「対称な機構」として扱っていた。だが盤面の注入は盤面自身の git 呼び出しだけに効くのに対し、worker の注入は worker が走らせるものすべてにとっての ambient な env になる。
再現と、失敗の件数の内訳は issue #4881 にある。

## 決定

1. **worker の身元は、盤面が task ごとに書く global config のファイルで渡す。** worker の env の `GIT_CONFIG_GLOBAL` をそのファイルに向け、身元の4変数は worker の env に入れない。
   これで身元は、人間の開発機の `~/.gitconfig` と同じ優先順位になる。worker 自身の commit は agent の身元になり、身元を自分で設定する fixture の側はその設定が勝つ。自分で身元を設定しない fixture には agent の身元が付く。
   ファイルは worker から読めて書けない場所に置く。書ける場所にあると、repo のテストや setup が走らせる `git config --global user.name ...` が agent の身元を書き換え、以後の worker の commit が agent の commit として数えられなくなる。今の `/dev/null` に対しては、この書き込みは失敗する。書けない場所に置けば、その振る舞いは変わらない。
2. **repo-local の config には置かない。** 置くと checkout の外に作る一時 repo に身元が無くなり、身元を設定しない fixture が新しく落ちる。
3. **完了の門の見分け方は変えない。** 門は今までどおり author の email の domain で agent の commit を見分ける([ADR 0462](0462-an-agents-commit-message-has-its-github-references-wrapped-at-the-commit-and-the-board-writes-the-merge-commit-text-itself.md) 決定3)。
   移した後は、repo のツールが `-c` などで自分の身元を指定した commit は agent の commit として数えられない。
   その message も `commit-msg` hook(ADR 0462 決定2)で包まれる。漏れるのは、hook を通らず、かつ参照を含む場合だけである。
   ツールの持ち主が書かせた文は、人間の commit と同じく意図した文として扱う。

## 退けた対案

- **テストの runner で身元の env を落とす**(tidepool の globalSetup の denylist に足す):tidepool のテストにしか効かない。盤面は registry のどの repo でも worker を走らせるので、ほかの repo のテストは同じように落ちる。
- **門が author で見分けるのをやめ、盤面以外の身元の未記録の commit を全部検める**:ADR 0462 決定3 の「人間の commit は検めない」を覆す。人間が task のブランチに書いた commit まで拒むことになる。
- **身元の env を残し、`-c` で上書きできない今の強さを保つ**:worker が走らせるテストが、どの repo でも sandbox の中でだけ落ち続ける。worker が意図すれば env も上書きできるので、今の強さは worker への強制ではない。
