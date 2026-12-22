#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const XUseClient = require('../src');
const {
  saveConfig,
  loadSavedConfig,
  encryptCookiesVault,
  isInsecureFileMode
} = require('../src/auth');
const { CircuitBreaker } = require('../src/circuit_breaker');
const { RateLimiter } = require('../src/rate_limiter');
const { sanitizeProxyUrl } = require('../src/transport');

const os = require('os');
const { spawn } = require('child_process');
const { runDaemon, loadState } = require('../src/daemon');
const { loadLedger, newMentions } = require('../src/mentions_ledger');
const { CookieJar } = require('../src/cookie_jar');

function printHelp() {
  console.log(`xuse (x-use / agent-x-use) — Browserless X (Twitter) CLI for AI Agents

Usage:
  xuse                      Launch interactive parent CLI menu
  xuse <command> [args]     Run a command directly

Commands:
  setup                     Save cookies path / tokens / proxy to ~/.x-use/config.json
  check                     Verify cookie/session connectivity
  profile <username>        Fetch public profile metadata
  update-profile            Change display name / bio / location / website (--name, --bio, --location, --url)
  avatar <image-file>       Change profile photo (.jpg .png .gif, under 700KB)
  banner <image-file>       Change profile banner (.jpg .png .gif, under 5MB; 1500x500 recommended)
  tweet <text>              Publish a single tweet
  reply <tweetId> <text>    Reply to a tweet
  thread <file.json>        Publish a thread from a JSON array of strings
  upload <file>             Upload a photo/video/gif, print its media_id (does not post)
  delete <tweetId>          Delete a tweet by ID
  like <tweetId>            Like/favorite a tweet
  retweet <tweetId>         Retweet a tweet
  tweets <username> [n]     Fetch recent tweets for a user
  reposts <username> [n]    Fetch recent reposts for a user
  search <query> [n]        Search tweets
  home [n]                  Fetch Home timeline
  explore [n]               Fetch Explore timeline
  read <url|tweetId>        Fetch a single tweet by URL or ID
  conversation <url|id> [n] Fetch a post with its ancestors and all replies (oldest first)
  notifications [n]         Fetch notifications
  dms [n]                   Fetch DM inbox (conversations + latest message)
  dm <username> <text>      Send a direct message
  badges                    Check lightweight unread badge counts
  daemon start|stop|status  Always-on mentions daemon (badge polling + ledger)
  mentions new              List mentions from the local ledger (no network)
  suggest <query>           Search typeahead suggestions
  breaker                   Show 2-error safety circuit breaker status
  reset-breaker             Reset tripped safety circuit breaker (TTY, or --yes with explicit user approval)
  limits                    Show persistent rate-limit ledger & last eventId
  reset-limits              Reset rate-limit window counters & cooldown (TTY, or --yes with explicit user approval)

Options:
  --cookies <path>          Path to cookies JSON file (or set X_COOKIES_PATH)
  --encrypt                 Encrypt cookies into ~/.x-use/cookies.vault using X_USE_KEY
  --proxy <url>             Proxy URL (or set X_PROXY_URL / SOCKS_PROXY)
  --media <file>            Attach media to tweet/reply (repeatable, max 4; .jpg .png .webp .gif .mp4 .mov)
  --media-id <id>           Attach an already-uploaded media_id to tweet/reply (repeatable, max 4 total with --media)
  --quote <tweetId>         Quote a tweet with tweet/reply (CreateTweet attachment_url)
  --name <text>             New display name for update-profile (max 50 chars)
  --bio <text>              New bio for update-profile (max 160 chars; no < > &)
  --location <text>         New location for update-profile (max 30 chars)
  --url <text>              New website for update-profile (max 100 chars)
  --strict                  Halt immediately instead of waiting if pacing gap is not met
  --yes                     Explicit non-interactive confirmation (reset-breaker / reset-limits; agent use requires the user's explicit order/approval for that reset)
  --reason <text>           Reason for a --yes reset, recorded in the breaker / rate-limit state as an audit trail
  --json                    Output structured JSON for AI agents
  -h, --help                Show help
`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = { json: false, cookies: null, proxy: null, encrypt: false, strict: false, media: [], mediaIds: [], quote: null, yes: false, reason: null, name: undefined, bio: undefined, location: undefined, url: undefined };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--encrypt') flags.encrypt = true;
    else if (arg === '--strict') flags.strict = true;
    else if (arg === '--yes') flags.yes = true;
    else if (arg === '--reason' && argv[i + 1]) flags.reason = argv[++i];
    else if (arg === '--cookies' && argv[i + 1]) flags.cookies = argv[++i];
    else if (arg === '--proxy' && argv[i + 1]) flags.proxy = argv[++i];
    else if (arg === '--media' && argv[i + 1]) flags.media.push(argv[++i]);
    else if (arg === '--media-id' && argv[i + 1]) flags.mediaIds.push(argv[++i]);
    else if (arg === '--quote' && argv[i + 1]) flags.quote = argv[++i];
    else if (arg === '--name' && argv[i + 1] !== undefined) flags.name = argv[++i];
    else if (arg === '--bio' && argv[i + 1] !== undefined) flags.bio = argv[++i];
    else if (arg === '--location' && argv[i + 1] !== undefined) flags.location = argv[++i];
    else if (arg === '--url' && argv[i + 1] !== undefined) flags.url = argv[++i];
    else if (arg === '--poll-ms' && argv[i + 1]) flags.pollMs = Number(argv[++i]);
    else if (arg === '--ledger' && argv[i + 1]) flags.ledger = argv[++i];
    else if (arg === '--session' && argv[i + 1]) flags.session = argv[++i];
    else if (arg === '--since' && argv[i + 1]) flags.since = argv[++i];
    else if (arg === '-h' || arg === '--help') flags.help = true;
    else positionals.push(arg);
  }
  return { command: positionals[0], args: positionals.slice(1), flags };
}

