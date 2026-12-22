const { X_WEB_RELAY_DEFAULTS, NOTIFICATIONS_TIMELINE_RELAY_DEFAULTS } = require('../constants');
const { normalizeTweetResult } = require('./users');

/**
 * Current web-client notification reads (see the 2026-12-21 x-client
 * investigation). These sit next to — not instead of — the legacy
 * getNotifications()/getBadgeCounts() in users.js, which stay untouched
 * as a fallback.
 *
 * Both operations are plain GET reads through the client's
 * _getApiGraphQL()/_httpRequest() funnel, so they pass through the same
 * rate limiter (read budget) and circuit breaker as every other read;
 * the badge poll is NOT counted against a separate budget.
 *
 * Relay variables: the badge query sends X_WEB_RELAY_DEFAULTS;
 * NotificationsTimeline needs its own provided-variable set
 * (NOTIFICATIONS_TIMELINE_RELAY_DEFAULTS in constants.js, extracted
 * from the live web bundle after the server answered 422 naming the
 * supplementary-frame variable).
 */

/**
 * Collect pagination cursors from URT instructions. x-web spells the
 * fields cursor_type/display_treatment; the legacy schema used
 * cursorType. Both are accepted. Cursors can be nested inside module
 * items, so the whole instruction tree is walked.
 */
function extractCursors(instructions) {
  const cursors = [];
  const seenValues = new Set();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.__typename === 'TimelineTimelineCursor') {
      const cursorType = node.cursor_type || node.cursorType;
      if (cursorType && node.value && !seenValues.has(node.value)) {
        seenValues.add(node.value);
        cursors.push({
          cursorType,
          value: node.value,
          actionText:
            node.display_treatment?.action_text || node.displayTreatment?.actionText || undefined
        });
      }
    }
    for (const value of Object.values(node)) walk(value);
  }
  walk(instructions || []);
  return cursors;
}

const NOTIFICATION_TIMELINE_TYPES = ['All', 'Priority', 'Mentions'];

async function _fetchApiGraphQL(client, queryId, opName, variables, actionName, extraHeaders = {}) {
  const apiPath = `/graphql/${queryId}/${opName}`;
  const headers = { ...(await client._getHeaders('GET', apiPath, true)), ...extraHeaders };
  const fullPath = `${apiPath}?variables=${encodeURIComponent(JSON.stringify(variables))}`;
  const res = await client._getApiGraphQL(fullPath, headers, opName);
  return await client._parseGraphQL(res, actionName);
}

