const crypto = require('crypto');

// Direct messages via X's 1.1 DM endpoints on the web client's own
// `x.com/i/api/1.1/` path, with the same cookie session auth as tweets
// and profile edits (auth_token cookie + ct0 as x-csrf-token + static
// bearer). No GraphQL mutation is involved, so there is no queryId to
// go stale.
//
// Endpoints:
//   GET  /i/api/1.1/dm/inbox_initial_state.json  inbox: conversations,
//        users, latest entries
//   POST /i/api/1.1/dm/new2.json                 send a DM (form-encoded)
//
// Sending is a write: it flows through client._httpRequest and gets the
// same write pacing (15-30s), 15 writes / 60m budget, and circuit
// breaker treatment as tweets. A network drop mid-send is ambiguous
// exactly like a tweet: AMBIGUOUS_WRITE_RESULT, halt, verify on X
// before repeating — never auto-retry a DM.
//
// Conversation addressing: a 1:1 conversation_id is
// "<userId>-<userId>". sendDm looks the recipient up in the inbox
// first and reuses the existing conversation_id when one exists; for a
// brand-new conversation it sends `recipient_ids` instead and lets X
// create the conversation. A `request_id` UUID is included so a
// retried request can be deduplicated by X.

const DM_11_BASE = '/i/api/1.1/dm';

// X's documented DM text limit is 10000 characters.
const MAX_DM_CHARS = 10000;

// Query params the web client sends with inbox_initial_state.json.
// Verified live 2026-12-12: returns inbox_initial_state with
// conversations (keyed by conversation_id), users (keyed by user id),
// and entries (latest message per conversation).
const INBOX_PARAMS = {
  nsfw_filtering_enabled: 'false',
  filter_low_quality: 'false',
  include_quality: 'all',
  dm_secret_conversations_enabled: 'false',
  krs_registration_enabled: 'true',
  cards_platform: 'Web-1',
  include_cards: '1',
  include_ext_alt_text: 'true',
  include_reply_count: '1',
  tweet_mode: 'extended',
  include_ext_views: 'true',
  dm_users: 'false',
  include_groups: 'true',
  include_inbox_timelines: 'true',
  include_ext_media_color: 'true',
  supports_reactions: 'true',
  supports_edit: 'true',
  include_conversation_info: 'true',
  ext: 'mediaColor,altText,mediaStats,highlightedLabel,voiceInfo,birdwatchPivot,superFollowMetadata,unmentionInfo,editControl,article'
};

/**
 * Validate DM text before any network call so a bad value never spends
 * write budget. Returns the text unchanged (DMs are sent verbatim).
 */
function validateDmText(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('DM text must be a non-empty string.');
  }
  if (text.length > MAX_DM_CHARS) {
    throw new Error(`DM text is ${text.length} chars, over the X limit of ${MAX_DM_CHARS}.`);
  }
  return text;
}

/**
 * Normalize a DM recipient: a numeric user id stays an id; anything
 * else is treated as a screen name (a leading @ is stripped).
 * @returns {{ id: string } | { screenName: string }}
 */
function normalizeRecipient(recipient) {
  const raw = String(recipient == null ? '' : recipient).trim().replace(/^@/, '');
  if (!raw) {
    throw new Error('DM recipient is required (screen name or numeric user id).');
  }
  if (/^\d+$/.test(raw)) return { id: raw };
  if (!/^[A-Za-z0-9_]{1,15}$/.test(raw)) {
    throw new Error(`Invalid DM recipient "${recipient}": expected a screen name or numeric user id.`);
  }
  return { screenName: raw };
}

/**
 * Parse a 1.1 DM response. Mirrors the profile 1.1 parser: non-2xx or
 * an `errors` array throws; on a write, a 5xx or unparseable body is
 * ambiguous (status unknown — never auto-retry a DM send).
 */
