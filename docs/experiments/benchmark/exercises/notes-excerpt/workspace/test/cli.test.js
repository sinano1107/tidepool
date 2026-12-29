const test = require("node:test");
const assert = require("node:assert");
const { join } = require("node:path");
const { run } = require("../src/cli.js");
const dir = join(__dirname, "../notes");

test("list prints one line per note", () => assert.equal(run(["list", dir]).split("\n").length, 3));
test("show prints the body", () => assert.match(run(["show", dir, "books"]), /history of maps/));
test("tags counts notes", () => assert.match(run(["tags", dir]), /2  home/));
