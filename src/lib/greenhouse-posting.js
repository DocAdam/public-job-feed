"use strict";

// A selector on a hosted Greenhouse URL must agree with its job path.
// Custom employer hosts have a separate, board-scoped check.
const hosts = new Set(["boards.greenhouse.io", "job-boards.greenhouse.io", "job-boards.eu.greenhouse.io"]);
function greenhouseBoardHost(hostname) {
  return hosts.has(String(hostname || "").toLowerCase());
}

function greenhouseJobId(url) {
  if (!greenhouseBoardHost(url.hostname) || url.protocol !== "https:" ||
      url.port || url.username || url.password) return "";
  const match = /^\/[^/]+\/jobs\/(\d+)\/?$/.exec(url.pathname);
  if (!match) return "";
  const ids = url.searchParams.getAll("gh_jid");
  if (ids.length && (ids.length !== 1 || ids[0] !== match[1])) return "";
  return match[1];
}

module.exports = { greenhouseBoardHost, greenhouseJobId };
