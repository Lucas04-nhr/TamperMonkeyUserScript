// ==UserScript==
// @name         Bilibili Bangumi Area Unlock
// @namespace    bili-unlock-for-self-hosted-proxy
// @version      0.13.1
// @description  Send region-checked Bilibili bangumi API requests through your own reverse proxy
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/bangumi/media/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/festival/*
// @match        https://www.bilibili.com/cheese/play/*
// @match        https://www.bilibili.com/medialist/play/*
// @match        https://search.bilibili.com/*
// @match        https://www.bilibili.com/
// @match        https://www.bilibili.com/?*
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
    // Paged episode list: marks every episode "受限" for overseas IPs.
    /^\/pgc\/view\/web\/ep\/page$/,
    // Search: region-limited bangumi are left out of results for overseas IPs.
    /^\/x\/web-interface\/(wbi\/)?search\/(all\/v2|type)$/,
  ];

  // Pages whose HTML is rendered with the region already decided: the
  // bangumi player ships an "AreaLimitPanel" in its SSR data, and the search
  // page ships its first results. These pages are fetched again through the
  // proxy and replace the original. `prefix` is the path on the proxy that
  // nginx maps to that host.
  const PROXIED_PAGES = [
    { host: 'www.bilibili.com', path: /^\/bangumi\/play\//, prefix: '' },
    { host: 'search.bilibili.com', path: /^\//, prefix: '/search-page' },
  ];

  const DEBUG = true;

  // ---- Helpers -------------------------------------------------------------

  const win = unsafeWindow;
  const log = (...args) => DEBUG && console.debug('[area-unlock]', ...args);

  // Decision trail kept in sessionStorage: console output from the start of
  // a page load is easily lost, this survives reloads within the tab.
  const T0 = performance.now();
  function trace(msg) {
    if (!DEBUG) return;
    try {
      const a = JSON.parse(sessionStorage.getItem('area-unlock-trace') || '[]');
      a.push(Math.round(performance.now()) + 'ms ' + msg);
      sessionStorage.setItem('area-unlock-trace', JSON.stringify(a.slice(-30)));
    } catch (e) {
      // ignore
    }
  }
  trace('start ' + location.pathname + ' readyState=' + document.readyState + ' scripts=' + document.scripts.length);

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

  // ---- Direct route check ---------------------------------------------------
  // If the browser already reaches Bilibili from a mainland IP (e.g. a proxy
  // rule sends api/www.bilibili.com through a server in China), this script
  // must not proxy anything: rebuilding a page that already came from China
  // breaks it. The last result is kept so the next page can decide at once;
  // every page checks again and reloads if the route has changed.

  const ROUTE_KEY = 'directRoute'; // { mainland: boolean, at: ms }
  const cachedRoute = GM_getValue(ROUTE_KEY, null);
  let directMainland = !!(cachedRoute && cachedRoute.mainland);

  // Resolves true (mainland), false (not mainland) or null (check failed).
  function checkDirectRoute() {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: 'https://api.bilibili.com/x/web-interface/zone',
        anonymous: true,
        nocache: true,
        timeout: 5000,
        onload: (r) => {
          let d = null;
          try {
            const j = JSON.parse(r.responseText);
            if (j && j.code === 0) d = j.data;
          } catch (e) {
            // not JSON
          }
          if (!d) return resolve(null);
          const mainland = d.country_code === 86 && !/香港|澳门|澳門|台湾|台灣/.test(d.province || '');
          GM_setValue(ROUTE_KEY, { mainland, at: Date.now() });
          directMainland = mainland;
          trace('route check: ' + d.country + ' mainland=' + mainland);
          log('direct route:', d.country, d.province || '', mainland ? '-> mainland, proxy not used' : '-> not mainland, proxy used');
          resolve(mainland);
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });
  }

  const routeCheck = checkDirectRoute();

  // Return the proxy URL for a request that should be proxied, otherwise null.
  function toProxyUrl(raw, method) {
    const proxy = getProxy();
    if (!proxy || directMainland) return null;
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
        nocache: true,
        headers: {
          'X-Bili-Cookie': cookie,
          'X-Proxy-Token': GM_getValue('token', ''),
        },
        onload: (r) => {
          // Only a JSON answer from the proxy itself counts. A redirect away
          // from it (nginx refuses paths it does not know, or the token) or
          // any other answer means: send the request directly instead.
          const finalUrl = r.finalUrl || url;
          const isJson = /content-type:\s*application\/json/i.test(r.responseHeaders || '');
          if (r.status !== 200 || !isJson || !finalUrl.startsWith(getProxy())) {
            console.warn('[area-unlock] Proxy refused', url, '- status', r.status, '- sending directly');
            reject(new Error('proxy refused'));
            return;
          }
          log('proxied', url, r.status);
          resolve({ status: r.status, text: r.responseText });
        },
        onerror: reject,
        ontimeout: reject,
      });
    });
  }


  // ---- CDN switching -------------------------------------------------------
  // Host list and rewrite rules follow PiliPlus (lib/models/common/video/
  // cdn_type.dart and lib/utils/video_utils.dart).

  const CDN_HOSTS = [
    ['upos-sz-mirrorali.bilivideo.com', 'ali（阿里云）'],
    ['upos-sz-mirroralib.bilivideo.com', 'alib（阿里云）'],
    ['upos-sz-mirroralio1.bilivideo.com', 'alio1（阿里云）'],
    ['upos-sz-mirrorcos.bilivideo.com', 'cos（腾讯云）'],
    ['upos-sz-mirrorcosb.bilivideo.com', 'cosb（腾讯云，VOD 加速）'],
    ['upos-sz-mirrorcoso1.bilivideo.com', 'coso1（腾讯云）'],
    ['upos-sz-mirrorhw.bilivideo.com', 'hw（华为云）'],
    ['upos-sz-mirrorhwb.bilivideo.com', 'hwb（华为云）'],
    ['upos-sz-mirrorhwo1.bilivideo.com', 'hwo1（华为云）'],
    ['upos-sz-mirror08c.bilivideo.com', '08c（华为云）'],
    ['upos-sz-mirror08h.bilivideo.com', '08h（华为云）'],
    ['upos-sz-mirror08ct.bilivideo.com', '08ct（华为云）'],
    ['upos-tf-all-hw.bilivideo.com', 'tf_hw（华为云）'],
    ['upos-tf-all-tx.bilivideo.com', 'tf_tx（腾讯云）'],
    ['upos-hz-mirrorakam.akamaized.net', 'akamai（Akamai 海外）'],
    ['upos-sz-mirroraliov.bilivideo.com', 'aliov（阿里云海外）'],
    ['upos-sz-mirrorcosov.bilivideo.com', 'cosov（腾讯云海外）'],
    ['upos-sz-mirrorhwov.bilivideo.com', 'hwov（华为云海外）'],
    ['cn-hk-eq-bcache-01.bilivideo.com', 'hk_bcache（B站香港）'],
  ];
  const AKAMAI_HOST = 'upos-hz-mirrorakam.akamaized.net';
  const PROXY_TF_HOST = 'proxy-tf-all-ws.bilivideo.com';

  // Mirror URLs whose host can be swapped. Akamai is left out: its URLs carry
  // their own signature, so swapping to or from it gives HTTP 403.
  const MIRROR_RE =
    /^https?:\/\/(?:upos-\w+-(?!302)\w+|(?:upos|proxy)-tf-[^/]+)\.bilivideo\.com\/upgcxcode/;
  const MCDN_TF_RE =
    /^https?:\/\/(?:(?:\d{1,3}\.){3}\d{1,3}|[^/]+\.mcdn\.bilivideo\.(?:com|cn|net))(?::\d{1,5})?\/v\d\/resource/;

  // api.bilibili.com endpoints that return play URLs.
  const PLAYURL_PATHS = [
    /^\/x\/player\/wbi\/playurl$/,
    /^\/x\/player\/playurl$/,
    /^\/pgc\/player\/web\/(v2\/)?playurl$/,
    /^\/pugv\/player\/web\/playurl$/,
  ];

  const CDN_TEST_TTL = 12 * 3600 * 1000; // re-test after 12 hours
  const CDN_TEST_BYTES = 2 * 1024 * 1024; // bytes requested per host
  const CDN_TEST_MIN_BYTES = 256 * 1024; // below this after the first byte: failed
  const CDN_TEST_TIMEOUT = 6000; // ms per host

  // Play URLs differ by where they were requested from: pages loaded through
  // the proxy get URLs signed for mainland China, other pages get overseas
  // URLs (which can include Akamai). The fastest host differs, so each kind
  // keeps its own test result.
  let pageViaProxy = false;
  const cdnContext = () => (pageViaProxy || directMainland ? 'mainland' : 'overseas');
  const CONTEXT_LABEL = { mainland: '大陆地址', overseas: '海外地址' };

  // Mode: 'auto' (fastest from the local test), 'original' (no change) or a host.
  const getCdnMode = () => GM_getValue('cdnMode', 'auto');
  const getCdnTest = () => GM_getValue('cdnTest:' + cdnContext(), null);

  function cdnTestFresh() {
    const t = getCdnTest();
    return !!(t && t.best && Date.now() - t.at < CDN_TEST_TTL);
  }

  // The host to switch to now, or null to keep Bilibili's URLs.
  function targetHost() {
    const mode = getCdnMode();
    if (mode === 'original') return null;
    if (mode !== 'auto') return mode;
    if (!cdnTestFresh()) return null;
    const best = getCdnTest().best;
    return best === 'original' ? null : best;
  }

  function hostOf(url) {
    try {
      return new URL(url).host;
    } catch (e) {
      return '';
    }
  }

  function withHost(url, host) {
    const u = new URL(url);
    u.protocol = 'https:';
    u.hostname = host;
    u.port = ''; // MCDN URLs use their own port (e.g. :4483)
    return u.href;
  }

  // Choose the URL to play from one stream's URL list (PiliPlus getCdnUrl).
  function pickUrl(urls, host) {
    if (host === AKAMAI_HOST) return urls.find((u) => hostOf(u) === AKAMAI_HOST) || null;
    let mcdnUpgcxcode = null;
    let mcdnTf = null;
    for (const url of urls) {
      if (MIRROR_RE.test(url) && !/[?&]os=mcdn(?:&|$)/.test(url)) return withHost(url, host);
      if (MCDN_TF_RE.test(url)) {
        mcdnTf = mcdnTf || url;
        continue;
      }
      if (url.includes('/upgcxcode/') && hostOf(url) !== AKAMAI_HOST) {
        mcdnUpgcxcode = mcdnUpgcxcode || url;
      }
    }
    if (mcdnUpgcxcode) return withHost(mcdnUpgcxcode, host);
    if (mcdnTf) return 'https://' + PROXY_TF_HOST + '/?url=' + encodeURIComponent(mcdnTf);
    return null;
  }

  // Rewrite one stream; the original URLs stay as backups.
  function rewriteStream(item, host, urlKey, backupKeys) {
    const main = item[urlKey];
    if (typeof main !== 'string') return 0;
    const backupKey = backupKeys.find((k) => Array.isArray(item[k])) || backupKeys[0];
    const urls = [main, ...(Array.isArray(item[backupKey]) ? item[backupKey] : [])];
    const next = pickUrl(urls, host);
    if (!next || next === main) return 0;
    const backups = [...new Set(urls.filter((u) => u !== next))];
    for (const k of ['baseUrl', 'base_url', 'url']) if (k in item) item[k] = next;
    item[backupKey] = backups;
    if (backupKey === 'backupUrl' && 'backup_url' in item) item.backup_url = backups;
    if (backupKey === 'backup_url' && 'backupUrl' in item) item.backupUrl = backups;
    return 1;
  }

  // Walk any play-info object (video, bangumi, course, SSR) and rewrite
  // every DASH and FLV stream. Returns the number of streams changed.
  function transformPlayInfo(obj, host) {
    let changed = 0;
    const seen = new Set();
    const dashItem = (i) => {
      if (!i || typeof i !== 'object') return;
      if (!cdnSample && typeof (i.baseUrl || i.base_url) === 'string') {
        cdnSample = [i.baseUrl || i.base_url, ...(i.backupUrl || i.backup_url || [])];
      }
      if (host) changed += rewriteStream(i, host, 'baseUrl' in i ? 'baseUrl' : 'base_url', ['backupUrl', 'backup_url']);
    };
    const durlItem = (i) => {
      if (i && typeof i === 'object' && host) changed += rewriteStream(i, host, 'url', ['backup_url', 'backupUrl']);
    };
    const walk = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 8 || seen.has(o)) return;
      seen.add(o);
      if (o.dash && typeof o.dash === 'object') {
        const d = o.dash;
        // Video first, so the speed-test sample is a video stream.
        (d.video || []).forEach(dashItem);
        (d.audio || []).forEach(dashItem);
        ((d.dolby && d.dolby.audio) || []).forEach(dashItem);
        if (d.flac && d.flac.audio) dashItem(d.flac.audio);
      }
      if (Array.isArray(o.durl)) o.durl.forEach(durlItem);
      if (Array.isArray(o.durls)) o.durls.forEach((x) => x && Array.isArray(x.durl) && x.durl.forEach(durlItem));
      for (const k in o) if (k !== 'dash') walk(o[k], depth + 1);
    };
    walk(obj, 0);
    if (cdnSample) scheduleCdnTest();
    return changed;
  }

  function transformPlayInfoText(text) {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      return text;
    }
    const n = transformPlayInfo(obj, targetHost());
    if (!n) return text;
    log('CDN: switched', n, 'streams to', targetHost());
    return JSON.stringify(obj);
  }

  function isPlayurl(raw) {
    try {
      const u = new URL(String(raw), win.location.href);
      return u.hostname === 'api.bilibili.com' && PLAYURL_PATHS.some((re) => re.test(u.pathname));
    } catch (e) {
      return false;
    }
  }

  // Play info embedded in page HTML or inline scripts (window.__playinfo__,
  // playurlSSRData). Only the main URL of each stream is rewritten; backup
  // URLs keep Bilibili's hosts so the player can still fall back.
  const SLASH = '(?:/|\\\\/|\\\\u002[Ff])';
  const MAIN_URL_IN_TEXT_RE = new RegExp(
    '("(?:baseUrl|base_url|url)"\\s*:\\s*"https?:' + SLASH + SLASH + ')' +
      '((?:upos-\\w+-(?!302)\\w+|(?:upos|proxy)-tf-[\\w-]+)\\.bilivideo\\.com)' +
      '(?=' + SLASH + 'upgcxcode)',
    'g'
  );
  const SAMPLE_IN_TEXT_RE = /"(?:baseUrl|base_url)"\s*:\s*"(https?:[^"]+?upgcxcode[^"]*)"/;

  function decodeJsonUrl(s) {
    return s.replace(/\\u002[Ff]/g, '/').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  }

  function transformPlayInfoInText(text) {
    if (!cdnSample) {
      const m = text.match(SAMPLE_IN_TEXT_RE);
      if (m) {
        cdnSample = [decodeJsonUrl(m[1])];
        scheduleCdnTest();
      }
    }
    const host = targetHost();
    if (!host || host === AKAMAI_HOST) return text;
    return text.replace(MAIN_URL_IN_TEXT_RE, (all, prefix) => prefix + host);
  }

  // Rewrite inline scripts of a normally loaded page before they run. The
  // parser runs pending observer callbacks before executing each inline
  // script, so the changed text is what executes.
  function watchInlineScripts() {
    const fix = (el) => {
      if (!el || el.tagName !== 'SCRIPT' || el.src) return;
      const text = el.textContent;
      if (!text || !text.includes('upgcxcode')) return;
      const next = transformPlayInfoInText(text);
      if (next !== text) {
        el.textContent = next;
        log('CDN: rewrote embedded play info to', targetHost());
      }
    };
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.target && r.target.tagName === 'SCRIPT') fix(r.target);
        r.addedNodes.forEach(fix);
      }
    }).observe(document, { childList: true, subtree: true });
  }

  // ---- Local speed test ----------------------------------------------------

  let cdnSample = null; // URL list of one real stream, used for the test
  let cdnTestRunning = false;
  let cdnTestTimer = null;
  let cdnStatusListener = null;

  let cdnWaitingForPause = false;

  const playingVideo = () =>
    [...document.querySelectorAll('video')].find((v) => !v.paused && !v.ended && v.readyState > 2);

  function scheduleCdnTest(force) {
    if (cdnTestRunning || cdnTestTimer || !cdnSample) return;
    if (!force && (getCdnMode() !== 'auto' || cdnTestFresh())) return;
    if (force) {
      cdnTestTimer = setTimeout(runCdnTest, 0);
      return;
    }
    // Let the page settle, then test only while no video is playing, so the
    // player's own downloads do not share the bandwidth with the test.
    cdnTestTimer = setTimeout(() => {
      cdnTestTimer = null;
      const v = playingVideo();
      if (!v) {
        runCdnTest();
        return;
      }
      if (cdnWaitingForPause) return;
      cdnWaitingForPause = true;
      notifyCdnStatus();
      v.addEventListener(
        'pause',
        () => {
          cdnWaitingForPause = false;
          scheduleCdnTest();
        },
        { once: true }
      );
    }, 5000);
  }

  // Throughput from the first byte on, so connection setup and the round
  // trip to far-away hosts do not count as slow bandwidth.
  async function measure(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CDN_TEST_TIMEOUT);
    let tFirst = 0;
    let tLast = 0;
    let bytes = 0;
    try {
      const res = await origFetch.call(win, url, {
        headers: { Range: 'bytes=0-' + (CDN_TEST_BYTES - 1) },
        signal: ctrl.signal,
        cache: 'no-store',
        credentials: 'omit',
      });
      if (!res.ok) return 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const now = performance.now();
        if (!tFirst) {
          tFirst = now; // bytes of the first chunk are not counted
        } else {
          bytes += value.length;
        }
        tLast = now;
        if (bytes >= CDN_TEST_BYTES) {
          reader.cancel().catch(() => {});
          break;
        }
      }
    } catch (e) {
      // Timed out or failed: keep whatever was downloaded so far.
    } finally {
      clearTimeout(timer);
    }
    const seconds = (tLast - tFirst) / 1000;
    return bytes >= CDN_TEST_MIN_BYTES && seconds > 0 ? bytes / seconds : 0;
  }

  async function runCdnTest() {
    cdnTestTimer = null;
    if (cdnTestRunning || !cdnSample) return;
    cdnTestRunning = true;
    notifyCdnStatus();

    // The original URL is a candidate too: if it wins, nothing is changed.
    const original = cdnSample[0];
    const candidates = [['original', original]];
    for (const [host] of CDN_HOSTS) {
      const url = pickUrl(cdnSample, host);
      if (url) candidates.push([host, url]);
    }

    const results = {};
    for (const [key, url] of candidates) {
      results[key] = Math.round(await measure(url));
      log('CDN test', key, (results[key] / 1048576).toFixed(2), 'MB/s');
    }
    let best = 'original';
    for (const key in results) if (results[key] > results[best]) best = key;
    if (!results[best]) best = 'original';

    GM_setValue('cdnTest:' + cdnContext(), { at: Date.now(), best, results });
    log('CDN test done, fastest:', best);
    cdnTestRunning = false;
    notifyCdnStatus();
  }

  // ---- Settings in the player ----------------------------------------------
  // Added to the player's "更多播放设置" panel, like Bilibili Video CDN Switcher.

  const UI_ID = 'area-unlock-cdn';

  function speedText(bps) {
    return bps ? (bps / 1048576).toFixed(1) + ' MB/s' : '失败';
  }

  function cdnLabel(host) {
    if (host === 'original') return 'B站原始地址';
    const e = CDN_HOSTS.find(([h]) => h === host);
    return e ? e[1] : host;
  }

  function statusText() {
    const mode = getCdnMode();
    const t = getCdnTest();
    const ctx = CONTEXT_LABEL[cdnContext()] + '：';
    if (cdnTestRunning) return ctx + '正在测速…';
    if (mode === 'original') return '不修改 B站返回的地址';
    if (mode !== 'auto') return '固定使用 ' + cdnLabel(mode);
    if (cdnWaitingForPause) return ctx + '视频暂停后开始测速，本次使用 B站原始地址';
    if (!cdnTestFresh()) return ctx + (cdnSample ? '尚未测速，本次使用 B站原始地址' : '等待播放地址后自动测速');
    const time = new Date(t.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return ctx + '最快 ' + cdnLabel(t.best) + '（' + speedText(t.results[t.best]) + '，' + time + ' 测速）';
  }

  function notifyCdnStatus() {
    if (cdnStatusListener) cdnStatusListener();
  }

  function buildCdnSettings() {
    const wrap = document.createElement('div');
    wrap.id = UI_ID;
    wrap.style.cssText = 'padding:2px 0 8px;font-size:12px;';

    const title = document.createElement('div');
    title.className = 'bpx-player-ctrl-setting-others-title';
    title.textContent = '视频 CDN';

    const select = document.createElement('select');
    select.style.cssText =
      'width:100%;height:24px;margin:4px 0;padding:0 4px;border:none;border-radius:4px;' +
      'background:rgba(255,255,255,.12);color:inherit;font-size:12px;outline:none;';
    const options = [['auto', '自动（本地测速最快）'], ['original', 'B站原始地址（不修改）'], ...CDN_HOSTS];
    for (const [value, label] of options) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      o.style.color = '#000';
      select.appendChild(o);
    }
    select.value = getCdnMode();

    const status = document.createElement('div');
    status.style.cssText = 'opacity:.7;line-height:18px;';

    const retest = document.createElement('span');
    retest.textContent = '重新测速';
    retest.style.cssText = 'color:#00aeec;cursor:pointer;';

    const hint = document.createElement('div');
    hint.style.cssText = 'opacity:.7;line-height:18px;';

    const refresh = () => {
      status.textContent = statusText();
      retest.style.display = cdnSample && !cdnTestRunning ? '' : 'none';
      if (getCdnMode() === 'auto' && cdnTestFresh()) {
        const r = getCdnTest().results;
        status.title = Object.keys(r)
          .sort((a, b) => r[b] - r[a])
          .map((k) => cdnLabel(k) + '：' + speedText(r[k]))
          .join('\n');
      } else {
        status.title = '';
      }
    };
    cdnStatusListener = refresh;

    select.addEventListener('change', () => {
      GM_setValue('cdnMode', select.value);
      hint.textContent = '已保存。下次加载播放地址时生效，刷新页面可立即生效。';
      if (select.value === 'auto') scheduleCdnTest();
      refresh();
    });
    retest.addEventListener('click', () => {
      hint.textContent =
        (playingVideo() ? '建议先暂停视频再测速，结果更准。' : '') + '测速完成后，刷新页面即可使用新结果。';
      scheduleCdnTest(true);
    });
    // Keep the player's keyboard shortcuts and click handlers out of the way.
    for (const type of ['keydown', 'keyup', 'click', 'mousedown', 'wheel']) {
      wrap.addEventListener(type, (e) => e.stopPropagation());
    }

    wrap.append(title, select, status, retest, hint);
    refresh();
    return wrap;
  }

  // The player can rebuild its settings panel (episode switch, page change),
  // so check now and then and add the settings again when missing.
  function keepCdnSettings() {
    setInterval(() => {
      const panel = document.querySelector('#bilibili-player .bpx-player-ctrl-setting-others');
      if (panel && !panel.querySelector('#' + UI_ID)) panel.appendChild(buildCdnSettings());
    }, 1500);
  }

  // ---- Hook fetch ----------------------------------------------------------

  const origFetch = win.fetch;
  win.fetch = function (input, init) {
    const raw = typeof input === 'string' ? input : input && (input.href || input.url);
    const method = (init && init.method) || (input && input.method) || 'GET';
    const target = raw ? toProxyUrl(raw, method) : null;
    const playurl = !!raw && isPlayurl(raw);

    const self = this;
    const args = arguments;
    if (target) {
      return proxyRequest(target).then(
        (r) =>
          new win.Response(playurl ? transformPlayInfoText(r.text) : r.text, {
            status: r.status,
            headers: { 'Content-Type': 'application/json' },
          }),
        () => fetchDirect(self, args, playurl)
      );
    }
    return fetchDirect(self, args, playurl);
  };

  function fetchDirect(self, args, playurl) {
    if (!playurl) return origFetch.apply(self, args);

    // Not proxied, but a play URL response: switch its CDN.
    return origFetch.apply(self, args).then(async (res) => {
      try {
        const text = await res.clone().text();
        const next = transformPlayInfoText(text);
        if (next === text) return res;
        const headers = new win.Headers(res.headers);
        headers.delete('content-length');
        headers.delete('content-encoding');
        return new win.Response(next, { status: res.status, statusText: res.statusText, headers });
      } catch (e) {
        return res;
      }
    });
  }

  // ---- Hook XMLHttpRequest -------------------------------------------------

  const XHR = win.XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;

  XHR.open = function (method, url) {
    this.__areaUnlockTarget = toProxyUrl(url, method);
    this.__areaUnlockUrl = url;
    // Play URL responses that are not proxied are rewritten in the getters below.
    this.__cdnPlayurl = !this.__areaUnlockTarget && isPlayurl(url);
    this.__cdnText = undefined;
    this.__cdnJsonDone = false;
    return origOpen.apply(this, arguments);
  };

  const responseTextDesc = Object.getOwnPropertyDescriptor(XHR, 'responseText');
  const responseDesc = Object.getOwnPropertyDescriptor(XHR, 'response');

  Object.defineProperty(XHR, 'responseText', {
    configurable: true,
    enumerable: true,
    get() {
      const v = responseTextDesc.get.call(this);
      if (!this.__cdnPlayurl || this.readyState !== 4 || typeof v !== 'string') return v;
      if (this.__cdnText === undefined) this.__cdnText = transformPlayInfoText(v);
      return this.__cdnText;
    },
  });

  Object.defineProperty(XHR, 'response', {
    configurable: true,
    enumerable: true,
    get() {
      const v = responseDesc.get.call(this);
      if (!this.__cdnPlayurl || this.readyState !== 4) return v;
      if (this.responseType === '' || this.responseType === 'text') return this.responseText;
      if (this.responseType === 'json' && v && typeof v === 'object' && !this.__cdnJsonDone) {
        this.__cdnJsonDone = true;
        const n = transformPlayInfo(v, targetHost());
        if (n) log('CDN: switched', n, 'streams to', targetHost());
      }
      return v;
    },
  });

  XHR.send = function () {
    const target = this.__areaUnlockTarget;
    if (!target) return origSend.apply(this, arguments);

    const xhr = this;
    const sendArgs = arguments;
    const define = (key, value) =>
      Object.defineProperty(xhr, key, { configurable: true, get: () => value });
    const fire = (type) =>
      xhr.dispatchEvent(type === 'readystatechange' ? new win.Event(type) : new win.ProgressEvent(type));

    proxyRequest(target).then(
      (r) => {
        if (isPlayurl(target.replace(getProxy(), 'https://api.bilibili.com'))) r.text = transformPlayInfoText(r.text);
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
        // Proxy refused or failed: send the original request after all.
        xhr.__cdnPlayurl = isPlayurl(xhr.__areaUnlockUrl);
        origSend.apply(xhr, sendArgs);
      }
    );
  };

  // ---- Re-fetch the page HTML through the proxy ----------------------------
  // The hooks above stay in place: document.open() keeps the same window.
  // If anything fails, reload once without the proxy so the page still works.

  const BYPASS_KEY = 'area-unlock-bypass';

  // On a fast reload (page served partly from the HTTP cache) the userscript
  // manager can start this script after the page's own inline scripts. The
  // region-blocked page is then already running and cannot be replaced safely.
  function pageScriptsRan() {
    if (document.readyState !== 'loading') return true;
    // Only Bilibili's own scripts count; other extensions inject their own.
    const runs = (s) => !s.type || /javascript|module/i.test(s.type);
    const ownInline = /__OGV_|__I18N_CONFIG__|webAbTest|playurlSSRData|__INITIAL_STATE__|__NEXT_DATA__|__MIRROR_CONFIG__/;
    return [...document.scripts].some(
      (s) => runs(s) && (s.src ? /\.(?:hdslb|bilibili)\.com\//.test(s.src) : ownInline.test(s.textContent))
    );
  }

  function loadPageViaProxy() {
    const proxy = getProxy();
    const page = PROXIED_PAGES.find(
      (p) => p.host === win.location.hostname && p.path.test(win.location.pathname)
    );
    if (!proxy || !page) return;
    trace('page: cachedMainland=' + directMainland + ' scriptsRan=' + pageScriptsRan());

    if (directMainland) {
      // Load the page normally. If the route is no longer mainland, this
      // page is region-blocked: reload, and the next load uses the proxy.
      routeCheck.then((mainland) => {
        trace('normal load, check said ' + mainland);
        if (mainland === false) {
          log('direct route is no longer mainland; reloading through the proxy');
          win.location.reload();
        }
      });
      return;
    }

    if (pageScriptsRan()) {
      // Reloading does not help: the next normal load is just as fast.
      trace('late, page not proxied');
      console.warn(
        '[area-unlock] Script started after the page scripts; page not proxied. ' +
          'Set Tampermonkey > Settings (Advanced) > Content Script API to "UserScripts API Dynamic", ' +
          'or hard reload (Cmd+Shift+R).'
      );
      return;
    }

    try {
      if (sessionStorage.getItem(BYPASS_KEY)) {
        sessionStorage.removeItem(BYPASS_KEY);
        console.warn('[area-unlock] Page proxy failed last time; loading the page directly.');
        return;
      }
    } catch (e) {
      // sessionStorage unavailable: carry on
    }

    pageViaProxy = true;
    trace('document.open');

    // Discard the original (region-blocked) page before any of its scripts
    // run. Do not use window.stop(): it marks the parser as aborted, and the
    // browser then ignores document.write() for the rest of this page load.
    document.open();

    const target = proxy + page.prefix + win.location.pathname + win.location.search;
    const fallback = (why) => {
      console.warn('[area-unlock] Page proxy failed:', why);
      trace('page proxy failed: ' + why);
      pageViaProxy = false;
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
        nocache: true,
        headers: {
          'X-Bili-Cookie': cookie,
          'X-Proxy-Token': GM_getValue('token', ''),
          Accept: 'text/html',
        },
        onload: async (r) => {
          // The route check runs at the same time and is normally done first.
          if ((await routeCheck) === true) {
            log('direct route is mainland; loading the page without the proxy');
            pageViaProxy = false;
            win.location.reload();
            return;
          }
          const finalUrl = r.finalUrl || target;
          const isHtml = /content-type:\s*text\/html/i.test(r.responseHeaders || '');
          // A redirect away from the proxy means the token was rejected.
          if (r.status !== 200 || !isHtml || !finalUrl.startsWith(proxy)) {
            fallback('status ' + r.status + ', final URL ' + finalUrl);
            return;
          }
          log('page loaded via proxy', win.location.pathname);
          trace('written via proxy, ' + r.responseText.length + ' bytes, areaLimit=' + /AreaLimit/.test(r.responseText));
          document.write(transformPlayInfoInText(r.responseText));
          document.close();
        },
        onerror: () => fallback('network error'),
        ontimeout: () => fallback('timeout'),
      });
    });
  }

  // ---- BewlyCat search page -------------------------------------------------
  // BewlyCat shows its own search results at www.bilibili.com/?page=SearchResults
  // and fetches them from its extension background, out of reach of this
  // script, so region-limited bangumi and films are missing there. Offer links
  // to Bilibili's own search page, which this script does proxy.

  const BEWLY_BAR_ID = 'area-unlock-search-links';
  // BewlyCat's category tabs; the links go right below them.
  const BEWLY_TABS_SELECTOR = '.search-category-control.bew-segment-control';

  // BewlyCat may render inside a shadow root, so look there too.
  function findDeep(selector, root = document) {
    const hit = root.querySelector(selector);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) {
        const found = findDeep(selector, el.shadowRoot);
        if (found) return found;
      }
    }
    return null;
  }
  const SEARCH_LINKS = [
    ['番剧', 'bangumi'],
    ['影视', 'pgc'],
    ['综合', 'all'],
  ];

  function bewlySearchKeyword() {
    if (win.location.hostname !== 'www.bilibili.com' || win.location.pathname !== '/') return '';
    const q = new URLSearchParams(win.location.search);
    return q.get('page') === 'SearchResults' ? (q.get('keyword') || '').trim() : '';
  }

  function buildSearchLinks() {
    const bar = document.createElement('div');
    bar.id = BEWLY_BAR_ID;
    bar.style.cssText =
      'display:flex;align-items:center;gap:6px;width:fit-content;margin:8px 0 0;' +
      'font:13px/1.4 system-ui,-apple-system,sans-serif;color:inherit;';
    const label = document.createElement('span');
    label.textContent = '在 B站搜索页打开：';
    label.style.opacity = '.7';
    bar.appendChild(label);
    for (const [text, type] of SEARCH_LINKS) {
      const a = document.createElement('a');
      a.textContent = text;
      a.dataset.type = type;
      a.target = '_blank';
      a.rel = 'noopener';
      a.style.cssText =
        'padding:2px 10px;border-radius:999px;background:#00aeec;color:#fff;text-decoration:none;cursor:pointer;';
      bar.appendChild(a);
    }
    return bar;
  }

  let searchBar = null;

  // BewlyCat is a single-page app: watch the address instead of page loads.
  function keepBewlySearchLinks() {
    if (win.location.hostname !== 'www.bilibili.com' || win.location.pathname !== '/') return;
    setInterval(() => {
      const keyword = bewlySearchKeyword();
      if (!keyword) {
        if (searchBar) searchBar.remove();
        return;
      }
      // Only search the page (shadow roots included) while on search results.
      const tabs = findDeep(BEWLY_TABS_SELECTOR);
      if (!tabs) return;
      if (!searchBar) searchBar = buildSearchLinks();
      const bar = searchBar;
      // BewlyCat re-renders its tabs; keep the links right after them.
      if (tabs.nextElementSibling !== bar) tabs.after(bar);
      for (const a of bar.querySelectorAll('a')) {
        a.href =
          'https://search.bilibili.com/' + a.dataset.type + '?keyword=' + encodeURIComponent(keyword);
      }
    }, 800);
  }

  // Page proxy first: it decides which kind of play URLs this page gets.
  loadPageViaProxy();
  watchInlineScripts();
  keepCdnSettings();
  keepBewlySearchLinks();
})();
