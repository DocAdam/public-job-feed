const { networkInterfaces } = require("node:os");
const http = require("node:http");
const https = require("node:https");
const tls = require("node:tls");
const { isIP } = require("node:net");
const { Transform, Writable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");
const { destination, resolveAddresses, selectAddress, OutboundError } = require("./outbound-destination");
const { safeUrl } = require("./failure-diagnostics");

const MiB = 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);
const fixedApiHosts = new Set(["api.ashbyhq.com", "boards-api.greenhouse.io", "api.lever.co"]);
function fixedApiHost(input) {
  if (URL.canParse(input)) {
    const { hostname } = new URL(input);
    if (fixedApiHosts.has(hostname)) return hostname;
  }
}

function openConnection(url, address, { method, headers, body, signal }) {
  const secure = url.protocol === "https:";
  const client = secure ? https : http;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // A private, direct agent has no proxy configuration or reusable socket.
  // Node dials the numeric address. TLS authenticates the original authority.
  const agent = new client.Agent({ keepAlive: false, proxyEnv: {} });
  const options = {
    agent, hostname: address, port: secure ? 443 : 80, method, path: url.pathname + url.search,
    headers: { ...headers, host: url.host, connection: "close", "accept-encoding": "gzip, deflate, br" },
    signal, maxHeaderSize: 16 * 1024,
    ...(secure ? { servername: isIP(host) ? "" : host, rejectUnauthorized: true,
      checkServerIdentity: (_peer, cert) => tls.checkServerIdentity(host, cert) } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = client.request(options, resolve);
    req.once("error", reject);
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new OutboundError("transport_failure", "Protocol upgrade is unsupported"));
    });
    req.end(body);
  });
}

async function readBody(res, { maxBytes, prefixBytes, signal }) {
  let wireBytes = 0, bytes = 0;
  const chunks = [];
  const limit = () => new OutboundError("body_limit", "Response exceeds byte limit");
  const wire = new Transform({ transform(chunk, encoding, done) {
    wireBytes += chunk.length;
    done(wireBytes > maxBytes ? limit() : null, chunk);
  } });
  const encoding = (res.headers["content-encoding"] || "identity").trim().toLowerCase();
  const decoders = { gzip: zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };
  const decode = Object.hasOwn(decoders, encoding) && decoders[encoding];
  if (encoding !== "identity" && !decode) throw new OutboundError("transport_failure", "Unsupported content encoding");
  const sampled = new Error("Sample complete");
  const sink = new Writable({ write(chunk, _, done) {
    if (prefixBytes && bytes + chunk.length > prefixBytes) {
      chunks.push(chunk.subarray(0, prefixBytes - bytes));
      bytes = prefixBytes;
      return done(sampled);
    }
    bytes += chunk.length;
    if (bytes > maxBytes) return done(limit());
    chunks.push(chunk);
    done();
  } });
  let complete = true;
  try { await pipeline(res, wire, ...(decode ? [decode()] : []), sink, { signal }); }
  catch (error) {
    if (error !== sampled) throw error;
    complete = false;
  }
  return { buffer: Buffer.concat(chunks, bytes), bytes, wireBytes, complete };
}

function requestHeaders(input) {
  const result = {};
  for (const [key, value] of new Headers(input)) {
    if (["accept", "user-agent", "content-type", "if-none-match", "if-modified-since"].includes(key)) result[key] = value;
  }
  return result;
}

function createClient({ resolve = resolveAddresses, interfaces = networkInterfaces, open = openConnection } = {}) {
  return async function request(input, options = {}) {
    const { allowHttp = false, allowedHost, maxRedirects = 5, maxBytes = 32 * MiB, prefixBytes,
      onAttempt, timeoutMs = 20000 } = options;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    let method = options.method || "GET", body = options.body, stage = "destination", attempt;
    const chain = [], seen = new Set();
    try {
      let url = destination(input, { allowHttp, allowedHost });
      const headers = requestHeaders(options.headers);
      for (;;) {
        signal.throwIfAborted();
        if (seen.has(url.href)) throw new OutboundError("redirect_failure", "Redirect loop");
        seen.add(url.href);
        stage = "resolution";
        const address = await selectAddress(url, signal, resolve, interfaces);
        signal.throwIfAborted();
        stage = "connection";
        attempt = { sequence: chain.length + 1, request_url: safeUrl(url), request_method: method,
          attempted_at: new Date().toISOString(), outcome: "started" };
        if (onAttempt) await onAttempt(attempt);
        signal.throwIfAborted();
        const res = await open(url, address, { method, headers, body, signal });
        try {
          const status = res.statusCode;
          attempt.http_status = status;
          attempt.content_type = (res.headers["content-type"] || "").slice(0, 200);
          if (redirects.has(status)) {
            stage = "redirect";
            if (!res.headers.location) throw new OutboundError("redirect_failure", "Redirect has no destination");
            if (chain.length >= maxRedirects) throw new OutboundError("redirect_failure", "Redirect limit reached");
            let next;
            try { next = new URL(res.headers.location, url); }
            catch { throw new OutboundError("redirect_failure", "Invalid redirect destination"); }
            next = destination(next, { allowHttp: allowHttp && url.protocol === "http:", allowedHost });
            if (status === 303 || ([301, 302].includes(status) && method === "POST")) {
              method = "GET"; body = undefined; delete headers["content-type"];
            }
            if (url.origin !== next.origin) {
              if (body != null) throw new OutboundError("destination_policy", "Cross-origin body forwarding is prohibited");
              delete headers["if-none-match"]; delete headers["if-modified-since"];
            }
            attempt.redirect_to = safeUrl(next);
            chain.push({ url: attempt.request_url, http_status: status, location: attempt.redirect_to });
            attempt.outcome = "redirect";
            attempt = null;
            url = next;
            continue;
          }
          stage = "response";
          const noBody = [204, 205, 304].includes(status) || method === "HEAD";
          const read = noBody ? { buffer: null, complete: true, bytes: 0, wireBytes: 0 }
            : await readBody(res, { maxBytes, prefixBytes, signal });
          const response = new Response(read.buffer, { status, headers: res.headers });
          Object.defineProperties(response, { url: { value: url.href }, redirected: { value: chain.length > 0 } });
          attempt.outcome = "response";
          return Object.assign(response, { redirectChain: chain, complete: read.complete, bytesRead: read.bytes, wireBytes: read.wireBytes });
        } finally { res.destroy(); }
      }
    } catch (cause) {
      const error = signal.aborted ? new OutboundError("timeout", "Request deadline exceeded")
        : cause instanceof OutboundError ? cause : new OutboundError(stage === "resolution" ? "resolution_failure" : "transport_failure",
          stage === "resolution" ? "DNS resolution failed" : "Network request failed");
      error.stage = stage;
      error.redirectCount = chain.length;
      if (attempt) attempt.outcome = "error";
      throw error;
    } finally { clearTimeout(timeout); }
  };
}

module.exports = { request: createClient(), createClient, fixedApiHost, MiB };
