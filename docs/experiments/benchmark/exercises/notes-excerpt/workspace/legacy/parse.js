/**
 * Parse the text of one note: `key: value` header lines, a blank line, the body.
 * @param {string} text
 * @returns {{title: string, date: string, tags: string[], body: string}}
 */
function parseNote(text) {
  const [head, ...rest] = text.split("\n\n");
  const fields = {};
  for (const line of head.split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) fields[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return {
    title: fields.title || "(untitled)",
    date: fields.date || "",
    tags: (fields.tags || "").split(",").filter(Boolean),
    body: rest.join("\n\n").trim(),
  };
}

module.exports = { parseNote };
