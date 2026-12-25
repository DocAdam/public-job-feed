function clean(value) {
  return String(value || "").trim();
}

function classifyFetchError(ats, error = {}) {
  const source = clean(ats).toLowerCase();
  const message = clean(error.message || error.Error).toLowerCase();
  const status = Number(error.status || error.HttpStatus) || 0;
  const name = clean(error.name).toLowerCase();

  if (error.category === "destination_policy") return "DESTINATION_POLICY";
  if (error.category === "redirect_failure") return "REDIRECT_FAILURE";
  if (error.category === "body_limit") return "RESPONSE_LIMIT";
  if (error.category === "resolution_failure") return "DNS_FAILURE";
  if (error.skip || /no usable .* fetch url/.test(message)) return "NO_USABLE_URL";
  if (name === "aborterror" || /abort|timed? out|timeout/.test(message)) return "TIMEOUT";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "UPSTREAM_SERVER_ERROR";
  if (status === 404 || status === 410) return "BOARD_NOT_FOUND";
  if (status === 401 || status === 403) return "ACCESS_BLOCKED";
  if (source === "workday" && status === 422) return "ENDPOINT_REJECTED";
  if (status >= 400) return "HTTP_CLIENT_ERROR";
  if (error.diagnostics?.error_class === "unexpected_content_type") return /html|careers|challenge|homepage/.test(error.diagnostics.response_detail || "") ? "UNEXPECTED_HTML_RESPONSE" : "UNEXPECTED_CONTENT_TYPE";
  if (error.diagnostics?.error_class === "schema_validation_failure") return "SCHEMA_VALIDATION_FAILURE";
  if (error.diagnostics?.error_class === "application_rejection") return "APPLICATION_REJECTION";
  if (error.diagnostics?.error_class === "incomplete_collection") return "INCOMPLETE_COLLECTION";
  if (/json|parse|unexpected token|html/.test(message)) return "RESPONSE_PARSE_ERROR";
  if (/dns|enotfound|getaddrinfo|network|fetch failed|econn/.test(message)) return "NETWORK_ERROR";
  return "UNKNOWN_FETCH_ERROR";
}

module.exports = { classifyFetchError };
