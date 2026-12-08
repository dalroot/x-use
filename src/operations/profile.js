const fs = require('fs');
const path = require('path');

// Profile editing via X's 1.1 REST endpoints on the web client's own
// `x.com/i/api/1.1/` path — NOT `api.twitter.com/1.1/`, which requires
// OAuth 1.0a that this tool does not have. The web client edits profiles
// through these same endpoints with the web session (auth_token cookie +
// ct0 as x-csrf-token + the static bearer token), so the existing
// cookie-based auth works unchanged. No GraphQL mutation is involved:
// the web client does not use UpdateProfile/UpdateProfileImage/
// UpdateProfileBanner mutations for profile edits, and no current public
// queryId for them could be verified — the 1.1 route has no queryId to
// go stale.
//
// Endpoints:
//   POST /i/api/1.1/account/update_profile.json        name, description, location, url
//   POST /i/api/1.1/account/update_profile_image.json  image (base64)
//   POST /i/api/1.1/account/update_profile_banner.json banner (base64)
// All three are POSTs, so they flow through client._httpRequest and get
// the same write pacing (15-30s), 15 writes / 60m budget, and circuit
// breaker treatment as tweets. A network drop mid-write is ambiguous
// exactly like a tweet: AMBIGUOUS_WRITE_RESULT, halt, verify on X.

const PROFILE_11_BASE = '/i/api/1.1/account';

// X's documented limits for account/update_profile.json (Spectre MCP
// confirms them live: bio over 160 chars or containing < > & is rejected
// with X error code 120).
const MAX_NAME_CHARS = 50;
const MAX_BIO_CHARS = 160;
const MAX_LOCATION_CHARS = 30;
const MAX_URL_CHARS = 100;

// Documented 1.1 image limits: avatar < 700KB (GIF/JPG/PNG; images wider
// than 400px are scaled down, animated GIFs become a static first frame);
// banner JPEG/PNG/GIF up to 5MB, 200x100 to 8192x8192 (1500x500 recommended).
const MAX_AVATAR_BYTES = 700 * 1024;
const MAX_BANNER_BYTES = 5 * 1024 * 1024;

const PROFILE_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif']);

/**
 * Validate partial profile fields. Only provided fields are sent — the
 * 1.1 endpoint leaves unpassed fields unchanged. An explicitly empty
 * string clears bio/location/url; name must be non-empty. Throws before
 * any network call so a bad value never spends write budget.
 * @param {Object} fields
 * @param {string} [fields.name] - Display name, max 50 chars.
 * @param {string} [fields.bio] - Bio, max 160 chars, no < > &.
 * @param {string} [fields.location] - Location, max 30 chars.
 * @param {string} [fields.url] - Website, max 100 chars.
 * @returns {{ name?: string, bio?: string, location?: string, url?: string }}
 */
function validateProfileFields(fields = {}) {
  const clean = {};
  const provided = (v) => v !== undefined && v !== null;

  if (provided(fields.name)) {
    if (typeof fields.name !== 'string' || fields.name.length === 0) {
      throw new Error('Display name must be a non-empty string.');
    }
    if (fields.name.length > MAX_NAME_CHARS) {
      throw new Error(`Display name is ${fields.name.length} chars, over the X limit of ${MAX_NAME_CHARS}.`);
    }
    clean.name = fields.name;
  }
  if (provided(fields.bio)) {
    if (typeof fields.bio !== 'string') {
      throw new Error('Bio must be a string.');
    }
    if (fields.bio.length > MAX_BIO_CHARS) {
      throw new Error(`Bio is ${fields.bio.length} chars, over the X limit of ${MAX_BIO_CHARS}.`);
    }
    if (/[<>&]/.test(fields.bio)) {
      throw new Error('Bio cannot contain <, > or & (X rejects them with error code 120).');
    }
    clean.bio = fields.bio;
  }
  if (provided(fields.location)) {
    if (typeof fields.location !== 'string') {
      throw new Error('Location must be a string.');
    }
    if (fields.location.length > MAX_LOCATION_CHARS) {
      throw new Error(`Location is ${fields.location.length} chars, over the X limit of ${MAX_LOCATION_CHARS}.`);
    }
    clean.location = fields.location;
  }
  if (provided(fields.url)) {
    if (typeof fields.url !== 'string') {
      throw new Error('Website URL must be a string.');
    }
    if (fields.url.length > MAX_URL_CHARS) {
      throw new Error(`Website URL is ${fields.url.length} chars, over the X limit of ${MAX_URL_CHARS}.`);
    }
    clean.url = fields.url;
  }

  if (Object.keys(clean).length === 0) {
    throw new Error('Nothing to update: provide at least one of name, bio, location, url.');
  }
  return clean;
}

