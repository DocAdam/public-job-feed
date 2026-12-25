// Diagnostics are evidence, not proof that a board has closed.
const SENSITIVE = /token|secret|password|passwd|authorization|cookie|credential|api.?key|session|csrf|signature/i;
const PREVIEW_BYTES = 2048;
function safeUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return '[unsupported URL]';
    if (url.hostname.length > 253) return '[invalid URL]';
    if (url.username || url.password || url.href.length > PREVIEW_BYTES) return url.origin + '/[redacted]';
    url.hash = '';
    if (url.search) url.search = '?[redacted]';
    url.pathname = url.pathname.replace(/\/(token|secret|session|key)\/[^/]+/gi, '/$1/[redacted]');
    return url.href.length <= PREVIEW_BYTES ? url.href : url.origin + '/[redacted]';
  } catch { return '[invalid URL]'; }
}
function redactText(value) {
  return String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, '[script omitted]')
    .replace(/<(?:input|meta)\b[^>]*(?:>|$)/gi, '[input omitted]')
    .replace(/https?:\/\/[^\s<>"']+/gi, value => safeUrl(value))
    .replace(/\b(Bearer|Basic)\s+[a-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/(["']?[\w-]{0,80}(?:token|secret|password|passwd|authorization|cookie|credential|api.?key|session|csrf|signature)[\w-]{0,80}["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;<>]+)/gi, '$1[redacted]');
}
function preview(text) {
  try {
    const scrub = value => Array.isArray(value) ? value.map(scrub) : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SENSITIVE.test(key) ? '[redacted]' : scrub(item)])) : value;
    text = JSON.stringify(scrub(JSON.parse(text)));
  } catch {}
  // Redact before truncation so a split credential cannot escape the filter.
  return Buffer.from(redactText(text)).subarray(0, PREVIEW_BYTES).toString('utf8').replace(/\uFFFD$/, '');
}
function payloadShape(body) {
  if (!body) return null;
  try {
    const shape = value => Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).filter(([key]) => !SENSITIVE.test(key)).map(([key, item]) => [key, shape(item)]))
      : typeof value;
    return shape(JSON.parse(body));
  } catch { return { format: 'unparsed' }; }
}
function responseEvidence(url, options, response, text, fullBoard = false) {
  const contentType = response.headers.get('content-type') || '';
  const isHtml = /\btext\/html\b|application\/xhtml/i.test(contentType) || /^\s*(?:<!doctype html|<html)\b/i.test(text);
  const title = isHtml ? String(text).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] : '';
  const finalUrl = response.url || url;
  let detail = '';
  if (response.status === 404 || response.status === 410) detail = 'endpoint_not_found';
  else if (isHtml && /captcha|cf-chl-|verify (?:that )?you are human|access denied/i.test(text)) detail = 'access_challenge';
  else if (isHtml && response.redirected && new URL(finalUrl).hostname === 'www.bamboohr.com' && new URL(finalUrl).pathname === '/' && /BambooHR.*HR Software/i.test(title || '')) detail = 'redirected_to_vendor_homepage';
  else if (isHtml && response.redirected && /\/careers\/?$/.test(new URL(finalUrl).pathname)) detail = 'redirected_to_careers_page';
  else if (isHtml) detail = 'unexpected_html_response';
  const responseLength = Buffer.byteLength(text);
  const retryAfter = response.headers.get('retry-after') || '';
  const range = response.headers.get('content-range');
  const span = range && /^\w+ (\d+)-(\d+)\/(\d+)$/.exec(range);
  const partialRange = range && !(span && Number(span[1]) === 0 && Number(span[2]) + 1 === Number(span[3]));
  const links = response.headers.get('link') || '';
  // Inspect relation parameters only. A next-page URL can contain credentials.
  const parameters = /<[^>]*>|;\s*([\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;,\s]+))/g;
  const morePages = [...links.matchAll(parameters)].some(([, name, quoted, token]) =>
    name?.toLowerCase() === 'rel' && (quoted ?? token).toLowerCase().split(/\s+/).includes('next'));
  return {
    request_url: safeUrl(url), request_method: options.method || 'GET',
    http_status: response.status, content_type: contentType.slice(0, 200),
    redirect_chain: response.redirectChain || [], redirect_chain_complete: Boolean(response.redirectChain) || !response.redirected,
    redirected: Boolean(response.redirected), final_url: safeUrl(finalUrl),
    response_length: responseLength,
    response_prefix: fullBoard && responseLength > 1024 ** 2 ? "[large board response omitted]" : preview(text),
    html_title: preview(title).slice(0, 300), response_detail: detail,
    retry_after: /^(?:\d+|[A-Za-z]{3}, .+ GMT)$/.test(retryAfter) ? retryAfter.slice(0, 100) : null,
    request_payload_shape: payloadShape(options.body),
    ...(partialRange || morePages ? { collection_continues: true } : {}),
  };
}
function failureStage(error) {
  if (error.diagnostics?.error_class) return error.diagnostics.error_class;
  if (error.errorClass) return error.errorClass;
  if (Number(error.status || error.HttpStatus) >= 400) return 'http_failure';
  if (/timeout|timed out|aborted|fetch failed|network|enotfound|econn/i.test(error.message || error.Error || '')) return 'transport_failure';
  if (/json|parse|unexpected token/i.test(error.message || error.Error || '')) return 'parse_failure';
  return 'unknown_failure';
}
function retryCategory(ats, errorClass, status, failures = 1, stage = '') {
  if (['TIMEOUT', 'NETWORK_ERROR', 'RATE_LIMITED', 'UPSTREAM_SERVER_ERROR'].includes(errorClass) || status === 429 || status >= 500) return 'transient_retry';
  if (status === 410 || errorClass === 'NO_USABLE_URL') return 'catalog_review';
  if (status === 404 || errorClass === 'BOARD_NOT_FOUND') return 'slow_revalidation';
  if (ats === 'workday' && status === 422) return failures >= 2 ? 'adapter_review' : 'slow_revalidation';
  if (['parse_failure', 'schema_validation_failure', 'unexpected_content_type', 'application_rejection', 'incomplete_collection'].includes(stage) || /PARSE|HTML/.test(errorClass)) return 'adapter_review';
  return 'slow_revalidation';
}
function boardDiagnostic(ats, slug, catalogUrl, requestUrl, error, attemptedAt) {
  const evidence = error.diagnostics || {};
  return {
    board_key: `${ats}|${slug}`.toLowerCase(), ats, catalog_url: safeUrl(catalogUrl),
    request_url: safeUrl(requestUrl), request_method: ats === 'workday' ? 'POST' : 'GET',
    http_status: Number(error.status) || null, content_type: '', redirect_chain: [],
    redirect_chain_complete: false, final_url: '', response_length: null, response_prefix: '',
    ...evidence,
    ...(ats === 'workday' ? { workday: (() => {
      try { const url = new URL(evidence.request_url || requestUrl); const parts = url.pathname.split('/').filter(Boolean);
        return { tenant: parts[2] || '', hostname: url.hostname, site: parts[3] || '', source_url: safeUrl(catalogUrl), constructed_endpoint: safeUrl(requestUrl) };
      } catch { return null; }
    })() } : {}),
    error_class: failureStage(error), attempted_at: attemptedAt,
    last_success_at: null, successful_snapshot_count: null,
    history_scope: 'not joined; use failure analysis',
  };
}
module.exports = { safeUrl, redactText, preview, payloadShape, responseEvidence, failureStage, retryCategory, boardDiagnostic };

