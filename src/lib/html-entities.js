// Decode one layer without treating an attribute value as HTML markup.
const named = { amp: "&", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", lt: "<", gt: ">" };
function decodeHtmlEntities(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (original, decimal, hexadecimal, name) => {
    if (name) {
      const key = name.toLowerCase();
      return Object.hasOwn(named, key) ? named[key] : original;
    }
    const code = Number.parseInt(decimal || hexadecimal, decimal ? 10 : 16);
    if (!Number.isSafeInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return original;
    return String.fromCodePoint(code);
  });
}
function htmlToText(value) {
  return decodeHtmlEntities(String(value ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}
module.exports = { decodeHtmlEntities, htmlToText };
