var WORKER_URL = new URL(self.location.href);
var WORKER_VERSION = WORKER_URL.searchParams.get('v') || 'local';
var UPDATING_PAGE_URL = '/updating.html?v=' + encodeURIComponent(WORKER_VERSION);
var DEPLOY_CACHE = 'roka-deploy-v1';
var FALLBACK_MARKER = '__roka_sw_fallback';
var { ROKA_SW_FALLBACK_CONFIG_URL: FALLBACK_CONFIG_URL = '/sw-fallback.json' } = self;
var FALLBACK_CONFIG_TIMEOUT_MS = 2500;
var FALLBACK_PUBLIC_PATHS = new Set([
  '/',
  '/about',
  '/ambassadors',
  '/develop',
  '/develop/bot',
  '/replays',
  '/tutorial',
  '/tutorial/interactive',
]);
var fallbackAttempt = 0;

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(DEPLOY_CACHE)
      .then(function (cache) {
        return cache.add(UPDATING_PAGE_URL);
      })
      .then(function () {
        return self.skipWaiting();
      }),
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

async function fallbackRedirect(requestedUrl) {
  if (!FALLBACK_CONFIG_URL) return null;
  var controller = new AbortController();
  var timeout = setTimeout(function () {
    controller.abort();
  }, FALLBACK_CONFIG_TIMEOUT_MS);
  try {
    var configUrl = new URL(FALLBACK_CONFIG_URL, WORKER_URL);
    configUrl.searchParams.set('_', WORKER_VERSION + '-' + Date.now() + '-' + ++fallbackAttempt);
    var response = await fetch(configUrl.href, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    var config = await response.json();
    if (
      !config ||
      config.version !== 1 ||
      config.enabled !== true ||
      !Number.isInteger(config.originPort) ||
      config.originPort < 1 ||
      config.originPort > 65535 ||
      typeof config.publicUrl !== 'string'
    ) {
      return null;
    }
    var target = new URL(config.publicUrl);
    if (
      target.protocol !== 'https:' ||
      target.port ||
      target.origin === WORKER_URL.origin ||
      (config.publicUrl !== target.origin && config.publicUrl !== target.origin + '/')
    ) {
      return null;
    }
    if (FALLBACK_PUBLIC_PATHS.has(requestedUrl.pathname)) target.pathname = requestedUrl.pathname;
    target.searchParams.set(FALLBACK_MARKER, '1');
    target.hash = '#';
    return new Response(null, {
      status: 302,
      headers: { Location: target.href, 'Referrer-Policy': 'no-referrer' },
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function navigationResponse(request, requestedUrl) {
  try {
    var response = await fetch(request);
    if (response.status < 500) return response;
  } catch {}

  if (!requestedUrl.searchParams.has(FALLBACK_MARKER)) {
    var redirect = await fallbackRedirect(requestedUrl);
    if (redirect) return redirect;
  }
  return (await caches.match(UPDATING_PAGE_URL)) || Response.error();
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate') {
    return;
  }
  var requestedUrl = new URL(request.url);
  if (requestedUrl.origin !== WORKER_URL.origin) return;
  event.respondWith(navigationResponse(request, requestedUrl));
});
