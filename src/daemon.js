'use strict';

const fs = require('fs');
const path = require('path');
const { loadLedger, saveLedger, mergeMentions } = require('./mentions_ledger');

const FATAL_PATTERNS = [
  /226/,
  /rate limit/i,
  /circuit breaker/i,
  /halt/i,
  /challenge/i,
  /needs?_login/i,
  /auth/i,
  /401/,
  /403/
];

function isFatalError(err) {
  const text = `${err && err.message ? err.message : err} ${err && err.statusCode ? err.statusCode : ''}`;
  return FATAL_PATTERNS.some((re) => re.test(text));
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n');
  fs.renameSync(tmp, file);
}

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return {};
  }
}

function appendEvent(eventFile, event) {
  if (!eventFile) return;
  fs.mkdirSync(path.dirname(path.resolve(eventFile)), { recursive: true });
  fs.appendFileSync(eventFile, JSON.stringify(event) + '\n');
}

/**
 * One poll step, separated for unit tests.
 * Reads the badge counter; reads the mentions timeline only when the
 * counter changed (or forceTimeline). No retries on failed requests.
 */
async function pollOnce(ctx) {
  const { client, ledger, state, ledgerFile, eventFile, timelineType, count, logger, now } = ctx;
  const stamp = () => (now ? now() : new Date().toISOString());

  const badge = await client.getNotificationBadgeCounts();
  const unread = Number(badge && badge.ntabUnreadCount);
  const previous = state.lastBadgeCount;
  state.lastBadgeCount = Number.isFinite(unread) ? unread : null;
  state.lastPollAt = stamp();
  state.lastError = null;

  const changed = ctx.forceTimeline || previous === undefined || previous === null || previous !== state.lastBadgeCount;
  let added = [];
  if (changed) {
    const page = await client.getNotificationsTimeline({ timelineType, count, cursor: null });
    const result = mergeMentions(ledger, page.items || [], {
      source: `notifications_timeline_${String(timelineType).toLowerCase()}`,
      now: stamp()
    });
    added = result.added;
    state.lastCursor = page.nextCursor || null;
    state.lastTimelineAt = stamp();
    if (ledgerFile) saveLedger(ledgerFile, ledger);
    for (const id of added) {
      appendEvent(eventFile, { type: 'mention_new', id, at: stamp() });
    }
    if (logger) logger(`timeline ${timelineType}: ${result.added.length} new, ${result.updated.length} known`);
  } else if (logger) {
    logger(`badge unchanged (${state.lastBadgeCount}); timeline not read`);
  }
  return { badge, changed, added };
}

/**
 * Always-on mentions daemon. Polls the lightweight badge counter like the
 * web client (default 30s) and reads the mentions timeline only on change.
 * Fatal errors (226, rate limit, breaker, challenge, auth) stop the daemon;
 * other errors are recorded and the next scheduled poll is the only retry.
 */
async function runDaemon(options = {}) {
  const client = options.client;
  if (!client || typeof client.getNotificationBadgeCounts !== 'function' ||
      typeof client.getNotificationsTimeline !== 'function') {
    throw new Error('daemon requires a client with getNotificationBadgeCounts() and getNotificationsTimeline()');
  }
  const ledgerFile = options.ledgerFile;
  const stateFile = options.stateFile;
  const eventFile = options.eventFile;
  const pollMs = Math.max(5000, Number(options.pollMs) || 30000);
  const timelineType = options.timelineType || 'Mentions';
  const count = Number(options.count) || 20;
  const logger = options.logger || ((line) => console.log(`[x-daemon ${new Date().toISOString()}] ${line}`));
  const maxPolls = options.maxPolls || Infinity;
  const injectedSleep = options.sleep || null;
  const sleep = injectedSleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  const ledger = loadLedger(ledgerFile);
  const state = stateFile ? loadState(stateFile) : {};
  state.pid = process.pid;
  state.startedAt = new Date().toISOString();
  state.pollMs = pollMs;
  state.timelineType = timelineType;
  state.running = true;
  const saveState = () => { if (stateFile) atomicWriteJson(stateFile, state); };
  saveState();
  appendEvent(eventFile, { type: 'daemon_started', pid: process.pid, at: state.startedAt });
  logger(`started pid=${process.pid} pollMs=${pollMs} timeline=${timelineType}`);

  let stopped = false;
  const stop = () => { stopped = true; };
  if (options.signal) {
    if (options.signal.aborted) stopped = true;
    else options.signal.addEventListener('abort', stop, { once: true });
  }
  const onSignal = () => stop();
  if (options.handleSignals !== false) {
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  }

  let polls = 0;
  let fatal = null;
  try {
    while (!stopped && polls < maxPolls) {
      polls += 1;
      try {
        await pollOnce({
          client, ledger, state, ledgerFile, eventFile, timelineType, count, logger,
          forceTimeline: polls === 1
        });
      } catch (err) {
        state.lastError = String(err && err.message ? err.message : err).slice(0, 300);
        state.lastErrorAt = new Date().toISOString();
        appendEvent(eventFile, { type: 'error', message: state.lastError, at: state.lastErrorAt });
        logger(`error: ${state.lastError}`);
        if (isFatalError(err)) {
          fatal = err;
          break;
        }
      }
      saveState();
      if (!stopped && polls < maxPolls) {
        // Interruptible wait so SIGTERM stops promptly instead of
        // waiting out the whole poll interval.
        if (injectedSleep) {
          await sleep(pollMs);
        } else {
          const deadline = Date.now() + pollMs;
          while (!stopped && Date.now() < deadline) {
            await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
          }
        }
      }
    }
  } finally {
    state.running = false;
    state.stoppedAt = new Date().toISOString();
    if (fatal) state.fatalError = String(fatal.message || fatal).slice(0, 300);
    saveState();
    appendEvent(eventFile, { type: 'daemon_stopped', pid: process.pid, at: state.stoppedAt, fatal: Boolean(fatal) });
    logger('stopped');
    if (options.handleSignals !== false) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    }
  }
  if (fatal) throw fatal;
  return { polls, state };
}

module.exports = { runDaemon, pollOnce, isFatalError, loadState, atomicWriteJson };
