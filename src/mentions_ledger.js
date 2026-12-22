'use strict';

const fs = require('fs');
const path = require('path');

function emptyLedger() {
  return {
    account: null,
    purpose: 'Canonical mentions ledger: one record per mention, updated in place; do not re-derive status from chat.',
    updated_at: null,
    scope: 'daemon inbox (NotificationsTimeline Mentions)',
    counts: {},
    status_counts: {},
    mentions: []
  };
}

function loadLedger(file) {
  if (!file || !fs.existsSync(file)) return emptyLedger();
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object') return emptyLedger();
  if (!Array.isArray(parsed.mentions)) parsed.mentions = [];
  return parsed;
}

function saveLedger(file, ledger) {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 1) + '\n');
  fs.renameSync(tmp, file);
  return file;
}

function recount(ledger) {
  const counts = {};
  const statusCounts = {};
  for (const m of ledger.mentions) {
    const category = m.category || 'uncategorized';
    const status = m.status || 'provisional_unanswered';
    counts[category] = (counts[category] || 0) + 1;
    statusCounts[status] = (statusCounts[status] || 0) + 1;
  }
  ledger.counts = counts;
  ledger.status_counts = statusCounts;
}

function tweetOf(item) {
  if (!item || typeof item !== 'object') return null;
  return item.tweet || (item.id && (item.screenName || item.text) ? item : null);
}

/**
 * Merge notification items into the ledger. Dedup by tweet id.
 * Existing status/reply_id/decision/category are never overwritten.
 * @returns {{added: string[], updated: string[]}}
 */
function mergeMentions(ledger, items, options = {}) {
  const source = options.source || 'notifications_timeline';
  const now = options.now || new Date().toISOString();
  if (!Array.isArray(ledger.mentions)) ledger.mentions = [];
  const byId = new Map(ledger.mentions.map((m) => [String(m.id), m]));
  const added = [];
  const updated = [];

  for (const item of items || []) {
    const tweet = tweetOf(item);
    if (!tweet || !tweet.id) continue;
    const id = String(tweet.id);
    const existing = byId.get(id);
    if (existing) {
      existing.last_checked_at = now;
      if (!existing.source) existing.source = source;
      if (!existing.from && tweet.screenName) existing.from = tweet.screenName;
      if (!existing.at && tweet.createdAt) existing.at = tweet.createdAt;
      if (!existing.text && tweet.text) existing.text = tweet.text;
      if (!existing.url && tweet.url) existing.url = tweet.url;
      if (existing.inReplyTo === undefined) existing.inReplyTo = tweet.inReplyToTweetId || null;
      if (existing.quote === undefined) existing.quote = Boolean(tweet.quotedTweet);
      updated.push(id);
      continue;
    }
    const record = {
      id,
      from: tweet.screenName || null,
      at: tweet.createdAt || null,
      text: tweet.text || '',
      url: tweet.url || (tweet.screenName ? `https://x.com/${tweet.screenName}/status/${id}` : null),
      inReplyTo: tweet.inReplyToTweetId || null,
      quote: Boolean(tweet.quotedTweet),
      category: 'uncategorized',
      status: 'provisional_unanswered',
      source,
      first_seen_at: now,
      last_checked_at: now,
      reply_id: null,
      decision: null
    };
    ledger.mentions.push(record);
    byId.set(id, record);
    added.push(id);
  }

  ledger.mentions.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  ledger.updated_at = now;
  recount(ledger);
  return { added, updated };
}

function newMentions(ledger, options = {}) {
  const since = options.since ? String(options.since) : null;
  const status = options.status || null;
  return (ledger.mentions || []).filter((m) => {
    if (status && m.status !== status) return false;
    if (since) {
      const stamp = m.first_seen_at || m.at || '';
      if (String(stamp) < since) return false;
    }
    return true;
  });
}

module.exports = { emptyLedger, loadLedger, saveLedger, mergeMentions, newMentions, recount };
