import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8');
const config = JSON.parse(readFileSync(new URL('../static/sw-fallback.json', import.meta.url), 'utf8'));
const origin = 'https://previous.example';
const updatingUrl = '/updating.html?v=test';
const pinnedConfig =
  'https://testingcf.jsdelivr.net/gh/oimasterkafuu/Roka@68d5f241d43fdb263bfb75a94bdea43fa8fec064/static/sw-fallback.json';

function runWorker(workerOrigin = origin) {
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
      location: { href: `${workerOrigin}/sw.js?v=test` },
      addEventListener: (name, listener) => listeners.set(name, listener),
      skipWaiting() {},
    },
    fetch(input, options) {
      calls.fetch.push({ input, options });
      if (input === pinnedConfig) return worker.config(options);
      assert.equal(typeof input, 'object', 'the worker must fetch only the pinned config URL');
      return worker.navigation(input);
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
    navigate(url = `${workerOrigin}/`, requestOptions = {}) {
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
  publicUrl: 'https://roka.oim.moe:444/',
});

{
  const { worker, calls, install, navigate } = runWorker();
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
  const { worker, calls, navigate } = runWorker();
  const failure = await navigate(`${origin}/about?access_token=secret#private`);
  assert.equal(failure.status, 301);
  assert.equal(failure.headers.get('Location'), 'https://roka.oim.moe:444/about?__roka_sw_fallback=1#');
  assert.equal(failure.headers.get('Referrer-Policy'), 'no-referrer');

  worker.navigation = () => new Response(null, { status: 500 });
  worker.config = () => Response.json({ ...config, originPort: 443, publicUrl: 'https://next.example' });
  const changed = await navigate(
    'https://name:password@previous.example/private/reset-token?x=secret#private',
  );
  assert.equal(changed.status, 301);
  assert.equal(changed.headers.get('Location'), 'https://next.example/?__roka_sw_fallback=1#');

  const configRequests = calls.fetch.filter(({ options }) => options);
  assert.equal(configRequests.length, 2);
  for (const { input, options } of configRequests) {
    assert.equal(input, pinnedConfig);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert(options.signal instanceof AbortSignal);
  }
  assert.deepEqual(calls.match, []);
  assert.deepEqual(calls.precache, []);
}
console.log('HTTP 301 verified for network and 5xx failures with valid config at the exact pinned URL.');

{
  const previousOrigin = 'https://roka.oim.moe';
  const currentOrigin = 'https://roka.oim.moe:444';
  const pinnedPayload = { ...config, publicUrl: `${previousOrigin}/` };
  const previousWorker = runWorker(previousOrigin);
  previousWorker.worker.config = () => Response.json(pinnedPayload);
  const redirect = await previousWorker.navigate(`${previousOrigin}/develop/bot?private=1`);
  const destination = `${currentOrigin}/develop/bot?__roka_sw_fallback=1#`;
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('Location'), destination);

  const currentWorker = runWorker(currentOrigin);
  assert.equal(await currentWorker.navigate(), currentWorker.updating);
  currentWorker.worker.config = () => Response.json(pinnedPayload);
  assert.equal(await currentWorker.navigate(), currentWorker.updating);
  assert.equal(await currentWorker.navigate(destination), currentWorker.updating);
  assert.equal(
    currentWorker.navigate(`${currentOrigin}/postreceive`, { method: 'POST', mode: 'cors' }),
    undefined,
  );
}

{
  const { worker, calls, updating, expireConfig, navigate } = runWorker();
  async function expectUpdating(reason) {
    const response = await navigate();
    assert.equal(response, updating, reason);
    assert.equal(response.headers.get('Location'), null, reason);
  }
  for (const invalid of [
    null,
    { ...config, enabled: false },
    { ...config, version: 2 },
    { ...config, originPort: '444' },
    { ...config, originPort: 444.5 },
    { ...config, originPort: 0 },
    { ...config, originPort: 65536 },
    { ...config, publicUrl: '//roka.oim.moe/' },
    { ...config, publicUrl: 'http://roka.oim.moe/' },
    { ...config, publicUrl: 'javascript:alert(1)' },
    { ...config, originPort: 443, publicUrl: origin },
    { ...config, publicUrl: 'https://roka.oim.moe:8443/' },
    { ...config, publicUrl: 'https://roka.oim.moe:443/' },
    { ...config, publicUrl: 'https://name:password@roka.oim.moe/' },
    { ...config, publicUrl: 'https://roka.oim.moe/redirect' },
    { ...config, publicUrl: 'https://roka.oim.moe/redirect/..' },
    { ...config, publicUrl: 'https://roka.oim.moe/?next=/redirect' },
    { ...config, publicUrl: 'https://roka.oim.moe/#redirect' },
  ]) {
    worker.config = () => Response.json(invalid);
    await expectUpdating(JSON.stringify(invalid));
  }
  worker.config = () => new Response('{');
  await expectUpdating('invalid JSON');
  worker.config = () => new Response(null, { status: 503 });
  await expectUpdating('non-2xx config response');
  worker.config = ({ redirect }) => {
    if (redirect === 'error') return Promise.reject(new TypeError('unexpected redirect'));
    return Response.json(config);
  };
  await expectUpdating('CDN redirect');
  worker.config = () => Promise.reject(new Error('CDN offline'));
  await expectUpdating('CDN offline');
  for (const stage of ['fetch', 'body']) {
    let timedOut = false;
    worker.config = ({ signal }) => {
      const stall = () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            timedOut = true;
            reject(signal.reason);
          });
          expireConfig();
        });
      return stage === 'fetch' ? stall() : { ok: true, json: stall };
    };
    await expectUpdating(`${stage} timeout`);
    assert(timedOut, `timeout aborts the config ${stage}`);
  }
  worker.config = () => Response.json(config);
  const requestsBeforeMarker = calls.fetch.length;
  assert.equal(await navigate(`${origin}/about?__roka_sw_fallback=1`), updating);
  assert.equal(calls.fetch.length, requestsBeforeMarker + 1);
  assert(calls.match.every((url) => url === updatingUrl));
  assert.deepEqual(calls.precache, []);
  worker.cached = undefined;
  worker.config = () => Promise.reject(new Error('CDN offline'));
  const uncached = await navigate();
  assert.equal(uncached.type, 'error');
  assert.equal(uncached.headers.get('Location'), null);
}
console.log('No Location verified for invalid or unavailable config, CDN redirects and timeouts.');
console.log('Updating page, one-time marker and uncached network error verified.');
