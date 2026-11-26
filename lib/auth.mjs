// Localhost Host/Origin guard + per-install token + remote proxy/rate-limit helpers.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';

const RFC1918_IPV4_RE =
  /^(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))$/;

const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-server',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ray',
  'cf-visitor',
  'cf-ipcountry',
  'true-client-ip',
  'via'
];

const PROXY_HEADER_SET = new Set(PROXY_HEADERS);

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(headers, name) && headers[name] !== undefined) {
    return headers[name];
  }
  const target = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target && headers[k] !== undefined) {
      return headers[k];
    }
  }
  return undefined;
}

function hasAnyProxyHeader(headers) {
  if (!headers || typeof headers !== 'object') return false;
  for (const k of Object.keys(headers)) {
    if (headers[k] === undefined) continue;
    const lower = k.toLowerCase();
    if (PROXY_HEADER_SET.has(lower) || lower.startsWith('cf-') || lower.startsWith('x-forwarded-')) {
      return true;
    }
  }
  return false;
}

export function ensureSessionToken(dataDir) {
  const tokenPath = join(dataDir, 'session.token');
  mkdirSync(dirname(tokenPath), { recursive: true });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return { token: existing, tokenPath };
  }
  const token = randomBytes(24).toString('base64url');
  writeFileSync(tokenPath, token + '\n', { encoding: 'utf8', mode: 0o600 });
  return { token, tokenPath };
}

export function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

export function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /[\s/\\@?#,]/.test(raw)) return null;

  let hostNoPort = '';
  let portStr = '';
  let isIpv6 = false;

  if (raw.startsWith('[')) {
    const m = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i.exec(raw);
    if (!m) return null;
    hostNoPort = m[1];
    portStr = m[2] ?? '';
    isIpv6 = true;
  } else {
    if (raw.includes('[') || raw.includes(']')) return null;
    const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(raw);
    if (!m) return null;
    hostNoPort = m[1];
    portStr = m[2] ?? '';
    if (hostNoPort.startsWith('.') || hostNoPort.endsWith('.') || hostNoPort.includes('..')) {
      return null;
    }
  }

  let parsedPort = null;
  if (portStr) {
    if (!/^[1-9]\d{0,4}$/.test(portStr)) return null;
    const n = Number(portStr);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
    parsedPort = n;
  }

  return { raw, hostNoPort, port: parsedPort, isIpv6 };
}