// Combine --media file paths and --media-id ids into one options object for
// createTweet/replyTweet (SDK resolves both, max 4 total). Returns undefined
// when no media was given, so calls without media are unchanged.
// --quote attaches a tweet as a quote via CreateTweet `attachment_url`
// (the quoted tweet's URL — X resolves the quote from it; the
// `attachment: { quote_tweet_id }` shape is silently ignored by the
// endpoint, verified live 2026-12-07). The id is validated here, before
// any network call, so a bad id never spends a write.
function mediaOptions(flags) {
  const opts = {};
  if (flags.media.length) opts.media = flags.media;
  if (flags.mediaIds.length) opts.mediaIds = flags.mediaIds;
  if (flags.quote) {
    if (!/^\d{5,}$/.test(flags.quote)) throw new Error('--quote expects a numeric tweet id.');
    opts.variables = { attachment_url: `https://twitter.com/twitter/status/${flags.quote}` };
  }
  return Object.keys(opts).length ? opts : undefined;
}

// --- Mentions daemon (agent X client) ---
function daemonPaths(flags) {
  const dir = process.env.X_DAEMON_DIR || path.join(os.homedir(), '.x-use');
  return {
    dir,
    stateFile: path.join(dir, 'daemon-state.json'),
    eventFile: path.join(dir, 'daemon-events.jsonl'),
    logFile: path.join(dir, 'daemon.log'),
    ledgerFile: flags.ledger || process.env.X_MENTIONS_LEDGER || path.join(dir, 'mentions-ledger.json'),
    sessionFile: flags.session || process.env.X_SESSION_FILE || path.join(dir, 'session-cookies.json')
  };
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

function daemonStatus(flags) {
  const paths = daemonPaths(flags);
  const state = loadState(paths.stateFile);
  const running = Boolean(state.running && pidAlive(state.pid));
  let session = null;
  if (fs.existsSync(paths.sessionFile)) {
    try { session = new CookieJar({ file: paths.sessionFile }).load().status(); }
    catch (err) { session = { file: paths.sessionFile, state: 'needs_login', error: err.message }; }
  } else {
    session = { file: paths.sessionFile, state: 'needs_login', cookieNames: [] };
  }
  return { running, pid: running ? state.pid : null, paths, state, session };
}

async function handleDaemonCommand(args, flags) {
  const sub = args[0];
  const paths = daemonPaths(flags);
  if (sub === 'status') {
    const result = daemonStatus(flags);
    console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
    return;
  }
  if (sub === 'stop') {
    const status = daemonStatus(flags);
    if (!status.running) {
      const result = { running: false, stopped: false, note: 'daemon was not running' };
      console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
      return;
    }
    process.kill(status.pid, 'SIGTERM');
    for (let i = 0; i < 50 && pidAlive(status.pid); i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const result = { running: pidAlive(status.pid), stopped: !pidAlive(status.pid), pid: status.pid };
    console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
    return;
  }
  if (sub === 'start') {
    const status = daemonStatus(flags);
    if (status.running) {
      const result = { running: true, alreadyRunning: true, pid: status.pid, paths };
      console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
      return;
    }
    fs.mkdirSync(paths.dir, { recursive: true });
    const logFd = fs.openSync(paths.logFile, 'a');
    const childArgs = [__filename, 'daemon', 'run', '--ledger', paths.ledgerFile, '--session', paths.sessionFile];
    if (flags.pollMs) childArgs.push('--poll-ms', String(flags.pollMs));
    if (flags.cookies) childArgs.push('--cookies', flags.cookies);
    if (flags.proxy) childArgs.push('--proxy', flags.proxy);
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env, X_SESSION_FILE: paths.sessionFile, X_MENTIONS_LEDGER: paths.ledgerFile }
    });
    child.unref();
    fs.closeSync(logFd);
    await new Promise((r) => setTimeout(r, 500));
    const result = { running: pidAlive(child.pid), pid: child.pid, paths, logFile: paths.logFile };
    console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
    return;
  }
  if (sub === 'run') {
    if (command === 'daemon') { await handleDaemonCommand(args, flags); return; }
    if (command === 'mentions') { handleMentionsCommand(args, flags); return; }

    const client = new XUseClient({
      ...(flags.cookies ? { cookiesPath: flags.cookies } : {}),
      ...(flags.proxy ? { proxyUrl: flags.proxy } : {}),
      sessionFile: paths.sessionFile
    });
    await runDaemon({
      client,
      ledgerFile: paths.ledgerFile,
      stateFile: paths.stateFile,
      eventFile: paths.eventFile,
      pollMs: flags.pollMs || 30000,
      timelineType: 'Mentions',
      count: 20
    });
    return;
  }
  throw new Error('Usage: xuse daemon start|stop|status [--poll-ms N] [--ledger PATH] [--session PATH]');
}

