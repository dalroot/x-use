'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { emptyLedger, loadLedger, saveLedger, mergeMentions, newMentions } = require('../src/mentions_ledger');
const { runDaemon, pollOnce } = require('../src/daemon');

function item(id, screenName = 'someone') {
  return {
    id: `entry-${id}`,
    type: 'TimelineTweet',
    tweet: {
      id: String(id),
      screenName,
      text: `mention ${id}`,
      createdAt: '2026-12-21T10:00:00.000Z',
      url: `https://x.com/${screenName}/status/${id}`,
      inReplyToTweetId: null,
      quotedTweet: null
    }
  };
}

test('ledger merge dedups and preserves status/reply_id/decision/category', () => {
  const ledger = emptyLedger();
  const first = mergeMentions(ledger, [item(1), item(2), { id: 'x', tweet: null }], { now: '2026-12-21T11:00:00.000Z' });
  assert.deepEqual(first.added, ['1', '2']);
  ledger.mentions[0].status = 'answered';
  ledger.mentions[0].reply_id = '99';
  ledger.mentions[0].decision = 'done';
  ledger.mentions[0].category = 'technical_download_phone';
  const second = mergeMentions(ledger, [item(1), item(3)], { now: '2026-12-21T12:00:00.000Z' });
  assert.deepEqual(second.added, ['3']);
  assert.deepEqual(second.updated, ['1']);
  const one = ledger.mentions.find((m) => m.id === '1');
  assert.equal(one.status, 'answered');
  assert.equal(one.reply_id, '99');
  assert.equal(one.decision, 'done');
  assert.equal(one.category, 'technical_download_phone');
  assert.equal(one.last_checked_at, '2026-12-21T12:00:00.000Z');
  assert.equal(ledger.mentions.length, 3);
  assert.equal(newMentions(ledger, { since: '2026-12-21T11:30:00.000Z' }).length, 1);
});

test('ledger save/load roundtrip', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-ledger-'));
  const file = path.join(dir, 'ledger.json');
  const ledger = emptyLedger();
  mergeMentions(ledger, [item(7)]);
  saveLedger(file, ledger);
  const loaded = loadLedger(file);
  assert.equal(loaded.mentions.length, 1);
  assert.equal(loaded.mentions[0].id, '7');
});

test('pollOnce reads timeline only when badge changes', async () => {
  let badgeValue = 2;
  let timelineReads = 0;
  const client = {
    getNotificationBadgeCounts: async () => ({ ntabUnreadCount: badgeValue }),
    getNotificationsTimeline: async () => { timelineReads += 1; return { items: [item(10)], nextCursor: 'c1' }; }
  };
  const ledger = emptyLedger();
  const state = {};
  const ctx = { client, ledger, state, timelineType: 'Mentions', count: 20 };
  await pollOnce({ ...ctx, forceTimeline: true });
  assert.equal(timelineReads, 1);
  await pollOnce(ctx);
  assert.equal(timelineReads, 1, 'unchanged badge must not read timeline');
  badgeValue = 3;
  const result = await pollOnce(ctx);
  assert.equal(timelineReads, 2);
  assert.equal(result.changed, true);
  assert.equal(state.lastCursor, 'c1');
});

test('daemon merges, emits mention_new, persists state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-daemon-'));
  const ledgerFile = path.join(dir, 'ledger.json');
  const stateFile = path.join(dir, 'state.json');
  const eventFile = path.join(dir, 'events.jsonl');
  let badgeValue = 1;
  const client = {
    getNotificationBadgeCounts: async () => ({ ntabUnreadCount: badgeValue }),
    getNotificationsTimeline: async () => ({ items: [item(20), item(21)], nextCursor: null })
  };
  const { polls } = await runDaemon({
    client, ledgerFile, stateFile, eventFile,
    pollMs: 5000, maxPolls: 2, handleSignals: false,
    sleep: async () => { badgeValue = 1; },
    logger: () => {}
  });
  assert.equal(polls, 2);
  const ledger = loadLedger(ledgerFile);
  assert.equal(ledger.mentions.length, 2);
  const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === 'mention_new').length, 2);
  assert.equal(events[0].type, 'daemon_started');
  assert.equal(events[events.length - 1].type, 'daemon_stopped');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.running, false);
  assert.equal(state.lastBadgeCount, 1);
});

test('daemon stops on fatal 226 without retry', async () => {
  let badgeCalls = 0;
  const client = {
    getNotificationBadgeCounts: async () => { badgeCalls += 1; throw new Error('X error 226 automation cooldown'); },
    getNotificationsTimeline: async () => ({ items: [], nextCursor: null })
  };
  await assert.rejects(
    runDaemon({ client, pollMs: 5000, handleSignals: false, sleep: async () => {}, logger: () => {} }),
    /226/
  );
  assert.equal(badgeCalls, 1);
});
