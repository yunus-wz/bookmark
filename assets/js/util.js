/* global window */
(function (global) {
  'use strict';

  var U = {};

  /* ---------------- 基础工具 ---------------- */

  U.uid = function () {
    return 'b_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  };

  U.escapeHtml = function (s) {
    if (s === null || s === undefined) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  U.debounce = function (fn, wait) {
    var t = null;
    return function () {
      var self = this;
      var args = arguments;
      if (t) clearTimeout(t);
      t = setTimeout(function () {
        t = null;
        fn.apply(self, args);
      }, wait || 200);
    };
  };

  /* ---------------- URL 处理 ---------------- */

  var TRACKING_PREFIX = /^(utm_|ref_|spm|from|share_|igshid|fbclid|gclid|_ga|source$)/i;

  /**
   * 补全协议：把 "example.com/a" 变成 "https://example.com/a"
   * 返回 null 表示无法识别为链接
   */
  U.normalizeInputUrl = function (raw) {
    if (!raw) return null;
    var s = String(raw).trim();
    if (!s) return null;
    // 去掉首尾的 <> 包裹与中文全角括号
    s = s.replace(/^[<（(【\s]+|[>)）】\s]+$/g, '');
    if (!s) return null;
    // URL 里不允许空白，粘贴时容易带进来（例如 "https:// example.com"）
    s = s.replace(/\s+/g, '');
    if (!s) return null;
    // 已经是协议开头（http/https/ftp/mailto 等）
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) || /^(mailto|javascript|chrome|edge|file):/i.test(s)) {
      return s;
    }
    // 形如 //example.com
    if (s.indexOf('//') === 0) return 'https:' + s;
    // 看起来像个域名
    if (/^[a-zA-Z0-9][a-zA-Z0-9.-]*(\.[a-zA-Z]{2,}|:\d+)([/?#].*)?$/.test(s)) {
      return 'https://' + s;
    }
    return null;
  };

  /**
   * 归一化 URL，用于去重比较。
   * 去掉协议、www、末尾斜杠、追踪参数、hash、默认端口，统一小写 host。
   */
  U.dedupeKey = function (raw) {
    var url = U.normalizeInputUrl(raw);
    if (!url) return '';
    var lower = url.toLowerCase();
    // 统一协议
    lower = lower.replace(/^https?:\/\//, '').replace(/^\/\//, '');
    // 拆 hash / query
    var hashIndex = lower.indexOf('#');
    if (hashIndex > -1) lower = lower.slice(0, hashIndex);
    var qIndex = lower.indexOf('?');
    var path = lower;
    var query = '';
    if (qIndex > -1) {
      path = lower.slice(0, qIndex);
      query = lower.slice(qIndex + 1);
    }
    // 去默认端口与 www
    var slashIndex = path.indexOf('/');
    var host = slashIndex > -1 ? path.slice(0, slashIndex) : path;
    var rest = slashIndex > -1 ? path.slice(slashIndex) : '';
    host = host.replace(/^www\./, '').replace(/:80$/, '').replace(/:443$/, '');
    // 追踪参数过滤
    if (query) {
      query = query
        .split('&')
        .filter(function (kv) {
          if (!kv) return false;
          var k = kv.split('=')[0];
          return !TRACKING_PREFIX.test(k);
        })
        .sort()
        .join('&');
    }
    path = host + rest;
    if (path.length > 1) path = path.replace(/\/+$/, '');
    return path + (query ? '?' + query : '');
  };

  /** 提取 host（小写、去 www） */
  U.hostOf = function (raw) {
    var url = U.normalizeInputUrl(raw);
    if (!url) return '';
    var m = url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
    if (!m) {
      m = url.match(/^([^/?#]+)/);
      if (!m) return '';
    }
    return m[1].replace(/^www\./i, '').replace(/:\d+$/, '').toLowerCase();
  };

  /** 从 URL 兜底生成一个可读标题 */
  U.titleFromUrl = function (raw) {
    var url = U.normalizeInputUrl(raw);
    if (!url) return '';
    var host = U.hostOf(url);
    var m = url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+([^?#]*)/);
    var path = m ? m[1] : '';
    path = path.replace(/\/+$/, '');
    if (!path || path === '/') return host;
    var seg = path.split('/').filter(Boolean).pop() || '';
    try {
      seg = decodeURIComponent(seg);
    } catch (e) {
      /* 保持原样 */
    }
    seg = seg.replace(/\.(html?|php|aspx?|jsp|md|pdf)$/i, '').replace(/[-_]+/g, ' ').trim();
    if (!seg) return host;
    return host + ' / ' + seg;
  };

  /**
   * 抓标题时用的精简 URL：去掉 ?query 与 #hash。
   * 广告 / 分享链接常带几百字符的追踪参数，代理会直接 400 / 520，
   * 而标题只跟 host + path 有关，剥掉不影响结果。
   */
  U.titleFetchUrl = function (raw) {
    var url = U.normalizeInputUrl(raw);
    if (!url) return '';
    var m = url.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+)([^?#]*)/);
    if (!m) return url;
    return m[1] + (m[2] || '');
  };

  U.faviconUrl = function (raw) {
    var host = U.hostOf(raw);
    if (!host) return '';
    return 'https://icon.horse/icon/' + host;
  };

  /* ---------- favicon 缓存 ---------- */
  var _favCacheName = 'bm-favicons-v1';
  var _favCache = null;
  var _FAV_TTL = 30 * 24 * 60 * 60 * 1000; // 1 个月

  function getFavCache() {
    if (_favCache) return Promise.resolve(_favCache);
    if (!('caches' in window)) return Promise.resolve(null);
    return caches.open(_favCacheName).then(function (c) { _favCache = c; return c; });
  }

  function getFavMeta() {
    try { return JSON.parse(localStorage.getItem('bm-fav-meta') || '{}'); } catch (e) { return {}; }
  }
  function setFavMeta(meta) {
    try { localStorage.setItem('bm-fav-meta', JSON.stringify(meta)); } catch (e) {}
  }

  U.fetchFavicon = function (url) {
    var meta = getFavMeta();
    var ts = meta[url] || 0;
    var expired = Date.now() - ts > _FAV_TTL;

    return getFavCache().then(function (cache) {
      if (!cache) return fetch(url).then(function (r) { return r.ok ? r.blob() : null; }).catch(function () { return null; });

      if (!expired) {
        return cache.match(url).then(function (hit) {
          if (hit) return hit.blob();
          return fetchAndCache(cache, url);
        });
      }
      // 过期：删旧的再重新抓
      return cache.delete(url).then(function () {
        return fetchAndCache(cache, url);
      });
    });
  };

  function fetchAndCache(cache, url) {
    return fetch(url).then(function (r) {
      if (!r.ok) return null;
      var clone = r.clone();
      cache.put(url, clone);
      var meta = getFavMeta();
      meta[url] = Date.now();
      setFavMeta(meta);
      return r.blob();
    }).catch(function () { return null; });
  }

  /** 首字母，用于 favicon 加载失败时的兜底色块 */
  U.initialOf = function (text, url) {
    var s = (text || '').trim();
    if (!s) s = U.hostOf(url || '');
    if (!s) return '#';
    return s.charAt(0).toUpperCase();
  };

  /* ---------------- 文本 / 时间 ---------------- */

  /** 高亮关键词，输入请先 escapeHtml */
  U.highlight = function (escapedText, query) {
    if (!query) return escapedText;
    var q = String(query).trim();
    if (!q) return escapedText;
    var parts = q.split(/\s+/).filter(Boolean);
    if (!parts.length) return escapedText;
    var pattern = parts.map(U.escapeRegExp).join('|');
    try {
      return escapedText.replace(new RegExp('(' + pattern + ')', 'gi'), '<mark>$1</mark>');
    } catch (e) {
      return escapedText;
    }
  };

  U.escapeRegExp = function (s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  };

  /** add_date 是 Unix 秒；有时是毫秒，统一按毫秒处理 */
  U.toMillis = function (v) {
    if (!v) return 0;
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return 0;
    if (n < 1e12) return Math.round(n * 1000);
    return Math.round(n);
  };

  U.formatDate = function (ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '—';
    var now = new Date();
    var pad = function (n) {
      return n < 10 ? '0' + n : '' + n;
    };
    if (d.getFullYear() === now.getFullYear()) {
      return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  };

  U.formatSize = function (bytes) {
    if (!bytes) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB'];
    var i = 0;
    var n = bytes;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return (i === 0 ? n : n.toFixed(1)) + ' ' + units[i];
  };

  global.BMUtil = U;
})(window);