function handleMentionsCommand(args, flags) {
  if (args[0] !== 'new') throw new Error('Usage: xuse mentions new [--ledger PATH] [--since ISO] [--json]');
  const paths = daemonPaths(flags);
  const ledger = loadLedger(paths.ledgerFile);
  const items = newMentions(ledger, { since: flags.since || undefined });
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, data: { ledgerFile: paths.ledgerFile, count: items.length, mentions: items } }, null, 2));
  } else {
    for (const m of items) console.log(`${m.at || ''} @${m.from || '?'} [${m.status}] ${m.url || m.id}`);
    console.log(`${items.length} mention(s) in ${paths.ledgerFile}`);
  }
}

function ask(rl, prompt) {
  return new Promise((resolve) => rl.question(prompt, (ans) => resolve(ans.trim())));
}

async function runInteractiveMenu(baseFlags) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`\n⚡ xuse — Browserless X CLI\n`);

  try {
    while (true) {
      const saved = loadSavedConfig();
      const authStatus = saved.cookiesPath
        ? `cookies: ${path.basename(saved.cookiesPath)}`
        : saved.authToken
          ? 'token: configured'
          : 'not configured';

      console.log(`Auth: [${authStatus}] | Proxy: [${sanitizeProxyUrl(saved.proxyUrl || baseFlags.proxy) || 'auto/direct'}]`);
      console.log(`
  1) check    — Verify X session
  2) profile  — Lookup user profile
  3) tweet    — Post a single tweet
  4) reply    — Reply to a tweet
  5) thread   — Post a thread from JSON file
  6) delete   — Delete a tweet by ID
  7) setup    — Configure cookies & proxy
  0) exit
`);
      const choice = await ask(rl, 'Select option [0-7]: ');
      if (choice === '0' || choice === 'exit' || choice === 'q') break;

      const client = new XUseClient({
        ...(baseFlags.cookies ? { cookiesPath: baseFlags.cookies } : {}),
        ...(baseFlags.proxy ? { proxyUrl: baseFlags.proxy } : {})
      });

      try {
        if (choice === '1' || choice === 'check') {
          await client.init();
          console.log('✓ Connected:', { txReady: Boolean(client.transaction), proxy: sanitizeProxyUrl(client.proxyUrl) || 'direct' });
        } else if (choice === '2' || choice === 'profile') {
          const u = await ask(rl, 'Username (without @): ');
          const res = await client.getProfile(u);
          delete res.raw;
          console.log(res);
        } else if (choice === '3' || choice === 'tweet') {
          const text = await ask(rl, 'Tweet text: ');
          if (text) {
            const res = await client.createTweet(text);
            delete res.raw;
            console.log('✓ Published:', res.url);
          }
        } else if (choice === '4' || choice === 'reply') {
          const id = await ask(rl, 'Target tweet ID: ');
          const text = await ask(rl, 'Reply text: ');
          if (id && text) {
            const res = await client.replyTweet(id, text);
            delete res.raw;
            console.log('✓ Replied:', res.url);
          }
        } else if (choice === '5' || choice === 'thread') {
          const file = await ask(rl, 'Path to thread JSON file: ');
          if (file) {
            const items = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
            const res = await client.postThread(items);
            console.log('✓ Published thread:', res.map((t) => t.url));
          }
        } else if (choice === '6' || choice === 'delete') {
          const id = await ask(rl, 'Tweet ID to delete: ');
          if (id) {
            await client.deleteTweet(id);
            console.log('✓ Deleted:', id);
          }
        } else if (choice === '7' || choice === 'setup') {
          const cookiesPath = await ask(rl, 'Cookies JSON path (leave blank to skip): ');
          const proxyUrl = await ask(rl, 'Proxy URL e.g. socks5h://127.0.0.1:10808 (leave blank to skip): ');
          const updates = {};
          if (cookiesPath) updates.cookiesPath = path.resolve(cookiesPath);
          if (proxyUrl) updates.proxyUrl = proxyUrl;
          const savedTo = saveConfig(updates);
          console.log('✓ Saved configuration to', savedTo);
        } else {
          console.log('Unknown option.');
        }
      } catch (err) {
        console.error('✗ Error:', err.message);
      }
      console.log('');
    }
  } finally {
    rl.close();
  }
}

