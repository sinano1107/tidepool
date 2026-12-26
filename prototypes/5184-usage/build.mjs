import { readFileSync as r, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const R = fileURLToPath(new URL("../../", import.meta.url)); const esbuild = createRequire(R + "package.json")("esbuild");
const js = esbuild.transformSync(r(new URL("proto.jsx", import.meta.url), "utf8"), { loader: "jsx" }).code;
const css = ["colors", "typography", "spacing", "base"].map((f) => r(`${R}design-system/tokens/${f}.css`, "utf8")).join("\n") + r(R + "design-system/styles.css", "utf8").replace(/@import[^;]+;/g, "");
const safe = (s) => s.replace(/<\/script/g, "<\\/script");
writeFileSync(new URL("queue-usage-prototype.html", import.meta.url), `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PROTOTYPE #5184 使用量の画面</title><style>${css}\nbody{margin:0;background:var(--surface-page);color:var(--text-body)}</style></head><body><div id="root"></div>${["public/vendor/react.js", "public/vendor/react-dom.js", "_ds_bundle.js"].map((f) => `<script>${safe(r(R + f, "utf8"))}</script>`).join("")}<script>${safe(js)}</script></body></html>`);
