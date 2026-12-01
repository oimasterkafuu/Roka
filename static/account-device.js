(function () {
  'use strict';

  var browserKey = 'roka-account-device';
  var sessionKey = 'roka-account-device-session-v2';
  var opaqueValue = /^[a-f0-9]{64}$/;
  var sessionToken;
  var features;
  var publicKeyPromise;
  var envelopePrefix = new TextEncoder().encode('RDEV\x01');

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

  async function collectEnvironment() {
    var userAgent = navigator.userAgent || '';
    var platform = navigator.platform || '';
    var maxTouchPoints = navigator.maxTouchPoints;
    var os = /Android/i.test(userAgent)
      ? 'android'
      : /iPhone|iPad|iPod/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)
        ? 'ios'
        : /Windows/i.test(userAgent)
          ? 'windows'
          : /Macintosh/i.test(userAgent)
            ? 'mac'
            : /CrOS/i.test(userAgent)
              ? 'chromeos'
              : /Linux/i.test(userAgent)
                ? 'linux'
                : 'other';
    var languages = Array.from(navigator.languages || [navigator.language || '']);
    var timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    var [browserFamily, browserVersionBucket] = browserVersion(userAgent);
    var screenInfo = {
      width: screen.width,
      height: screen.height,
      orientation: screen.orientation?.type || '',
      colorDepth: screen.colorDepth,
      devicePixelRatio: window.devicePixelRatio,
    };
    var hardware = {
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      maxTouchPoints: maxTouchPoints,
    };
    var capabilities = {
      webAssembly: 'WebAssembly' in window,
      offscreenCanvas: 'OffscreenCanvas' in window,
      webgl2: 'WebGL2RenderingContext' in window,
      mediaSource: 'MediaSource' in window,
      videoDecoder: 'VideoDecoder' in window,
      sharedWorker: 'SharedWorker' in window,
    };
    var [languageHash, timezoneHash] = await Promise.all([
      digest('languages', JSON.stringify(languages.map((language) => language.toLowerCase()))),
      digest('timezone', timeZone),
    ]);
    var hash = await digest(
      'environment-v2',
      JSON.stringify([
        [browserFamily, browserVersionBucket],
        os,
        platform,
        languageHash,
        timezoneHash,
        [
          screenInfo.width,
          screenInfo.height,
          screenInfo.orientation,
          screenInfo.colorDepth,
          screenInfo.devicePixelRatio,
        ],
        [hardware.hardwareConcurrency, hardware.deviceMemory, hardware.maxTouchPoints],
        [
          capabilities.webAssembly,
          capabilities.offscreenCanvas,
          capabilities.webgl2,
          capabilities.mediaSource,
          capabilities.videoDecoder,
          capabilities.sharedWorker,
        ],
      ]),
    );
    return {
      hash: hash,
      info: {
        userAgent,
        platform,
        languages,
        timeZone,
        browserFamily,
        browserVersionBucket,
        os,
        screen: screenInfo,
        hardware,
        capabilities,
      },
    };
  }

  async function collectRender() {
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
    return {
      hash: await digest('render-v2', gpuHash + hex(new Uint8Array(canvasHash))),
      info: { vendor, renderer },
    };
  }

  function collectFeatures() {
    if (!features) {
      features = Promise.all([
        collectEnvironment().catch(function () {}),
        collectRender().catch(function () {}),
      ]);
    }
    return features;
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

  async function fetchPublicKey() {
    var response = await fetch('/api/account-device/public-key', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Device observation public key unavailable');
    var { publicKey } = await response.json();
    var spki = Uint8Array.from(atob(publicKey), (character) => character.charCodeAt(0));
    var key = await window.crypto.subtle.importKey(
      'spki',
      spki,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['wrapKey'],
    );
    if (key.algorithm.modulusLength !== 3072) throw new Error('Invalid device observation public key');
    return key;
  }

  async function encryptObservation(observation) {
    if (!publicKeyPromise) {
      publicKeyPromise = fetchPublicKey().catch((error) => {
        publicKeyPromise = undefined;
        throw error;
      });
    }
    var subtle = window.crypto.subtle;
    var iv = window.crypto.getRandomValues(new Uint8Array(12));
    var [publicKey, aesKey] = await Promise.all([
      publicKeyPromise,
      subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']),
    ]);
    var plaintext = new TextEncoder().encode(JSON.stringify(observation));
    var [wrappedKey, ciphertext] = await Promise.all([
      subtle.wrapKey('raw', aesKey, publicKey, 'RSA-OAEP'),
      subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: envelopePrefix, tagLength: 128 },
        aesKey,
        plaintext,
      ),
    ]);
    var wrappedKeyOffset = envelopePrefix.length + 2;
    var ivOffset = wrappedKeyOffset + wrappedKey.byteLength;
    var ciphertextOffset = ivOffset + iv.byteLength;
    var envelope = new Uint8Array(ciphertextOffset + ciphertext.byteLength);
    envelope.set(envelopePrefix);
    new DataView(envelope.buffer).setUint16(envelopePrefix.length, wrappedKey.byteLength);
    envelope.set(new Uint8Array(wrappedKey), wrappedKeyOffset);
    envelope.set(iv, ivOffset);
    envelope.set(new Uint8Array(ciphertext), ciphertextOffset);
    return envelope;
  }

  window.rokaObserveAccountDevice = async function () {
    if (!window.crypto?.subtle || typeof window.crypto.getRandomValues !== 'function') return;
    try {
      var [observation, [environment, render]] = await Promise.all([observeToken(), collectFeatures()]);
      if (environment || render) observation.deviceInfo = {};
      if (environment) {
        observation.environmentHash = environment.hash;
        observation.deviceInfo.environment = environment.info;
      }
      if (render) {
        observation.renderHash = render.hash;
        observation.deviceInfo.render = render.info;
      }
      if (!Object.keys(observation).length) return;
      await fetch('/api/account-device/observe', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: await encryptObservation(observation),
      });
    } catch {}
  };
})();
