"use strict";

const { locationPlaces, reportPlace } = require("./work-arrangement");
const { normalizeCompanyKey } = require("./company-key");

function family(row, formatRole) {
  const title = String(row.Title || "").replace(/\s+/g, " ").trim();
  // Only reviewed language names qualify. Other labels can name specialties.
  const language = title.match(/^Content Writer - (Amharic|Urdu) - Remote$/i);
  if (language) {
    const countries = locationPlaces({ Location: row.Location })
      .filter(place => place.code && !place.inferred)
      .map(place => place.code);
    if (!countries.length) return null;
    return {
      key: "content-writer-language-remote",
      qualifier: language[1].toLowerCase(),
      countries,
      title: "Remote Content Writers — multiple languages",
      scope: "Multiple countries and languages",
    };
  }

  // A title may label a place already supported by the posting. It cannot
  // supply missing geography or replace a different location on the row.
  const suffix = title.match(/^(.+?)\s+\(([^)]+)\)$/) || title.match(/^(Remote .+?) - (.+)$/i);
  const place = reportPlace(row.Location, suffix?.[2]);
  if (!title || !place) return null;
  const role = place.matchesLabel ? suffix[1] : title;
  return {
    key: place.scope + ":" + role.toLowerCase(),
    qualifier: place.code,
    title: formatRole(role) + " — multiple locations",
    scope: "Multiple locations",
  };
}

// Keep the report's order. Emit a group at its first row only when the
// places differ. Language summaries need distinct languages and countries.
function presentationGroups(rows, companyName, formatRole = title => title) {
  const candidates = new Map();
  const entries = rows.map(row => {
    const candidate = family(row, formatRole);
    const company = normalizeCompanyKey(companyName(row));
    if (!candidate || !company) return { row };
    const key = company + "\u0000" + candidate.key;
    if (!candidates.has(key)) candidates.set(key, {
      title: candidate.title, scope: candidate.scope, qualifiers: new Set(), rows: [],
      countries: candidate.countries ? new Set() : null,
    });
    const group = candidates.get(key);
    group.qualifiers.add(candidate.qualifier);
    for (const code of candidate.countries || []) group.countries.add(code);
    group.rows.push(row);
    return { row, group };
  });
  return entries.flatMap(({ row, group }) => {
    if (!group || group.qualifiers.size < 2 || (group.countries && group.countries.size < 2)) return [{ row }];
    return group.rows[0] === row ? [{ row, group }] : [];
  });
}

module.exports = { presentationGroups };
