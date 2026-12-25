const outbound = require("./outbound-http");
const { safeUrl, payloadShape, responseEvidence } = require('./failure-diagnostics');

async function fetchResponse(url, options = {}, json = true, fullBoard = false) {
  let diagnostics = {
    request_url: safeUrl(url), request_method: options.method || 'GET',
    request_payload_shape: payloadShape(options.body), error_class: 'transport_failure',
  };
  try {
    const allowedHost = outbound.fixedApiHost(url);
    const response = await outbound.request(url, {
      allowedHost, allowHttp: !allowedHost, timeoutMs: options.timeoutMs,
      maxBytes: fullBoard ? 64 * outbound.MiB : undefined,
      headers: { accept: json ? 'application/json' : 'text/html', 'user-agent': 'public-job-feed-sample/0.1', ...(options.headers || {}) },
      method: options.method || 'GET', body: options.body,
    });
    const text = await response.text();
    diagnostics = responseEvidence(url, options, response, text, fullBoard);
    const fail = (message, errorClass) => {
      const error = new Error(message);
      error.status = response.status;
      error.diagnostics = { ...diagnostics, error_class: errorClass };
      throw error;
    };
    if (!response.ok) fail(`HTTP ${response.status}`, 'http_failure');
    if (!json) return { text, status: response.status, diagnostics };
    if (diagnostics.response_detail && /html|careers|challenge|homepage/.test(diagnostics.response_detail)) {
      fail('Expected JSON; received HTML', 'unexpected_content_type');
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; }
    catch {
      const nonJsonType = diagnostics.content_type && !/application\/(?:[\w.-]+\+)?json/i.test(diagnostics.content_type);
      fail('Invalid JSON response', nonJsonType ? 'unexpected_content_type' : 'parse_failure');
    }
    // Some servers omit or mislabel JSON. Preserve support for valid JSON in that case.
    return { data, status: response.status, diagnostics };
  } catch (error) {
    if (!error.diagnostics) error.diagnostics = { ...diagnostics, error_class: error.category || 'transport_failure',
      ...(error.category ? { request_stage: error.stage, redirect_count: error.redirectCount } : {}) };
    throw error;
  }
}
function fetchJson(url, options = {}) { return fetchResponse(url, options, true); }
function fetchText(url, options = {}) { return fetchResponse(url, options, false); }
// A full Greenhouse or Lever list can exceed the standard JSON limit.
const boardQueue = [];
let activeBoards = 0;
async function fetchFullBoardJson(url) {
  if (!["boards-api.greenhouse.io", "api.lever.co"].includes(outbound.fixedApiHost(url))) {
    throw new Error("Unsupported full-board API host");
  }
  if (activeBoards < 2) activeBoards++;
  else await new Promise(resolve => boardQueue.push(resolve));
  try {
    return await fetchResponse(url, {}, true, true);
  } finally {
    // Transfer the active slot to the oldest waiting board.
    if (boardQueue.length) boardQueue.shift()();
    else activeBoards--;
  }
}
module.exports = { fetchJson, fetchText, fetchFullBoardJson };
