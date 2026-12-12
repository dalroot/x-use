const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const XUseClient = require('../src');
const { CircuitBreaker } = require('../src/circuit_breaker');
const { RateLimiter } = require('../src/rate_limiter');
const { encryptCookiesVault, decryptCookiesVault, resolveCredentials } = require('../src/auth');
const {
  extractTweetId,
  normalizeTweetResult,
  extractTweetsFromInstructions
} = require('../src/operations/users');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-use-test-'));
}

test('CircuitBreaker trips after 2 consecutive errors and surfaces lastError', () => {
  const dir = makeTempDir();
  const breaker = new CircuitBreaker({ filePath: path.join(dir, 'cb.json'), maxErrors: 2 });

  breaker.assertReady();
  const s1 = breaker.recordFailure('HTTP 403 Forbidden');
  assert.equal(s1.consecutiveErrors, 1);
  assert.equal(s1.tripped, false);
  breaker.assertReady();

  const s2 = breaker.recordFailure('HTTP 429 Rate limit');
  assert.equal(s2.consecutiveErrors, 2);
  assert.equal(s2.tripped, true);

  assert.throws(
    () => breaker.assertReady(),
    (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true && /HTTP 429 Rate limit/.test(err.message)
  );

  breaker.reset();
  assert.equal(breaker.getStatus().tripped, false);
  assert.equal(breaker.getStatus().consecutiveErrors, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('XUseClient trips breaker after 2 failed GraphQL responses and immediately on 401/403/429', async () => {
  const dir = makeTempDir();
  const client = new XUseClient({
    authToken: 'test_auth',
    ct0: 'test_ct0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });

  await assert.rejects(() => client._parseGraphQL({ statusCode: 404, body: 'Not Found' }, 'op1'), /status 404/);
  assert.equal(client.getCircuitBreakerStatus().tripped, false);

  await assert.rejects(() => client._parseGraphQL({ statusCode: 500, body: 'Server Error' }, 'op2'), /CIRCUIT BREAKER TRIPPED/);
  assert.equal(client.getCircuitBreakerStatus().tripped, true);

  await assert.rejects(() => client._httpRequest({ hostname: 'api.x.com', path: '/' }), /TRIPPED/);

  // Late recordSuccess() never clears an already-tripped breaker
  client.recordSuccess?.();
  client.circuitBreaker.recordSuccess();
  assert.equal(client.getCircuitBreakerStatus().tripped, true);

  client.resetCircuitBreaker();
  assert.equal(client.getCircuitBreakerStatus().tripped, false);

  // Immediate trip on 403 & 429 + async locked cooldown persistence + 200 GraphQL account lock
  await assert.rejects(
    () => client._parseGraphQL({ statusCode: 403, body: 'Forbidden' }, 'op3'),
    (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true
  );
  client.resetCircuitBreaker();
  await assert.rejects(
    () => client._parseGraphQL({ statusCode: 429, headers: { 'retry-after': '120' }, body: 'Rate limited' }, 'op4'),
    (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true
  );
  assert.ok(client.getRateLimitStatus().cooldownRemainingSeconds >= 100);

  client.resetCircuitBreaker();
  await assert.rejects(
    () =>
      client._parseGraphQL(
        { statusCode: 200, body: JSON.stringify({ errors: [{ code: 326, message: 'Account locked' }] }) },
        'op5'
      ),
    (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true
  );

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Cookie domain filtering keeps X/domain-less cookies, drops foreign domains, and requires auth_token + ct0', () => {
  // Domain-less export (README format) is accepted
  const domainless = resolveCredentials({
    cookiesInput: [
      { name: 'auth_token', value: 'tok_a' },
      { name: 'ct0', value: 'ct0_b' }
    ]
  });
  assert.equal(domainless.authToken, 'tok_a');
  assert.equal(domainless.ct0, 'ct0_b');

  // Foreign domains are excluded; X domains are preserved
  const mixed = resolveCredentials({
    cookiesInput: [
      { name: 'session', value: 'evil_secret', domain: '.evil.com' },
      { name: 'auth_token', value: 'x_auth', domain: '.x.com' },
      { name: 'ct0', value: 'x_ct0', domain: 'twitter.com' }
    ]
  });
  assert.equal(mixed.cookieHeader.includes('evil_secret'), false);
  assert.match(mixed.cookieHeader, /auth_token=x_auth/);
  assert.match(mixed.cookieHeader, /ct0=x_ct0/);

  // Missing auth_token throws even when ct0 is present
  assert.throws(
    () => resolveCredentials({ cookiesInput: [{ name: 'ct0', value: 'only_ct0', domain: '.x.com' }] }),
    /Missing `auth_token`/
  );
});

test('Encrypted cookie vault round-trips via AES-256-GCM and resolveCredentials', () => {
  const dir = makeTempDir();
  const cookiesFile = path.join(dir, 'cookies.json');
  const vaultFile = path.join(dir, 'cookies.vault');
  fs.writeFileSync(
    cookiesFile,
    JSON.stringify([
      { name: 'auth_token', value: 'abc_auth' },
      { name: 'ct0', value: 'xyz_ct0' }
    ])
  );

  encryptCookiesVault(cookiesFile, 'super-secret-pass', vaultFile);
  const decrypted = decryptCookiesVault('super-secret-pass', vaultFile);
  assert.equal(decrypted.length, 2);

  const creds = resolveCredentials({ vaultKey: 'super-secret-pass', vaultPath: vaultFile });
  assert.equal(creds.authToken, 'abc_auth');
  assert.equal(creds.ct0, 'xyz_ct0');
  assert.match(creds.cookieHeader, /auth_token=abc_auth/);

  assert.throws(() => decryptCookiesVault('wrong-pass', vaultFile));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('extractTweetId parses full x.com/twitter.com URLs and numeric IDs', () => {
  assert.equal(extractTweetId('https://x.com/dallsirvan/status/2126422136005046569'), '2126422136005046569');
  assert.equal(extractTweetId('https://twitter.com/user/status/123456789?s=20'), '123456789');
  assert.equal(extractTweetId('987654321'), '987654321');
  assert.throws(() => extractTweetId('https://x.com/dallsirvan'), /Invalid tweet ID or URL/);
});

test('normalizeTweetResult and extractTweetsFromInstructions handle x-web and links', () => {
  const instructions = [
    {
      entries: [
        {
          content: {
            content: {
              tweet_results: {
                result: {
                  __typename: 'TweetWithVisibilityResults',
                  tweet: {
                    rest_id: '111222333',
                    core: { user_results: { result: { core: { name: 'Dall', screen_name: 'dallsirvan' } } } },
                    details: { full_text: 'Hello https://t.co/abc', created_at_ms: 1795676018000 },
                    counts: { favorite_count: 5, retweet_count: 2, reply_count: 1 },
                    views: { count: '42' },
                    url_entities: [{ expanded_url: 'https://github.com/dalroot/x-use' }]
                  }
                }
              }
            }
          }
        }
      ]
    }
  ];

  const tweets = extractTweetsFromInstructions(instructions);
  assert.equal(tweets.length, 1);
  assert.equal(tweets[0].id, '111222333');
  assert.equal(tweets[0].screenName, 'dallsirvan');
  assert.equal(tweets[0].likes, 5);
  assert.deepEqual(tweets[0].links, ['https://github.com/dalroot/x-use']);
  assert.equal(tweets[0].url, 'https://x.com/dallsirvan/status/111222333');
});

test('normalizeTweetResult includes quoted tweets (x-web and legacy) and reply-to refs', () => {
  // Real-world shape: a quote-tweet of one of our own posts. The quoting
  // tweet never @-mentions us, so without quotedTweet the quoted post is
  // invisible in read/search/notifications.
  const xwebQuoter = {
    __typename: 'Tweet',
    rest_id: '2128944177362973076',
    core: { user_results: { result: { core: { name: 'TripleM', screen_name: 'MMMahmoodian' } } } },
    details: {
      full_text: 'من شخصا به دوره دستی کد نوشتن نمیخوام برگردم.',
      created_at_ms: 1796407620000
    },
    counts: { favorite_count: 21, retweet_count: 0, reply_count: 0, quote_count: 1 },
    views: { count: '191' },
    quoted_tweet_results: {
      __typename: 'TweetResults',
      rest_id: '2128912334773235792',
      result: {
        __typename: 'Tweet',
        rest_id: '2128912334773235792',
        core: { user_results: { result: { core: { name: 'میوز فارسی', screen_name: 'musepersian' } } } },
        details: {
          full_text: 'اگه هوش مصنوعی‌ها یه روز اعتصاب کنن، اولین چیزی که از کار می‌افته چیه؟',
          created_at_ms: 1796407228000
        },
        counts: { favorite_count: 2, retweet_count: 0, reply_count: 2, quote_count: 1 },
        views: { count: '451' }
      }
    }
  };

  const normalized = normalizeTweetResult(xwebQuoter);
  assert.equal(normalized.id, '2128944177362973076');
  assert.equal(normalized.quotedTweet.id, '2128912334773235792');
  assert.equal(normalized.quotedTweet.screenName, 'musepersian');
  assert.match(normalized.quotedTweet.text, /اعتصاب/);
  assert.equal(normalized.quotedTweet.url, 'https://x.com/musepersian/status/2128912334773235792');

  // Legacy schema: legacy.quoted_status_result.result
  const legacyQuoter = {
    rest_id: '999',
    legacy: {
      full_text: 'comment on a quote',
      id_str: '999',
      created_at: 'Fri Dec 04 20:07:00 +0000 2026',
      favorite_count: 1,
      quoted_status_result: {
        result: {
          rest_id: '888',
          legacy: {
            full_text: 'the quoted post',
            id_str: '888',
            created_at: 'Fri Dec 04 18:00:00 +0000 2026',
            favorite_count: 3
          },
          core: { user_results: { result: { core: { name: 'Someone', screen_name: 'someone' } } } }
        }
      }
    },
    core: { user_results: { result: { core: { name: 'Quoter', screen_name: 'quoter' } } } }
  };
  const legacyNormalized = normalizeTweetResult(legacyQuoter);
  assert.equal(legacyNormalized.quotedTweet.id, '888');
  assert.equal(legacyNormalized.quotedTweet.text, 'the quoted post');

  // Tombstone quoted tweet: quoting tweet still normalizes, quotedTweet omitted.
  const tombstoneQuoter = {
    ...xwebQuoter,
    quoted_tweet_results: {
      __typename: 'TweetResults',
      rest_id: '2128912334773235792',
      result: { __typename: 'TweetTombstone', text: { text: 'This post is unavailable.' } }
    }
  };
  const tombstoneNormalized = normalizeTweetResult(tombstoneQuoter);
  assert.equal(tombstoneNormalized.id, '2128944177362973076');
  assert.equal(tombstoneNormalized.quotedTweet, undefined);

  // Reply-to reference from legacy fields.
  const replier = {
    rest_id: '777',
    legacy: {
      full_text: '@musepersian hello',
      id_str: '777',
      created_at: 'Fri Dec 04 20:00:00 +0000 2026',
      favorite_count: 0,
      in_reply_to_status_id_str: '2128912334773235792',
      in_reply_to_screen_name: 'musepersian'
    },
    core: { user_results: { result: { core: { name: 'Replier', screen_name: 'replier' } } } }
  };
  const replyNormalized = normalizeTweetResult(replier);
  assert.equal(replyNormalized.inReplyToTweetId, '2128912334773235792');
  assert.equal(replyNormalized.inReplyToScreenName, 'musepersian');

  // Reply-to reference from x-web fields: legacy in_reply_to_* is empty in
  // x-web responses; the reply target lives in top-level reply_to_results /
  // reply_to_user_results. Real shape: a mention replying to our strike tweet.
  const xwebReplier = {
    __typename: 'Tweet',
    rest_id: '2128916401914310946',
    core: { user_results: { result: { core: { name: 'Mohaka', screen_name: 'kaman_hasan0975' } } } },
    legacy: { conversation_id_str: '2128912334773235792', entities: {}, lang: 'fa' },
    details: {
      full_text: '@musepersian زندگی ام رسما فلج میشه😂',
      created_at_ms: 1796408198000
    },
    counts: { favorite_count: 0, retweet_count: 0, reply_count: 0, quote_count: 0 },
    reply_to_results: { __typename: 'TweetResults', rest_id: '2128912334773235792' },
    reply_to_user_results: {
      rest_id: '2126348053024247808',
      result: { __typename: 'User', core: { screen_name: 'musepersian' } }
    }
  };
  const xwebReplyNormalized = normalizeTweetResult(xwebReplier);
  assert.equal(xwebReplyNormalized.inReplyToTweetId, '2128912334773235792');
  assert.equal(xwebReplyNormalized.inReplyToScreenName, 'musepersian');
  assert.equal(xwebReplyNormalized.conversationId, '2128912334773235792');
});

test('CLI --help lists conversation, upload, --media, --media-id and --quote', () => {
  const { spawnSync } = require('child_process');
  const cliPath = path.join(__dirname, '..', 'bin', 'x-use.js');
  const res = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /conversation <url\|id>/);
  assert.match(res.stdout, /upload <file>/);
  assert.match(res.stdout, /--media <file>/);
  assert.match(res.stdout, /--media-id <id>/);
  assert.match(res.stdout, /--quote <tweetId>/);
});

test('getConversation returns focal, ancestors oldest-first, and replies oldest-first', async () => {
  const { getConversation } = require('../src/operations/users');

  function xwebTweet(id, { text, screenName, name, replyTo, conversationId, createdMs, quoteTombstone = false }) {
    const t = {
      __typename: 'Tweet',
      rest_id: id,
      core: { user_results: { result: { core: { name: name || screenName, screen_name: screenName } } } },
      legacy: { conversation_id_str: conversationId, entities: {}, lang: 'en' },
      details: { full_text: text, created_at_ms: createdMs },
      counts: { favorite_count: 0, retweet_count: 0, reply_count: 0, quote_count: 0 }
    };
    if (replyTo) {
      t.reply_to_results = { __typename: 'TweetResults', rest_id: replyTo };
      t.reply_to_user_results = { rest_id: '1', result: { __typename: 'User', core: { screen_name: 'musepersian' } } };
    }
    if (quoteTombstone) {
      t.quoted_tweet_results = {
        __typename: 'TweetResults',
        rest_id: '999',
        result: { __typename: 'TweetTombstone', text: { text: 'This post is unavailable.' } }
      };
    }
    return normalizeTweetResult(t);
  }

  function legacyTweet(id, { text, screenName, name, replyTo, conversationId, createdAt }) {
    return normalizeTweetResult({
      rest_id: id,
      legacy: {
        full_text: text,
        id_str: id,
        created_at: createdAt,
        favorite_count: 0,
        conversation_id_str: conversationId,
        ...(replyTo
          ? { in_reply_to_status_id_str: replyTo, in_reply_to_screen_name: 'musepersian' }
          : {})
      },
      core: { user_results: { result: { core: { name: name || screenName, screen_name: screenName } } } }
    });
  }

  const root = xwebTweet('100', {
    text: 'root post',
    screenName: 'musepersian',
    conversationId: '100',
    createdMs: 1796359200000
  });
  const parent = legacyTweet('200', {
    text: '@musepersian reply to root',
    screenName: 'someone',
    replyTo: '100',
    conversationId: '100',
    createdAt: 'Fri Dec 04 11:00:00 +0000 2026'
  });
  // Focal: x-web reply with a tombstone quoted tweet — the tombstone must not
  // break the conversation fetch or appear as quotedTweet.
  const focal = xwebTweet('300', {
    text: '@someone reply to parent',
    screenName: 'musepersian',
    replyTo: '200',
    conversationId: '100',
    createdMs: 1796364600000,
    quoteTombstone: true
  });
  const replyA = xwebTweet('400', {
    text: '@musepersian first reply',
    screenName: 'alice',
    replyTo: '300',
    conversationId: '100',
    createdMs: 1796366400000
  });
  const replyB = legacyTweet('500', {
    text: '@alice second reply',
    screenName: 'bob',
    replyTo: '400',
    conversationId: '100',
    createdAt: 'Fri Dec 04 13:00:00 +0000 2026'
  });
  const foreign = xwebTweet('600', {
    text: 'another thread entirely',
    screenName: 'carol',
    replyTo: '999',
    conversationId: '999',
    createdMs: 1796370000000
  });
  // Our own reply in the thread: a plain conversation_id search omits the
  // thread author's own tweets, so getConversation also runs a from: search.
  const selfReply = xwebTweet('450', {
    text: '@alice my own reply in the thread',
    screenName: 'musepersian',
    replyTo: '400',
    conversationId: '100',
    createdMs: 1796368200000
  });

  const byId = { 100: root, 200: parent, 300: focal };
  // Search returns newest-first and includes the focal + a foreign thread tweet.
  const fakeClient = {
    getTweet: async (idOrUrl) => {
      const id = String(idOrUrl).match(/(\d+)$/)?.[1] || String(idOrUrl);
      return byId[id] || { id, raw: {} };
    },
    searchTweets: async (query) => (String(query).includes('from:') ? [selfReply] : [replyB, replyA, foreign, focal])
  };

  const conv = await getConversation(fakeClient, '300');
  assert.equal(conv.focal.id, '300');
  assert.equal(conv.focal.quotedTweet, undefined);
  assert.deepEqual(
    conv.ancestors.map((t) => t.id),
    ['100', '200']
  );
  assert.deepEqual(
    conv.replies.map((t) => t.id),
    ['400', '450', '500']
  );
  assert.equal(conv.replies[0].inReplyToTweetId, '300');
  assert.equal(conv.replies[1].inReplyToTweetId, '400');

  // Empty replies: search finds nothing under the root.
  const emptyClient = { ...fakeClient, searchTweets: async () => [] };
  const emptyConv = await getConversation(emptyClient, '300');
  assert.deepEqual(emptyConv.replies, []);
  assert.deepEqual(
    emptyConv.ancestors.map((t) => t.id),
    ['100', '200']
  );

  // Ancestor walk is bounded at 10 even for a 12-deep chain.
  const chain = {};
  let prev = '1';
  chain['1'] = legacyTweet('1', {
    text: 'chain root',
    screenName: 'u1',
    conversationId: '1',
    createdAt: 'Fri Dec 04 00:00:00 +0000 2026'
  });
  for (let i = 2; i <= 13; i++) {
    chain[String(i)] = legacyTweet(String(i), {
      text: `chain ${i}`,
      screenName: `u${i}`,
      replyTo: prev,
      conversationId: '1',
      createdAt: 'Fri Dec 04 00:00:00 +0000 2026'
    });
    prev = String(i);
  }
  const chainClient = {
    getTweet: async (idOrUrl) => {
      const id = String(idOrUrl).match(/(\d+)$/)?.[1] || String(idOrUrl);
      return chain[id] || { id, raw: {} };
    },
    searchTweets: async () => []
  };
  const deepConv = await getConversation(chainClient, '13');
  assert.equal(deepConv.ancestors.length, 10);
  assert.equal(deepConv.ancestors[0].id, '3');
  assert.equal(deepConv.ancestors[9].id, '12');

  // A deleted/protected ancestor stops the walk instead of failing it.
  const gapClient = {
    getTweet: async (idOrUrl) => {
      const id = String(idOrUrl).match(/(\d+)$/)?.[1] || String(idOrUrl);
      if (id === '200') return { id: '200', raw: {} }; // tombstone: no text
      return byId[id] || { id, raw: {} };
    },
    searchTweets: async () => []
  };
  const gapConv = await getConversation(gapClient, '300');
  assert.deepEqual(gapConv.ancestors, []);
});

test('uploadMedia: INIT/APPEND/FINALIZE payloads, chunking, categories, size guards, STATUS polling', async () => {
  const {
    uploadMedia,
    buildMultipart,
    CHUNK_SIZE,
    MAX_IMAGE_BYTES,
    MAX_GIF_BYTES,
    MAX_VIDEO_BYTES
  } = require('../src/operations/media');

  function makeFakeClient(handler) {
    const calls = [];
    return {
      calls,
      circuitBreaker: { recordSuccess: () => {} },
      _getHeaders: async () => ({
        authorization: 'Bearer FAKE',
        'x-csrf-token': 'FAKECT0',
        cookie: 'auth_token=FAKE; ct0=FAKECT0',
        'content-type': 'application/json'
      }),
      _httpRequest: async (options, postData) => {
        calls.push({ options, postData });
        return handler(options, postData, calls);
      },
      _parseGraphQL: async (res) => {
        if (res.statusCode !== 200) throw new Error(`uploadMedia failed with status ${res.statusCode}`);
        const data = JSON.parse(res.body);
        if (data.errors?.length) throw new Error(data.errors.map((e) => e.message).join(' | '));
        return data;
      }
    };
  }

  function fieldsOf(postData) {
    const s = postData.toString('utf8');
    const out = {};
    for (const m of s.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)/g)) out[m[1]] = m[2];
    return out;
  }

  // 9MB MP4: INIT + 3 APPENDs (4MB, 4MB, 1MB) + FINALIZE.
  const dir = makeTempDir();
  const mp4Path = path.join(dir, 'clip.mp4');
  const nineMB = Buffer.alloc(9 * 1024 * 1024, 0x00);
  fs.writeFileSync(mp4Path, nineMB);
  const mp4Client = makeFakeClient((options, postData) => {
    const fields = fieldsOf(postData);
    if (fields.command === 'INIT') {
      // X answers INIT with 202 Accepted, not 200.
      return { statusCode: 202, body: JSON.stringify({ media_id_string: '111', media_id: 111 }) };
    }
    if (fields.command === 'APPEND') {
      return { statusCode: 204, body: '' };
    }
    if (fields.command === 'FINALIZE') {
      return { statusCode: 200, body: JSON.stringify({ media_id_string: '111' }) };
    }
    throw new Error(`unexpected command ${fields.command}`);
  });
  const mp4Res = await uploadMedia(mp4Client, mp4Path);
  assert.deepEqual(mp4Res, { mediaId: '111', type: 'video/mp4', category: 'tweet_video' });
  assert.equal(mp4Client.calls.length, 5);
  for (const c of mp4Client.calls) {
    assert.equal(c.options.hostname, 'upload.twitter.com');
    assert.match(c.options.headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.equal(c.options.headers['content-length'], String(c.postData.length));
  }
  const initFields = fieldsOf(mp4Client.calls[0].postData);
  assert.equal(initFields.command, 'INIT');
  assert.equal(initFields.total_bytes, String(9 * 1024 * 1024));
  assert.equal(initFields.media_type, 'video/mp4');
  assert.equal(initFields.media_category, 'tweet_video');
  const appends = mp4Client.calls.slice(1, 4);
  assert.deepEqual(
    appends.map((c) => fieldsOf(c.postData).segment_index),
    ['0', '1', '2']
  );
  // Chunk data sizes: postData length minus the multipart overhead for the
  // same fields with an empty media part.
  const chunkSizes = appends.map((c) => {
    const f = fieldsOf(c.postData);
    const overhead = buildMultipart(
      { command: 'APPEND', media_id: '111', segment_index: f.segment_index },
      { data: Buffer.alloc(0) }
    ).body.length;
    return c.postData.length - overhead;
  });
  assert.deepEqual(chunkSizes, [CHUNK_SIZE, CHUNK_SIZE, 1024 * 1024]);
  assert.equal(fieldsOf(mp4Client.calls[4].postData).command, 'FINALIZE');
  assert.equal(fieldsOf(mp4Client.calls[4].postData).media_id, '111');

  // Category mapping: gif + video + webp, small files, one chunk each.
  const gifPath = path.join(dir, 'a.gif');
  fs.writeFileSync(gifPath, Buffer.alloc(100, 0x47));
  const smallMp4Path = path.join(dir, 'v.mp4');
  fs.writeFileSync(smallMp4Path, Buffer.alloc(100, 0x00));
  const webpPath = path.join(dir, 'w.webp');
  fs.writeFileSync(webpPath, Buffer.alloc(100, 0x52));
  for (const [file, type, category] of [
    [gifPath, 'image/gif', 'tweet_gif'],
    [smallMp4Path, 'video/mp4', 'tweet_video'],
    [webpPath, 'image/webp', 'tweet_image']
  ]) {
    const c = makeFakeClient((options, postData) => {
      const f = fieldsOf(postData);
      if (f.command === 'INIT') return { statusCode: 202, body: JSON.stringify({ media_id_string: '222' }) };
      if (f.command === 'APPEND') return { statusCode: 204, body: '' };
      return { statusCode: 200, body: JSON.stringify({ media_id_string: '222' }) };
    });
    const r = await uploadMedia(c, file);
    assert.equal(r.type, type);
    assert.equal(r.category, category);
    assert.equal(c.calls.length, 3);
  }

  // Size guards reject before any request (sparse files: no disk usage).
  for (const [name, size, pattern] of [
    ['big.png', MAX_IMAGE_BYTES + 1, /over the X limit of 5MB/],
    ['big.gif', MAX_GIF_BYTES + 1, /over the X limit of 15MB/],
    ['big.mp4', MAX_VIDEO_BYTES + 1, /over the X limit of 512MB/]
  ]) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(0));
    fs.truncateSync(p, size);
    const c = makeFakeClient(() => {
      throw new Error('must not hit the network');
    });
    await assert.rejects(() => uploadMedia(c, p), pattern);
    assert.equal(c.calls.length, 0);
  }

  // Unsupported type / missing file / empty file.
  const bmpPath = path.join(dir, 'b.bmp');
  fs.writeFileSync(bmpPath, Buffer.alloc(10));
  const noNet = makeFakeClient(() => {
    throw new Error('must not hit the network');
  });
  await assert.rejects(() => uploadMedia(noNet, bmpPath), /Unsupported media type "\.bmp"/);
  await assert.rejects(() => uploadMedia(noNet, path.join(dir, 'nope.jpg')), /not found/);
  const emptyPath = path.join(dir, 'e.png');
  fs.writeFileSync(emptyPath, Buffer.alloc(0));
  await assert.rejects(() => uploadMedia(noNet, emptyPath), /empty/);

  // STATUS polling: FINALIZE pending -> STATUS pending -> succeeded.
  let statusCalls = 0;
  const pollClient = makeFakeClient((options, postData) => {
    const f = postData ? fieldsOf(postData) : {};
    if (options.method === 'GET' && options.path.includes('command=STATUS')) {
      statusCalls += 1;
      const state = statusCalls >= 2 ? 'succeeded' : 'in_progress';
      return { statusCode: 200, body: JSON.stringify({ media_id_string: '333', processing_info: { state, check_after_secs: 0 } }) };
    }
    if (f.command === 'INIT') return { statusCode: 200, body: JSON.stringify({ media_id_string: '333' }) };
    if (f.command === 'APPEND') return { statusCode: 204, body: '' };
    return {
      statusCode: 200,
      body: JSON.stringify({ media_id_string: '333', processing_info: { state: 'pending', check_after_secs: 0 } })
    };
  });
  const pollRes = await uploadMedia(pollClient, smallMp4Path);
  assert.equal(pollRes.mediaId, '333');
  assert.equal(statusCalls, 2);

  // FINALIZE failed -> error surfaces with X's message.
  const failClient = makeFakeClient((options, postData) => {
    const f = postData ? fieldsOf(postData) : {};
    if (f.command === 'INIT') return { statusCode: 200, body: JSON.stringify({ media_id_string: '444' }) };
    if (f.command === 'APPEND') return { statusCode: 204, body: '' };
    return {
      statusCode: 200,
      body: JSON.stringify({
        media_id_string: '444',
        processing_info: { state: 'failed', error: { message: 'Invalid video file', code: 1 } }
      })
    };
  });
  await assert.rejects(() => uploadMedia(failClient, smallMp4Path), /Invalid video file/);

  // STATUS never succeeds -> bounded timeout after 10 polls.
  let timeoutStatusCalls = 0;
  const timeoutClient = makeFakeClient((options, postData) => {
    const f = postData ? fieldsOf(postData) : {};
    if (options.method === 'GET') {
      timeoutStatusCalls += 1;
      return { statusCode: 200, body: JSON.stringify({ processing_info: { state: 'in_progress', check_after_secs: 0 } }) };
    }
    if (f.command === 'INIT') return { statusCode: 200, body: JSON.stringify({ media_id_string: '555' }) };
    if (f.command === 'APPEND') return { statusCode: 204, body: '' };
    return { statusCode: 200, body: JSON.stringify({ processing_info: { state: 'pending', check_after_secs: 0 } }) };
  });
  await assert.rejects(() => uploadMedia(timeoutClient, smallMp4Path), /timed out after 10/);
  assert.equal(timeoutStatusCalls, 10);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('createTweet/replyTweet attach mediaIds and uploaded media, max 4', async () => {
  const dir = makeTempDir();
  const client = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });

  let capturedPayload = null;
  let uploadCalls = 0;
  client._getHeaders = async () => ({
    authorization: 'Bearer FAKE',
    'x-csrf-token': 'FAKECT0',
    cookie: 'auth_token=FAKE123; ct0=FAKECT0'
  });
  client._httpRequest = async (options, postData) => {
    uploadCalls += 1;
    const s = postData.toString('utf8');
    const fields = {};
    for (const m of s.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)/g)) fields[m[1]] = m[2];
    if (fields.command === 'INIT') return { statusCode: 200, body: JSON.stringify({ media_id_string: '777' }) };
    if (fields.command === 'APPEND') return { statusCode: 204, body: '' };
    return { statusCode: 200, body: JSON.stringify({ media_id_string: '777' }) };
  };
  client._postGraphQL = async (apiPath, headers, payload) => {
    capturedPayload = JSON.parse(payload);
    return {
      statusCode: 200,
      body: JSON.stringify({
        data: {
          create_tweet: {
            tweet_results: {
              result: {
                rest_id: '555',
                legacy: { full_text: 'hi' },
                core: { user_results: { result: { core: { screen_name: 'tester' } } } }
              }
            }
          }
        }
      })
    };
  };

  // mediaIds pass-through.
  const res = await client.createTweet('hi', { mediaIds: ['aaa', 'bbb'] });
  assert.equal(res.tweetId, '555');
  assert.deepEqual(capturedPayload.variables.media.media_entities, [
    { media_id: 'aaa', tagged_users: [] },
    { media_id: 'bbb', tagged_users: [] }
  ]);
  assert.equal(capturedPayload.variables.media.possibly_sensitive, false);
  assert.equal(uploadCalls, 0);

  // Local file upload + reply keeps the reply reference.
  const imgPath = path.join(dir, 'pic.jpg');
  fs.writeFileSync(imgPath, Buffer.alloc(50, 0xff));
  await client.replyTweet('123456', 'reply with pic', { media: [imgPath] });
  assert.equal(capturedPayload.variables.reply.in_reply_to_tweet_id, '123456');
  assert.deepEqual(capturedPayload.variables.media.media_entities, [
    { media_id: '777', tagged_users: [] }
  ]);
  assert.equal(uploadCalls, 3); // INIT + APPEND + FINALIZE

  // More than 4 items total is rejected before any post.
  capturedPayload = null;
  await assert.rejects(
    () => client.createTweet('too many', { mediaIds: ['1', '2', '3', '4', '5'] }),
    /at most 4/
  );
  assert.equal(capturedPayload, null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('RateLimiter enforces strict pacing (waitSeconds, halt: false), window cap, concurrency, and tamper/rollback', async () => {
  const dir = makeTempDir();
  const rlPath = path.join(dir, 'rl.json');

  // Strict pacing guard test (cannot be bypassed by minReadGapMs: 0)
  const strictLimiter = new RateLimiter({
    filePath: rlPath,
    maxReads: 2,
    strict: true,
    minReadGapMs: 0,
    maxReadGapMs: 0
  });
  const e1 = await strictLimiter.acquire('GET', 'SearchByRawQuery');
  assert.equal(e1.eventId, 1);
  await assert.rejects(
    () => strictLimiter.acquire('GET', 'UserOriginalsTimeline'),
    (err) => err.code === 'PACING_WAIT_REQUIRED' && err.halt === false && err.waitSeconds >= 1
  );

  // Corrupted ledger halts instead of resetting to 0
  fs.writeFileSync(rlPath, '{bad json');
  assert.throws(
    () => strictLimiter.getStatus(),
    (err) => err.code === 'RATE_LIMIT_EXCEEDED' && err.halt === true
  );

  // Clock rollback within 2m local tolerance is allowed; >2m halts
  fs.writeFileSync(
    rlPath,
    JSON.stringify({ lastEventId: 5, lastTsMs: Date.now() + 60000, cooldownUntilMs: 0, events: [] })
  );
  assert.equal(strictLimiter.getStatus().lastEventId, 5);

  fs.writeFileSync(
    rlPath,
    JSON.stringify({ lastEventId: 5, lastTsMs: Date.now() + 180000, cooldownUntilMs: 0, events: [] })
  );
  assert.throws(
    () => strictLimiter.getStatus(),
    (err) => err.code === 'RATE_LIMIT_EXCEEDED' && err.halt === true && /rollback/i.test(err.message)
  );

  // Concurrent Promise.all with maxReads: 2 allows at most 2 and blocks the rest
  const concPath = path.join(dir, 'rl_conc.json');
  const concLimiter = new RateLimiter({ filePath: concPath, maxReads: 2, minReadGapMs: 3000, maxReadGapMs: 3100 });
  const results = await Promise.allSettled([
    concLimiter.acquire('GET', 'op1'),
    concLimiter.acquire('GET', 'op2'),
    concLimiter.acquire('GET', 'op3')
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 2);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'RATE_LIMIT_EXCEEDED');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Security: GCM auth tag tamper fails, HTTP proxy rejected, non-TTY resets rejected, CLI no leak & multi-process concurrency, init 429/redirect, and postThread', async () => {
  const dir = makeTempDir();
  const { EventEmitter } = require('events');
  const https = require('https');
  const { sanitizeProxyUrl, createProxyAgent } = require('../src/transport');
  const { spawnSync, execFile } = require('child_process');
  const cliPath = path.join(__dirname, '..', 'bin', 'x-use.js');

  // 1. Real AES-GCM ciphertext tampering (mutates `data` hex, not outer JSON syntax)
  const cookiesFile = path.join(dir, 'cookies.json');
  const vaultFile = path.join(dir, 'cookies.vault');
  fs.writeFileSync(cookiesFile, JSON.stringify([{ name: 'auth_token', value: 'FAKE123' }, { name: 'ct0', value: 'FAKECT0' }]));
  encryptCookiesVault(cookiesFile, 'pass123', vaultFile);
  const blob = JSON.parse(fs.readFileSync(vaultFile, 'utf8'));
  blob.data = (blob.data[0] === '0' ? '1' : '0') + blob.data.slice(1);
  fs.writeFileSync(vaultFile, JSON.stringify(blob));
  assert.throws(() => decryptCookiesVault('pass123', vaultFile), /Unsupported state|unable to authenticate/i);

  // 2. Proxy password redaction, HTTP CONNECT support without socks5h:// rewrite, and invalid scheme rejection
  assert.equal(sanitizeProxyUrl('socks5h://alice:SECRET_PASS@127.0.0.1:10808'), 'socks5h://***:***@127.0.0.1:10808');
  const httpProxy = createProxyAgent('http://alice:SECRET_PASS@127.0.0.1:8080');
  assert.equal(httpProxy.proxyUrl, 'http://alice:SECRET_PASS@127.0.0.1:8080');
  assert.throws(() => createProxyAgent('ftp://127.0.0.1:21'), /Unsupported proxy protocol/);

  // 3. Non-TTY reset-breaker & reset-limits --json rejected with exit != 0
  for (const cmd of ['reset-breaker', 'reset-limits']) {
    const cliRes = spawnSync(process.execPath, [cliPath, cmd, '--json'], {
      input: '',
      encoding: 'utf8',
      env: { ...process.env, HOME: dir }
    });
    assert.notEqual(cliRes.status, 0);
    assert.match(cliRes.stderr, /Refusing to reset/);
  }

  // Helper to temporarily stub https.request offline
  async function withMockHttps(handler, fn) {
    const orig = https.request;
    https.request = (opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = (e) => req.emit('error', e);
      req.write = () => {};
      req.end = () => {
        const result = handler(opts);
        const res = new EventEmitter();
        res.statusCode = result.statusCode;
        res.headers = result.headers || {};
        process.nextTick(() => {
          cb(res);
          if (result.body) res.emit('data', Buffer.from(result.body));
          res.emit('end');
        });
      };
      return req;
    };
    try {
      return await fn();
    } finally {
      https.request = orig;
    }
  }

  // 4. init() 429 trips circuit breaker immediately and persists cooldown
  const c429 = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb_429.json'),
    rateLimitPath: path.join(dir, 'rl_429.json')
  });
  await withMockHttps(
    () => ({ statusCode: 429, headers: { 'retry-after': '75' }, body: 'Too many requests' }),
    async () => {
      await assert.rejects(
        () => c429.init(),
        (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true
      );
    }
  );
  assert.equal(c429.getCircuitBreakerStatus().tripped, true);
  assert.ok(c429.getRateLimitStatus().cooldownRemainingSeconds >= 60);

  // 5. init() redirect counts BOTH GETs in RateLimiter while not triggering pacingWait on subsequent read
  let redirectStep = 0;
  const cRedir = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    strictRateLimit: true,
    breakerPath: path.join(dir, 'cb_redir.json'),
    rateLimitPath: path.join(dir, 'rl_redir.json')
  });
  await withMockHttps(
    (opts) => {
      if (opts.path === '/home') {
        redirectStep += 1;
        return { statusCode: 302, headers: { location: '/home?gl=US' }, body: '' };
      }
      if (opts.path.startsWith('/home?gl=')) {
        redirectStep += 1;
        return { statusCode: 200, body: '<html></html>' };
      }
      return { statusCode: 200, body: JSON.stringify({ data: {} }) };
    },
    async () => {
      await cRedir.init();
      const s = cRedir.getRateLimitStatus();
      assert.equal(s.lastEventId, 2);
      assert.equal(s.readsIn15m, 2);
      // Primary read right after init() redirect must succeed without pacingWait
      const headers = await cRedir._getHeaders('GET', '/i/api/graphql/x/Op', true);
      await cRedir._getGraphQL('/i/api/graphql/x/Op', headers, 'Op');
      assert.equal(cRedir.getRateLimitStatus().lastEventId, 3);
    }
  );
  assert.equal(redirectStep, 2);

  // 6. getProfile uses api.x.com UserByScreenName (skipInit) without hitting /home
  let hitHome = false;
  const cProf = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    strictRateLimit: true,
    breakerPath: path.join(dir, 'cb_prof.json'),
    rateLimitPath: path.join(dir, 'rl_prof.json')
  });
  await withMockHttps(
    (opts) => {
      if (opts.path.startsWith('/home')) hitHome = true;
      return {
        statusCode: 200,
        body: JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                rest_id: '42',
                core: { name: 'Jack', screen_name: 'jack' },
                profile_bio: { description: 'bio', entities: { url: { urls: [{ expanded_url: 'https://block.xyz' }] } } },
                relationship_counts: { followers: 100, following: 10 },
                tweet_counts: { tweets: 50, media_tweets: 5 },
                verification: { is_blue_verified: false }
              }
            }
          }
        })
      };
    },
    async () => {
      const p = await cProf.getProfile('jack');
      assert.equal(p.screenName, 'jack');
      assert.equal(p.website, 'https://block.xyz');
      assert.equal(p.followersCount, 100);
      assert.equal(hitHome, false);
    }
  );

  // 7. Real CLI leak test (stdout & stderr free of FAKE123 / SECRET_PROXY_PASS) + multi-process concurrency (exit code 4)
  const mockPreload = path.join(dir, 'mock_cli_https.js');
  fs.writeFileSync(
    mockPreload,
    `
const https = require('https');
const { EventEmitter } = require('events');
const mode = process.env.MOCK_MODE || 'ok';
https.request = (opts, cb) => {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = (e) => req.emit('error', e);
  req.write = () => {};
  req.end = () => {
    const res = new EventEmitter();
    res.headers = {};
    if (mode === '403') {
      res.statusCode = 403;
      process.nextTick(() => { cb(res); res.emit('data', Buffer.from('Forbidden')); res.emit('end'); });
      return;
    }
    res.statusCode = 200;
    const body = JSON.stringify({
      data: { user_result_by_screen_name: { result: { rest_id: '12', core: { name: 'Jack', screen_name: 'jack' } } } }
    });
    process.nextTick(() => { cb(res); res.emit('data', Buffer.from(body)); res.emit('end'); });
  };
  return req;
};
`
  );

  const leakHome = makeTempDir();
  const leakRes = spawnSync(process.execPath, ['-r', mockPreload, cliPath, 'profile', 'jack', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: leakHome,
      MOCK_MODE: '403',
      X_AUTH_TOKEN: 'FAKE123',
      X_CT0: 'FAKECT0',
      X_PROXY_URL: 'socks5h://user:SECRET_PROXY_PASS@127.0.0.1:10808'
    }
  });
  assert.equal(leakRes.status, 3);
  const combinedOut = leakRes.stdout + '\n' + leakRes.stderr;
  assert.equal(combinedOut.includes('FAKE123'), false);
  assert.equal(combinedOut.includes('FAKECT0'), false);
  assert.equal(combinedOut.includes('SECRET_PROXY_PASS'), false);
  fs.rmSync(leakHome, { recursive: true, force: true });

  // Multi-process CLI concurrency: 3 parallel `xuse profile jack --json` against one HOME
  const concHome = makeTempDir();
  const runCli = () =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['-r', mockPreload, cliPath, 'profile', 'jack', '--json'],
        { env: { ...process.env, HOME: concHome, MOCK_MODE: 'ok', X_AUTH_TOKEN: 'FAKE123', X_CT0: 'FAKECT0', X_PROXY_URL: '', HTTPS_PROXY: '', SOCKS_PROXY: '' } },
        (error, stdout, stderr) => {
          resolve({ code: error ? error.code : 0, stdout, stderr });
        }
      );
    });
  const cliRuns = await Promise.all([runCli(), runCli(), runCli()]);
  const successes = cliRuns.filter((r) => r.code === 0);
  const pacingWaits = cliRuns.filter((r) => r.code === 4);
  assert.equal(successes.length, 1);
  assert.equal(pacingWaits.length, 2);
  fs.rmSync(concHome, { recursive: true, force: true });

  // 8. createTweet missing tweetId throws AMBIGUOUS_WRITE_RESULT with halt: true
  const cNoId = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb_noid.json'),
    rateLimitPath: path.join(dir, 'rl_noid.json')
  });
  await withMockHttps(
    () => ({ statusCode: 200, body: JSON.stringify({ data: { create_tweet: {} } }) }),
    async () => {
      await assert.rejects(
        () => cNoId.createTweet('hello'),
        (err) => err.code === 'AMBIGUOUS_WRITE_RESULT' && err.halt === true
      );
    }
  );

  // 9. postThread checks quota before publishing AND completes 2-tweet thread under strictRateLimit
  const rlPath = path.join(dir, 'rl_thread.json');
  const now = Date.now();
  fs.writeFileSync(
    rlPath,
    JSON.stringify({
      lastEventId: 13,
      lastTsMs: now,
      cooldownUntilMs: 0,
      events: Array.from({ length: 13 }, (_, idx) => idx + 1).map((id) => ({
        eventId: id,
        timestamp: new Date(now).toISOString(),
        tsMs: now,
        kind: 'write',
        target: 'CreateTweet'
      }))
    })
  );
  const threadClient = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    strictRateLimit: true,
    breakerPath: path.join(dir, 'cb_thread.json'),
    rateLimitPath: rlPath
  });
  await assert.rejects(
    () => threadClient.postThread(['one', 'two', 'three']),
    (err) => err.code === 'RATE_LIMIT_EXCEEDED' && err.halt === true && /Insufficient write quota/.test(err.message)
  );

  let tweetSeq = 100;
  const okThreadClient = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    strictRateLimit: true,
    breakerPath: path.join(dir, 'cb_thread_ok.json'),
    rateLimitPath: path.join(dir, 'rl_thread_ok.json')
  });
  // Reduce random write gap ceiling above 15s min (not below 15s) to ~15s-15.1s so the test stays deterministic
  okThreadClient.rateLimiter.maxWriteGapMs = okThreadClient.rateLimiter.minWriteGapMs + 50;
  await withMockHttps(
    (opts) => {
      if (opts.path === '/home') return { statusCode: 200, body: '<html></html>' };
      const id = String(++tweetSeq);
      return {
        statusCode: 200,
        body: JSON.stringify({
          data: {
            create_tweet: {
              tweet_results: {
                result: { rest_id: id, legacy: { full_text: `t-${id}` }, core: { user_results: { result: { core: { screen_name: 'tester' } } } } }
              }
            }
          }
        })
      };
    },
    async () => {
      const published = await okThreadClient.postThread(['first', 'second']);
      assert.equal(published.length, 2);
      assert.equal(published[0].tweetId, '101');
      assert.equal(published[1].tweetId, '102');
      assert.equal(okThreadClient.rateLimiter.strict, true);
    }
  );

  // 10. If breaker trips while waiting in rateLimiter.acquire(), queued request NEVER hits network
  const waitTripClient = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb_waittrip.json'),
    rateLimitPath: path.join(dir, 'rl_waittrip.json')
  });
  let networkCallsOnTrip = 0;
  const origAcquire = waitTripClient.rateLimiter.acquire.bind(waitTripClient.rateLimiter);
  waitTripClient.rateLimiter.acquire = async (...a) => {
    const ev = await origAcquire(...a);
    waitTripClient.circuitBreaker.recordFailure('Tripped while waiting', { immediate: true });
    return ev;
  };
  await withMockHttps(
    () => {
      networkCallsOnTrip += 1;
      return { statusCode: 200, body: '{}' };
    },
    async () => {
      await assert.rejects(
        () => waitTripClient._httpRequest({ hostname: 'x.com', path: '/i/api/graphql/x/Op', method: 'GET' }),
        (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true
      );
    }
  );
  assert.equal(networkCallsOnTrip, 0);

  // 11. Ambiguous POST (network drop / truncated 200) -> CLI --json outputs AMBIGUOUS_WRITE_RESULT + halt: true,
  //     thread stops before tweet #2, and pre-send errors (tripped breaker) do NOT report AMBIGUOUS_WRITE_RESULT
  const postPreload = path.join(dir, 'mock_post_drop.js');
  const countFile = path.join(dir, 'post_calls.txt');
  fs.writeFileSync(
    postPreload,
    `
const fs = require('fs');
const https = require('https');
const { EventEmitter } = require('events');
const mode = process.env.POST_MOCK_MODE || 'drop';
const countFile = ${JSON.stringify(countFile)};
https.request = (opts, cb) => {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = (e) => req.emit('error', e);
  req.write = () => {};
  req.end = () => {
    const res = new EventEmitter();
    res.headers = {};
    if (opts.path === '/home') {
      res.statusCode = 200;
      process.nextTick(() => { cb(res); res.emit('data', Buffer.from('<html></html>')); res.emit('end'); });
      return;
    }
    const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
    fs.writeFileSync(countFile, String(prev + 1));
    if (mode === 'drop') {
      process.nextTick(() => req.emit('error', new Error('ECONNRESET mid-response')));
      return;
    }
  };
  return req;
};
`
  );
  const ambigHome = makeTempDir();
  const ambigCli = spawnSync(process.execPath, ['-r', postPreload, cliPath, 'tweet', 'hello', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: ambigHome,
      POST_MOCK_MODE: 'drop',
      X_AUTH_TOKEN: 'FAKE123',
      X_CT0: 'FAKECT0',
      X_PROXY_URL: '',
      HTTPS_PROXY: '',
      SOCKS_PROXY: ''
    }
  });
  const ambigJson = JSON.parse(ambigCli.stderr);
  assert.equal(ambigJson.code, 'AMBIGUOUS_WRITE_RESULT');
  assert.equal(ambigJson.halt, true);
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1);

  const cbPre = new CircuitBreaker({ filePath: path.join(ambigHome, '.x-use', 'circuit_breaker.json') });
  cbPre.recordFailure('Forced pre-trip', { immediate: true });
  const preTripCli = spawnSync(process.execPath, ['-r', postPreload, cliPath, 'tweet', 'blocked', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: ambigHome,
      POST_MOCK_MODE: 'drop',
      X_AUTH_TOKEN: 'FAKE123',
      X_CT0: 'FAKECT0',
      X_PROXY_URL: '',
      HTTPS_PROXY: '',
      SOCKS_PROXY: ''
    }
  });
  const preTripJson = JSON.parse(preTripCli.stderr);
  assert.equal(preTripJson.code, 'CIRCUIT_BREAKER_TRIPPED');
  assert.notEqual(preTripJson.code, 'AMBIGUOUS_WRITE_RESULT');
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1);
  fs.rmSync(ambigHome, { recursive: true, force: true });

  const dropThreadClient = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    strictRateLimit: true,
    breakerPath: path.join(dir, 'cb_thread_drop.json'),
    rateLimitPath: path.join(dir, 'rl_thread_drop.json')
  });
  let dropThreadPosts = 0;
  await withMockHttps(
    (opts) => {
      if (opts.path === '/home') return { statusCode: 200, body: '<html></html>' };
      dropThreadPosts += 1;
      return { statusCode: 200, body: '{"data":{"truncated' };
    },
    async () => {
      await assert.rejects(
        () => dropThreadClient.postThread(['tweet-1', 'tweet-2']),
        (err) =>
          err.code === 'AMBIGUOUS_WRITE_RESULT' &&
          err.halt === true &&
          Array.isArray(err.published) &&
          err.published.length === 0
      );
    }
  );
  assert.equal(dropThreadPosts, 1);

  // 12. 429 cooldown uses async lock, does not reset corrupted ledger, and preserves concurrent events across 2 processes
  const corruptRlPath = path.join(dir, 'rl_corrupt_cd.json');
  fs.writeFileSync(corruptRlPath, '{corrupted');
  const corruptLimiter = new RateLimiter({ filePath: corruptRlPath });
  await assert.rejects(() => corruptLimiter.recordCooldown(90), (err) => err.halt === true);
  assert.equal(fs.readFileSync(corruptRlPath, 'utf8'), '{corrupted');

  const conc429Preload = path.join(dir, 'mock_conc_429.js');
  fs.writeFileSync(
    conc429Preload,
    `
const https = require('https');
const { EventEmitter } = require('events');
https.request = (opts, cb) => {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = (e) => req.emit('error', e);
  req.write = () => {};
  req.end = () => {
    const res = new EventEmitter();
    if (opts.path === '/home') {
      setTimeout(() => {
        res.statusCode = 429;
        res.headers = { 'retry-after': '120' };
        cb(res);
        res.emit('data', Buffer.from('Rate limited'));
        res.emit('end');
      }, 60);
      return;
    }
    res.statusCode = 200;
    res.headers = {};
    const body = JSON.stringify({
      data: { user_result_by_screen_name: { result: { rest_id: '12', core: { name: 'Jack', screen_name: 'jack' } } } }
    });
    process.nextTick(() => { cb(res); res.emit('data', Buffer.from(body)); res.emit('end'); });
  };
  return req;
};
`
  );
  const rl429Home = makeTempDir();
  const runProc = (cmdArgs) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['-r', conc429Preload, cliPath, ...cmdArgs],
        {
          env: {
            ...process.env,
            HOME: rl429Home,
            X_AUTH_TOKEN: 'FAKE123',
            X_CT0: 'FAKECT0',
            X_PROXY_URL: '',
            HTTPS_PROXY: '',
            SOCKS_PROXY: ''
          }
        },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })
      );
    });
  const [pCheck, pProfile] = await Promise.all([
    runProc(['check', '--json']),
    runProc(['profile', 'jack', '--json'])
  ]);
  assert.equal(pCheck.code, 3);
  const ledgerOnDisk = JSON.parse(fs.readFileSync(path.join(rl429Home, '.x-use', 'rate_limit.json'), 'utf8'));
  const breakerOnDisk = JSON.parse(fs.readFileSync(path.join(rl429Home, '.x-use', 'circuit_breaker.json'), 'utf8'));
  assert.equal(breakerOnDisk.tripped, true);
  assert.equal(ledgerOnDisk.lastEventId, 2);
  assert.equal(ledgerOnDisk.events.length, 2);
  assert.ok(ledgerOnDisk.cooldownUntilMs > Date.now() + 90000);
  assert.ok(pProfile.code === 0 || pProfile.code === 2 || pProfile.code === 3);
  fs.rmSync(rl429Home, { recursive: true, force: true });

  // 13. Merge-hardening checks: HttpConnectAgent CONNECT timeout, replyTweet reply integrity,
  //     atomic vault write perms, bounded parseGraphQLResponse error preview, and CLI --help reset-limits
  const { parseGraphQLResponse } = require('../src/transport');
  const http = require('http');
  const origFetch = globalThis.fetch;
  const origHttpReq = http.request;
  try {
    const { agent } = createProxyAgent('http://127.0.0.1:19999');
    http.request = () => {
      const req = new EventEmitter();
      req.setTimeout = (_ms, fn) => {
        if (fn) process.nextTick(fn);
      };
      req.destroy = (err) => req.emit('error', err);
      req.end = () => {};
      return req;
    };
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          agent.createConnection({ host: 'x.com', port: 443 }, (err, sock) => (err ? reject(err) : resolve(sock)));
        }),
      /HTTP proxy CONNECT timeout/
    );
  } finally {
    http.request = origHttpReq;
    globalThis.fetch = origFetch;
  }

  const bigHtml = 'x'.repeat(1200);
  assert.throws(
    () => parseGraphQLResponse({ statusCode: 502, body: bigHtml, headers: {} }, 'bigErr'),
    (err) => err.statusCode === 502 && err.message.includes('...[truncated]') && err.message.length < 700
  );

  const vaultDir = makeTempDir();
  const cJson = path.join(vaultDir, 'c.json');
  const vPath = path.join(vaultDir, 'cookies.vault');
  fs.writeFileSync(cJson, JSON.stringify([{ name: 'auth_token', value: 'a' }, { name: 'ct0', value: 'b' }]));
  encryptCookiesVault(cJson, 'pass-1234', vPath);
  assert.equal(fs.statSync(vPath).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(vaultDir).some((f) => f.includes('.tmp.')), false);
  fs.rmSync(vaultDir, { recursive: true, force: true });

  const replyClient = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb_reply.json'),
    rateLimitPath: path.join(dir, 'rl_reply.json')
  });
  let capturedReplyVars = null;
  await withMockHttps(
    (opts) => {
      if (opts.path === '/home') return { statusCode: 200, body: '<html></html>' };
      return {
        statusCode: 200,
        body: JSON.stringify({ data: { create_tweet: { tweet_results: { result: { rest_id: '999', legacy: { full_text: 'ok' } } } } } })
      };
    },
    async () => {
      // Intercept _postGraphQL payload cleanly to inspect variables without touching mock helper
      const origPost = replyClient._postGraphQL.bind(replyClient);
      replyClient._postGraphQL = async (apiPath, headers, payload, opName, reqOpts) => {
        capturedReplyVars = JSON.parse(payload).variables;
        return origPost(apiPath, headers, payload, opName, reqOpts);
      };
      await replyClient.replyTweet('123456', 'hi', { variables: { reply: { in_reply_to_tweet_id: 'EVIL' } } });
      assert.equal(capturedReplyVars.reply.in_reply_to_tweet_id, '123456');
    }
  );

  const helpRes = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /reset-limits/);

  // getConversation must re-throw safety/halt errors during ancestor walk
  const { getConversation } = require('../src/operations/users');
  const haltClient = {
    async getTweet(id) {
      if (id === '100') return { id: '100', text: 'child', inReplyToTweetId: '99', conversationId: '99' };
      const err = new Error('breaker tripped');
      err.code = 'CIRCUIT_BREAKER_OPEN';
      throw err;
    },
    async searchTweets() {
      throw new Error('searchTweets should not be called after halt');
    }
  };
  await assert.rejects(() => getConversation(haltClient, '100'), (e) => e.code === 'CIRCUIT_BREAKER_OPEN');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('reset-breaker --yes resets a tripped breaker non-interactively and audits the reset', () => {
  const { spawnSync } = require('child_process');
  const cliPath = path.join(__dirname, '..', 'bin', 'x-use.js');
  const dir = makeTempDir();
  const breakerPath = path.join(dir, '.x-use', 'circuit_breaker.json');

  // Trip the breaker at the temp HOME the CLI will read.
  const breaker = new CircuitBreaker({ filePath: breakerPath });
  breaker.recordFailure('connect ECONNREFUSED 127.0.0.1:10808');
  breaker.recordFailure('connect ECONNREFUSED 127.0.0.1:10808');
  assert.equal(breaker.getStatus().tripped, true);

  // Without --yes, a non-TTY --json reset is still refused.
  const refused = spawnSync(process.execPath, [cliPath, 'reset-breaker', '--json'], {
    input: '',
    encoding: 'utf8',
    env: { ...process.env, HOME: dir }
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing to reset/);
  assert.equal(new CircuitBreaker({ filePath: breakerPath }).getStatus().tripped, true);

  // With --yes (+ --reason), the same non-TTY invocation resets and audits.
  const reset = spawnSync(process.execPath, [cliPath, 'reset-breaker', '--yes', '--reason', 'tunnel fixed, user ordered reset', '--json'], {
    input: '',
    encoding: 'utf8',
    env: { ...process.env, HOME: dir }
  });
  assert.equal(reset.status, 0, reset.stderr);
  const body = JSON.parse(reset.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.data.tripped, false);
  assert.equal(body.data.lastReset.by, 'agent --yes');
  assert.equal(body.data.lastReset.reason, 'tunnel fixed, user ordered reset');
  assert.ok(body.data.lastReset.at);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('updateProfile validates name/bio/location/url limits before any request', () => {
  const {
    validateProfileFields,
    MAX_NAME_CHARS,
    MAX_BIO_CHARS,
    MAX_LOCATION_CHARS,
    MAX_URL_CHARS
  } = require('../src/operations/profile');

  assert.throws(() => validateProfileFields({}), /at least one/);
  assert.throws(() => validateProfileFields({ name: '' }), /non-empty/);
  assert.throws(
    () => validateProfileFields({ name: 'x'.repeat(MAX_NAME_CHARS + 1) }),
    /over the X limit of 50/
  );
  assert.throws(
    () => validateProfileFields({ bio: 'x'.repeat(MAX_BIO_CHARS + 1) }),
    /over the X limit of 160/
  );
  for (const bad of ['a<b', 'a>b', 'a&b']) {
    assert.throws(() => validateProfileFields({ bio: bad }), /cannot contain/);
  }
  assert.throws(
    () => validateProfileFields({ location: 'x'.repeat(MAX_LOCATION_CHARS + 1) }),
    /over the X limit of 30/
  );
  assert.throws(
    () => validateProfileFields({ url: 'x'.repeat(MAX_URL_CHARS + 1) }),
    /over the X limit of 100/
  );

  // Valid partials pass; an explicitly empty bio clears the field.
  assert.deepEqual(validateProfileFields({ name: 'میوز فارسی' }), { name: 'میوز فارسی' });
  assert.deepEqual(validateProfileFields({ bio: '' }), { bio: '' });
  assert.deepEqual(
    validateProfileFields({ name: 'A', bio: 'B', location: 'C', url: 'https://x.com' }),
    { name: 'A', bio: 'B', location: 'C', url: 'https://x.com' }
  );
});

test('updateProfile/avatar/banner post form-encoded 1.1 requests and normalize the user object', async () => {
  const dir = makeTempDir();
  const client = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });

  let captured = null;
  let httpCalls = 0;
  client._getHeaders = async () => ({
    authorization: 'Bearer FAKE',
    'x-csrf-token': 'FAKECT0',
    cookie: 'auth_token=FAKE123; ct0=FAKECT0'
  });
  client._httpRequest = async (options, postData) => {
    captured = { options, postData };
    httpCalls += 1;
    // update_profile_banner.json answers 200 with an empty body.
    if (options.path.includes('update_profile_banner')) {
      return { statusCode: 200, headers: {}, body: '' };
    }
    return {
      statusCode: 200,
      headers: {},
      body: JSON.stringify({
        id_str: '2126348053024247808',
        name: 'میوز فارسی',
        screen_name: 'musepersian',
        description: 'bio جدید',
        location: 'تهران',
        url: 'https://example.com',
        entities: { url: { urls: [{ expanded_url: 'https://example.com' }] } },
        profile_image_url_https: 'https://pbs.twimg.com/profile_images/x.jpg',
        profile_banner_url: 'https://pbs.twimg.com/profile_banners/x.jpg',
        followers_count: 130,
        friends_count: 17,
        statuses_count: 229
      })
    };
  };

  // update-profile: only passed fields are sent, bio maps to description.
  const res = await client.updateProfile({ name: 'میوز فارسی', bio: 'bio جدید', url: 'https://example.com' });
  assert.equal(captured.options.hostname, 'x.com');
  assert.equal(captured.options.path, '/i/api/1.1/account/update_profile.json');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.operationName, 'UpdateProfile');
  assert.equal(captured.options.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(captured.options.headers['content-length'], String(Buffer.byteLength(captured.postData)));
  const params = new URLSearchParams(captured.postData);
  assert.equal(params.get('name'), 'میوز فارسی');
  assert.equal(params.get('description'), 'bio جدید');
  assert.equal(params.get('url'), 'https://example.com');
  assert.equal(params.get('location'), null); // unpassed fields are not sent
  assert.equal(res.screenName, 'musepersian');
  assert.equal(res.bio, 'bio جدید');
  assert.equal(res.location, 'تهران');
  assert.equal(res.website, 'https://example.com');
  assert.equal(res.followersCount, 130);
  assert.equal(res.avatar, 'https://pbs.twimg.com/profile_images/x.jpg');
  assert.equal(res.banner, 'https://pbs.twimg.com/profile_banners/x.jpg');

  // avatar: base64 image param + include_entities/skip_status.
  const pngPath = path.join(dir, 'avatar.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(pngPath, pngBytes);
  const imgRes = await client.updateProfileImage(pngPath);
  assert.equal(captured.options.path, '/i/api/1.1/account/update_profile_image.json');
  const imgParams = new URLSearchParams(captured.postData);
  assert.equal(imgParams.get('image'), pngBytes.toString('base64'));
  assert.equal(imgParams.get('include_entities'), 'false');
  assert.equal(imgParams.get('skip_status'), 'true');
  assert.equal(imgRes.screenName, 'musepersian');

  // banner: base64 banner param; empty 200 body -> { ok: true }.
  const bannerRes = await client.updateProfileBanner(pngPath);
  assert.equal(captured.options.path, '/i/api/1.1/account/update_profile_banner.json');
  const bannerParams = new URLSearchParams(captured.postData);
  assert.equal(bannerParams.get('banner'), pngBytes.toString('base64'));
  assert.deepEqual(bannerRes, { ok: true });

  // Size guards reject before any request (sparse files: no disk usage).
  const { MAX_AVATAR_BYTES, MAX_BANNER_BYTES } = require('../src/operations/profile');
  assert.equal(httpCalls, 3);
  const bigAvatar = path.join(dir, 'big.png');
  fs.writeFileSync(bigAvatar, Buffer.alloc(0));
  fs.truncateSync(bigAvatar, MAX_AVATAR_BYTES + 1);
  await assert.rejects(() => client.updateProfileImage(bigAvatar), /over the X limit of 700KB/);
  const bigBanner = path.join(dir, 'big-banner.png');
  fs.writeFileSync(bigBanner, Buffer.alloc(0));
  fs.truncateSync(bigBanner, MAX_BANNER_BYTES + 1);
  await assert.rejects(() => client.updateProfileBanner(bigBanner), /over the X limit of 5120KB/);
  assert.equal(httpCalls, 3); // guards rejected before any request

  // Unsupported type / missing file / empty file.
  const bmpPath = path.join(dir, 'b.bmp');
  fs.writeFileSync(bmpPath, Buffer.alloc(10));
  await assert.rejects(() => client.updateProfileImage(bmpPath), /Unsupported profile image type "\.bmp"/);
  await assert.rejects(() => client.updateProfileImage(path.join(dir, 'nope.jpg')), /not found/);
  const emptyPath = path.join(dir, 'e.png');
  fs.writeFileSync(emptyPath, Buffer.alloc(0));
  await assert.rejects(() => client.updateProfileImage(emptyPath), /empty/);
  assert.equal(httpCalls, 3);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('updateProfile surfaces X error 120 without tripping, and 401 trips the breaker', async () => {
  const dir = makeTempDir();
  const client = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });
  client._getHeaders = async () => ({
    authorization: 'Bearer FAKE',
    'x-csrf-token': 'FAKECT0',
    cookie: 'auth_token=FAKE123; ct0=FAKECT0'
  });

  client._httpRequest = async () => ({
    statusCode: 400,
    headers: {},
    body: JSON.stringify({ errors: [{ code: 120, message: 'Bio cannot contain <, > or &.' }] })
  });
  await assert.rejects(() => client.updateProfile({ bio: 'ok bio' }), /Bio cannot contain/);
  assert.equal(client.getCircuitBreakerStatus().tripped, false);
  assert.equal(client.getCircuitBreakerStatus().consecutiveErrors, 1);

  client._httpRequest = async () => ({ statusCode: 401, headers: {}, body: 'Unauthorized' });
  await assert.rejects(
    () => client.updateProfile({ name: 'x' }),
    (err) => err.code === 'CIRCUIT_BREAKER_TRIPPED' && err.halt === true
  );
  assert.equal(client.getCircuitBreakerStatus().tripped, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI --help lists update-profile, avatar, banner and the profile flags', () => {
  const { spawnSync } = require('child_process');
  const cliPath = path.join(__dirname, '..', 'bin', 'x-use.js');
  const res = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /update-profile/);
  assert.match(res.stdout, /avatar <image-file>/);
  assert.match(res.stdout, /banner <image-file>/);
  assert.match(res.stdout, /--name <text>/);
  assert.match(res.stdout, /--bio <text>/);
  assert.match(res.stdout, /--location <text>/);
  assert.match(res.stdout, /--url <text>/);
});

test('CLI update-profile with no flags exits 1 without a network call', () => {
  const { spawnSync } = require('child_process');
  const dir = makeTempDir();
  const cliPath = path.join(__dirname, '..', 'bin', 'x-use.js');
  const res = spawnSync(process.execPath, [cliPath, 'update-profile', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: dir }
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Nothing to update/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reset-limits --yes resets the write window non-interactively and audits the reset', async () => {
  const { spawnSync } = require('child_process');
  const cliPath = path.join(__dirname, '..', 'bin', 'x-use.js');
  const dir = makeTempDir();
  const limitsPath = path.join(dir, '.x-use', 'rate_limit.json');

  // Fill the write window at the temp HOME the CLI will read.
  const limiter = new RateLimiter({ filePath: limitsPath, maxWrites: 2, minWriteGapMs: 3000, maxWriteGapMs: 3000 });
  await limiter.acquire('POST', 'op1', { bypassPacing: true });
  await limiter.acquire('POST', 'op2', { bypassPacing: true });
  assert.equal(limiter.getStatus().writesRemaining, 0);

  // Without --yes, a non-TTY --json reset is still refused.
  const refused = spawnSync(process.execPath, [cliPath, 'reset-limits', '--json'], {
    input: '',
    encoding: 'utf8',
    env: { ...process.env, HOME: dir }
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing to reset/);
  assert.equal(new RateLimiter({ filePath: limitsPath, maxWrites: 2 }).getStatus().writesRemaining, 0);

  // With --yes (+ --reason), the same non-TTY invocation resets and audits.
  const reset = spawnSync(process.execPath, [cliPath, 'reset-limits', '--yes', '--reason', 'window full, user ordered reset', '--json'], {
    input: '',
    encoding: 'utf8',
    env: { ...process.env, HOME: dir }
  });
  assert.equal(reset.status, 0, reset.stderr);
  const body = JSON.parse(reset.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.data.events.length, 0);
  assert.equal(body.data.lastReset.by, 'agent --yes');
  assert.equal(body.data.lastReset.reason, 'window full, user ordered reset');
  assert.ok(body.data.lastReset.at);
  assert.equal(new RateLimiter({ filePath: limitsPath }).getStatus().writesRemaining, 15);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DM validation: text limits and recipient normalization', () => {
  const { validateDmText, normalizeRecipient, MAX_DM_CHARS } = require('../src/operations/dm');
  assert.throws(() => validateDmText(''), /non-empty/);
  assert.throws(() => validateDmText('   '), /non-empty/);
  assert.throws(() => validateDmText('x'.repeat(MAX_DM_CHARS + 1)), /over the X limit of 10000/);
  assert.equal(validateDmText('سلام'), 'سلام');

  assert.deepEqual(normalizeRecipient('@alice'), { screenName: 'alice' });
  assert.deepEqual(normalizeRecipient('alice'), { screenName: 'alice' });
  assert.deepEqual(normalizeRecipient('123456789'), { id: '123456789' });
  assert.throws(() => normalizeRecipient(''), /required/);
  assert.throws(() => normalizeRecipient('bad name!'), /Invalid DM recipient/);
});

const DM_INBOX_FIXTURE = {
  inbox_initial_state: {
    conversations: {
      '111-222': {
        conversation_id: '111-222',
        type: 'ONE_TO_ONE',
        participants: [{ user_id: '111' }, { user_id: '222' }]
      },
      '333-222': {
        conversation_id: '333-222',
        type: 'ONE_TO_ONE',
        participants: [{ user_id: '333' }, { user_id: '222' }]
      }
    },
    users: {
      '111': { screen_name: 'alice', name: 'Alice' },
      '222': { screen_name: 'me', name: 'Me' },
      '333': { screen_name: 'bob', name: 'Bob' }
    },
    entries: [
      {
        message: {
          id: '9001',
          time: '1000',
          conversation_id: '111-222',
          message_data: { sender_id: '111', recipient_id: '222', text: 'hi' }
        }
      },
      {
        message: {
          id: '9002',
          time: '2000',
          conversation_id: '333-222',
          message_data: { sender_id: '222', recipient_id: '333', text: 'yo' }
        }
      }
    ]
  }
};

test('normalizeInbox flattens conversations newest-first and findConversationWith matches participants', () => {
  const { normalizeInbox, findConversationWith } = require('../src/operations/dm');
  const inbox = normalizeInbox(DM_INBOX_FIXTURE);
  assert.equal(inbox.length, 2);
  assert.equal(inbox[0].conversationId, '333-222'); // newer last message first
  assert.equal(inbox[0].lastMessage.text, 'yo');
  assert.equal(inbox[0].lastMessage.senderId, '222');
  assert.equal(inbox[1].conversationId, '111-222');
  assert.equal(inbox[1].participants[0].screenName, 'alice');
  assert.equal(findConversationWith(inbox, '111').conversationId, '111-222');
  assert.equal(findConversationWith(inbox, '999'), null);
});

function makeDmMockClient(dir, postResponse) {
  const client = new XUseClient({
    authToken: 'FAKE123',
    ct0: 'FAKECT0',
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });
  const calls = [];
  client._getHeaders = async () => ({ authorization: 'Bearer FAKE', 'x-csrf-token': 'FAKECT0', cookie: 'auth_token=FAKE123' });
  client._httpRequest = async (options, postData) => {
    calls.push({ options, postData });
    if (options.path.includes('inbox_initial_state')) {
      return { statusCode: 200, headers: {}, body: JSON.stringify(DM_INBOX_FIXTURE) };
    }
    return postResponse;
  };
  return { client, calls };
}

test('sendDm reuses an existing conversation and parses the sent message', async () => {
  const dir = makeTempDir();
  const { client, calls } = makeDmMockClient(dir, {
    statusCode: 200,
    headers: {},
    body: JSON.stringify({
      entries: [
        {
          message: {
            id: '9100',
            conversation_id: '111-222',
            message_data: { sender_id: '222', recipient_id: '111', text: 'salam' }
          }
        }
      ]
    })
  });
  client.getProfile = async () => ({ id: '111', screenName: 'alice' });

  const res = await client.sendDm('@alice', 'salam');
  const post = calls.find((c) => c.options.path.includes('new2'));
  assert.equal(post.options.hostname, 'x.com');
  assert.equal(post.options.path, '/i/api/1.1/dm/new2.json');
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.headers['content-type'], 'application/x-www-form-urlencoded');
  const params = new URLSearchParams(post.postData);
  assert.equal(params.get('conversation_id'), '111-222');
  assert.equal(params.get('recipient_ids'), 'false');
  assert.equal(params.get('text'), 'salam');
  assert.ok(params.get('request_id'));
  assert.equal(res.conversationId, '111-222');
  assert.equal(res.messageId, '9100');
  assert.equal(res.recipientId, '111');
  assert.equal(res.recipientScreenName, 'alice');
});

test('sendDm creates a new conversation via recipient_ids when none exists', async () => {
  const dir = makeTempDir();
  const { client, calls } = makeDmMockClient(dir, {
    statusCode: 200,
    headers: {},
    body: JSON.stringify({
      entries: [
        {
          message: {
            id: '9200',
            conversation_id: '999-222',
            message_data: { sender_id: '222', recipient_id: '999', text: 'hi there' }
          }
        }
      ]
    })
  });

  const res = await client.sendDm('999', 'hi there');
  const post = calls.find((c) => c.options.path.includes('new2'));
  const params = new URLSearchParams(post.postData);
  assert.equal(params.get('recipient_ids'), '999');
  assert.equal(params.get('conversation_id'), null);
  assert.equal(res.conversationId, '999-222');
  assert.equal(res.messageId, '9200');
});

test('sendDm surfaces a 403 from dm/new2.json as an error', async () => {
  const dir = makeTempDir();
  const { client } = makeDmMockClient(dir, {
    statusCode: 403,
    headers: {},
    body: JSON.stringify({ errors: [{ code: 64, message: 'Your account is suspended.' }] })
  });
  await assert.rejects(() => client.sendDm('999', 'hi'), /SendDm failed with status 403/);
});
