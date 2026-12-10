# 盤面の記録は worker のコマンド文を伏せずに持ち、秘密の境界は記録の読み手で引く

2026-12-11 の triage → grilling(issue #4409)で決定。Codex は stdout の `command` から秘密を伏せる(`[REDACTED_SECRET]`)が、
Hook の台帳(ADR 0469)は伏せる前の文を持つ。この非対称から「台帳だけに生の秘密が残る」疑いが立った。調べると、盤面は
Claude・Codex のどちらの記録でもコマンド文を伏せておらず、問いは「Codex に揃えるか」ではなく「記録に秘密の境界が要るか」だった。
記録の読み手の列挙と、Codex の固定版の source の読みは #4409 に置く。

## 決定

1. **盤面の記録(transcript・Hook の台帳・Episode の行動行)は、worker が書いたコマンド文と出力を伏せずに持つ。** 秘密の境界は、
   記録の文が届く読み手を限ることで引く。届くのは、元の worker と同じ workspace を見られる agent(self RCA・Auditor の RCA)と、
   盤面の判事・起草の Board call だけである。前者は workspace の秘密を自分で読める。後者は提供元をまたぎうるが、それは Board call の
   提供元の選び方の問いで、ADR 0296 の欄(#2412)と第3の提供元(#194)が持つ。起草の出力は Memory の candidate で、worker に届くのは
   人間が文言を承認した後である。GitHub へ記録の文をそのまま出す経路は無く、人間の面(WebUI・HTTP API)に出るのは failure question の
   運ぶ CLI の stderr の末尾と最後の発言だけで、読むのは盤面の持ち主である。
2. **Codex の stdout 由来の行動行は、伏せ字の `args` のままにする。** ADR 0469 決定3(stdout を正とし、台帳は対応の無い呼び出しだけを足す)
   は変えない。伏せる前の文は台帳の Pre に必ず残るので、事実は失われない。
3. **Codex の skill の本文は `aggregated_output` のまま読む(ADR 0340 決定1)。** Codex は出力を伏せない(固定版の source の読み)ので、stdout と台帳の間に出力の
   非対称は無い。

## 退けた案

- **記録に書くときに伏せる(Codex の `redact_secrets` 相当)。** 守れる相手は「Codex だけの workspace の秘密を Claude の判事に渡さない」
  1つだけで、それは提供元の欄で解く問いである。パターンで伏せる方式は取りこぼしを前提にし(Codex の規則は正規表現4つ)、
  判事が読むコマンドを読み分けにくくし、溜まった行の backfill も要る。
- **prompt に出すときだけ伏せる。** 同じ理由で守るものが無い。
- **照合の取れた Codex の行の `args` を台帳の文に揃える。** 得るのは判事が秘密の値を読めることだけである。代わりに、照合の誤りが
  「見分けられる2重の行」(ADR 0469 決定3 が受け入れた過剰)から「黙って別の呼び出しの文が入った行」に変わり、行の `args` が
  `transcript_ref` の指す行から導けなくなる(ADR 0083 追記の「原文は transcript が正本」)。

## 波及

ADR 0313 決定6 の「秘密を含みうるのは `.stderr.log` だけ」に Status 追記。GLOSSARY.md の Transcript の項に足した。
