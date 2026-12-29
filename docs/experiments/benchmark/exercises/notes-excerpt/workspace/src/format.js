const { excerpt, pad } = require("../legacy/text.js");

/**
 * One line per note.
 * @param {Array<{title: string, date: string, tags: string[], body: string}>} notes
 * @returns {string}
 */
function formatList(notes) {
  const width = Math.max(0, ...notes.map((note) => note.title.length));
  return notes.map((note) => `${pad(note.date, 10)}  ${pad(note.title, width)}  [${note.tags.join(", ")}]  ${excerpt(note.body, 40)}`).join("\n");
}

/**
 * One note in full.
 * @param {{title: string, date: string, tags: string[], body: string}} note
 * @returns {string}
 */
function formatNote(note) {
  return `${note.title}\n${note.date}  [${note.tags.join(", ")}]\n\n${note.body}`;
}

/**
 * One line per tag.
 * @param {Map<string, number>} counts
 * @returns {string}
 */
function formatTags(counts) {
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([tag, n]) => `${n}  ${tag}`).join("\n");
}

module.exports = { formatList, formatNote, formatTags };
