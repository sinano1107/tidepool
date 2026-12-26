# main の branch protection / ruleset で CI の test ジョブを required にする

ADR 0155 が必須とする CI の test ジョブを、GitHub の branch protection / ruleset の required check にはしない。
必須は `/implement` の「Waiting for CI」の手順が支える。

## なぜ範囲外か

main に merge・push する人間は owner だけで、ADR などの記録物は main へ直接 commit している。保護の設定は2通りしかなく、
どちらも得るものが無い。

- owner を bypass させる(classic の `enforce_admins=false` / ruleset の bypass list) — 直接 commit は残るが、owner の merge も
  止まらないので何も守らない。
- owner にも強制する — 直接 commit ができなくなる。

## 再開条件

公開・リリースの時点、または owner 以外(盤面の App `tidepool-board` を含む)が main に merge・push する経路ができたとき。
その時点の required check 名は `test (ubuntu-latest, 1/1)` / `test (macos-latest, 1/2)` / `test (macos-latest, 2/2)`(#985 時点)。

## 再検討(2026-12-26、#4625)

盤面の App が main に merge するようになり、再開条件は満たされた。それでも設定は使わない。最新の main を求める設定は古い PR を止めるだけで、
main を取り込んで CI を走らせ直す手は盤面に要る。その手を盤面が持てば(ADR 0529)、設定が足すものは無い。

## Prior requests

- #984 — ADR 0155 が必須とする CI の test ジョブ2本を、main の branch protection で required にするか決める
- #4625 — merge の時点で、最新の main と組み合わせた CI の緑を求めるか(盤面側の門にした)