(async () => {
  const { command, args, flags } = parseArgs(process.argv.slice(2));

  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  if (!command) {
    if (process.stdin.isTTY && !flags.json) {
      await runInteractiveMenu(flags);
      process.exit(0);
    } else {
      printHelp();
      process.exit(0);
    }
  }

  if (command === 'setup' || command === 'auth') {
    const updates = {};
    if (flags.cookies && flags.encrypt) {
      const vaultPath = encryptCookiesVault(flags.cookies, process.env.X_USE_KEY);
      updates.vaultPath = vaultPath;
      updates.cookiesPath = null;
    } else if (flags.cookies) {
      updates.cookiesPath = path.resolve(flags.cookies);
      if (isInsecureFileMode(updates.cookiesPath) && !flags.json) {
        console.warn(`⚠ Warning: ${updates.cookiesPath} has group/world permissions. Run: chmod 600 "${updates.cookiesPath}"`);
      }
    }
    if (flags.proxy) updates.proxyUrl = flags.proxy;
    if (Object.keys(updates).length === 0) {
      console.log('Usage: xuse setup --cookies ./cookies.json [--proxy socks5h://127.0.0.1:10808]');
      process.exit(1);
    }
    const savedTo = saveConfig(updates);
    if (flags.json) {
      const safeUpdates = {
        ...updates,
        ...(updates.proxyUrl ? { proxyUrl: sanitizeProxyUrl(updates.proxyUrl) } : {})
      };
      console.log(JSON.stringify({ ok: true, data: { configPath: savedTo, ...safeUpdates } }, null, 2));
    } else {
      console.log('✓ Configuration saved to', savedTo);
    }
    process.exit(0);
  }

  const strictRateLimit = flags.strict || flags.json || !process.stdin.isTTY;

  try {
    if (command === 'breaker') {
      const result = new CircuitBreaker().getStatus();
      console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
      return;
    }
    if (command === 'reset-breaker') {
      // --yes is the agent path: it lifts the TTY/--json refusal, but only
      // when the user explicitly ordered or approved this reset. The agent
      // must never pass --yes on its own, and must record why (--reason).
      if ((!process.stdin.isTTY || flags.json) && !flags.yes) {
        throw new Error(
          'Refusing to reset circuit breaker in non-interactive or --json mode. A human must run "xuse reset-breaker" in a terminal, or an agent may run "xuse reset-breaker --yes --reason <why>" only with the user\'s explicit order/approval for that reset.'
        );
      }
      const result = new CircuitBreaker().reset({
        by: flags.yes ? 'agent --yes' : 'human',
        reason: flags.reason
      });
      console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
      return;
    }
    if (command === 'limits') {
      const result = new RateLimiter().getStatus();
      console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
      return;
    }
    if (command === 'reset-limits') {
      // --yes is the agent path: it lifts the TTY/--json refusal, but only
      // when the user explicitly ordered or approved this reset. The agent
      // must never pass --yes on its own, and must record why (--reason).
      if ((!process.stdin.isTTY || flags.json) && !flags.yes) {
        throw new Error(
          'Refusing to reset rate limits in non-interactive or --json mode. A human must run "xuse reset-limits" in a terminal, or an agent may run "xuse reset-limits --yes --reason <why>" only with the user\'s explicit order/approval for that reset.'
        );
      }
      const result = new RateLimiter().reset({
        by: flags.yes ? 'agent --yes' : 'human',
        reason: flags.reason
      });
      console.log(flags.json ? JSON.stringify({ ok: true, data: result }, null, 2) : result);
      return;
    }

    const client = new XUseClient({
      ...(flags.cookies ? { cookiesPath: flags.cookies } : {}),
      ...(flags.proxy ? { proxyUrl: flags.proxy } : {}),
      ...(strictRateLimit ? { strictRateLimit: true } : {})
    });

    let result;
    switch (command) {
      case 'check':
        await client.init();
        result = { ok: true, txReady: Boolean(client.transaction), proxy: sanitizeProxyUrl(client.proxyUrl) || 'direct' };
        break;
      case 'profile':
        if (!args[0]) throw new Error('Missing <username>');
        result = await client.getProfile(args[0]);
        delete result.raw;
        break;
      case 'update-profile': {
        // Only flags actually passed are sent; the 1.1 endpoint leaves the
        // rest unchanged. An explicitly empty --bio/--location/--url clears
        // that field. Validation happens before any network call.
        const fields = {};
        if (flags.name !== undefined) fields.name = flags.name;
        if (flags.bio !== undefined) fields.bio = flags.bio;
        if (flags.location !== undefined) fields.location = flags.location;
        if (flags.url !== undefined) fields.url = flags.url;
        if (Object.keys(fields).length === 0) {
          throw new Error('Nothing to update: pass at least one of --name, --bio, --location, --url.');
        }
        result = await client.updateProfile(fields);
        delete result.raw;
        break;
      }
      case 'avatar':
        if (!args[0]) throw new Error('Missing <image-file>');
        result = await client.updateProfileImage(args[0]);
        delete result.raw;
        break;
      case 'banner':
        if (!args[0]) throw new Error('Missing <image-file>');
        result = await client.updateProfileBanner(args[0]);
        delete result.raw;
        break;
      case 'tweet':
        if (!args[0]) throw new Error('Missing <text>');
        result = await client.createTweet(args.join(' '), mediaOptions(flags));
        delete result.raw;
        break;
      case 'reply':
        if (!args[0] || !args[1]) throw new Error('Usage: xuse reply <tweetId> <text>');
        result = await client.replyTweet(args[0], args.slice(1).join(' '), mediaOptions(flags));
        delete result.raw;
        break;
      case 'upload':
        if (!args[0]) throw new Error('Missing <file>');
        result = await client.uploadMedia(args[0]);
        break;
      case 'thread': {
        if (!args[0]) throw new Error('Missing <file.json>');
        const items = JSON.parse(fs.readFileSync(args[0], 'utf8'));
        const res = await client.postThread(items);
        result = res.map(({ raw, ...rest }) => rest);
        break;
      }
      case 'delete':
        if (!args[0]) throw new Error('Missing <tweetId>');
        result = await client.deleteTweet(args[0]);
        break;
      case 'like':
        if (!args[0]) throw new Error('Missing <tweetId>');
        result = await client.favoriteTweet(args[0]);
        break;
      case 'retweet':
        if (!args[0]) throw new Error('Missing <tweetId>');
        result = await client.retweet(args[0]);
        break;
      case 'tweets':
        if (!args[0]) throw new Error('Missing <username>');
        result = await client.getUserTweets(args[0], Number(args[1]) || 20);
        break;
      case 'reposts':
        if (!args[0]) throw new Error('Missing <username>');
        result = await client.getUserReposts(args[0], Number(args[1]) || 20);
        break;
      case 'search':
        if (!args[0]) throw new Error('Missing <query>');
        result = await client.searchTweets(args[0], Number(args[1]) || 20);
        break;
      case 'home':
        result = await client.getHomeTimeline(Number(args[0]) || 20);
        break;
      case 'explore':
        result = await client.getExplore(Number(args[0]) || 20);
        break;
      case 'read':
        if (!args[0]) throw new Error('Missing <tweetId>');
        result = await client.getTweet(args[0]);
        break;
      case 'conversation':
        if (!args[0]) throw new Error('Missing <tweetId>');
        result = await client.getConversation(args[0], Number(args[1]) || 100);
        break;
      case 'notifications':
        result = await client.getNotifications(Number(args[0]) || 40);
        break;
      case 'dms':
        result = await client.getDmInbox(Number(args[0]) || 20);
        break;
      case 'dm':
        if (!args[0] || !args[1]) throw new Error('Usage: xuse dm <username> <text>');
        result = await client.sendDm(args[0], args.slice(1).join(' '));
        delete result.raw;
        break;
      case 'badges':
        result = await client.getBadgeCounts();
        break;
      case 'suggest':
        if (!args[0]) throw new Error('Missing <query>');
        result = await client.searchTypeahead(args.join(' '));
        break;
      default:
        throw new Error(`Unknown command: ${command}`);
    }

    if (flags.json) {
      const out = {
        ok: true,
        ...(client.lastEvent ? { event: client.lastEvent } : {}),
        data: result
      };
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(result);
    }
  } catch (err) {
    if (flags.json) {
      const payload = {
        ok: false,
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.halt ? { halt: true, actionRequired: 'STOP_AND_NOTIFY_USER' } : {}),
        ...(err.code === 'CIRCUIT_BREAKER_TRIPPED' || err.circuitBreakerTripped
          ? { circuitBreakerTripped: true }
          : {}),
        ...(err.code === 'AMBIGUOUS_WRITE_RESULT' || err.ambiguousWrite
          ? { ambiguousWrite: true }
          : {}),
        ...(err.code === 'RATE_LIMIT_EXCEEDED'
          ? { rateLimitExceeded: true, retryAfterSeconds: err.retryAfterSeconds }
          : {}),
        ...(err.code === 'PACING_WAIT_REQUIRED'
          ? { halt: false, pacingWait: true, waitSeconds: err.waitSeconds }
          : {}),
        ...(Array.isArray(err.published)
          ? { published: err.published.map(({ raw, ...rest }) => rest) }
          : {})
      };
      console.error(JSON.stringify(payload, null, 2));
    } else {
      console.error('Error:', err.message);
    }
    const exitCode =
      err.code === 'PACING_WAIT_REQUIRED'
        ? 4
        : err.code === 'RATE_LIMIT_EXCEEDED'
          ? 2
          : err.code === 'CIRCUIT_BREAKER_TRIPPED'
            ? 3
            : 1;
    process.exit(exitCode);
  }
})();
