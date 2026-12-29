const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { parseNote } = require("../legacy/parse.js");

/**
 * Read every note of a directory.
 * @param {string} dir
 * @returns {Array<{id: string, title: string, date: string, tags: string[], body: string}>}
 */
function loadNotes(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => ({ id: name.slice(0, -3), ...parseNote(readFileSync(join(dir, name), "utf8")) }));
}

/**
 * Count the notes of each tag.
 * @param {Array<{tags: string[]}>} notes
 * @returns {Map<string, number>}
 */
function countTags(notes) {
  const counts = new Map();
  for (const note of notes) for (const tag of note.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  return counts;
}

module.exports = { loadNotes, countTags };