function parseExtraHostEntries(extraHosts) {
  if (Array.isArray(extraHosts)) {
    return extraHosts.map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean);
  }
  return String(extraHosts ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

const STRICT_FQDN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const MAX_ALLOWED_HOSTS_BYTES = 65536n;
const MAX_ALLOWED_HOSTS_ENTRIES = 64;

export function isValidAllowedFqdn(entry) {
  if (typeof entry !== 'string') return false;
  const raw = entry.trim().toLowerCase();
  if (!raw || raw.length > 255) return false;
  if (/[*\s/\\?#@]/.test(raw) || raw.includes('://')) return false;
  const parsed = parseHostHeader(raw);
  if (!parsed || parsed.isIpv6 || parsed.port !== null) return false;
  if (!STRICT_FQDN_RE.test(parsed.hostNoPort)) return false;
  const labels = parsed.hostNoPort.split('.');
  const tld = labels[labels.length - 1];
  if (/^\d+$/.test(tld)) return false;
  return true;
}

export function createAllowedHostsResolver({
  staticHosts = process.env.MY_AI_TEAM_ALLOWED_HOSTS,
  allowedHostsFile = process.env.MY_AI_TEAM_ALLOWED_HOSTS_FILE || ''
} = {}) {
  let cachedMtimeNs = -1n;
  let cachedCtimeNs = -1n;
  let cachedSize = -1n;
  let cachedIno = -1n;
  let cachedFileHosts = [];

  function resetCache() {
    cachedMtimeNs = -1n;
    cachedCtimeNs = -1n;
    cachedSize = -1n;
    cachedIno = -1n;
    cachedFileHosts = [];
  }

  function storeCache(st, hosts) {
    cachedMtimeNs = st.mtimeNs;
    cachedCtimeNs = st.ctimeNs;
    cachedSize = st.size;
    cachedIno = st.ino;
    cachedFileHosts = hosts;
  }

  function readDynamicHosts() {
    if (!allowedHostsFile) return [];
    let st;
    try {
      st = lstatSync(allowedHostsFile, { bigint: true });
    } catch {
      resetCache();
      return [];
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      resetCache();
      return [];
    }
    if (
      st.mtimeNs === cachedMtimeNs &&
      st.ctimeNs === cachedCtimeNs &&
      st.size === cachedSize &&
      st.ino === cachedIno
    ) {
      return cachedFileHosts;
    }
    if (st.size > MAX_ALLOWED_HOSTS_BYTES) {
      storeCache(st, []);
      return [];
    }
    try {
      const raw = readFileSync(allowedHostsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        storeCache(st, []);
        return [];
      }
      const valid = [];
      const limit = Math.min(parsed.length, MAX_ALLOWED_HOSTS_ENTRIES);
      for (let i = 0; i < limit; i++) {
        const item = parsed[i];
        if (isValidAllowedFqdn(item)) {
          valid.push(item.trim().toLowerCase());
        }
      }
      storeCache(st, valid);
      return cachedFileHosts;
    } catch {
      storeCache(st, []);
      return [];
    }
  }

  return () => {
    const base = parseExtraHostEntries(staticHosts);
    const dynamic = readDynamicHosts();
    if (dynamic.length === 0) return base;
    return [...new Set([...base, ...dynamic])];
  };
}

export function isAllowedHost(
  hostHeader,
  port,
  allowLan = false,
  extraHosts = process.env.MY_AI_TEAM_ALLOWED_HOSTS
) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;

  if (
    parsed.hostNoPort === '127.0.0.1' ||
    parsed.hostNoPort === 'localhost' ||
    parsed.hostNoPort === '[::1]'
  ) {
    return parsed.port === null || parsed.port === Number(port);
  }

  // Always check explicit allowlist (e.g. Caddy/frp/cloudflared local reverse proxy with --lan off)
  for (const entry of parseExtraHostEntries(extraHosts)) {
    const parsedEntry = parseHostHeader(entry);
    if (!parsedEntry) continue;
    if (parsedEntry.port !== null) {
      if (parsed.raw === parsedEntry.raw) return true;
    } else if (parsed.hostNoPort === parsedEntry.hostNoPort) {
      return true;
    }
  }

  if (allowLan) {
    if (RFC1918_IPV4_RE.test(parsed.hostNoPort)) return true;
  }

  return false;
}

export function normalizeIp(addr) {
  return String(addr ?? '')
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '');
}

export function isLoopbackRemote(addr) {
  const norm = normalizeIp(addr);
  return norm === '127.0.0.1' || norm === '::1';
}

export function isLoopbackHostHeader(hostHeader) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  return (
    parsed.hostNoPort === '127.0.0.1' ||
    parsed.hostNoPort === 'localhost' ||
    parsed.hostNoPort === '[::1]'
  );
}

export function isTrustedProxy(req, trustedProxies = process.env.MY_AI_TEAM_TRUSTED_PROXIES) {
  const addr = req?.socket?.remoteAddress;
  if (isLoopbackRemote(addr)) return true;
  const norm = normalizeIp(addr);
  if (!norm) return false;
  const set = new Set(
    parseExtraHostEntries(trustedProxies).map(item => normalizeIp(item)).filter(Boolean)
  );
  return set.has(norm);
}

