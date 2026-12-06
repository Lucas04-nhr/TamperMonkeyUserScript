// ==UserScript==
// @name         Bilibili Bangumi Area Unlock
// @namespace    bili-unlock-for-self-hosted-proxy
// @version      0.7.1
// @description  Send region-checked Bilibili bangumi API requests through your own reverse proxy
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/bangumi/media/*
// @icon         https://www.bilibili.com/favicon.ico
// @updateURL    https://raw.githubusercontent.com/Lucas04-nhr/TamperMonkeyUserScript/main/bili_unlock.js
// @downloadURL  https://raw.githubusercontent.com/Lucas04-nhr/TamperMonkeyUserScript/main/bili_unlock.js
// @run-at       document-start
// @sandbox      JavaScript
// @inject-into  page
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_cookie
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  // ---- Configuration -------------------------------------------------------

  // The proxy server is set from the userscript menu ("Set proxy server")
  // and stored with GM_setValue, e.g. https://proxy.example.com

  // api.bilibili.com paths whose answers depend on the requester's region.
  // Keep this list in sync with the nginx location regex.
  const PROXIED_PATHS = [
    /^\/pgc\/player\/web\/(v2\/)?playurl$/,
    /^\/pgc\/view\/web\/season$/,
    /^\/pgc\/view\/web\/ep\/list$/,
    /^\/x\/web-interface\/zone$/,
    /^\/pgc\/season\/episode\/web\/info$/,
  ];

  // www.bilibili.com pages whose HTML is rendered with the region already
  // decided (the bangumi player ships an "AreaLimitPanel" in its SSR data).
  // These pages are fetched again through the proxy and replace the original.
  const PROXIED_PAGE = /^\/bangumi\/play\//;

  const DEBUG = true;

  // ---- Helpers -------------------------------------------------------------

  const win = unsafeWindow;
  const log = (...args) => DEBUG && console.debug('[area-unlock]', ...args);

  // Normalize to "https://host[:port][/base]" without a trailing slash; empty if invalid.
  function normalizeProxy(value) {
    const v = String(value || '').trim();
    if (!v) return '';
    try {
      const u = new URL(v.includes('://') ? v : 'https://' + v);
      if (u.protocol !== 'https:') return '';
      return (u.origin + u.pathname).replace(/\/+$/, '');
    } catch (e) {
      return '';
    }
  }

  function getProxy() {
    return normalizeProxy(GM_getValue('proxy', ''));
  }

  GM_registerMenuCommand('Set proxy server', () => {
    const v = prompt('Proxy server URL (HTTPS only), e.g. https://proxy.example.com', GM_getValue('proxy', ''));
    if (v === null) return;
    const proxy = normalizeProxy(v);
    if (v.trim() && !proxy) {
      alert('Invalid URL. Use an https:// address.');
      return;
    }
    GM_setValue('proxy', proxy);
    alert(proxy ? 'Proxy set to ' + proxy + '. Reload the page.' : 'Proxy cleared. Requests will go to Bilibili directly.');
  });

  if (!getProxy()) {
    console.warn('[area-unlock] No proxy server set. Use the userscript menu: "Set proxy server".');
  }

  // Fallback only: used when GM_cookie cannot read the live cookie
  // (e.g. Violentmonkey). The prompt does not show the stored value.
  GM_registerMenuCommand('Set SESSDATA (fallback)', () => {
    const v = prompt('Paste the value of the SESSDATA cookie for bilibili.com.\nOnly needed if your userscript manager has no GM_cookie.');
    if (v !== null && v.trim()) GM_setValue('sessdata', v.trim());
  });

  GM_registerMenuCommand('Clear stored SESSDATA', () => {
    GM_deleteValue('sessdata');
    alert('Stored SESSDATA removed.');
  });

  GM_registerMenuCommand('Set proxy token', () => {
    const v = prompt('Paste the proxy token (the current value is not shown)');
    if (v !== null && v.trim()) GM_setValue('token', v.trim());
  });

  // Return the proxy URL for a request that should be proxied, otherwise null.
  function toProxyUrl(raw, method) {
    const proxy = getProxy();
    if (!proxy) return null;
    if (String(method || 'GET').toUpperCase() !== 'GET') return null;
    let u;
    try {
      u = new URL(String(raw), win.location.href);
    } catch (e) {
      return null;
    }
    if (u.hostname !== 'api.bilibili.com') return null;
    if (!PROXIED_PATHS.some((re) => re.test(u.pathname))) return null;
    return proxy + u.pathname + u.search;
  }

  // SESSDATA is HttpOnly, so it is not in document.cookie. Read the live
  // cookie with GM_cookie (Tampermonkey); fall back to a stored copy.
  function readSessdata() {
    return new Promise((resolve) => {
      const fallback = () => resolve(GM_getValue('sessdata', ''));
      if (typeof GM_cookie === 'undefined' || !GM_cookie.list) return fallback();
      try {
        GM_cookie.list({ url: 'https://www.bilibili.com/', name: 'SESSDATA' }, (cookies, error) => {
          if (!error && cookies && cookies.length) {
            log('SESSDATA read from browser cookie');
            resolve(cookies[0].value);
          } else {
            fallback();
          }
        });
      } catch (e) {
        fallback();
      }
    });
  }

  async function buildCookie() {
    const sessdata = await readSessdata();
    return [document.cookie, sessdata && 'SESSDATA=' + sessdata].filter(Boolean).join('; ');
  }

  async function proxyRequest(url) {
    const cookie = await buildCookie();
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 15000,
        headers: {
          'X-Bili-Cookie': cookie,
          'X-Proxy-Token': GM_getValue('token', ''),
        },
        onload: (r) => {
          log('proxied', url, r.status);
          resolve({ status: r.status, text: r.responseText });
        },
        onerror: reject,
        ontimeout: reject,
      });
    });
  }

  // ---- Hook fetch ----------------------------------------------------------

  const origFetch = win.fetch;
  win.fetch = function (input, init) {
    const raw = typeof input === 'string' ? input : input && (input.href || input.url);
    const method = (init && init.method) || (input && input.method) || 'GET';
    const target = raw ? toProxyUrl(raw, method) : null;
    if (!target) return origFetch.apply(this, arguments);

    return proxyRequest(target).then(
      (r) =>
        new win.Response(r.text, {
          status: r.status,
          headers: { 'Content-Type': 'application/json' },
        })
    );
  };

  // ---- Hook XMLHttpRequest -------------------------------------------------

  const XHR = win.XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;

  XHR.open = function (method, url) {
    this.__areaUnlockTarget = toProxyUrl(url, method);
    return origOpen.apply(this, arguments);
  };

  XHR.send = function () {
    const target = this.__areaUnlockTarget;
    if (!target) return origSend.apply(this, arguments);

    const xhr = this;
    const define = (key, value) =>
      Object.defineProperty(xhr, key, { configurable: true, get: () => value });
    const fire = (type) =>
      xhr.dispatchEvent(type === 'readystatechange' ? new win.Event(type) : new win.ProgressEvent(type));

    proxyRequest(target).then(
      (r) => {
        let body = r.text;
        if (xhr.responseType === 'json') {
          try {
            body = JSON.parse(r.text);
          } catch (e) {
            body = null;
          }
        }
        define('readyState', 4);
        define('status', r.status);
        define('statusText', r.status === 200 ? 'OK' : '');
        define('responseText', r.text);
        define('response', body);
        define('responseURL', target);
        xhr.getAllResponseHeaders = () => 'content-type: application/json\r\n';
        xhr.getResponseHeader = (name) =>
          String(name).toLowerCase() === 'content-type' ? 'application/json' : null;
        fire('readystatechange');
        fire('load');
        fire('loadend');
      },
      () => {
        define('readyState', 4);
        define('status', 0);
        fire('readystatechange');
        fire('error');
        fire('loadend');
      }
    );
  };

  // ---- Re-fetch the page HTML through the proxy ----------------------------
  // The hooks above stay in place: document.open() keeps the same window.
  // If anything fails, reload once without the proxy so the page still works.

  const BYPASS_KEY = 'area-unlock-bypass';

  function loadPageViaProxy() {
    const proxy = getProxy();
    if (!proxy || !PROXIED_PAGE.test(win.location.pathname)) return;

    try {
      if (sessionStorage.getItem(BYPASS_KEY)) {
        sessionStorage.removeItem(BYPASS_KEY);
        console.warn('[area-unlock] Page proxy failed last time; loading the page directly.');
        return;
      }
    } catch (e) {
      // sessionStorage unavailable: carry on
    }

    // Discard the original (region-blocked) page before any of its scripts
    // run. Do not use window.stop(): it marks the parser as aborted, and the
    // browser then ignores document.write() for the rest of this page load.
    document.open();

    const target = proxy + win.location.pathname + win.location.search;
    const fallback = (why) => {
      console.warn('[area-unlock] Page proxy failed:', why);
      try {
        sessionStorage.setItem(BYPASS_KEY, '1');
      } catch (e) {
        return;
      }
      win.location.reload();
    };

    buildCookie().then((cookie) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: target,
        timeout: 20000,
        headers: {
          'X-Bili-Cookie': cookie,
          'X-Proxy-Token': GM_getValue('token', ''),
          Accept: 'text/html',
        },
        onload: (r) => {
          const finalUrl = r.finalUrl || target;
          const isHtml = /content-type:\s*text\/html/i.test(r.responseHeaders || '');
          // A redirect away from the proxy means the token was rejected.
          if (r.status !== 200 || !isHtml || !finalUrl.startsWith(proxy)) {
            fallback('status ' + r.status + ', final URL ' + finalUrl);
            return;
          }
          log('page loaded via proxy', win.location.pathname);
          document.write(r.responseText);
          document.close();
        },
        onerror: () => fallback('network error'),
        ontimeout: () => fallback('timeout'),
      });
    });
  }

  loadPageViaProxy();
})();