function rejectJobResponse(result, stage, message, details = {}) {
  const error = new Error(message);
  error.status = result.status;
  error.diagnostics = { ...result.diagnostics, error_class: stage, ...details };
  throw error;
}

function validateJobResponse(result, arrayKeys, { allowRootArray = true, completeBoard = false } = {}) {
  const data = result.data;
  const rejection = data && !Array.isArray(data) && rejectedListing(data, completeBoard);
  if (rejection) rejectJobResponse(result, 'application_rejection', 'ATS application rejected request');
  if (allowRootArray && Array.isArray(data)) return data;
  for (const key of arrayKeys) {
    const jobs = key.split('.').reduce((value, part) => value?.[part], data);
    if (Array.isArray(jobs)) return jobs;
  }
  rejectJobResponse(result, 'schema_validation_failure', 'Expected a supported jobs array');
}
module.exports.validateJobResponse = validateJobResponse;

function hasReportedError(value) {
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return typeof value === 'string' ? Boolean(value.trim()) : Boolean(value);
}
function rejectedListing(data, completeBoard) {
  const errors = data?.errors;
  if (data?.success === false) return true;
  if (completeBoard) return hasReportedError(data?.error) || hasReportedError(errors);
  return Boolean(data?.error || (Array.isArray(errors) && errors.length));
}
function isUsablePosting(job, postingFields) {
  if (!job || typeof job !== 'object' || Array.isArray(job) || rejectedListing(job, true)) return false;
  if (Number.isFinite(job.id) || (typeof job.id === 'string' && job.id.trim())) return true;
  return postingFields.some(field => typeof job[field] === 'string' && job[field].trim());
}
module.exports.isUsablePosting = isUsablePosting;
function validateBoardPostings(result, { listKey, postingFields, total }) {
  const data = result.data;
  const jobs = validateJobResponse(result, listKey ? [listKey] : [], { allowRootArray: !listKey, completeBoard: true });
  const declared = typeof total === 'string' && /^\d+$/.test(total) ? Number(total) : total;
  const details = { received_postings: jobs.length };
  if (declared !== undefined) {
    if (!Number.isSafeInteger(declared) || declared < 0) {
      rejectJobResponse(result, 'schema_validation_failure', 'Invalid declared job count', details);
    }
    details.declared_postings = declared;
  }
  if ([202, 206].includes(result.status) || result.diagnostics?.collection_continues || data.partial === true ||
      data.moreDataAvailable === true || data.hasMore === true || data.nextCursor ||
      (declared !== undefined && declared !== jobs.length)) {
    rejectJobResponse(result, 'incomplete_collection', 'Response does not contain a complete job list', details);
  }
  const invalid = jobs.filter(job => !isUsablePosting(job, postingFields)).length;
  if (invalid) {
    const stage = invalid === jobs.length ? 'schema_validation_failure' : 'incomplete_collection';
    rejectJobResponse(result, stage, 'Response contains an invalid job record', { ...details, invalid_postings: invalid });
  }
  return jobs;
}
module.exports.validateBoardPostings = validateBoardPostings;

// Keep the collector's existing success/empty/failed result. Add traversal
// evidence to the accepted result or to the original error (including 429).
function rejectPage(result, reason, stage = 'incomplete_collection') {
  rejectJobResponse(result, stage, 'Board pagination: ' + reason, { pagination: { stop_reason: reason } });
}

async function collectPages(collect) {
  const progress = { pages_attempted: 0, pages_received: 0, expected_records: null, retrieved_records: 0 };
  async function requestPage(send) {
    progress.pages_attempted++;
    const result = await send();
    progress.pages_received++;
    if ([202, 206].includes(result.status) || result.diagnostics?.collection_continues) {
      rejectPage(result, 'partial_response');
    }
    return result;
  }
  try {
    const { stopReason, ...board } = await collect(progress, requestPage);
    return { ...board, pagination: { ...progress, complete: true, stop_reason: stopReason } };
  } catch (error) {
    const stop = error.diagnostics?.pagination?.stop_reason || failureStage(error);
    error.diagnostics = { ...error.diagnostics, pagination: { ...progress, complete: false, stop_reason: stop } };
    throw error;
  }
}
module.exports.collectPages = collectPages;
module.exports.rejectPage = rejectPage;