function _countOrZero(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

/**
 * Parse a fetchNotificationBadgeCountsQuery response into the four
 * badge counters. Missing/non-numeric fields fall back to 0 so a
 * partial response never breaks the poller.
 */
function parseNotificationBadgeCounts(json) {
  const result =
    json?.data?.viewer_v2?.user_results?.result ||
    json?.data?.viewer?.user_results?.result ||
    json?.data?.viewer_v2?.result ||
    null;
  const counts = result?.badge_counts || result?.badgeCounts || json?.data?.badge_counts || {};
  return {
    ntabUnreadCount: _countOrZero(counts.ntab_unread_count ?? counts.ntabUnreadCount),
    xchatUnreadCount: _countOrZero(counts.xchat_unread_count ?? counts.xchatUnreadCount),
    grokBotUnreadCount: _countOrZero(counts.grok_bot_unread_count ?? counts.grokBotUnreadCount),
    grokBotPrimaryUnreadCount: _countOrZero(
      counts.grok_bot_primary_unread_count ?? counts.grokBotPrimaryUnreadCount
    )
  };
}

/**
 * Lightweight unread-badge poll for the active account, exactly as the
 * web client does it: fetchNotificationBadgeCountsQuery with the
 * `x-twitter-polling: true` header.
 * @returns {Promise<{ntabUnreadCount:number, xchatUnreadCount:number,
 *   grokBotUnreadCount:number, grokBotPrimaryUnreadCount:number}>}
 */
async function getNotificationBadgeCounts(client) {
  const json = await _fetchApiGraphQL(
    client,
    client.queryIds.FetchNotificationBadgeCountsQuery,
    'fetchNotificationBadgeCountsQuery',
    { ...X_WEB_RELAY_DEFAULTS },
    'getNotificationBadgeCounts',
    { 'x-twitter-polling': 'true' }
  );
  return parseNotificationBadgeCounts(json);
}

function _notificationInstructions(json) {
  const result =
    json?.data?.viewer_v2?.user_results?.result || json?.data?.viewer?.user_results?.result || null;
  const timeline = result?.notification_timeline;
  return (
    timeline?.timeline?.instructions ||
    timeline?.__timeline_urt?.instructions ||
    timeline?.instructions ||
    result?.timeline?.instructions ||
    []
  );
}

function _itemFromContent(entryId, ic) {
  const tweet =
    normalizeTweetResult(ic?.tweet_results?.result ?? ic?.tweetResults?.result) || null;
  const message =
    ic?.rich_message?.text ||
    ic?.message?.text ||
    ic?.richMessage?.text ||
    (typeof ic?.text?.text === 'string' ? ic.text.text : null) ||
    (typeof ic?.text === 'string' ? ic.text : null);
  return {
    id: entryId || ic?.id || ic?.rest_id || tweet?.id || null,
    type: ic?.__typename || null,
    message: message || null,
    tweet
  };
}

/**
 * Collect notification items from one URT entry/node, descending into
 * grouped/module entries (`content.items[].item.itemContent`) as well
 * as direct `itemContent`/`content` entries. Cursor nodes are skipped
 * here (extractCursors handles them separately).
 */
function _collectItems(node, inheritedEntryId, items) {
  if (!node || typeof node !== 'object') return;
  if (node.__typename === 'TimelineTimelineCursor') return;

  const entryId = node.entryId || node.entry_id || inheritedEntryId || null;

  if (Array.isArray(node.items) && node.items.length > 0) {
    // Grouped/module entry: sub-items carry their own ids; inheriting
    // the module's entryId would give every sub-item the same id.
    for (const sub of node.items) _collectItems(sub, null, items);
    return;
  }

  const ic =
    node.itemContent ||
    node.content ||
    node.item?.itemContent ||
    node.item?.content ||
    null;
  if (ic && ic !== node) {
    _collectItems(ic, entryId, items);
    return;
  }

  // Leaf: the node itself is the notification content.
  if (
    node.__typename ||
    node.rich_message ||
    node.message ||
    node.tweet_results ||
    node.tweetResults
  ) {
    items.push(_itemFromContent(entryId, node));
  }
}

/**
 * Parse a NotificationsTimeline response into items + next-page cursor.
 * The next cursor is the URT Bottom cursor (ShowMore, then
 * ShowMoreThreads, as fallbacks) to pass back as `cursor`.
 */
function parseNotificationsTimeline(json, timelineType) {
  const instructions = _notificationInstructions(json);
  const items = [];
  for (const inst of instructions) {
    const entries = inst?.entries || (inst?.entry ? [inst.entry] : []);
    for (const entry of entries) _collectItems(entry, null, items);
  }
  const cursors = extractCursors(instructions);
  const next =
    cursors.find((c) => c.cursorType === 'Bottom') ||
    cursors.find((c) => c.cursorType === 'ShowMore') ||
    cursors.find((c) => c.cursorType === 'ShowMoreThreads') ||
    null;
  return { items, nextCursor: next ? next.value : null, timelineType, cursors };
}

/**
 * One page of the current web client's notifications timeline
 * (NotificationsTimeline operation). Does not mark anything as read.
 * @param {Object} client
 * @param {Object} [options]
 * @param {'All'|'Priority'|'Mentions'} [options.timelineType='Mentions']
 * @param {number} [options.count=20] - Page size (web client uses 20).
 * @param {string|null} [options.cursor=null] - URT cursor from a
 *   previous page's `nextCursor`.
 * @returns {Promise<{items: Array<{id:string|null, type:string|null,
 *   message:string|null, tweet:Object|null}>, nextCursor: string|null,
 *   timelineType: string, cursors: Array<Object>}>}
 */
async function getNotificationsTimeline(client, options = {}) {
  const timelineType = options.timelineType ?? 'Mentions';
  if (!NOTIFICATION_TIMELINE_TYPES.includes(timelineType)) {
    throw new Error(
      `Invalid timelineType "${timelineType}". Expected one of: ${NOTIFICATION_TIMELINE_TYPES.join(', ')}.`
    );
  }
  const count = options.count ?? 20;
  if (!Number.isFinite(Number(count)) || Number(count) < 1) {
    throw new TypeError(`Invalid count "${count}". Expected a positive number.`);
  }
  const cursor = options.cursor || null;

  const json = await _fetchApiGraphQL(
    client,
    client.queryIds.NotificationsTimeline,
    'NotificationsTimeline',
    {
      timelineType,
      count: Math.floor(Number(count)),
      cursor,
      ...NOTIFICATIONS_TIMELINE_RELAY_DEFAULTS
    },
    'getNotificationsTimeline'
  );
  return parseNotificationsTimeline(json, timelineType);
}

module.exports = {
  NOTIFICATION_TIMELINE_TYPES,
  getNotificationBadgeCounts,
  getNotificationsTimeline,
  parseNotificationBadgeCounts,
  parseNotificationsTimeline
};
