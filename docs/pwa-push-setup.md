# PWA + Push 通知セットアップ(issue #14)

tidepool を tailnet 経由の HTTPS で配信し、iPhone のホーム画面にインストールして
Web Push を受け取れるようにするための手順。コード側で自動化できない、ユーザー自身の
アカウント操作・端末操作が必要な部分。

## 1. VAPID 鍵と公開 URL を盤面の env に書き、再起動する

`main.ts` は、VAPID の3つの変数が揃って初めて push を有効にする。1つでも欠けると push は無効のままで、
WebUI の「Enable」を押しても購読は作られない(#5239)。

Lima VM の盤面(`docs/mac-first-boot.md`)では、VM の中の `~/.tidepool/env` に書く。次のコマンドは鍵を作って
書き足し、鍵を画面に出さない。Mac で、`<instance>` を VM の名前に、`MAIL` を自分のアドレスに、
`ORIGIN` を手順3で配信する URL(末尾の `/` は付けない)に変えて実行する。`MAIL` は push の送信元の連絡先として
Apple や Google の配信サービスに渡る。

```sh
limactl shell <instance> env MAIL=you@example.com ORIGIN=https://<tailnet ホスト名>.<tailnet 名>.ts.net bash -c 'set -e; f=$HOME/.tidepool/env; if grep -qE "VAPID|PUBLIC_ORIGINS" "$f"; then echo "already set"; exit 1; fi; chmod 600 "$f"; cd ~/tidepool; node -e "const k=require(\"web-push\").generateVAPIDKeys(); console.log([\"\", \"export TIDEPOOL_VAPID_SUBJECT=mailto:\"+process.env.MAIL, \"export TIDEPOOL_VAPID_PUBLIC_KEY=\"+k.publicKey, \"export TIDEPOOL_VAPID_PRIVATE_KEY=\"+k.privateKey, \"export TIDEPOOL_PUBLIC_ORIGINS=\"+process.env.ORIGIN].join(\"\\n\"))" >> "$f"; echo ok'
```

書いたら盤面を再起動する(起動しているターミナルで Ctrl-C を押し、同じ起動コマンドを実行する)。

Pi の盤面は `/etc/default/tidepool` に書く(`.agents/skills/deploy-pi/references/first-time-setup.md`)。
`TIDEPOOL_PUBLIC_ORIGINS` の意味は [human-surface-credential.md](human-surface-credential.md) にある。

## 2. Tailscale の HTTPS 証明書を有効化する

まだなら、[Tailscale admin console](https://login.tailscale.com/admin/dns) の
DNS 設定で "HTTPS Certificates" を有効化する。tailnet 全体で1回だけでよい。

## 3. `tailscale serve` で配信する

tidepool のポート(既定 4589、`PORT` 環境変数で変更可)を tailnet に公開する。Lima VM の盤面では Mac で実行する
(VM のポートは Mac の loopback に転送されている):

```
tailscale serve --bg 4589
```

確認:

```
tailscale serve status
```

`https://<このマシンの tailnet ホスト名>.<tailnet 名>.ts.net/` でアクセスできる。
公開インターネットへは一切露出しない(`tailscale funnel` は使わない)。盤面を開くには、tailnet に入っていることに
加えて盤面の token が要る([human-surface-credential.md](human-surface-credential.md))。

`/mcp` はこのポートには乗っていない(issue #37)— `127.0.0.1` オンリーの別ポート
(既定 `PORT + 1`、`MCP_PORT` 環境変数で変更可)で待ち受けており、`tailscale
serve` が公開するポートを上記の1つ(web/`/api`/静的ファイル)だけにする限り、
`/mcp` は tailnet から到達不能。tidepool の worker は常に
`http://127.0.0.1:<mcpPort>/mcp` で自分自身に接続するため、tailnet 経由で `/mcp`
に届く価値のあるトラフィックは元々存在しない。

## 4. iPhone のホーム画面にインストールする(Web Push の必須手順)

Web Push は「ホーム画面に追加した PWA」からのみ利用できる — Safari のタブとして
開いているだけでは通知の許可自体が求められない。

1. iPhone の Tailscale を on にし、Safari で `https://<tailnet ホスト名>.<tailnet 名>.ts.net/` を開く
2. token を入力してログインし、ボードを表示する。**ログイン前に追加するとアイコンが付かない** ——
   アイコンも manifest もログイン前は 401 になる
3. 共有ボタン(□に↑) → 「ホーム画面に追加」
4. ホーム画面のアイコンから起動する(これで `display: standalone` の PWA として動く)。token をもう一度求められたら入力する
5. アプリ内の「Enable notifications…」のバナーで「Enable」を押し、通知を許可する

token を Mac の Keychain に置いてあれば([管理MCP の登録](human-surface-credential.md))、
`security find-generic-password -s tidepool-admin -w | tr -d '\n' | pbcopy` でコピーし、同じ Apple Account の iPhone に
そのまま貼り付けられる。

### ほかのブラウザ

Mac の Chrome などは、盤面を開いて「Enable」を押すだけでよい。鍵を設定する前に許可していたブラウザは、バナーが
出ない代わりに、ページを再読み込みすると購読が作られる。macOS のシステム設定でも、そのブラウザの通知を許可しておく。

### 購読を確かめる

盤面が持つ購読の配信先を並べる。iPhone は `web.push.apple.com`、Chrome は `fcm.googleapis.com` と出る
(盤面の家が既定の `~/.tidepool/board` の場合)。

```sh
limactl shell <instance> node -e 'const {DatabaseSync}=require("node:sqlite"); const db=new DatabaseSync(process.env.HOME+"/.tidepool/board/board.sqlite",{readOnly:true}); console.log(db.prepare("select endpoint from push_subscriptions").all().map(r=>new URL(r.endpoint).host))'
```

## 5. quiet hours を設定する(任意、既定 23:00–07:00)

WebUI の settings タブで変える。この時間帯の通知は送られず、明けたときに1通にまとまる。例外は、
保護ブランチの CI が赤いか、PR がその CI を待って進まないことを知らせる question で、この時間帯でもすぐに届く(ADR 0535)。朝もまだ開いていれば、
まとめの件数にも入る。取り分の残し方を `awake` にしたウィンドウでは、盤面がこの間に使用量を先に使う。