export function getForwardedProto(req) {
  const headers = req?.headers ?? {};
  const xfp = headers['x-forwarded-proto'];
  if (typeof xfp === 'string' && xfp.trim()) {
    const first = xfp.split(',')[0].trim().toLowerCase();
    if (first === 'https' || first === 'http') return first;
  }
  const fwd = headers.forwarded;
  if (typeof fwd === 'string' && fwd.trim()) {
    const m = /proto\s*=\s*"?(https?)"?/i.exec(fwd);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

export function isHttpsRequest(req, trustedProxies = process.env.MY_AI_TEAM_TRUSTED_PROXIES) {
  if (req?.socket?.encrypted) return true;
  return isTrustedProxy(req, trustedProxies) && getForwardedProto(req) === 'https';
}

function parseEnvFlag(val) {
  const s = String(val ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

export function isLoopbackAutoLoginDisabled(val = process.env.MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN) {
  return parseEnvFlag(val);
}

export function isRemoteRedactionForced(val = process.env.MY_AI_TEAM_FORCE_REMOTE_REDACTION) {
  return parseEnvFlag(val);
}

export function isRemoteRequest(req, { forceRemote = isRemoteRedactionForced() } = {}) {
  if (forceRemote) {
    return true;
  }
  const headers = req?.headers ?? {};
  const scopeVal = getHeaderCaseInsensitive(headers, 'x-client-scope');
  if (String(scopeVal ?? '').trim().toLowerCase() === 'remote') {
    return true;
  }
  if (!isLoopbackRemote(req?.socket?.remoteAddress)) {
    return true;
  }
  const hostVal = getHeaderCaseInsensitive(headers, 'host');
  if (!isLoopbackHostHeader(hostVal)) {
    return true;
  }
  if (hasAnyProxyHeader(headers)) {
    return true;
  }
  return false;
}

export function isLoopbackPublishRequest(req, trustedProxies = process.env.MY_AI_TEAM_TRUSTED_PROXIES) {
  if (!req || typeof req !== 'object') return false;
  if (isRemoteRequest(req, { forceRemote: false })) return false;
  if (!isLoopbackRemote(req?.socket?.remoteAddress)) return false;

  const headers = req?.headers ?? {};
  const hostVal = getHeaderCaseInsensitive(headers, 'host');
  if (!isLoopbackHostHeader(hostVal)) return false;
  if (hasAnyProxyHeader(headers)) return false;
  const scopeVal = getHeaderCaseInsensitive(headers, 'x-client-scope');
  if (String(scopeVal ?? '').trim().toLowerCase() === 'remote') return false;

  const originVal = getHeaderCaseInsensitive(headers, 'origin');
  if (originVal !== undefined) {
    const rawOrigin = String(originVal).trim();
    if (!rawOrigin || rawOrigin === 'null') return false;
    let originUrl;
    try {
      originUrl = new URL(rawOrigin);
    } catch {
      return false;
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      return false;
    }
    const oh = originUrl.hostname.toLowerCase();
    if (oh !== '127.0.0.1' && oh !== 'localhost' && oh !== '[::1]' && oh !== '::1') {
      return false;
    }
    if (!isAllowedOrigin(req, trustedProxies).ok) {
      return false;
    }
  } else {
    const refererVal = getHeaderCaseInsensitive(headers, 'referer');
    if (refererVal !== undefined) {
      const rawReferer = String(refererVal).trim();
      if (!rawReferer) return false;
      let refererUrl;
      try {
        refererUrl = new URL(rawReferer);
      } catch {
        return false;
      }
      if (refererUrl.protocol !== 'http:' && refererUrl.protocol !== 'https:') {
        return false;
      }
      const rh = refererUrl.hostname.toLowerCase();
      if (rh !== '127.0.0.1' && rh !== 'localhost' && rh !== '[::1]' && rh !== '::1') {
        return false;
      }
      const parsedHost = parseHostHeader(hostVal);
      if (!parsedHost) return false;
      if (rh !== parsedHost.hostNoPort) return false;
      const refDefaultPort = refererUrl.protocol === 'https:' ? 443 : 80;
      const refEffectivePort = refererUrl.port ? Number(refererUrl.port) : refDefaultPort;
      if (parsedHost.port !== null) {
        if (parsedHost.port !== refEffectivePort) return false;
      } else if (refEffectivePort !== refDefaultPort) {
        return false;
      }
      if (isHttpsRequest(req, trustedProxies) && refererUrl.protocol !== 'https:') {
        return false;
      }
    }
  }
  return true;
}

export function getClientIpForRateLimit(req, trustedProxies = process.env.MY_AI_TEAM_TRUSTED_PROXIES) {
  if (isTrustedProxy(req, trustedProxies)) {
    const xff = req?.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const trustedSet = new Set(
        parseExtraHostEntries(trustedProxies).map(item => normalizeIp(item)).filter(Boolean)
      );
      const hops = xff
        .split(',')
        .map(s => s.trim())
        .filter(h => h && /^[^\s,;]{1,64}$/.test(h))
        .map(h => normalizeIp(h) || h);
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = hops[i];
        if (!isLoopbackRemote(hop) && !trustedSet.has(hop)) {
          return hop;
        }
      }
      if (hops.length > 0) return hops[0];
    }
  }
  return normalizeIp(req?.socket?.remoteAddress) || 'unknown';
}

function iterCookiePairs(req) {
  const rawCookieHeader = req?.headers?.cookie;
  const headersList = Array.isArray(rawCookieHeader)
    ? rawCookieHeader
    : (rawCookieHeader === undefined || rawCookieHeader === null ? [] : [String(rawCookieHeader)]);
  const pairs = [];
  for (const hdr of headersList) {
    for (const part of String(hdr).split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx === -1) continue;
      const name = part.slice(0, eqIdx).trim();
      if (!name) continue;
      const rawVal = part.slice(eqIdx + 1).trim();
      pairs.push({ name, rawVal });
    }
  }
  return pairs;
}

export function extractAuthToken(req, urlObj, { allowQueryToken = true } = {}) {
  const headers = req?.headers ?? {};
  const auth = String(headers.authorization ?? '').trim();
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearerMatch && bearerMatch[1].trim()) {
    return bearerMatch[1].trim();
  }

  for (const pair of iterCookiePairs(req)) {
    if (pair.name !== 'my_ai_team_token' || !pair.rawVal) continue;
    try {
      const decoded = decodeURIComponent(pair.rawVal);
      if (decoded) return decoded;
    } catch {
      // Ignore malformed percent-encoding instead of throwing URIError -> 500
    }
  }

  if (allowQueryToken === true && urlObj?.searchParams) {
    const q = urlObj.searchParams.get('token');
    if (q && q.trim()) return q.trim();
  }
  return '';
}

