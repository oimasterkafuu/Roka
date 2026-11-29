(function () {
  'use strict';

  var browserKey = 'roka-account-device';
  var sessionKey = 'roka-account-device-session-v2';
  var opaqueValue = /^[a-f0-9]{64}$/;
  var sessionToken;
  var featureHashes;

  function hex(bytes) {
    return Array.from(bytes, function (byte) {
      return byte.toString(16).padStart(2, '0');
    }).join('');
  }

  function randomToken() {
    return hex(window.crypto.getRandomValues(new Uint8Array(32)));
  }

  async function digest(kind, value) {
    var bytes = new TextEncoder().encode('roka-account-device:' + location.origin + ':' + kind + ':' + value);
    return hex(new Uint8Array(await window.crypto.subtle.digest('SHA-256', bytes)));
  }

  async function browserToken() {
    var token = window.localStorage.getItem(browserKey);
    if (typeof token !== 'string' || !opaqueValue.test(token) || token.length !== 64) {
      token = randomToken();
      window.localStorage.setItem(browserKey, token);
      if (window.localStorage.getItem(browserKey) !== token) throw new Error('Browser storage unavailable');
    }
    return digest('browser', token);
  }

  async function sessionDigest() {
    try {
      var saved = window.sessionStorage.getItem(sessionKey);
      if (typeof saved === 'string' && saved.length === 64 && opaqueValue.test(saved)) return saved;
    } catch {}
    var token = await digest('session', randomToken());
    try {
      window.sessionStorage.setItem(sessionKey, token);
    } catch {}
    return token;
  }

  function browserVersion(agent) {
    var patterns = [
      ['edge', /Edg(?:A|iOS)?\/(\d+)/i],
      ['firefox', /(?:Firefox|FxiOS)\/(\d+)/i],
      ['chromium', /(?:Chrome|Chromium|CriOS)\/(\d+)/i],
      ['safari', /Version\/(\d+).*Safari/i],
    ];
    for (var [family, pattern] of patterns) {
      var match = agent.match(pattern);
      if (match) return [family, Math.floor(Number(match[1]) / 5) * 5];
    }
    return ['other', 0];
  }

  async function environmentHash() {
    var agent = navigator.userAgent || '';
    var platform = /Android/i.test(agent)
      ? 'android'
      : /iPhone|iPad|iPod/i.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
        ? 'ios'
        : /Windows/i.test(agent)
          ? 'windows'
          : /Macintosh/i.test(agent)
            ? 'mac'
            : /CrOS/i.test(agent)
              ? 'chromeos'
              : /Linux/i.test(agent)
                ? 'linux'
                : 'other';
    var languages = Array.from(navigator.languages || [navigator.language || ''], function (language) {
      return language.toLowerCase();
    });
    var [languageHash, timezoneHash] = await Promise.all([
      digest('languages', JSON.stringify(languages)),
      digest('timezone', Intl.DateTimeFormat().resolvedOptions().timeZone || ''),
    ]);
    return digest(
      'environment-v2',
      JSON.stringify([
        browserVersion(agent),
        platform,
        navigator.platform || '',
        languageHash,
        timezoneHash,
        [
          screen.width,
          screen.height,
          screen.orientation?.type || '',
          screen.colorDepth,
          window.devicePixelRatio,
        ],
        [navigator.hardwareConcurrency, navigator.deviceMemory, navigator.maxTouchPoints],
        [
          'WebAssembly',
          'OffscreenCanvas',
          'WebGL2RenderingContext',
          'MediaSource',
          'VideoDecoder',
          'SharedWorker',
        ].map(function (feature) {
          return feature in window;
        }),
      ]),
    );
  }

  async function renderHash() {
    var glCanvas = document.createElement('canvas');
    glCanvas.width = glCanvas.height = 1;
    var gl = glCanvas.getContext('webgl') || glCanvas.getContext('webgl2');
    if (!gl) return;
    var vendor;
    var renderer;
    try {
      var debug = gl.getExtension('WEBGL_debug_renderer_info');
      if (!debug) return;
      vendor = gl.getParameter(debug.UNMASKED_VENDOR_WEBGL);
      renderer = gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
      if (!vendor || !renderer) return;
    } finally {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }

    var canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 40;
    var context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#f7ac38';
    context.fillRect(3, 5, 127, 28);
    context.fillStyle = '#547c9d';
    context.beginPath();
    context.arc(126.25, 21.75, 11.5, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#23344e';
    context.font = '17px sans-serif';
    context.fillText('Roka 012345', 9, 25);
    var pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    var [gpuHash, canvasHash] = await Promise.all([
      digest('webgl', JSON.stringify([vendor, renderer])),
      window.crypto.subtle.digest('SHA-256', pixels),
    ]);
    return digest('render-v2', gpuHash + hex(new Uint8Array(canvasHash)));
  }

  function collectFeatures() {
    if (!featureHashes) {
      featureHashes = Promise.all([
        environmentHash().catch(function () {}),
        renderHash().catch(function () {}),
      ]);
    }
    return featureHashes;
  }

  async function observeToken() {
    try {
      return { tokenDigest: await browserToken(), scope: 'browser' };
    } catch {
      if (!sessionToken) sessionToken = sessionDigest();
      try {
        return { tokenDigest: await sessionToken, scope: 'session' };
      } catch {
        sessionToken = undefined;
        return {};
      }
    }
  }

  window.rokaObserveAccountDevice = async function () {
    if (!window.crypto?.subtle || typeof window.crypto.getRandomValues !== 'function') return;
    try {
      var [observation, [environment, render]] = await Promise.all([observeToken(), collectFeatures()]);
      if (environment) observation.environmentHash = environment;
      if (render) observation.renderHash = render;
      if (!Object.keys(observation).length) return;
      await fetch('/api/account-device/observe', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(observation),
      });
    } catch {}
  };
})();
