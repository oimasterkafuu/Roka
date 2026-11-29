import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8');
const config = JSON.parse(readFileSync(new URL('../static/sw-fallback.json', import.meta.url), 'utf8'));
const origin = 'https://previous.example';
const updatingUrl = '/updating.html?v=test';
const pinnedConfig = `https://cdn.example/gh/oimasterkafuu/Roka@${'a'.repeat(40)}/static/sw-fallback.json`;

function runWorker(configUrl) {
  const listeners = new Map();
  const calls = { fetch: [], match: [], precache: [] };
  const updating = new Response('Updating');
  const worker = {
    navigation: () => Promise.reject(new Error('offline')),
    config: () => Response.json(config),
    cached: updating,
  };
  let deadline;
  vm.runInNewContext(source, {
    self: {
      location: { href: `${origin}/sw.js?v=test` },
      ROKA_SW_FALLBACK_CONFIG_URL: configUrl,
      addEventListener: (name, listener) => listeners.set(name, listener),
      skipWaiting() {},
    },
    fetch(input, options) {
      calls.fetch.push({ input, options });
      return typeof input === 'string' ? worker.config(options) : worker.navigation(input);
    },
    caches: {
      async open() {
        return { add: (url) => calls.precache.push(url) };
      },
      async match(url) {
        calls.match.push(url);
        return worker.cached;
      },
    },
    Response,
    URL,
    AbortController,
    Date: { now: () => 1234 },
    setTimeout(callback, delay) {
      assert.equal(delay, 2500);
      deadline = callback;
      return callback;
    },
    clearTimeout(callback) {
      assert.equal(deadline, callback);
      deadline = undefined;
    },
  });

  return {
    worker,
    calls,
    updating,
    install() {
      let pending;
      listeners.get('install')({ waitUntil: (promise) => (pending = promise) });
      return pending;
    },
    expireConfig() {
      deadline();
    },
    navigate(url = `${origin}/`, requestOptions = {}) {
      let pending;
      const request = { method: 'GET', mode: 'navigate', url, ...requestOptions };
      listeners.get('fetch')({ request, respondWith: (promise) => (pending = promise) });
      return pending;
    },
  };
}

assert.deepEqual(config, {
  version: 1,
  enabled: true,
  originPort: 444,
  publicUrl: 'https://roka.oim.moe/',
});

{
  const { worker, calls, install, navigate } = runWorker(pinnedConfig);
  await install();
  assert.deepEqual(calls.precache, [updatingUrl]);
  for (const status of [200, 302, 404, 499]) {
    const response = new Response(null, { status });
    worker.navigation = () => response;
    assert.equal(await navigate(), response);
  }
  assert.equal(navigate(undefined, { mode: 'cors' }), undefined);
  assert.equal(navigate(undefined, { method: 'POST' }), undefined);
  assert.equal(navigate('https://unrelated.example/'), undefined);
  assert.equal(calls.fetch.length, 4);
  assert.deepEqual(calls.match, []);
}
console.log('Pass-through verified for successful, 3xx, 4xx and untouched requests.');

{
  const { worker, calls, navigate } = runWorker(pinnedConfig);
  const failure = await navigate(`${origin}/about?access_token=secret#private`);
  assert.equal(failure.status, 302);
  assert.equal(failure.headers.get('Location'), 'https://roka.oim.moe/about?__roka_sw_fallback=1#');
  assert.equal(failure.headers.get('Referrer-Policy'), 'no-referrer');

  worker.navigation = () => new Response(null, { status: 500 });
  worker.config = () => Response.json({ ...config, originPort: 80, publicUrl: 'https://next.example' });
  const changed = await navigate(
    'https://name:password@previous.example/private/reset-token?x=secret#private',
  );
  assert.equal(changed.status, 302);
  assert.equal(changed.headers.get('Location'), 'https://next.example/?__roka_sw_fallback=1#');

  const configRequests = calls.fetch.filter(({ options }) => options);
  assert.equal(configRequests.length, 2);
  for (const [index, { input, options }] of configRequests.entries()) {
    assert.equal(input, `${pinnedConfig}?_=test-1234-${index + 1}`);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert(options.signal instanceof AbortSignal);
  }
  assert.deepEqual(calls.match, []);
}
console.log('Network and 5xx redirects verified, including fresh config requests and URL sanitization.');

{
  const { worker, calls, updating, expireConfig, navigate } = runWorker(pinnedConfig);
  for (const invalid of [
    null,
    { ...config, enabled: false },
    { ...config, version: 2 },
    { ...config, originPort: '444' },
    { ...config, originPort: 0 },
    { ...config, originPort: 65536 },
    { ...config, publicUrl: '//roka.oim.moe/' },
    { ...config, publicUrl: 'http://roka.oim.moe/' },
    { ...config, publicUrl: 'javascript:alert(1)' },
    { ...config, publicUrl: origin },
    { ...config, publicUrl: 'https://roka.oim.moe:444/' },
    { ...config, publicUrl: 'https://roka.oim.moe:443/' },
    { ...config, publicUrl: 'https://name:password@roka.oim.moe/' },
    { ...config, publicUrl: 'https://roka.oim.moe/redirect' },
    { ...config, publicUrl: 'https://roka.oim.moe/redirect/..' },
    { ...config, publicUrl: 'https://roka.oim.moe/?next=/redirect' },
    { ...config, publicUrl: 'https://roka.oim.moe/#redirect' },
  ]) {
    worker.config = () => Response.json(invalid);
    assert.equal(await navigate(), updating, JSON.stringify(invalid));
  }
  worker.config = () => new Response('{');
  assert.equal(await navigate(), updating);
  worker.config = () => new Response(null, { status: 503 });
  assert.equal(await navigate(), updating);
  worker.config = () => Promise.reject(new Error('CDN offline'));
  assert.equal(await navigate(), updating);
  let timedOut = false;
  worker.config = ({ signal }) => ({
    ok: true,
    json: () =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          timedOut = true;
          reject(signal.reason);
        });
        expireConfig();
      }),
  });
  assert.equal(await navigate(), updating);
  assert(timedOut, 'timeout also aborts reading the config body');
  worker.config = () => Response.json(config);
  const requestsBeforeMarker = calls.fetch.length;
  assert.equal(await navigate(`${origin}/about?__roka_sw_fallback=1`), updating);
  assert.equal(calls.fetch.length, requestsBeforeMarker + 1);
  assert(calls.match.every((url) => url === updatingUrl));
  worker.cached = undefined;
  const uncached = await navigate(`${origin}/?__roka_sw_fallback=1`);
  assert.equal(uncached.type, 'error');
}
console.log('Updating page verified for invalid or unavailable config, timeouts and marked navigations.');

{
  const { calls, navigate } = runWorker(undefined);
  assert.equal((await navigate()).status, 302);
  assert.equal(calls.fetch[1].input, `${origin}/sw-fallback.json?_=test-1234-1`);
}
console.log('Same-origin config path verified when CDN delivery is disabled.');

{
  const { calls, navigate, updating } = runWorker(null);
  assert.equal(await navigate(), updating);
  assert.equal(calls.fetch.length, 1);
}
console.log('Updating page verified when CDN delivery has no pinned config.');