export function extractBearerOrQueryToken(req, urlObj, options = {}) {
  return extractAuthToken(req, urlObj, options);
}

export function buildSessionCookie(token, { secure = false, maxAgeSec } = {}) {
  let cookie = `my_ai_team_token=${encodeURIComponent(String(token ?? ''))}; Path=/; HttpOnly; SameSite=Strict`;
  if (Number.isFinite(maxAgeSec) && maxAgeSec >= 0) {
    cookie += `; Max-Age=${Math.floor(maxAgeSec)}`;
  }
  if (secure) cookie += '; Secure';
  return cookie;
}

export const GUEST_SESSION_COOKIE_NAME = 'my_ai_team_guest_session';

export function hashOpaqueToken(raw) {
  return createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex');
}

export function generateGuestLinkToken() {
  return randomBytes(24).toString('base64url');
}

export function generateGuestSessionToken() {
  return randomBytes(32).toString('base64url');
}

export function generateGuestPasscode() {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function hashPasscode(passcode, salt = randomBytes(16).toString('hex')) {
  const cleanPasscode = String(passcode ?? '');
  const hash = scryptSync(cleanPasscode, salt, 32).toString('hex');
  return { salt, hash };
}

export function verifyPasscode(passcode, salt, expectedHex) {
  if (typeof passcode !== 'string' || typeof salt !== 'string' || typeof expectedHex !== 'string') {
    return false;
  }
  if (!passcode || !salt || !/^[0-9a-f]{64}$/i.test(expectedHex)) {
    return false;
  }
  try {
    const derived = scryptSync(passcode, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function hasGuestSessionCookieKey(req) {
  const rawCookieHeader = req?.headers?.cookie;
  const headersList = Array.isArray(rawCookieHeader)
    ? rawCookieHeader
    : (rawCookieHeader === undefined || rawCookieHeader === null ? [] : [String(rawCookieHeader)]);
  for (const hdr of headersList) {
    for (const part of String(hdr).split(';')) {
      const eqIdx = part.indexOf('=');
      const name = (eqIdx === -1 ? part : part.slice(0, eqIdx)).trim();
      if (name === GUEST_SESSION_COOKIE_NAME) return true;
    }
  }
  return false;
}

export function extractGuestSessionCookie(req) {
  for (const pair of iterCookiePairs(req)) {
    if (pair.name !== GUEST_SESSION_COOKIE_NAME) continue;
    if (!pair.rawVal) continue;
    try {
      const decoded = decodeURIComponent(pair.rawVal);
      return decoded || pair.rawVal;
    } catch {
      return pair.rawVal;
    }
  }
  return '';
}

export function buildGuestSessionCookie(sessionToken, { secure = false, maxAgeSec } = {}) {
  let cookie = `${GUEST_SESSION_COOKIE_NAME}=${encodeURIComponent(String(sessionToken ?? ''))}; Path=/; HttpOnly; SameSite=Strict`;
  if (Number.isFinite(maxAgeSec) && maxAgeSec >= 0) {
    cookie += `; Max-Age=${Math.floor(maxAgeSec)}`;
  }
  if (secure) cookie += '; Secure';
  return cookie;
}

export function clearGuestSessionCookie({ secure = false } = {}) {
  let cookie = `${GUEST_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  if (secure) cookie += '; Secure';
  return cookie;
}

export function isAllowedOrigin(req, trustedProxies = process.env.MY_AI_TEAM_TRUSTED_PROXIES) {
  const headers = req?.headers ?? {};
  const originVal = getHeaderCaseInsensitive(headers, 'origin');
  if (originVal === undefined) return { ok: true, present: false };

  const rawOrigin = String(originVal).trim();
  if (!rawOrigin || rawOrigin === 'null') return { ok: false, present: true };

  let originUrl;
  try {
    originUrl = new URL(rawOrigin);
  } catch {
    return { ok: false, present: true };
  }

  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    return { ok: false, present: true };
  }

  const parsedHost = parseHostHeader(getHeaderCaseInsensitive(headers, 'host'));
  if (!parsedHost) {
    return { ok: false, present: true };
  }
  const originHost = originUrl.hostname.toLowerCase();
  if (originHost !== parsedHost.hostNoPort) {
    return { ok: false, present: true };
  }
  const originDefaultPort = originUrl.protocol === 'https:' ? 443 : 80;
  const originEffectivePort = originUrl.port ? Number(originUrl.port) : originDefaultPort;
  if (parsedHost.port !== null) {
    if (parsedHost.port !== originEffectivePort) {
      return { ok: false, present: true };
    }
  } else if (originEffectivePort !== originDefaultPort) {
    return { ok: false, present: true };
  }

  if (isHttpsRequest(req, trustedProxies) && originUrl.protocol !== 'https:') {
    return { ok: false, present: true };
  }

  return { ok: true, present: true };
}

export function createLoginRateLimiter({
  windowMs = 60_000,
  maxPerIp = 8,
  maxGlobal = 20,
  lockMs = 60_000,
  maxKeys = 2048
} = {}) {
  const ipBuckets = new Map();
  const globalBucket = { failures: [], lockedUntil: 0 };

  function pruneBucket(bucket, now) {
    const cutoff = now - windowMs;
    if (bucket.failures.length > 0) {
      bucket.failures = bucket.failures.filter(ts => ts > cutoff);
    }
    if (bucket.lockedUntil > 0 && bucket.lockedUntil <= now) {
      bucket.lockedUntil = 0;
    }
  }

  function evictIfFull(now) {
    if (ipBuckets.size < maxKeys) return;
    for (const [k, b] of ipBuckets.entries()) {
      pruneBucket(b, now);
      if (b.failures.length === 0 && b.lockedUntil === 0) {
        ipBuckets.delete(k);
      }
      if (ipBuckets.size < maxKeys) return;
    }
    while (ipBuckets.size >= maxKeys) {
      const oldestKey = ipBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      ipBuckets.delete(oldestKey);
    }
  }

  function getOrCreateIpBucket(key, now) {
    const k = String(key || 'unknown');
    let b = ipBuckets.get(k);
    if (!b) {
      evictIfFull(now);
      b = { failures: [], lockedUntil: 0 };
      ipBuckets.set(k, b);
    } else {
      pruneBucket(b, now);
    }
    return b;
  }

  return {
    check(key, now = Date.now()) {
      pruneBucket(globalBucket, now);
      const k = String(key || 'unknown');
      const b = ipBuckets.get(k);
      if (b) {
        pruneBucket(b, now);
        if (b.lockedUntil > now) {
          return {
            allowed: false,
            scope: 'ip',
            retryAfterSec: Math.max(1, Math.ceil((b.lockedUntil - now) / 1000))
          };
        }
        if (b.failures.length === 0 && b.lockedUntil === 0) {
          ipBuckets.delete(k);
        }
      }
      if (globalBucket.lockedUntil > now) {
        const retryAfterSec = Math.max(1, Math.ceil((globalBucket.lockedUntil - now) / 1000));
        if (b && b.failures.length > 0) {
          return { allowed: false, scope: 'global', retryAfterSec };
        }
        return { allowed: true, globalLocked: true, retryAfterSec };
      }
      return { allowed: true, retryAfterSec: 0 };
    },

    recordFailure(key, now = Date.now()) {
      pruneBucket(globalBucket, now);
      globalBucket.failures.push(now);

      const b = getOrCreateIpBucket(key, now);
      b.failures.push(now);

      let lockedUntil = 0;
      if (b.failures.length >= maxPerIp) {
        b.lockedUntil = Math.max(b.lockedUntil, now + lockMs);
        lockedUntil = Math.max(lockedUntil, b.lockedUntil);
      }
      if (globalBucket.failures.length >= maxGlobal) {
        globalBucket.lockedUntil = Math.max(globalBucket.lockedUntil, now + lockMs);
        lockedUntil = Math.max(lockedUntil, globalBucket.lockedUntil);
      }

      if (lockedUntil > now) {
        return {
          locked: true,
          retryAfterSec: Math.max(1, Math.ceil((lockedUntil - now) / 1000))
        };
      }
      return { locked: false, retryAfterSec: 0 };
    },

    reset(key) {
      ipBuckets.delete(String(key || 'unknown'));
    }
  };
}
