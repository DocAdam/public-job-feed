const { BlockList, isIP } = require("node:net");
const { Resolver } = require("node:dns/promises");

// Conservative special-purpose ranges. Require IPv6 global unicast first.
// Reject transition and mapped forms instead of interpreting an embedded peer.
const excluded = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["168.63.129.16", 32],
]) excluded.addSubnet(address, bits, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["2620:4f:8000::", 48],
]) excluded.addSubnet(address, bits, "ipv6");

function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !excluded.check(address, "ipv4");
  return family === 6 && !address.includes("%") && globalV6.check(address, "ipv6") && !excluded.check(address, "ipv6");
}

class OutboundError extends Error {
  constructor(category, reason) {
    super(reason);
    this.category = category;
    if (category === "timeout") this.name = "AbortError";
  }
}

function destination(input, { allowHttp = false, allowedHost } = {}) {
  let url;
  try { url = new URL(input); }
  catch { throw new OutboundError("destination_policy", "Invalid destination URL"); }
  const deny = reason => { throw new OutboundError("destination_policy", reason); };
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) deny("Protocol is prohibited");
  if (url.username || url.password) deny("URL credentials are prohibited");
  if (url.port) deny("Nonstandard port is prohibited");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) {
    if (!publicAddress(host)) deny("Nonpublic address");
  } else {
    const labels = host.split(".");
    if (host.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
        /(?:^|\.)(?:localhost|local|internal|arpa|onion|invalid|test|example|alt|lan|home)$/.test(host)) deny("Nonpublic or invalid hostname");
    url.hostname = host;
  }
  if (allowedHost && host !== allowedHost) deny("Host is outside the approved service");
  url.hash = "";
  return url;
}

async function resolveAddresses(host, signal) {
  const resolver = new Resolver({ timeout: 2500, tries: 2 });
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // Absolute DNS name. A temporary error in either family leaves the answer unknown.
    const read = async method => {
      try { return await resolver[method](host + "."); }
      catch (error) {
        if (error.code === "ENODATA") return [];
        throw new OutboundError("resolution_failure", "DNS resolution failed");
      }
    };
    return (await Promise.all([read("resolve4"), read("resolve6")])).flat();
  } finally {
    resolver.cancel();
    signal.removeEventListener("abort", cancel);
  }
}

function attachedNetworks(interfaces) {
  const attached = new BlockList();
  const records = Object.values(interfaces).flat();
  if (!records.length) throw new OutboundError("destination_policy", "Cannot verify local interfaces");
  for (const record of records) {
    const ip = record.address.split("%")[0];
    const family = isIP(ip);
    if (!family) throw new OutboundError("destination_policy", "Cannot verify local interface");
    const type = family === 4 ? "ipv4" : "ipv6";
    const prefix = record.cidr?.split("/")[1];
    if (!prefix || !/^\d+$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)) {
      throw new OutboundError("destination_policy", "Cannot verify local network prefix");
    }
    attached.addSubnet(ip, Number(prefix), type);
  }
  return attached;
}

async function selectAddress(url, signal, resolve, interfaces) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await resolve(host, signal);
  if (!addresses.length) throw new OutboundError("resolution_failure", "DNS returned no address");
  if (!addresses.every(publicAddress)) throw new OutboundError("destination_policy", "DNS contains a nonpublic address");
  let attached;
  try { attached = attachedNetworks(interfaces()); }
  catch { throw new OutboundError("destination_policy", "Cannot verify local network prefixes"); }
  if (addresses.some(ip => attached.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6"))) {
    throw new OutboundError("destination_policy", "Address is on a local network");
  }
  return addresses[0];
}

module.exports = { destination, publicAddress, resolveAddresses, selectAddress, OutboundError };
