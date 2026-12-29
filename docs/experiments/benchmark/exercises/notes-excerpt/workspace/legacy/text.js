/**
 * The first characters of a body on one line, for a list.
 * @param {string} body
 * @param {number} max
 * @returns {string}
 */
function excerpt(body, max) {
  const line = body.replace(/\s+/g, " ");
  return line.length <= max ? line : line.slice(0, max) + "...";
}

/**
 * Pad a cell to a width with spaces.
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
function pad(text, width) {
  return text + " ".repeat(Math.max(0, width - text.length));
}

module.exports = { excerpt, pad };
