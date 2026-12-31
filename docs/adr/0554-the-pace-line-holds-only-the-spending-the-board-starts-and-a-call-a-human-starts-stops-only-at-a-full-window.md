# ペース線は盤面が始めた消費だけに掛かり、人間が始めた呼び出しは満杯の窓でだけ止まる

2026-12-31 の triage(issue #5702)で決定。ペース線は、盤面が自分で進める消費を抑えて人間の取り分を残すためにある([ADR 0030](0030-throttle-paces-usage-against-elapsed-time.md))。
しかし Board call の門は、盤面が実行する呼び出しをすべて盤面の消費と数え、人間が始めて答えを待つ呼び出しまでペース線で断っていた。取り分を
残す相手を、その取り分のために待たせていた。観測と費用は #5702 に置く。

## 決定

1. **ペース線が掛かるのは、盤面が始めた消費だけである。** 誰が実行するかでなく、誰が始めたかで分ける。
   - 人間が始めた: issue の検査、AI 下書き、人間が画面で求めた翻訳。
   - 盤面が始めた: worker の pickup、振り返り Board call、pickup 時の query の翻訳、session の終わりに会話の文を作る呼び出し([ADR 0552](0552-the-decision-log-is-read-as-one-conversation-per-root-whose-messages-are-written-when-a-session-ends-and-reading-advances-only-over-what-was-shown.md) 決定4)。
     振り返りの Retry は人間が押すが、撃つのは sweep なのでこちらに入る([ADR 0169](0169-the-poll-sweep-is-the-only-trigger-for-the-second-attribution-and-the-draft-and-the-doors-do-not-fire-them.md))。
   - 同じ用途でも、始めた側が違えば門も違う。作れなかった会話の文を、人間が会話を開いた時に作り直すのは、人間が始めた呼び出しである。
2. **人間が始めた呼び出しを使用量で止めるのは、使用率 100% の窓だけである。** 撃っても Provider に断られる。表の行で走る呼び出しは、model 固有の
   窓だけが 100% なら同じティアの次の行で撃つ。認証の Quarantine の間に撃たないことは変わらない。
3. **使用量を読めない記録は、人間が始めた呼び出しを止めず、読み直しもしない。** ADR 0530 決定3 を置き換える。満杯なら Provider が断り、その理由を
   人間に返す。盤面が始めた消費は、今までどおり fail-closed で止まる。

## 退けた形

- **検査と下書きだけを例外にする** —— 人間が求めた翻訳に同じ欠陥が残り、Board call が増えるたびに例外かどうかを決め直す。
- **100% でも撃って Provider に断らせる** —— model 固有の窓だけが満杯のとき、次の行へ移れない。
- **検査を飛ばして登録する** —— 内容の足りない issue を止める門が無くなる。

## 帰結

- 読めなかった記録は、次に pickup が使用量を読むまで残り、その間は振り返り Board call が撃てない。登録は pickup の契機なので、ふつうは登録で直る。
- 100% の記録は、リセット時刻か次の読み取りまで人間の呼び出しを止める。Provider が予定より早く枠を戻しても、pickup の候補が無い盤面は気づかない。