/**
 * Normalize a 1.1 user object (as returned by update_profile.json and
 * update_profile_image.json) into the same shape as getProfile().
 */
function normalizeUser11(user) {
  if (!user || typeof user !== 'object') return { ok: true, raw: user };
  return {
    id: user.id_str || (user.id != null ? String(user.id) : undefined),
    name: user.name,
    screenName: user.screen_name,
    bio: user.description,
    location: user.location || undefined,
    website: user.entities?.url?.urls?.[0]?.expanded_url || user.url || undefined,
    avatar: user.profile_image_url_https || user.profile_image_url,
    banner: user.profile_banner_url,
    followersCount: user.followers_count,
    followingCount: user.friends_count,
    tweetsCount: user.statuses_count,
    raw: user
  };
}

/**
 * Parse a 1.1 form-POST response. Mirrors client._parseGraphQL: non-2xx
 * or an `errors` array throws; a 5xx or unparseable body on a write is
 * ambiguous (status unknown — never auto-retry a profile change).
 * An empty body (update_profile_banner.json) is a success.
 */
async function _parseForm11(client, res, actionName) {
  try {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const rawBody = String(res.body || '');
      const preview = rawBody.length > 500 ? `${rawBody.slice(0, 500)}...[truncated]` : rawBody;
      const err = new Error(`${actionName} failed with status ${res.statusCode}: ${preview}`);
      err.statusCode = res.statusCode;
      err.headers = res.headers || {};
      throw err;
    }
    const body = String(res.body || '').trim();
    if (!body) {
      client.circuitBreaker?.recordSuccess?.();
      return {};
    }
    const data = JSON.parse(body);
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const err = new Error(`${actionName} error: ${data.errors.map((e) => e.message).join(' | ')}`);
      err.graphqlErrors = data.errors;
      throw err;
    }
    client.circuitBreaker?.recordSuccess?.();
    return data;
  } catch (err) {
    let failureErr = err;
    if (err instanceof SyntaxError || Number(res.statusCode) >= 500) {
      failureErr = new Error(
        `Write response incomplete or ambiguous (${err.message}). Status is unknown — STOP and verify manually on X before repeating.`
      );
      failureErr.code = 'AMBIGUOUS_WRITE_RESULT';
      failureErr.halt = true;
      failureErr.ambiguousWrite = true;
    }
    await client._recordFailureWithStatus(failureErr, res?.statusCode, res?.headers);
  }
}

/**
 * One form-encoded POST to a 1.1 account endpoint on x.com, with the
 * client's auth headers (bearer, x-csrf-token, cookie, transaction id).
 * Returns the parsed JSON body, or {} for an empty 200 body.
 */
async function _post11(client, apiPath, params, actionName) {
  const body = new URLSearchParams(params).toString();
  const headers = await client._getHeaders('POST', apiPath);
  const res = await client._httpRequest(
    {
      hostname: 'x.com',
      path: apiPath,
      method: 'POST',
      operationName: actionName,
      headers: {
        ...headers,
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(Buffer.byteLength(body))
      }
    },
    body
  );
  return await _parseForm11(client, res, actionName);
}

