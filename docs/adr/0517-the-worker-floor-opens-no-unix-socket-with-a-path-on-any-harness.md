# worker の床は、どの Harness でも path を持つ unix socket を開けない

**Status 追記: この決定は worker の床についてのもので、盤面が自分で作る sandbox には掛からない。盤面の sandbox は unix socket を許す代わりに、worker の task temp を見せない([ADR 0556](0556-the-board-has-its-own-sandbox-for-what-a-session-keeps-running-and-gives-workers-a-browser-in-it-through-its-own-verbs.md) 決定2、2027-01-02、issue #4860)。**

2026-12-21 の grilling(issue #4910)で決定。worker の sandbox の中で、名前付きの unix socket を listen するツールが `EPERM` で落ちる。tidepool ではテストが `npm run` で起こす tsx の CLI が IPC の pipe を listen して落ち、CI では通るテストが21件落ちた。
床は unix socket について何も決めていなかった。Claude は CLI の既定(Linux の seccomp)のまま塞がり、Codex は task temp を開ける行を書いていたが、worker の spawn の形(network proxy あり)では効いていなかった。TCP の loopback の listen は「worker が自分で立てるサーバーは正当な作業」として開けている([ADR 0033](0033-worker-containment-via-harness-sandbox.md) の #146 追記)。
測定は issue #4910 にある。

## 決定

1. **床は、Harness・プロファイルによらず path を持つ unix socket を開けない。** Claude は今の設定のまま(`allowUnixSockets` / `allowAllUnixSockets` を書かない)。Codex は task temp を開ける行を外し、二つの Harness の線を揃える。
   Harness 自身の socket には、セッションに user message を流し込める messaging socket があり、その在り処と token は env で Bash の子にまで渡る(issue #3809)。sandbox の中から繋げない理由は unix socket の塞ぎだけである。開ければ、worker が走らせる依存のコードが、人間の発話としてセッションに指示を流し込める。Linux の CLI は path を絞って開けられず、開けるなら全部が開く。
2. **床に当たるツールは、tidepool では起こし方を直す。** package.json の script は、tsx の CLI(IPC の pipe を listen する)を通さず `node --import tsx` で起こす。他の repo のツールは床の制約として受ける。worker に届く文には書かない —— `listen EPERM` は worker が床のせいだと切り分けられていた(issue #4881)。
3. **Codex の permission canary は、unix socket に繋げることを検査しない。** 繋げないことの検査は、canary が spawn と同じ形で測るようになってから足す(issue #4912)。それまでの canary の形(proxy なし)では、行の有無によらず繋げてしまうため。

## 退けた対案

- **`allowAllUnixSockets: true` で開け、到達範囲は読みの床([ADR 0257](0257-the-claude-workers-read-floor-is-default-deny-and-reopens-only-the-workspace-task-temp-and-os-locations.md))で縛る**:messaging socket は task temp の中にあった(2.1.286、#3809)ので、読みの床の内側に入る。CLI 自身の proxy の socket(`srt-mux`)と `claude-http` に繋いだときの挙動も確かめられない。
- **プロファイルで分ける**(work だけ開けるなど):#3809 の危険も tsx の失敗も両プロファイルで同じで、分ける根拠が無い。
- **テストを sandbox の中で飛ばす**:落ちる原因を残したまま、通るべき作業を隠す。
