#!/usr/bin/env node
const { loadNotes, countTags } = require("./store.js");
const { formatList, formatNote, formatTags } = require("./format.js");

/**
 * Run one command and return what it prints.
 * @param {string[]} args
 * @returns {string}
 */
function run([command, dir, id]) {
  const notes = loadNotes(dir);
  if (command === "list") return formatList(notes);
  if (command === "tags") return formatTags(countTags(notes));
  if (command === "show") {
    const note = notes.find((n) => n.id === id);
    if (!note) throw new Error(`no note ${id}`);
    return formatNote(note);
  }
  throw new Error(`unknown command ${command}`);
}

module.exports = { run };

if (require.main === module) console.log(run(process.argv.slice(2)));