/**
 * Update display name, bio, location and/or website. Only the fields you
 * pass are changed; the rest stay as they are. Never auto-retried.
 * @param {Object} client - XUseClient.
 * @param {Object} fields - Partial profile fields (see validateProfileFields).
 * @returns {Promise<Object>} Normalized updated user (same shape as getProfile()).
 */
async function updateProfile(client, fields) {
  const clean = validateProfileFields(fields);
  const params = {};
  if (clean.name !== undefined) params.name = clean.name;
  if (clean.bio !== undefined) params.description = clean.bio;
  if (clean.location !== undefined) params.location = clean.location;
  if (clean.url !== undefined) params.url = clean.url;
  const data = await _post11(
    client,
    `${PROFILE_11_BASE}/update_profile.json`,
    params,
    'UpdateProfile'
  );
  return normalizeUser11(data);
}

/**
 * Validate a local profile image file before any request: must exist, be a
 * non-empty file, have a documented image extension, and fit the size
 * limit. Returns the base64-encoded file contents.
 */
function _readProfileImage(filePath, maxBytes, kind) {
  const resolved = path.resolve(String(filePath));
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (_) {
    throw new Error(`Profile image file not found: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Profile image path is not a file: ${filePath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Profile image file is empty: ${filePath}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!PROFILE_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported profile image type "${ext || '(no extension)'}". Supported: .jpg .jpeg .png .gif`
    );
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `${kind} is ${(stat.size / 1024).toFixed(1)}KB, over the X limit of ${(maxBytes / 1024).toFixed(0)}KB for ${kind}s.`
    );
  }
  return fs.readFileSync(resolved).toString('base64');
}

/**
 * Change the profile photo (avatar). The image is sent base64-encoded to
 * account/update_profile_image.json; X scales images wider than 400px
 * down and flattens animated GIFs to their first frame.
 * @param {Object} client - XUseClient.
 * @param {string} filePath - Local .jpg/.jpeg/.png/.gif, under 700KB.
 * @returns {Promise<Object>} Normalized updated user.
 */
async function updateProfileImage(client, filePath) {
  const image = _readProfileImage(filePath, MAX_AVATAR_BYTES, 'avatar');
  const data = await _post11(
    client,
    `${PROFILE_11_BASE}/update_profile_image.json`,
    { image, include_entities: 'false', skip_status: 'true' },
    'UpdateProfileImage'
  );
  return normalizeUser11(data);
}

/**
 * Change the profile banner (header image). X recommends 1500x500.
 * The endpoint answers 200 with an empty body on success.
 * @param {Object} client - XUseClient.
 * @param {string} filePath - Local .jpg/.jpeg/.png/.gif, under 5MB.
 * @returns {Promise<{ok:boolean}>} `{ ok: true }`, plus the normalized
 *   updated user fields when X returns a user object instead.
 */
async function updateProfileBanner(client, filePath) {
  const banner = _readProfileImage(filePath, MAX_BANNER_BYTES, 'banner');
  const data = await _post11(
    client,
    `${PROFILE_11_BASE}/update_profile_banner.json`,
    { banner },
    'UpdateProfileBanner'
  );
  if (data && typeof data === 'object' && (data.id_str || data.id != null)) {
    return { ok: true, ...normalizeUser11(data) };
  }
  return { ok: true };
}

module.exports = {
  updateProfile,
  updateProfileImage,
  updateProfileBanner,
  validateProfileFields,
  normalizeUser11,
  PROFILE_11_BASE,
  PROFILE_IMAGE_EXTENSIONS,
  MAX_NAME_CHARS,
  MAX_BIO_CHARS,
  MAX_LOCATION_CHARS,
  MAX_URL_CHARS,
  MAX_AVATAR_BYTES,
  MAX_BANNER_BYTES
};
