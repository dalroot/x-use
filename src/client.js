const { parseHTML } = require('linkedom');
const { ClientTransaction } = require('x-client-transaction-id');
const { BEARER_TOKEN, API_X_HOST, DEFAULT_USER_AGENT, DEFAULT_QUERY_IDS } = require('./constants');
const { resolveCredentials, loadSavedConfig } = require('./auth');
const { CookieJar } = require('./cookie_jar');
const { CircuitBreaker } = require('./circuit_breaker');
const { RateLimiter } = require('./rate_limiter');
const { createProxyAgent, httpRequest, parseGraphQLResponse } = require('./transport');
const tweetsOps = require('./operations/tweets');
const usersOps = require('./operations/users');
const mediaOps = require('./operations/media');
const profileOps = require('./operations/profile');
const dmOps = require('./operations/dm');
const notificationsOps = require('./operations/notifications');

/**
 * Browserless X (Twitter) GraphQL client designed for AI agents and CLI workflows.
 */
class XUseClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.cookiesPath] - Path to exported browser cookies JSON array.
   * @param {Array<Object>} [options.cookies] - In-memory cookie array.
   * @param {string} [options.authToken] - Direct X `auth_token` cookie value.
   * @param {string} [options.ct0] - Direct X `ct0` CSRF token value.
   * @param {string} [options.sessionFile] - Persistent cookie-jar file
   *   (or env X_SESSION_FILE). When set, the jar owns the session: the
   *   Cookie header and x-csrf-token come from it (seeded once from
   *   cookiesPath / X_COOKIES_PATH) and every response's Set-Cookie is
   *   applied back to it. Without it, credentials resolve as before.
   * @param {string} [options.proxyUrl] - Optional SOCKS5/HTTP proxy URL.
   * @param {string} [options.userAgent] - Custom User-Agent header.
   * @param {Object} [options.queryIds] - GraphQL queryId overrides.
   */
  constructor(options = {}) {
    const saved = loadSavedConfig();
    const rawProxy =
      options.proxyUrl !== undefined
        ? options.proxyUrl || ''
        : process.env.X_PROXY_URL ||
          process.env.SOCKS_PROXY ||
          process.env.HTTPS_PROXY ||
          saved.proxyUrl ||
          '';

    const { proxyUrl, agent } = createProxyAgent(rawProxy);
    this.proxyUrl = proxyUrl;
    this.agent = agent;

    this.cookiesPath = options.cookiesPath || process.env.X_COOKIES_PATH || null;
    this.cookiesInput = options.cookies || null;
    this.authToken = options.authToken || process.env.X_AUTH_TOKEN || '';
    this.ct0 = options.ct0 || process.env.X_CT0 || '';
    this.cookieHeader = '';

    this.sessionFile =
      options.sessionFile !== undefined ? options.sessionFile || null : process.env.X_SESSION_FILE || null;
    this.cookieJar = null;
    this.sessionPersistError = null;

    this.bearerToken = BEARER_TOKEN;
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.queryIds = { ...DEFAULT_QUERY_IDS, ...options.queryIds };

    this.transaction = null;
    this._transactionInitFailed = false;
    this.circuitBreaker = new CircuitBreaker({
      filePath: options.breakerPath,
      maxErrors: options.maxErrors
    });
    this.rateLimiter = new RateLimiter({
      filePath: options.rateLimitPath,
      maxReads: options.maxReads,
      maxWrites: options.maxWrites,
      strict: options.strictRateLimit,
      ...options.rateLimitOptions
    });
  }

  _ensureCookieJar() {
    if (!this.cookieJar) {
      this.cookieJar = new CookieJar({
        file: this.sessionFile,
        seedFile: this.cookiesPath || loadSavedConfig().cookiesPath || null
      });
      this.cookieJar.load();
    }
    return this.cookieJar;
  }

  _syncAuthFromJar() {
    this.cookieHeader = this.cookieJar.cookieHeader();
    this.ct0 = this.cookieJar.get('ct0') || '';
    this.authToken = this.cookieJar.get('auth_token') || '';
  }

  /**
   * Apply a response's Set-Cookie headers to the session jar (when one
   * is configured) and refresh the in-memory header/csrf from it. Runs
   * for success and HTTP-error responses alike. A persistence failure
   * does not mask the response itself — the jar keeps the rotated
   * values in memory, the next change retries the save, and the error
   * is surfaced via getSessionStatus().persistError.
   */
  _applyResponseCookies(headers) {
    if (!this.sessionFile || !headers) return;
    try {
      this._ensureCookieJar().applySetCookie(headers);
      this.sessionPersistError = null;
    } catch (err) {
      this.sessionPersistError = err.message;
    }
    if (this.cookieJar) this._syncAuthFromJar();
  }

  /**
   * Session-jar status (no cookie values), or null when no sessionFile
   * is configured. Loading the jar seeds it from cookiesPath on first
   * use.
   * @returns {{file:string, cookieNames:string[], hasAuthToken:boolean,
   *   hasCt0:boolean, state:'ready'|'needs_login', updatedAt:string|null,
   *   persistError?:string}|null}
   */
  getSessionStatus() {
    if (!this.sessionFile) return null;
    const status = this._ensureCookieJar().status();
    if (this.sessionPersistError) status.persistError = this.sessionPersistError;
    return status;
  }

  _ensureAuth() {
    if (this.cookieHeader && this.ct0) return;
    if (this.sessionFile) {
      this._ensureCookieJar();
      this._syncAuthFromJar();
      if (!this.authToken || !this.ct0) {
        throw new Error(
          'X session needs login: session jar is missing auth_token and/or ct0 ' +
            `(state: ${this.cookieJar.status().state}). Seed it via cookiesPath / X_COOKIES_PATH or log in again.`
        );
      }
      return;
    }
    const creds = resolveCredentials({
      cookiesPath: this.cookiesPath,
      cookiesInput: this.cookiesInput,
      authToken: this.authToken,
      ct0: this.ct0
    });
    this.cookieHeader = creds.cookieHeader;
    this.ct0 = creds.ct0;
    this.authToken = creds.authToken;
  }

  async _httpRequest(options, postData = null) {
    this.circuitBreaker.assertReady();
    const opName = options.operationName || String(options.path || '').split('/').pop().split('?')[0] || options.method || 'GET';
    this.lastEvent = await this.rateLimiter.acquire(options.method || 'GET', opName, {
      isInit: Boolean(options.isInit),
      bypassPacing: Boolean(options.bypassPacing),
      ...(options.strict !== undefined ? { strict: options.strict } : {})
    });
    // Re-check circuit breaker immediately before network dispatch in case another request
    // or process tripped the breaker while we waited in rateLimiter.acquire().
    this.circuitBreaker.assertReady();

    const isWriteMethod = String(options.method || 'GET').toUpperCase() !== 'GET';
    try {
      const res = await httpRequest(options, postData, this.agent);
      // transport resolves HTTP error statuses normally, so this also
      // captures Set-Cookie (e.g. a ct0 rotation) on error responses,
      // before _parseGraphQL turns them into thrown errors.
      this._applyResponseCookies(res?.headers);
      return res;
    } catch (err) {
      if (err?.headers) this._applyResponseCookies(err.headers);
      if (isWriteMethod) {
        const writeErr = new Error(
          `Write request interrupted before complete response (${err.message}). Status is unknown — STOP and verify manually on X before repeating.`
        );
        writeErr.code = 'AMBIGUOUS_WRITE_RESULT';
        writeErr.halt = true;
        writeErr.ambiguousWrite = true;
        await this._recordFailureWithStatus(writeErr, null, null);
      }
      await this._recordFailureWithStatus(err, null, null);
    }
  }

  _getGraphQL(fullPath, headers, operationName = '') {
    return this._httpRequest({
      hostname: 'x.com',
      path: fullPath,
      method: 'GET',
      operationName,
      headers
    });
  }

  _getApiGraphQL(fullPath, headers, operationName = '', reqOpts = {}) {
    return this._httpRequest({
      hostname: API_X_HOST,
      path: fullPath,
      method: 'GET',
      operationName,
      ...(reqOpts.strict !== undefined ? { strict: reqOpts.strict } : {}),
      headers
    });
  }

  async _postGraphQL(apiPath, headers, payload, operationName = '', reqOpts = {}) {
    const res = await this._httpRequest(
      {
        hostname: 'x.com',
        path: apiPath,
        method: 'POST',
        operationName,
        ...(reqOpts.strict !== undefined ? { strict: reqOpts.strict } : {}),
        headers: {
          ...headers,
          'content-length': Buffer.byteLength(payload)
        }
      },
      payload
    );
    if (res && typeof res === 'object') {
      res.isWrite = true;
    }
    return res;
  }

  _isSensitiveGraphQLError(err) {
    if (!Array.isArray(err?.graphqlErrors)) return false;
    const sensitiveCodes = new Set([32, 64, 88, 141, 326]);
    return err.graphqlErrors.some(
      (e) =>
        sensitiveCodes.has(Number(e?.code)) ||
        /suspended|locked|temporarily restricted|rate limit|could not authenticate/i.test(String(e?.message || ''))
    );
  }

  async _recordFailureWithStatus(err, status, headers) {
    const isImmediate =
      status === 401 || status === 403 || status === 429 || this._isSensitiveGraphQLError(err);
    const state = this.circuitBreaker.recordFailure(err.message, { immediate: isImmediate });
    if (status === 429 && headers) {
      const retryAfter = Number(headers['retry-after']);
      const resetAt = Number(headers['x-rate-limit-reset']);
      let cooldownSec = 60;
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        cooldownSec = retryAfter;
      } else if (Number.isFinite(resetAt) && resetAt > 0) {
        cooldownSec = Math.max(1, resetAt - Math.floor(Date.now() / 1000));
      }
      await this.rateLimiter.recordCooldown(cooldownSec);
    }
    if (err.code === 'AMBIGUOUS_WRITE_RESULT') {
      err.halt = true;
      err.ambiguousWrite = true;
      if (state.tripped) err.circuitBreakerTripped = true;
      throw err;
    }
    if (state.tripped) {
      const trippedErr = new Error(
        `${err.message} | SAFETY CIRCUIT BREAKER TRIPPED (${state.consecutiveErrors} consecutive errors). STOP and notify the user.`
      );
      trippedErr.code = 'CIRCUIT_BREAKER_TRIPPED';
      trippedErr.halt = true;
      trippedErr.lastError = err.message;
      throw trippedErr;
    }
    throw err;
  }

  async _parseGraphQL(res, actionName) {
    try {
      const parsed = parseGraphQLResponse(res, actionName);
      this.circuitBreaker.recordSuccess();
      return parsed;
    } catch (err) {
      let failureErr = err;
      if (res?.isWrite && (err instanceof SyntaxError || Number(res.statusCode) >= 500)) {
        failureErr = new Error(
          `Write response incomplete or ambiguous (${err.message}). Status is unknown — STOP and verify manually on X before repeating.`
        );
        failureErr.code = 'AMBIGUOUS_WRITE_RESULT';
        failureErr.halt = true;
        failureErr.ambiguousWrite = true;
      }
      await this._recordFailureWithStatus(failureErr, res?.statusCode, res?.headers);
    }
  }

  /**
   * Return the current 2-error safety circuit breaker state.
   * @returns {{ consecutiveErrors: number, tripped: boolean, lastError: string|null, lastErrorAt: string|null, lastSuccessAt: string|null }}
   */
  getCircuitBreakerStatus() {
    return this.circuitBreaker.getStatus();
  }

  /**
   * Reset the safety circuit breaker after inspecting and fixing the cause of errors.
   * @humanOnly Intended strictly for manual human recovery — never call autonomously from AI agents.
   */
  resetCircuitBreaker() {
    return this.circuitBreaker.reset();
  }

  /**
   * Return persistent rate-limit ledger status with exact eventId and ISO timestamp.
   */
  getRateLimitStatus() {
    return this.rateLimiter.getStatus();
  }

  /**
   * Initialize session shell and optional x-client-transaction-id generator.
   */
  async init() {
    this._ensureAuth();

    let resHome = await this._httpRequest({
      hostname: 'x.com',
      path: '/home',
      method: 'GET',
      operationName: 'InitHome',
      isInit: true,
      bypassPacing: true,
      headers: {
        cookie: this.cookieHeader,
        'user-agent': this.userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });

    if (resHome.statusCode >= 300 && resHome.statusCode < 400 && resHome.headers?.location) {
      const loc = resHome.headers.location.startsWith('http')
        ? new URL(resHome.headers.location).pathname
        : resHome.headers.location;
      resHome = await this._httpRequest({
        hostname: 'x.com',
        path: loc,
        method: 'GET',
        operationName: 'InitHomeRedirect',
        isInit: true,
        bypassPacing: true,
        headers: {
          cookie: this.cookieHeader,
          'user-agent': this.userAgent,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
    }

    if (resHome.statusCode !== 200) {
      const initErr = new Error(`Failed to load x.com shell: status ${resHome.statusCode}`);
      await this._recordFailureWithStatus(initErr, resHome.statusCode, resHome.headers);
    }

    try {
      const { document } = parseHTML(resHome.body);
      const tx = new ClientTransaction(document);
      await tx.initialize();
      this.transaction = tx;
    } catch (_) {
      this.transaction = null;
      this._transactionInitFailed = true;
    }
  }

  async _getHeaders(method, apiPath, skipInit = false) {
    if (skipInit) {
      this._ensureAuth();
    } else if (!this.transaction && !this._transactionInitFailed) {
      await this.init();
    } else {
      this._ensureAuth();
    }
    const headers = {
      authorization: this.bearerToken,
      'x-csrf-token': this.ct0,
      cookie: this.cookieHeader,
      origin: 'https://x.com',
      referer: 'https://x.com/',
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': 'en',
      'user-agent': this.userAgent,
      'content-type': 'application/json',
      accept: '*/*'
    };
    if (this.transaction) {
      headers['x-client-transaction-id'] = await this.transaction.generateTransactionId(method, apiPath);
    }
    return headers;
  }

  /**
   * Fetch public profile metadata for an X handle (without @).
   * Safe read operation; guarded by the 2-error circuit breaker.
   * @param {string} screenName - Target username without '@'.
   * @returns {Promise<{id:string, name:string, screenName:string, bio:string, followersCount:number, followingCount:number, tweetsCount:number, isBlueVerified:boolean}>}
   */
  getProfile(screenName) {
    return usersOps.getProfile(this, screenName);
  }

  /**
   * Update the authenticated account's display name, bio, location and/or
   * website via the 1.1 account/update_profile.json endpoint (same web
   * session auth as tweets). Only the fields you pass are changed; the
   * rest stay as they are. Never auto-retried on failure.
   * @param {Object} fields
   * @param {string} [fields.name] - Display name, max 50 chars.
   * @param {string} [fields.bio] - Bio, max 160 chars, no < > &.
   * @param {string} [fields.location] - Location, max 30 chars.
   * @param {string} [fields.url] - Website, max 100 chars.
   * @returns {Promise<Object>} Normalized updated user (same shape as getProfile()).
   */
  updateProfile(fields) {
    return profileOps.updateProfile(this, fields);
  }

  /**
   * Change the profile photo (avatar). Local .jpg/.jpeg/.png/.gif under
   * 700KB, sent base64-encoded to account/update_profile_image.json.
   * @param {string} filePath
   * @returns {Promise<Object>} Normalized updated user.
   */
  updateProfileImage(filePath) {
    return profileOps.updateProfileImage(this, filePath);
  }

  /**
   * Change the profile banner (header image). Local .jpg/.jpeg/.png/.gif
   * under 5MB (1500x500 recommended), sent base64-encoded to
   * account/update_profile_banner.json.
   * @param {string} filePath
   * @returns {Promise<{ok:boolean}>} `{ ok: true }` (plus normalized user
   *   fields when X returns a user object).
   */
  updateProfileBanner(filePath) {
    return profileOps.updateProfileBanner(this, filePath);
  }

  /**
   * Fetch original tweets authored by a user via api.x.com UserOriginalsTimeline.
   * Each tweet includes `quotedTweet` (recursively normalized, when the tweet
   * quotes another) and `inReplyToTweetId`/`inReplyToScreenName`/`conversationId`
   * (when it is a reply).
   * @param {string} screenName - Username without '@'.
   * @param {number} [count=20] - Number of tweets to request.
   * @param {string|null} [cursor=null] - Pagination cursor.
   * @returns {Promise<Array<{id:string, text:string, author:string, screenName:string, createdAt:string, likes:number, retweets:number, replies:number, views:string, links:string[], url:string, quotedTweet?:object, inReplyToTweetId?:string, inReplyToScreenName?:string}>>}
   */
  getUserTweets(screenName, count = 20, cursor = null) {
    return usersOps.getUserTweets(this, screenName, count, cursor);
  }

  /**
   * Fetch reposts/retweets made by a user via api.x.com UserRepostsTimeline.
   * @param {string} screenName - Username without '@'.
   * @param {number} [count=20]
   * @param {string|null} [cursor=null]
   */
  getUserReposts(screenName, count = 20, cursor = null) {
    return usersOps.getUserReposts(this, screenName, count, cursor);
  }

  /**
   * Search X posts via api.x.com SearchByRawQuery.
   * @param {string} query - Search query string.
   * @param {number} [count=20]
   * @param {'Latest'|'Top'|'People'|'Photos'|'Videos'} [product='Latest']
   * @param {string|null} [cursor=null]
   * @param {Object} [reqOpts] - Per-request overrides, e.g. `{ strict: false }`
   *   to sleep the pacing gap instead of exiting mid-sequence (used by getConversation).
   */
  searchTweets(query, count = 20, product = 'Latest', cursor = null, reqOpts = {}) {
    return usersOps.searchTweets(this, query, count, product, cursor, reqOpts);
  }

  /**
   * Fetch the authenticated account's Home timeline (TL).
   * @param {number} [count=20]
   * @param {string|null} [cursor=null]
   */
  getHomeTimeline(count = 20, cursor = null) {
    return usersOps.getHomeTimeline(this, count, cursor);
  }

  /**
   * Fetch X Explore feed via genericTimelineQuery.
   * @param {number} [count=20]
   * @param {string|null} [cursor=null]
   * @param {string|null} [timelineId=null] - Optional custom Explore timeline ID.
   */
  getExplore(count = 20, cursor = null, timelineId = null) {
    return usersOps.getExplore(this, count, cursor, timelineId);
  }

  /**
   * Fetch a single tweet by full URL (https://x.com/.../status/ID) or numeric ID.
   * The result includes `quotedTweet` when the tweet quotes another post, and
   * `inReplyToTweetId`/`inReplyToScreenName` when it is a reply.
   * @param {string} tweetIdOrUrl - Tweet URL or numeric rest_id.
   * @param {Object} [reqOpts] - Per-request overrides, e.g. `{ strict: false }`
   *   to sleep the pacing gap instead of exiting mid-sequence (used by getConversation).
   */
  getTweet(tweetIdOrUrl, reqOpts = {}) {
    return usersOps.getTweet(this, tweetIdOrUrl, reqOpts);
  }

  /**
   * Fetch a whole conversation thread around one tweet: the focal tweet, the
   * chain of tweets it replies to (ancestors, oldest first), and every reply
   * under the conversation root (oldest first, flat — each item carries
   * `inReplyToTweetId` so the tree can be rebuilt by the caller).
   * @param {string} tweetIdOrUrl - Tweet URL or numeric rest_id.
   * @param {number} [maxReplies=100] - Max replies to fetch (clamped to 100).
   * @returns {Promise<{ focal: object, ancestors: Array<object>, replies: Array<object> }>}
   */
  getConversation(tweetIdOrUrl, maxReplies = 100) {
    return usersOps.getConversation(this, tweetIdOrUrl, maxReplies);
  }

  /**
   * Upload a photo, GIF, or video and return its media_id. Nothing is
   * posted — attach the media_id to a tweet via createTweet/replyTweet
   * `mediaIds`, or let it expire unused.
   * @param {string} filePath - Local file (.jpg .jpeg .png .webp .gif .mp4 .mov).
   * @returns {Promise<{ mediaId: string, type: string, category: string }>}
   */
  uploadMedia(filePath) {
    return mediaOps.uploadMedia(this, filePath);
  }

  /**
   * Fetch account notifications (mentions, replies, likes, follows).
   * Prefer calling getBadgeCounts() first so you only query notifications when unread > 0.
   * @param {number} [count=40]
   * @param {'All'|'Verified'|'Mentions'} [timelineType='All']
   * @param {string|null} [cursor=null]
   */
  getNotifications(count = 40, timelineType = 'All', cursor = null) {
    return usersOps.getNotifications(this, count, timelineType, cursor);
  }

  /**
   * Fetch autocomplete search suggestions (queries and matching user accounts).
   * @param {string} query
   */
  searchTypeahead(query) {
    return usersOps.searchTypeahead(this, query);
  }

  /**
   * Lightweight (~100B) unread counter check via /2/badge_count/badge_count.json.
   * Use before getNotifications() to avoid unnecessary GraphQL traffic.
   * @returns {Promise<{ntab_unread_count:number, dm_unread_count:number, total_unread_count:number, xchat_unread_count:number}>}
   */
  getBadgeCounts() {
    return usersOps.getBadgeCounts(this);
  }

  /**
   * Lightweight unread-badge poll for the active account via the web
   * client's fetchNotificationBadgeCountsQuery (x-twitter-polling
   * header). Counts against the normal read budget / circuit breaker.
   * @returns {Promise<{ntabUnreadCount:number, xchatUnreadCount:number,
   *   grokBotUnreadCount:number, grokBotPrimaryUnreadCount:number}>}
   */
  getNotificationBadgeCounts() {
    return notificationsOps.getNotificationBadgeCounts(this);
  }

  /**
   * One page of the web client's NotificationsTimeline. Does not mark
   * anything as read. Counts against the normal read budget / breaker.
   * @param {Object} [options]
   * @param {'All'|'Priority'|'Mentions'} [options.timelineType='Mentions']
   * @param {number} [options.count=20]
   * @param {string|null} [options.cursor=null] - Previous nextCursor.
   * @returns {Promise<{items:Array<{id:string|null,type:string|null,
   *   message:string|null,tweet:Object|null}>, nextCursor:string|null,
   *   timelineType:string, cursors:Array<Object>}>}
   */
  getNotificationsTimeline(options = {}) {
    return notificationsOps.getNotificationsTimeline(this, options);
  }


  /**
   * Publish a single tweet. Never auto-retried on failure to prevent duplicate posts.
   * @param {string} text - Tweet body.
   * @param {Object} [options]
   * @param {string[]} [options.mediaIds] - Already-uploaded media_id strings (max 4 total with `media`).
   * @param {string[]} [options.media] - Local file paths to upload first, then attach (max 4 total with `mediaIds`).
   */
  createTweet(text, options = {}) {
    return tweetsOps.createTweet(this, text, options);
  }

  /**
   * Reply to an existing tweet by numeric ID. Never auto-retried on failure.
   * @param {string} tweetId
   * @param {string} text
   * @param {Object} [options]
   * @param {string[]} [options.mediaIds] - Already-uploaded media_id strings (max 4 total with `media`).
   * @param {string[]} [options.media] - Local file paths to upload first, then attach (max 4 total with `mediaIds`).
   */
  replyTweet(tweetId, text, options = {}) {
    return tweetsOps.replyTweet(this, tweetId, text, options);
  }

  /**
   * Publish a sequential thread from an array of strings with a delay between posts.
   * @param {string[]} tweets
   * @param {number} [delayMs=1200]
   */
  postThread(tweets, delayMs = 1200) {
    return tweetsOps.postThread(this, tweets, delayMs);
  }

  /**
   * Delete one of your own tweets by ID.
   * @param {string} tweetId
   */
  deleteTweet(tweetId) {
    return tweetsOps.deleteTweet(this, tweetId);
  }

  /**
   * Like/favorite a tweet by ID.
   * @param {string} tweetId
   */
  favoriteTweet(tweetId) {
    return tweetsOps.favoriteTweet(this, tweetId);
  }

  retweet(tweetId) {
    return tweetsOps.retweet(this, tweetId);
  }

  /**
   * Fetch the DM inbox: conversations with participants and their
   * latest message, newest first. Read-only.
   * @param {number} [count=20] - Max conversations to return.
   * @returns {Promise<Array<{conversationId:string, type:string,
   *   participants:Array<{id:string, screenName?:string, name?:string}>,
   *   lastMessage:{id:string, text:string, time:string, senderId:string}|null}>>}
   */
  getDmInbox(count = 20) {
    return dmOps.getDmInbox(this, count);
  }

  /**
   * Send a direct message via dm/new2.json (same web session auth as
   * tweets). The recipient may be a screen name (with or without @)
   * or a numeric user id. Reuses the existing 1:1 conversation when
   * one exists; otherwise creates it. Never auto-retried on failure.
   * @param {string} recipient - Screen name or numeric user id.
   * @param {string} text - DM body (max 10000 chars).
   * @returns {Promise<{conversationId:string|null, messageId:string|null,
   *   text:string, recipientId:string, recipientScreenName?:string}>}
   */
  sendDm(recipient, text) {
    return dmOps.sendDm(this, recipient, text);
  }
}

module.exports = XUseClient;
