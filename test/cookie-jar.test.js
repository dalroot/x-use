const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CookieJar } = require('../src/cookie_jar');
const XUseClient = require('../src');

// All cookie values in this file are fake test fixtures.
const FAKE_AUTH = 'FAKE_AUTH_TOKEN_VALUE';
const FAKE_CT0 = 'FAKE_CT0_VALUE';
const FAKE_CT0_ROTATED = 'FAKE_CT0_ROTATED_VALUE';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'x-use-jar-test-'));
}

function writeSeed(dir, cookies) {
  const seedFile = path.join(dir, 'cookies.json');
  fs.writeFileSync(seedFile, JSON.stringify(cookies));
  return seedFile;
}

function assertMode0600(file) {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${file} must be 0600`);
}

test('CookieJar seeds from seedFile, saves atomically 0600, drops foreign domains', () => {
  const dir = makeTempDir();
  const seedFile = writeSeed(dir, [
    { name: 'auth_token', value: FAKE_AUTH, domain: '.x.com', path: '/' },
    { name: 'ct0', value: FAKE_CT0, domain: '.x.com', path: '/' },
    { name: 'guest_id', value: 'FAKE_GUEST', domain: '.twitter.com', path: '/' },
    { name: 'session', value: 'FAKE_FOREIGN', domain: '.evil.example', path: '/' },
    { name: 'old', value: 'FAKE_EXPIRED', domain: '.x.com', path: '/', expirationDate: 1000000000 }
  ]);
  const file = path.join(dir, 'session', 'jar.json');

  const jar = new CookieJar({ file, seedFile }).load();

  assert.equal(jar.get('auth_token'), FAKE_AUTH);
  assert.equal(jar.get('ct0'), FAKE_CT0);
  assert.equal(jar.has('guest_id'), true);
  assert.equal(jar.has('session'), false);
  assert.equal(jar.has('old'), false);
  assert.equal(jar.get('missing'), null);
  assert.match(jar.cookieHeader(), new RegExp(`auth_token=${FAKE_AUTH}`));
  assert.match(jar.cookieHeader(), new RegExp(`ct0=${FAKE_CT0}`));
  assert.equal(jar.cookieHeader().includes('FAKE_FOREIGN'), false);

  assertMode0600(file);
  // Atomic save leaves no tmp files behind.
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['jar.json']);

  const status = jar.status();
  assert.equal(status.file, file);
  assert.deepEqual(status.cookieNames, ['auth_token', 'ct0', 'guest_id']);
  assert.equal(status.hasAuthToken, true);
  assert.equal(status.hasCt0, true);
  assert.equal(status.state, 'ready');
  assert.equal(typeof status.updatedAt, 'string');
  // Status never carries values.
  const statusJson = JSON.stringify(status);
  assert.equal(statusJson.includes(FAKE_AUTH), false);
  assert.equal(statusJson.includes(FAKE_CT0), false);

  // The jar file wins over the seed on the next load.
  writeSeed(dir, [
    { name: 'auth_token', value: 'FAKE_OTHER_AUTH', domain: '.x.com' },
    { name: 'ct0', value: 'FAKE_OTHER_CT0', domain: '.x.com' }
  ]);
  const reloaded = new CookieJar({ file, seedFile }).load();
  assert.equal(reloaded.get('ct0'), FAKE_CT0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CookieJar applies ct0 rotation from Set-Cookie and persists it', () => {
  const dir = makeTempDir();
  const seedFile = writeSeed(dir, [
    { name: 'auth_token', value: FAKE_AUTH, domain: '.x.com' },
    { name: 'ct0', value: FAKE_CT0, domain: '.x.com' }
  ]);
  const file = path.join(dir, 'jar.json');
  const jar = new CookieJar({ file, seedFile }).load();

  // Make the jar file world-readable first: the next save must restore 0600.
  fs.chmodSync(file, 0o644);

  const changed = jar.applySetCookie({
    'set-cookie': [
      `ct0=${FAKE_CT0_ROTATED}; Domain=.x.com; Path=/; Secure; HttpOnly; SameSite=Lax`,
      'guest_id=FAKE_GUEST_2; Domain=.twitter.com; Path=/; Max-Age=3600'
    ]
  });
  assert.deepEqual(changed, ['ct0', 'guest_id']);
  assert.equal(jar.get('ct0'), FAKE_CT0_ROTATED);
  assert.match(jar.cookieHeader(), new RegExp(`ct0=${FAKE_CT0_ROTATED}`));
  assertMode0600(file);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp.')), []);

  const reloaded = new CookieJar({ file }).load();
  assert.equal(reloaded.get('ct0'), FAKE_CT0_ROTATED);
  assert.equal(reloaded.get('guest_id'), 'FAKE_GUEST_2');

  // Re-applying the identical Set-Cookie is not a change.
  const expiresAt = Date.now() + 3600 * 1000;
  assert.deepEqual(
    jar.applySetCookie([
      `ct0=${FAKE_CT0_ROTATED}; Domain=.x.com; Path=/; Secure; HttpOnly; SameSite=Lax`
    ]),
    []
  );
  assert.ok(expiresAt > Date.now());

  // String form, and a value containing '=' survives parsing.
  assert.deepEqual(jar.applySetCookie('twid=u%3DFAKE123; Domain=.x.com; Path=/'), ['twid']);
  assert.equal(jar.get('twid'), 'u%3DFAKE123');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CookieJar deletes cookies via Max-Age=0 and past Expires; state flips to needs_login', () => {
  const dir = makeTempDir();
  const seedFile = writeSeed(dir, [
    { name: 'auth_token', value: FAKE_AUTH, domain: '.x.com' },
    { name: 'ct0', value: FAKE_CT0, domain: '.x.com' },
    { name: 'guest_id', value: 'FAKE_GUEST', domain: '.x.com' }
  ]);
  const file = path.join(dir, 'jar.json');
  const jar = new CookieJar({ file, seedFile }).load();

  assert.deepEqual(jar.applySetCookie(['guest_id=; Domain=.x.com; Path=/; Max-Age=0']), [
    'guest_id'
  ]);
  assert.equal(jar.has('guest_id'), false);

  assert.deepEqual(
    jar.applySetCookie(['ct0=; Domain=.x.com; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT']),
    ['ct0']
  );
  assert.equal(jar.has('ct0'), false);
  const status = jar.status();
  assert.equal(status.hasAuthToken, true);
  assert.equal(status.hasCt0, false);
  assert.equal(status.state, 'needs_login');

  // Deleting an absent cookie changes nothing.
  assert.deepEqual(jar.applySetCookie(['ct0=; Domain=.x.com; Path=/; Max-Age=0']), []);

  const reloaded = new CookieJar({ file }).load();
  assert.equal(reloaded.status().state, 'needs_login');
  assert.deepEqual(reloaded.status().cookieNames, ['auth_token']);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CookieJar rejects foreign-domain Set-Cookie and starts empty without seed', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'jar.json');
  const jar = new CookieJar({ file }).load();

  assert.equal(jar.status().state, 'needs_login');
  assert.deepEqual(jar.status().cookieNames, []);
  assert.equal(jar.status().updatedAt, null);
  assert.equal(fs.existsSync(file), false);

  assert.deepEqual(
    jar.applySetCookie([
      'ct0=FAKE_EVIL; Domain=.evil.example; Path=/',
      'auth_token=FAKE_EVIL; Domain=x.com.evil.example; Path=/',
      'auth_token=FAKE_EVIL; Domain=evilx.com; Path=/'
    ]),
    []
  );
  assert.equal(jar.has('ct0'), false);
  assert.equal(jar.cookieHeader(), '');

  // Subdomains of x.com / twitter.com are accepted.
  assert.deepEqual(jar.applySetCookie(['ct0=FAKE_SUB; Domain=api.x.com; Path=/']), ['ct0']);
  assert.equal(jar.get('ct0'), 'FAKE_SUB');
  assertMode0600(file);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('CookieJar load errors are explicit and value-free', () => {
  const dir = makeTempDir();
  assert.throws(
    () => new CookieJar({ file: path.join(dir, 'jar.json'), seedFile: path.join(dir, 'nope.json') }).load(),
    /Cookie seed file not found/
  );
  const badJar = path.join(dir, 'bad.json');
  fs.writeFileSync(badJar, '{not json');
  assert.throws(() => new CookieJar({ file: badJar }).load(), /not valid JSON/);
  assert.throws(() => new CookieJar({}), /requires a `file` path/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('XUseClient with sessionFile takes header/csrf from the jar and applies Set-Cookie on error responses', async () => {
  const dir = makeTempDir();
  const seedFile = writeSeed(dir, [
    { name: 'auth_token', value: FAKE_AUTH, domain: '.x.com' },
    { name: 'ct0', value: FAKE_CT0, domain: '.x.com' }
  ]);
  const sessionFile = path.join(dir, 'jar.json');
  const client = new XUseClient({
    cookiesPath: seedFile,
    sessionFile,
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });

  const status = client.getSessionStatus();
  assert.equal(status.state, 'ready');
  assert.equal(JSON.stringify(status).includes(FAKE_CT0), false);
  assertMode0600(sessionFile);

  const headers = await client._getHeaders('GET', '/graphql/x/fetchNotificationBadgeCountsQuery', true);
  assert.equal(headers['x-csrf-token'], FAKE_CT0);
  assert.match(headers.cookie, new RegExp(`auth_token=${FAKE_AUTH}`));

  // A 403 response carrying a rotated ct0: the jar must still absorb it
  // before the error trips the breaker.
  const https = require('https');
  const { EventEmitter } = require('events');
  const orig = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = (e) => req.emit('error', e);
    req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 403;
      res.headers = {
        'set-cookie': [`ct0=${FAKE_CT0_ROTATED}; Domain=.x.com; Path=/; Secure; HttpOnly`]
      };
      process.nextTick(() => {
        cb(res);
        res.emit('data', Buffer.from('Forbidden'));
        res.emit('end');
      });
    };
    return req;
  };
  try {
    await assert.rejects(() => client.getNotificationBadgeCounts(), /status 403|TRIPPED/);
  } finally {
    https.request = orig;
  }

  assert.equal(client.ct0, FAKE_CT0_ROTATED);
  const reloaded = new CookieJar({ file: sessionFile }).load();
  assert.equal(reloaded.get('ct0'), FAKE_CT0_ROTATED);
  assert.equal(client.getSessionStatus().state, 'ready');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('XUseClient without sessionFile keeps the legacy credential path', async () => {
  const dir = makeTempDir();
  const client = new XUseClient({
    authToken: FAKE_AUTH,
    ct0: FAKE_CT0,
    sessionFile: null,
    proxyUrl: '',
    breakerPath: path.join(dir, 'cb.json'),
    rateLimitPath: path.join(dir, 'rl.json')
  });
  assert.equal(client.getSessionStatus(), null);
  const headers = await client._getHeaders('GET', '/graphql/x/Op', true);
  assert.equal(headers['x-csrf-token'], FAKE_CT0);
  assert.match(headers.cookie, new RegExp(`auth_token=${FAKE_AUTH}`));
  fs.rmSync(dir, { recursive: true, force: true });
});
