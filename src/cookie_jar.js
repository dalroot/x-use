const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isAllowedXDomain } = require('./auth');

const JAR_VERSION = 1;
const DEFAULT_DOMAIN = '.x.com';
const DEFAULT_PATH = '/';

/**
 * Normalize a cookie domain for storage/comparison: lowercase, single
 * leading dot. A missing domain (domain-less seed export, or a Set-Cookie
 * without a Domain attribute) is stored as `.x.com`, matching where the
 * session requests actually go and letting a later rotation replace the
 * seeded entry instead of shadowing it.
 */
function normalizeDomain(domain) {
  if (!domain) return DEFAULT_DOMAIN;
  const clean = String(domain).toLowerCase().trim().replace(/^\.+/, '');
  return clean ? `.${clean}` : DEFAULT_DOMAIN;
}

function normalizePath(cookiePath) {
  const clean = String(cookiePath || '').trim();
  return clean.startsWith('/') ? clean : DEFAULT_PATH;
}

/**
 * Coerce the expiry spellings seen in browser cookie exports and in our
 * own jar format to epoch milliseconds (or null for a session cookie).
 * `expirationDate` is epoch seconds; `expiresAt` is epoch ms; `expires`
 * may be an ISO/date string or epoch seconds.
 */
function coerceExpiryMs(cookie) {
  const candidates = [
    cookie.expiresAt,
    cookie.expirationDate !== undefined ? Number(cookie.expirationDate) * 1000 : undefined,
    cookie.expires
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    if (typeof candidate === 'number' || /^\d+(\.\d+)?$/.test(String(candidate).trim())) {
      const num = Number(candidate);
      if (!Number.isFinite(num) || num <= 0) continue;
      // Epoch seconds vs milliseconds: anything below ~2286 in ms terms
      // is really seconds.
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(String(candidate));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isExpired(cookie, now = Date.now()) {
  return cookie.expiresAt !== null && cookie.expiresAt !== undefined && cookie.expiresAt <= now;
}

/**
 * Persistent cookie jar for one X session: the daemon-side owner of the
 * session cookies. Seeded once from the existing exported-cookies JSON
 * array (X_COOKIES_PATH format), then kept current from every response's
 * Set-Cookie headers (including ct0 rotation) and saved atomically with
 * owner-only (0600) permissions after any change.
 *
 * Cookie values never appear in status() output or error messages.
 */
class CookieJar {
  /**
   * @param {Object} options
   * @param {string} options.file - Jar file path (created/updated 0600).
   * @param {string} [options.seedFile] - Exported-cookies JSON array used
   *   to seed the jar only when the jar file does not exist yet.
   */
  constructor({ file, seedFile } = {}) {
    if (!file) throw new TypeError('CookieJar requires a `file` path.');
    this.file = path.resolve(file);
    this.seedFile = seedFile ? path.resolve(seedFile) : null;
    this.cookies = [];
    this.updatedAt = null;
    this.loaded = false;
  }

  /**
   * Load the jar from `file` if it exists; otherwise seed it from
   * `seedFile` (exported-cookies JSON array) and save it atomically
   * (0600). With neither file present the jar starts empty
   * (status().state === 'needs_login') and no file is created until the
   * first save. A `seedFile` that was given but does not exist is an
   * error, so a mistyped seed path cannot silently start a blank
   * session. Expired and foreign-domain cookies are dropped on load.
   * Synchronous. Returns `this` for chaining.
   */
  load() {
    if (fs.existsSync(this.file)) {
      const raw = fs.readFileSync(this.file, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        throw new Error(`Cookie jar file is not valid JSON: ${this.file}`);
      }
      // Our format is { version, updatedAt, cookies: [...] }; a bare
      // exported-cookies array is also accepted so a jar file can be
      // bootstrapped by copying the seed file into place.
      const list = Array.isArray(parsed) ? parsed : parsed?.cookies;
      if (!Array.isArray(list)) {
        throw new Error(`Cookie jar file has an unrecognized shape: ${this.file}`);
      }
      this.cookies = this._sanitize(list);
      this.updatedAt =
        (!Array.isArray(parsed) && typeof parsed?.updatedAt === 'string' && parsed.updatedAt) ||
        fs.statSync(this.file).mtime.toISOString();
    } else if (this.seedFile) {
      if (!fs.existsSync(this.seedFile)) {
        throw new Error(`Cookie seed file not found: ${this.seedFile}`);
      }
      let seed;
      try {
        seed = JSON.parse(fs.readFileSync(this.seedFile, 'utf8'));
      } catch (_) {
        throw new Error(`Cookie seed file is not valid JSON: ${this.seedFile}`);
      }
      if (!Array.isArray(seed)) {
        throw new Error(`Cookie seed file must contain a JSON array of cookies: ${this.seedFile}`);
      }
      this.cookies = this._sanitize(seed);
      this.save();
    } else {
      this.cookies = [];
      this.updatedAt = null;
    }
    this.loaded = true;
    return this;
  }

  _sanitize(list) {
    const now = Date.now();
    const byKey = new Map();
    for (const entry of list || []) {
      if (!entry || !entry.name || entry.value === undefined || entry.value === null) continue;
      if (!isAllowedXDomain(entry.domain)) continue;
      const cookie = {
        name: String(entry.name),
        value: String(entry.value),
        domain: normalizeDomain(entry.domain),
        path: normalizePath(entry.path),
        expiresAt: coerceExpiryMs(entry),
        secure: Boolean(entry.secure),
        httpOnly: Boolean(entry.httpOnly),
        sameSite: entry.sameSite ? String(entry.sameSite) : null,
        updatedAtMs: Number(entry.updatedAtMs) || now
      };
      if (isExpired(cookie, now)) continue;
      byKey.set(`${cookie.name}|${cookie.domain}|${cookie.path}`, cookie);
    }
    return [...byKey.values()];
  }

  _ensureLoaded() {
    if (!this.loaded) this.load();
  }

  /**
   * The live (unexpired) entries for one name, most recently updated
   * first; ties prefer an x.com domain over twitter.com. The head of
   * this list is the value get()/cookieHeader() use, so a rotation
   * under a different domain spelling still wins over the seeded copy.
   */
  _liveEntries(name) {
    const now = Date.now();
    return this.cookies
      .filter((c) => c.name === name && c.value !== '' && !isExpired(c, now))
      .sort((a, b) => {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        const aX = a.domain === 'x.com' || a.domain.endsWith('.x.com') ? 0 : 1;
        const bX = b.domain === 'x.com' || b.domain.endsWith('.x.com') ? 0 : 1;
        return aX - bX;
      });
  }

  /** Current value of a cookie, or null when absent/expired. */
  get(name) {
    this._ensureLoaded();
    const [entry] = this._liveEntries(name);
    return entry ? entry.value : null;
  }

  /** Whether a live (unexpired, non-empty) cookie with this name exists. */
  has(name) {
    return this.get(name) !== null;
  }

  /** `Cookie` request header value built from the live cookies. */
  cookieHeader() {
    this._ensureLoaded();
    const now = Date.now();
    const names = [...new Set(this.cookies.filter((c) => !isExpired(c, now)).map((c) => c.name))];
    const parts = [];
    for (const name of names) {
      const [entry] = this._liveEntries(name);
      if (entry) parts.push(`${entry.name}=${entry.value}`);
    }
    return parts.join('; ');
  }

  /**
   * Apply a response's Set-Cookie header(s): accepts a headers object
   * (`{ 'set-cookie': [...] }`), an array of Set-Cookie strings, or a
   * single Set-Cookie string. Parses name/value, Domain, Path,
   * Expires/Max-Age (Max-Age wins), Secure, HttpOnly and SameSite.
   * Only x.com/twitter.com domains are accepted. Max-Age <= 0 or a past
   * Expires deletes the cookie. When anything actually changed, the jar
   * is saved atomically (0600). Returns the names of the cookies that
   * changed (never their values).
   */
  applySetCookie(headers) {
    this._ensureLoaded();
    let rawList = [];
    if (Array.isArray(headers)) {
      rawList = headers;
    } else if (typeof headers === 'string') {
      rawList = [headers];
    } else if (headers && typeof headers === 'object') {
      const value = headers['set-cookie'] ?? headers['Set-Cookie'];
      if (Array.isArray(value)) rawList = value;
      else if (typeof value === 'string') rawList = [value];
    }

    const changed = [];
    const now = Date.now();
    for (const raw of rawList) {
      const parsed = this._parseSetCookie(raw, now);
      if (!parsed) continue;
      const { cookie, deletion } = parsed;
      if (deletion) {
        const before = this.cookies.length;
        this.cookies = this.cookies.filter(
          (c) => !(c.name === cookie.name && c.domain === cookie.domain)
        );
        if (this.cookies.length !== before && !changed.includes(cookie.name)) {
          changed.push(cookie.name);
        }
        continue;
      }
      const idx = this.cookies.findIndex(
        (c) => c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path
      );
      const existing = idx >= 0 ? this.cookies[idx] : null;
      const differs =
        !existing ||
        existing.value !== cookie.value ||
        existing.expiresAt !== cookie.expiresAt ||
        existing.secure !== cookie.secure ||
        existing.httpOnly !== cookie.httpOnly ||
        existing.sameSite !== cookie.sameSite;
      if (!differs) continue;
      if (existing) this.cookies[idx] = cookie;
      else this.cookies.push(cookie);
      if (!changed.includes(cookie.name)) changed.push(cookie.name);
    }

    if (changed.length > 0) this.save();
    return changed;
  }

  _parseSetCookie(raw, now) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const segments = raw.split(';');
    const first = segments[0].trim();
    const eq = first.indexOf('=');
    if (eq <= 0) return null;
    const name = first.slice(0, eq).trim();
    if (!name) return null;
    let value = first.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }

    const attrs = {};
    for (const segment of segments.slice(1)) {
      const attrEq = segment.indexOf('=');
      if (attrEq === -1) {
        attrs[segment.trim().toLowerCase()] = true;
      } else {
        attrs[segment.slice(0, attrEq).trim().toLowerCase()] = segment.slice(attrEq + 1).trim();
      }
    }

    if (attrs.domain !== undefined && !isAllowedXDomain(attrs.domain)) return null;
    const domain = normalizeDomain(attrs.domain);
    const cookiePath = normalizePath(attrs.path);

    let expiresAt = null;
    let deletion = false;
    if (attrs['max-age'] !== undefined) {
      const maxAge = Number(attrs['max-age']);
      if (Number.isFinite(maxAge)) {
        if (maxAge <= 0) deletion = true;
        else expiresAt = now + Math.round(maxAge * 1000);
      }
    }
    if (!deletion && expiresAt === null && attrs.expires !== undefined) {
      const parsed = Date.parse(attrs.expires);
      if (Number.isFinite(parsed)) {
        if (parsed <= now) deletion = true;
        else expiresAt = parsed;
      }
    }

    return {
      deletion,
      cookie: {
        name,
        value,
        domain,
        path: cookiePath,
        expiresAt,
        secure: Boolean(attrs.secure),
        httpOnly: Boolean(attrs.httponly),
        sameSite: typeof attrs.samesite === 'string' ? attrs.samesite : null,
        updatedAtMs: now
      }
    };
  }

  /**
   * Atomically persist the jar (tmp file in the same directory, fsync,
   * rename) with 0600 permissions. Returns `this`.
   */
  save() {
    const dir = path.dirname(this.file);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.updatedAt = new Date().toISOString();
    const payload = JSON.stringify(
      { version: JAR_VERSION, updatedAt: this.updatedAt, cookies: this.cookies },
      null,
      2
    );
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.file)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
    );
    try {
      const fd = fs.openSync(tmpPath, 'w', 0o600);
      try {
        fs.writeFileSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, this.file);
      fs.chmodSync(this.file, 0o600);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (_) {}
      throw err;
    }
    this.loaded = true;
    return this;
  }

  /**
   * Session status without any cookie values.
   * @returns {{ file: string, cookieNames: string[], hasAuthToken: boolean,
   *   hasCt0: boolean, state: 'ready'|'needs_login', updatedAt: string|null }}
   */
  status() {
    this._ensureLoaded();
    const now = Date.now();
    const cookieNames = [
      ...new Set(
        this.cookies.filter((c) => c.value !== '' && !isExpired(c, now)).map((c) => c.name)
      )
    ].sort();
    const hasAuthToken = this.has('auth_token');
    const hasCt0 = this.has('ct0');
    return {
      file: this.file,
      cookieNames,
      hasAuthToken,
      hasCt0,
      state: hasAuthToken && hasCt0 ? 'ready' : 'needs_login',
      updatedAt: this.updatedAt
    };
  }
}

module.exports = { CookieJar };
