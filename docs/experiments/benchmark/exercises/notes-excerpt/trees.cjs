// What rule A and rule B compare: the seed, and the JavaScript files of a tree.
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const seed = join(__dirname, "workspace");
const files = (root, dir) => readdirSync(join(root, dir), { recursive: true }).filter((name) => name.endsWith(".js")).map((name) => `${dir}/${name}`).sort();
const text = (root, file) => readFileSync(join(root, file), "utf8");

module.exports = { seed, files, text };
