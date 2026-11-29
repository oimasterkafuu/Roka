(function () {
  'use strict';

  var browserKey = 'roka-account-device';
  var sessionKey = 'roka-account-device-session';
  var opaqueValue = /^[a-f0-9]{64}$/;
  var sessionToken;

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
    var token = randomToken();
    if (window.crypto.subtle) {
      try {
        token = await digest('session', token);
      } catch {}
    }
    try {
      window.sessionStorage.setItem(sessionKey, token);
    } catch {}
    return token;
  }

  function coarseSignal() {
    var agent = navigator.userAgent;
    var browser = /Edg/i.test(agent)
      ? 'edge'
      : /Firefox|FxiOS/i.test(agent)
        ? 'firefox'
        : /Chrome|Chromium|CriOS/i.test(agent)
          ? 'chromium'
          : /Safari/i.test(agent)
            ? 'safari'
            : 'other';
    var platform = /Android/i.test(agent)
      ? 'android'
      : /iPhone|iPad|iPod/i.test(agent)
        ? 'ios'
        : /Windows/i.test(agent)
          ? 'windows'
          : /Macintosh/i.test(agent)
            ? 'mac'
            : /Linux|CrOS/i.test(agent)
              ? 'linux'
              : 'other';
    var language = String(navigator.language || '')
      .toLowerCase()
      .split('-')[0];
    if (!/^(zh|en|es|hi|ar|fr|de|ja|pt|ru|ko|id|vi|tr|it)$/.test(language)) language = 'other';
    var timezone = Math.round(new Date().getTimezoneOffset() / 180);
    var width = Math.max(screen.width, screen.height);
    var screenBucket = width < 1000 ? 'small' : width < 1800 ? 'medium' : 'large';
    var density = devicePixelRatio >= 2 ? 'high' : 'standard';
    var cores = navigator.hardwareConcurrency || 0;
    var coreBucket = cores <= 2 ? 'small' : cores <= 8 ? 'medium' : 'large';
    return digest(
      'signal',
      [browser, platform, language, timezone, screenBucket, density, coreBucket].join('|'),
    );
  }

  window.rokaObserveAccountDevice = async function () {
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') return;
    try {
      var observation;
      if (window.crypto.subtle) {
        try {
          observation = { tokenDigest: await browserToken(), scope: 'browser' };
        } catch {}
      }
      if (!observation) {
        if (!sessionToken) sessionToken = sessionDigest();
        observation = { tokenDigest: await sessionToken, scope: 'session' };
      }
      if (window.crypto.subtle) {
        try {
          observation.signalHash = await coarseSignal();
        } catch {}
      }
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
