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

  /* ---------------- 网页标题校验 ---------------- */

  var TITLE_MAX_LEN = 140;

  // 错误页 / 反爬挑战页 / CORS 代理报错页的标题，不能当成网页真实标题
  var TITLE_BAD_PATTERNS = [
    /^(?:error\s*)?(?:4\d{2}|5\d{2})(?:\b|$)/i,
    /^error(?:\s*[|:\-–—].*)?$/i,
    /^(?:bad gateway|gateway time-?out|service (?:temporarily )?unavailable|internal server error|not found|forbidden|access denied|too many requests|connection timed out|web server is down|origin dns error|page not found|rate limit(?:ed)?|request failed|blocked|unauthorized|method not allowed)\b/i,
    /^(?:attention required|just a moment|checking your browser|please wait|please stand by|access to this page has been denied|this site can.?t be reached|hmm\.? we can.?t reach this page|site not found|no such app)\b/i,
    /\|\s*cloudflare\s*$/i,
    /\b(?:cloudflare ray id|cf-error-details|error code[: ]+5\d\d)\b/i,
    /\b(?:allorigins|codetabs|cors\.lol|microlink|thingproxy|corsproxy|cors-anywhere|yacdn)\b/i,
    /\b(?:522|520|521|524)\s*:?\s*connection timed out\b/i,
    /^(?:出错了|页面不存在|找不到页面|访问受限|请求失败|服务不可用|网关超时|拒绝访问|无法访问)/,
    /^(?:该页面不存在|你访问的页面不存在)/
  ];

  /** 折叠空白、去控制字符、截断到最大长度（不做有效性判断） */
  U.cleanTitle = function (raw) {
    if (raw === null || raw === undefined) return '';
    return String(raw)
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, TITLE_MAX_LEN);
  };

  /**
   * 标题是否可用：过滤空值、纯符号、错误页 / 代理页标题，
   * 以及「标题恰好就是目标域名」这种无效值（如 microlink 对抖音返回 www.douyin.com）。
   */
  U.isUsableTitle = function (rawTitle, rawUrl) {
    var t = U.cleanTitle(rawTitle);
    if (!t) return false;
    if (!/[\u4e00-\u9fffA-Za-z0-9\u3040-\u30ff\uac00-\ud7af]/.test(t)) return false;
    for (var i = 0; i < TITLE_BAD_PATTERNS.length; i++) {
      if (TITLE_BAD_PATTERNS[i].test(t)) return false;
    }
    if (rawUrl) {
      var host = U.hostOf(rawUrl);
      if (host) {
        var key = t
          .toLowerCase()
          .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
          .replace(/[?#].*$/, '')
          .replace(/\/+$/, '')
          .replace(/:\d+$/, '')
          .replace(/^www\./, '');
        if (key === host) return false;
      }
    }
    return true;
  };

  /** 返回清理后的合法标题；无效则返回 null */
  U.normalizeTitle = function (rawTitle, rawUrl) {
    return U.isUsableTitle(rawTitle, rawUrl) ? U.cleanTitle(rawTitle) : null;
  };

  /* ---------------- 远程标题解析（gogoing.work 同款接口） ---------------- */

  U.GOGOING_API = 'https://service.gogoing.work/api/bookmark/analysis';
  U.GOGOING_VERSION = '1.2.20';
  U.GOGOING_SECURITY_KEY = 'D8PtfV1Lx1B3m9Yf2HdXjRIiMGIfOXik';

  var MD5_SHIFTS = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  var _md5K = null;

  function md5K() {
    if (_md5K) return _md5K;
    _md5K = [];
    for (var i = 0; i < 64; i++) _md5K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    return _md5K;
  }

  function utf8Bytes(str) {
    var s = String(str);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        var c2 = s.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
          out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
          i++;
        } else {
          out.push(0xef, 0xbf, 0xbd);
        }
      } else if (c >= 0xd800 && c <= 0xdfff) {
        out.push(0xef, 0xbf, 0xbd);
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  /** MD5（UTF-8 输入），返回 32 位小写十六进制 */
  U.md5 = function (str) {
    var bytes = utf8Bytes(str);
    var bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    var low = (bitLen % 4294967296) >>> 0;
    var high = Math.floor(bitLen / 4294967296) >>> 0;
    for (var i = 0; i < 4; i++) bytes.push((low >>> (i * 8)) & 0xff);
    for (var j = 0; j < 4; j++) bytes.push((high >>> (j * 8)) & 0xff);

    var a0 = 0x67452301;
    var b0 = 0xefcdab89 | 0;
    var c0 = 0x98badcfe | 0;
    var d0 = 0x10325476;
    var K = md5K();
    var M = new Array(16);

    for (var off = 0; off < bytes.length; off += 64) {
      for (var k = 0; k < 16; k++) {
        var base = off + k * 4;
        M[k] = bytes[base] | (bytes[base + 1] << 8) | (bytes[base + 2] << 16) | (bytes[base + 3] << 24);
      }
      var A = a0;
      var B = b0;
      var C = c0;
      var D = d0;
      for (var r = 0; r < 64; r++) {
        var F, g;
        if (r < 16) {
          F = (B & C) | (~B & D);
          g = r;
        } else if (r < 32) {
          F = (D & B) | (~D & C);
          g = (5 * r + 1) % 16;
        } else if (r < 48) {
          F = B ^ C ^ D;
          g = (3 * r + 5) % 16;
        } else {
          F = C ^ (B | ~D);
          g = (7 * r) % 16;
        }
        F = (F + A + K[r] + M[g]) | 0;
        A = D;
        D = C;
        C = B;
        var s = MD5_SHIFTS[r];
        B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
      }
      a0 = (a0 + A) | 0;
      b0 = (b0 + B) | 0;
      c0 = (c0 + C) | 0;
      d0 = (d0 + D) | 0;
    }

    var hexLE = function (v) {
      var out = '';
      for (var n = 0; n < 4; n++) {
        var b = (v >>> (n * 8)) & 0xff;
        out += (b < 16 ? '0' : '') + b.toString(16);
      }
      return out;
    };
    return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
  };

  /** gogoing 接口签名：md5(securityKey + 秒级时间戳) */
  U.gogoingSign = function (timestamp) {
    return U.md5(U.GOGOING_SECURITY_KEY + String(timestamp));
  };

  /** gogoing /api/bookmark/analysis 请求头（无需登录 / Cookie） */
  U.gogoingHeaders = function (timestamp) {
    var ts = String(timestamp);
    return {
      'content-type': 'application/json;charset=UTF-8',
      timestamp: ts,
      version: U.GOGOING_VERSION,
      sign: U.gogoingSign(ts)
    };
  };

  /**
   * 少量已知标题归一化：接口对抖音返回「【抖音】记录美好生活」，
   * 按既定要求统一为「抖音-记录美好生活」；其余站点原样保留。
   */
  U.normalizeKnownTitle = function (rawTitle, rawUrl) {
    var t = U.cleanTitle(rawTitle);
    if (!t) return t;
    var host = U.hostOf(rawUrl || '');
    if ((host === 'douyin.com' || /\.douyin\.com$/.test(host)) && t === '【抖音】记录美好生活') {
      return '抖音-记录美好生活';
    }
    return t;
  };

  /** 解析 gogoing analysis 响应：校验状态与标题有效性，失败返回 null */
  U.titleFromGogoing = function (resp, rawUrl) {
    if (!resp || typeof resp !== 'object') return null;
    if (resp.status !== undefined && Number(resp.status) !== 200) return null;
    if (resp.error_code !== undefined && Number(resp.error_code) !== 0) return null;
    var t = resp.data && resp.data.title;
    if (!t) return null;
    return U.normalizeTitle(U.normalizeKnownTitle(t, rawUrl), rawUrl);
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