async function _parseDm11(client, res, actionName, isWrite) {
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
    if (isWrite && (err instanceof SyntaxError || Number(res.statusCode) >= 500)) {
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

async function _getDm11(client, apiPath, actionName) {
  const headers = await client._getHeaders('GET', apiPath);
  const res = await client._httpRequest({
    hostname: 'x.com',
    path: apiPath,
    method: 'GET',
    operationName: actionName,
    headers
  });
  return await _parseDm11(client, res, actionName, false);
}

async function _postDm11(client, apiPath, params, actionName) {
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
  return await _parseDm11(client, res, actionName, true);
}

/**
 * Normalize an inbox_initial_state payload into a flat conversation
 * list, newest activity first. Pure function (no network) so it can
 * be unit-tested against a captured fixture.
 * @returns {Array<{conversationId:string, type:string,
 *   participants:Array<{id:string, screenName?:string, name?:string}>,
 *   lastMessage:{id:string, text:string, time:string, senderId:string}|null}>}
 */
function normalizeInbox(data) {
  const state = (data && data.inbox_initial_state) || {};
  const users = state.users || {};
  const conversations = state.conversations || {};
  const entries = Array.isArray(state.entries) ? state.entries : [];

  const latestByConversation = new Map();
  for (const entry of entries) {
    const msg = entry && entry.message;
    if (!msg || !msg.conversation_id) continue;
    const prev = latestByConversation.get(msg.conversation_id);
    if (!prev || Number(msg.time || 0) > Number(prev.time || 0)) {
      latestByConversation.set(msg.conversation_id, msg);
    }
  }

  const out = [];
  for (const [conversationId, conv] of Object.entries(conversations)) {
    const participants = (Array.isArray(conv.participants) ? conv.participants : []).map((p) => {
      const id = String(p.user_id);
      const u = users[id] || {};
      return { id, screenName: u.screen_name, name: u.name };
    });
    const last = latestByConversation.get(conversationId);
    out.push({
      conversationId,
      type: conv.type,
      participants,
      lastMessage: last
        ? {
            id: String(last.id),
            text: last.message_data?.text || '',
            time: String(last.time || ''),
            senderId: String(last.message_data?.sender_id || '')
          }
        : null
    });
  }
  out.sort((a, b) => Number(b.lastMessage?.time || 0) - Number(a.lastMessage?.time || 0));
  return out;
}

/**
 * Find the existing 1:1 conversation with a user id in a normalized
 * inbox list. Returns the conversation or null.
 */
function findConversationWith(inbox, userId) {
  const id = String(userId);
  return (
    inbox.find(
      (c) => c.type === 'ONE_TO_ONE' && c.participants.some((p) => p.id === id)
    ) || null
  );
}

/**
 * Fetch the DM inbox: conversations with participants and their latest
 * message, newest first. Read-only.
 * @param {Object} client - XUseClient.
 * @param {number} [count=20] - Max conversations to return.
 */
async function getDmInbox(client, count = 20) {
  const params = new URLSearchParams(INBOX_PARAMS).toString();
  const data = await _getDm11(
    client,
    `${DM_11_BASE}/inbox_initial_state.json?${params}`,
    'DmInbox'
  );
  return normalizeInbox(data).slice(0, Math.max(1, count));
}

/**
 * Extract the sent message from a dm/new2.json response. The web
 * endpoint answers with entries/user_events carrying the new message;
 * parse defensively and fall back to the raw payload fields.
 */
function normalizeSentDm(data, fallback) {
  const candidates = [];
  if (Array.isArray(data?.entries)) candidates.push(...data.entries);
  if (Array.isArray(data?.user_events)) candidates.push(...data.user_events);
  for (const entry of candidates) {
    const msg = entry?.message || entry;
    if (msg && msg.id && msg.conversation_id) {
      return {
        conversationId: String(msg.conversation_id),
        messageId: String(msg.id),
        text: msg.message_data?.text || fallback.text,
        recipientId: fallback.recipientId,
        recipientScreenName: fallback.recipientScreenName
      };
    }
  }
  return {
    conversationId: fallback.conversationId || null,
    messageId: null,
    text: fallback.text,
    recipientId: fallback.recipientId,
    recipientScreenName: fallback.recipientScreenName,
    raw: data
  };
}

/**
 * Send a direct message. The recipient may be a screen name (with or
 * without @) or a numeric user id. Reuses the existing 1:1
 * conversation when one exists; otherwise creates it via
 * `recipient_ids`. Never auto-retried on failure.
 * @param {Object} client - XUseClient.
 * @param {string} recipient - Screen name or numeric user id.
 * @param {string} text - DM body (max 10000 chars).
 * @returns {Promise<{conversationId:string|null, messageId:string|null,
 *   text:string, recipientId:string, recipientScreenName?:string}>}
 */
async function sendDm(client, recipient, text) {
  const cleanText = validateDmText(text);
  const target = normalizeRecipient(recipient);

  let recipientId = target.id;
  let recipientScreenName = target.screenName;
  if (!recipientId) {
    const profile = await client.getProfile(recipientScreenName);
    recipientId = String(profile.id);
    recipientScreenName = profile.screenName || recipientScreenName;
  }

  const inbox = await getDmInbox(client, 50);
  const existing = findConversationWith(inbox, recipientId);

  const params = {
    cards_platform: 'Web-1',
    include_cards: '1',
    include_quote_count: 'true',
    dm_users: 'false',
    text: cleanText,
    request_id: crypto.randomUUID()
  };
  if (existing) {
    params.conversation_id = existing.conversationId;
    params.recipient_ids = 'false';
  } else {
    params.recipient_ids = recipientId;
  }

  const data = await _postDm11(client, `${DM_11_BASE}/new2.json`, params, 'SendDm');
  return normalizeSentDm(data, {
    text: cleanText,
    recipientId,
    recipientScreenName,
    conversationId: existing ? existing.conversationId : null
  });
}

module.exports = {
  getDmInbox,
  sendDm,
  validateDmText,
  normalizeRecipient,
  normalizeInbox,
  findConversationWith,
  normalizeSentDm,
  DM_11_BASE,
  MAX_DM_CHARS
};
