"use strict";
const { decodeHtmlEntities } = require("../html-entities");

function getAttribute(tag, attribute) {
  for (const match of String(tag || "").matchAll(/\s([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=`<>]+))/g)) {
    if (match[1].toLowerCase() === attribute) return decodeHtmlEntities(match[2] ?? match[3] ?? match[4]).trim();
  }
  return "";
}

// Pagination and posting identity must use the same active markup.
function* listingTokens(html) {
  const source = String(html || "");
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?[a-z][\w:.-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  let templates = 0, svgDepth = 0, cursor = 0;
  for (let match; (match = tags.exec(source));) {
    if (!templates && match.index > cursor) yield { name: "#text", text: source.slice(cursor, match.index) };
    cursor = tags.lastIndex;
    if (!match[1]) continue;
    const name = match[1].toLowerCase();
    // SVG icons can close their title or style in the opening tag.
    if (svgDepth && match[0].endsWith("/>")) continue;
    if (name === "svg" && !match[0].endsWith("/>")) svgDepth++;
    if (name === "/svg" && svgDepth) svgDepth--;
    if (/^(?:script|style|noscript|textarea|title|iframe|xmp|noembed)$/.test(name)) {
      const close = new RegExp(`</${name}\\s*>`, "ig");
      close.lastIndex = tags.lastIndex;
      if (!close.exec(source)) return;
      cursor = tags.lastIndex = close.lastIndex;
    } else if (name === "template") {
      templates++;
    } else if (name === "/template") {
      if (templates) templates--;
    } else if (!templates) {
      yield { name, tag: match[0], index: match.index };
    }
  }
}

module.exports = { getAttribute, listingTokens };
