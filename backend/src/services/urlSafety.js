/**
 * Outbound request safety for user-supplied URLs.
 *
 * The scraper fetches whatever URL it is given, from inside the deployment's
 * network, and puts what it read into a report. Unchecked, that is a way to
 * read cloud metadata (169.254.169.254), the app's neighbours and anything
 * listening on localhost — either directly, through a DNS name that resolves
 * inwards, or through a public site that redirects there.
 *
 * So the address is checked at every point it can change:
 *   - the URL as supplied (scheme, and any literal IP address);
 *   - every redirect target, the same way;
 *   - every DNS answer, inside the `lookup` the socket itself connects with, so
 *     a name cannot resolve to one address for the check and another for the
 *     connection.
 *
 * ALLOW_PRIVATE_NETWORK_TARGETS=true turns the address checks off, for
 * deployments that monitor an intranet on purpose. The scheme check stays.
 */

const dns = require('dns');
const net = require('net');

class UnsafeUrlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeUrlError';
    this.code = 'ERR_UNSAFE_URL';
  }
}

const blockedV4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], // "this" network; 0.0.0.0 reaches localhost on Linux
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT, used for internal platform networks
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including broadcast
]) {
  blockedV4.addSubnet(address, prefix, 'ipv4');
}

// IPv6 is the other way round: only global unicast is public, so allow that and
// carve out the ranges inside it that embed or stand in for other addresses.
// Loopback, unique-local, link-local, IPv4-mapped and NAT64 all fall outside.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

const blockedV6 = new net.BlockList();
for (const [address, prefix] of [
  ['2001::', 23], // IETF protocol assignments, including Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4, which embeds an arbitrary IPv4 address
  ['3fff::', 20], // documentation
]) {
  blockedV6.addSubnet(address, prefix, 'ipv6');
}

function privateTargetsAllowed() {
  return /^(1|true|yes)$/i.test(process.env.ALLOW_PRIVATE_NETWORK_TARGETS || '');
}

/** Is this IP address one the public internet can route to? */
function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) {
    return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  }
  return false;
}

/** Is this a string holding an absolute http(s) URL? */
function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/**
 * Throw unless the URL may be fetched. Covers what can be judged without DNS;
 * `guardedLookup` covers the rest.
 */
function assertFetchableUrl(url) {
  if (!isHttpUrl(url)) {
    throw new UnsafeUrlError('Only http:// and https:// URLs can be monitored');
  }
  if (privateTargetsAllowed()) return;

  // URL parsing has already normalised forms like 0x7f.1 and 2130706433.
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw blockedAddress(host);
}

function blockedAddress(host) {
  return new UnsafeUrlError(
    `Refusing to fetch ${host}: it is a private or internal network address`
  );
}

/** `dns.lookup`, failing when any answer is an internal address. */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);

    const addresses = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!addresses.every(isPublicAddress)) return callback(blockedAddress(hostname));

    callback(null, address, family);
  });
}

/**
 * axios options every request to a user-supplied URL must be made with.
 *
 * Environment proxies are bypassed along with the address checks being on: a
 * proxy resolves the name itself, out of reach of `guardedLookup`.
 *
 * @param {number} deadlineMs hard limit on the whole request. axios's own
 *   `timeout` restarts with each byte, so a slow drip could hold a scan open.
 */
function safeRequestOptions(deadlineMs) {
  const options = {
    maxRedirects: 5,
    beforeRedirect: (target) => assertFetchableUrl(target.href),
    signal: AbortSignal.timeout(deadlineMs),
  };
  if (!privateTargetsAllowed()) {
    options.lookup = guardedLookup;
    options.proxy = false;
  }
  return options;
}

module.exports = {
  UnsafeUrlError,
  isPublicAddress,
  isHttpUrl,
  assertFetchableUrl,
  guardedLookup,
  safeRequestOptions,
};
