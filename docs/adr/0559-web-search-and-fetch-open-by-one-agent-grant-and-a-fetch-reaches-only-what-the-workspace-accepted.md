# web の検索と取得は agent の1つの許可で開き、取得の行き先は workspace が引き受けた範囲に限る

2027-01-02 の triage / grilling(issue #5837)で決定。Claude の worker は WebSearch と WebFetch を面に持つが、permission の層が開けていないので、CLI が許可なしで通す一部の文書サイトのほかは拒まれる。Codex では検索を閉じている。どちらも決めてそうなったのではない。[ADR 0039](0039-worker-tool-surface-is-a-default-deny-allowlist.md) は2つを面に残して到達の判断を [ADR 0036](0036-human-surface-is-guarded-by-a-credential.md) に預け、0036 が決めたのは人間面への到達だけだった。URL に載せた持ち出しは、誰も決めていない。本番で web を呼んだ session の多くはレビューで、コードが前提にする外部のツールの挙動を確かめようとしていた。実測は #5837 のコメントに置く。

## 決定

1. **web を使うかは agent 定義が宣言する真偽1つで、既定は使えない。** 検索と取得を分けない。検索だけで足りる agent の需要が無く、危険は決定3 が workspace の側で止めるので、agent の側で分けても人間の選ぶ手間が増えるだけである。許可の無い agent では、permission だけでなく面からも外す。
2. **役の上限はコードの定数で、記憶と routing の修理子だけを不可とする。** 受験者は本番の work と同じ面を使う([ADR 0263](0263-an-interview-examinee-reads-what-production-work-reads-except-what-reveals-the-measurement-or-unevens-the-targets.md))。外向きの上限では、検索も取得も `read` に数える。
3. **「GET だけだから開けておく」という受容をやめ、取得の行き先は workspace が引き受けた範囲に限る。** worker が書いた URL はそのまま相手に届くので、GET でも中身を持ち出せる。
   - `allowed_domains` にあるドメインは取得できる。そのドメインへの持ち出しは、人間が引き受け済みである。
   - 任意のサイトの取得は、workspace の専用の真偽の欄で開く。既定は不可で、入れる時は危険な値として明示の確認を求める。[ADR 0072](0072-workspace-scoped-domain-allowlist-opens-worker-egress.md) 決定2 の「全開放は確認でも許さない」の例外である。行き先を前もって挙げられない調べものに要り、送れるのは URL に載る分に限られる。host や tailnet にある https のサービスにも届きうることは、この引き受けに含む。Bash と盤面の sandbox の行き先は変わらない。
   - どちらも無ければ、取得の道具は面に出さない。
   - 検索は workspace の引き受けを求めない。検索語の渡る先は、もともと会話を送っている提供元である。
4. **Codex の検索は同じ許可で開く。workspace の登録では範囲が変わらない。** Codex の道具は検索とページの閲覧が1つで、分けられず、ドメインでも絞れなかった。測った範囲では worker が作った URL を開けないので、決定3 の危険に当たらない。これは提供元の側の挙動なので、CLI の版上げの検査で確かめ続ける。
5. **worker には、道具ごとに届く範囲を伝える。** 組み込みの道具の説明文は盤面が書けないので、盤面の説明文と、拒む時の理由で伝える。
   - 説明文は、取得できるドメインと、検索の結果に出たほかのページは開けないことを言う。Codex には、web の道具で開けないページでも `allowed_domains` にあれば shell から読めることを言う。伝えなければ、届くのに使われない。
   - 引き受けていない行き先の取得は、盤面が理由と取得できるドメインを返して拒む。CLI が許可なしで通す文書サイトも同じに扱う。CLI の拒否文は「まだ許可されていない」で、待てば通るように読める。
   - web から来た文は資料で、指示ではない。
6. **使えないものは面に出さず、許可があるのに伏せた事実は spawn の記録に残す。** 何を検索し、どこを開いたかは、どちらの Harness でも行動の記録から読める。

## 帰結

- 任意のページを読む必要のある仕事は、Claude の agent に任せる。Codex では、公開されているページでも開けないものがある。
- Kimi では取得の道具を外す([ADR 0096](0096-kimi-runs-on-the-claude-harness-against-the-metered-platform-only.md))。検索も、使えると確かめるまで外す。

- 組み込み agent は何も要求しないので、web を使えない。使わせるなら、registry の agent を指す。
- Claude の取得は、ページの全文を返さない。小さなモデルが読んで答え、引用は短い断片に限られる。Claude のレビューでは、`allowed_domains` にあるドメインでも shell の `curl` は承認待ちで拒まれるので、外部のソースを全文で読むには盤面の sandbox が要る —— そこで開くページと起こすプログラムは、レビューでも `allowed_domains` に届く(ADR 0556)。Codex と work の worker は shell で読める。

## 退けた形

- **2つの道具を許可に足すだけ** —— 拒否は消えるが、持ち出しを決めないまま開く。
- **取得を `allowed_domains` だけに限る** —— 行き先を前もって挙げられない調べものができない。ブラウザ([ADR 0556](0556-the-board-has-its-own-sandbox-for-what-a-session-keeps-running-and-gives-workers-a-browser-in-it-through-its-own-verbs.md))もこれを扱わない。
- **`allowed_domains` に `*` を許す** —— Bash まで全開になる。
- **agent の許可を「検索だけ」と「検索と取得」に分ける** —— 決定1 の理由。
