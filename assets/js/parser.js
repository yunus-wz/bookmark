/* global window, DOMParser */
(function (global) {
  'use strict';

  var U = global.BMUtil;

  var P = {};

  /* ---------------- 导入：Netscape bookmarks.html ---------------- */

  /**
   * 解析 Netscape 格式（Chrome / Edge / Firefox / Safari 导出通用）。
   * 结构：<DL><p><DT><H3>folder</H3><DL><p> ... <DT><A HREF=.. ADD_DATE=..>title</A>
   * @returns {{bookmarks: Array, folders: Array<string>, skipped: number}}
   */
  P.parseNetscape = function (html, options) {
    var doc;
    if (typeof DOMParser !== 'undefined') {
      doc = new DOMParser().parseFromString(html, 'text/html');
    } else {
      doc = document.implementation.createHTMLDocument('');
      doc.open();
      doc.write(html);
      doc.close();
    }

    var out = [];
    var folderSet = Object.create(null);
    var skipped = 0;
    var visitedDl = [];

    var isDl = function (node) {
      return (node.tagName || '').toUpperCase() === 'DL';
    };

    /**
     * 只处理直接子 DT。子 DL 一律由 H3 分支显式进入，
     * 否则外层循环会把已处理过的子 DL 再走一遍，导致条目翻倍。
     */
    var walk = function (dlNode, pathParts) {
      if (!dlNode) return;
      var dts = [];
      Array.prototype.forEach.call(dlNode.children || [], function (c) {
        var t = (c.tagName || '').toUpperCase();
        if (t === 'DT') {
          dts.push(c);
        } else if (t === 'P' || t === 'DD') {
          // 老式导出会用 <p> 包裹列表项
          Array.prototype.forEach.call(c.querySelectorAll(':scope > dt'), function (d) {
            dts.push(d);
          });
        }
      });
      dts.forEach(function (dt) {
        handleDt(dt, pathParts);
      });
    };

    /** 处理一个 <DT>：<DT><H3>文件夹</H3><DL>…</DL></DT> 或 <DT><A>书签</A></DT> */
    var handleDt = function (dt, pathParts) {
      var children = dt.children || [];
      var childDl = null;
      for (var ci = 0; ci < children.length; ci++) {
        if (isDl(children[ci])) {
          childDl = children[ci];
          break;
        }
      }
      // 有些导出（Firefox 旧版）把子 DL 放在 DT 外面做兄弟节点
      if (!childDl) {
        var sibling = dt.nextElementSibling;
        var guard = 0;
        while (sibling && !isDl(sibling) && guard < 5) {
          sibling = sibling.nextElementSibling;
          guard++;
        }
        if (sibling && isDl(sibling)) childDl = sibling;
      }

      for (var k = 0; k < children.length; k++) {
        var node = children[k];
        var tagName = (node.tagName || '').toUpperCase();
        if (tagName === 'H3') {
          var folderName = (node.textContent || '').trim();
          var nextParts = folderName ? pathParts.concat([folderName]) : pathParts.slice();
          if (folderName) {
            folderSet[nextParts.join('/')] = true;
          }
          if (childDl && visitedDl.indexOf(childDl) === -1) {
            visitedDl.push(childDl);
            walk(childDl, nextParts);
          }
          continue;
        }
        if (tagName === 'A') {
          pushBookmark(node, pathParts);
        }
      }
    };

    var pushBookmark = function (node, pathParts) {
      if (node) {
        var href = node.getAttribute('href');
        if (!href) {
          skipped++;
          return;
        }
        if (/^place:/i.test(href) || /^javascript:/i.test(href)) {
          skipped++;
          return;
        }
        var url = U.normalizeInputUrl(href);
        if (!url) {
          skipped++;
          return;
        }
        var title = (node.textContent || '').trim() || U.titleFromUrl(url);
        var addDate = U.toMillis(node.getAttribute('add_date') || node.getAttribute('ADD_DATE'));
        var icon = node.getAttribute('icon') || node.getAttribute('ICON') || '';
        var folderPath = pathParts.join('/');
        if (folderPath) folderSet[folderPath] = true;
        out.push({
          url: url,
          title: title,
          folder: folderPath,
          icon: icon,
          addedAt: addDate || Date.now(),
          source: 'import-html'
        });
      }
    };

    var roots = doc.querySelectorAll('dl');
    if (roots.length) {
      // 找到最外层 DL（没有 DL 祖先的那个）
      var top = roots[0];
      for (var i = 0; i < roots.length; i++) {
        var p = roots[i].parentElement;
        var hasDlAncestor = false;
        while (p) {
          if (isDl(p)) {
            hasDlAncestor = true;
            break;
          }
          p = p.parentElement;
        }
        if (!hasDlAncestor) {
          top = roots[i];
          break;
        }
      }
      visitedDl.push(top);
      walk(top, []);
    }

    if (!options || options.stripRoot !== false) {
      out.forEach(function (b) {
        b.folder = P.stripRootFolder(b.folder);
      });
      Object.keys(folderSet).forEach(function (k) {
        delete folderSet[k];
      });
      out.forEach(function (b) {
        if (b.folder) folderSet[b.folder] = true;
      });
    }

    return {
      bookmarks: out,
      folders: Object.keys(folderSet),
      skipped: skipped
    };
  };

  /** 各浏览器导出时自带的根容器名，去掉后路径更干净 */
  var ROOT_FOLDER_NAMES = /^(书签栏|书签工具栏|收藏夹栏|书签|Bookmarks bar|Bookmarks toolbar|Favorites bar|Bookmarks Menu|Bookmarks Toolbar|Mobile bookmarks|Other bookmarks|其他书签|移动设备书签)$/i;

  P.stripRootFolder = function (folderPath) {
    if (!folderPath) return '';
    var parts = String(folderPath).split('/').filter(Boolean);
    while (parts.length && ROOT_FOLDER_NAMES.test(parts[0])) {
      parts.shift();
    }
    return parts.join('/');
  };

  /* ---------------- 导入：JSON 备份 ---------------- */

  P.parseBackupJson = function (text) {
    var data = JSON.parse(text);
    var list = Array.isArray(data) ? data : data && Array.isArray(data.bookmarks) ? data.bookmarks : null;
    if (!list) throw new Error('JSON 里没找到 bookmarks 数组');
    return list.filter(function (it) {
      return it && it.url;
    });
  };

  /* ---------------- 导入：批量粘贴 ---------------- */

  /**
   * 从任意文本里抽取 URL。支持：
   *  - 每行一个链接
   *  - 从 Markdown、聊天记录、带标题的文本里抓 http(s) 链接和裸域名
   * @returns {string[]} 去重后的原始 URL
   */
  P.extractUrls = function (text) {
    if (!text) return [];
    var found = [];
    var seen = Object.create(null);
    var push = function (raw) {
      var url = U.normalizeInputUrl(raw);
      if (!url) return;
      if (!/^https?:\/\//i.test(url)) return; // 批量导入只收网页链接
      var key = U.dedupeKey(url);
      if (!seen[key]) {
        seen[key] = true;
        found.push(url);
      }
    };

    var re = /(?:https?:\/\/|www\.)[^\s"'<>）)】,\]]+/gi;
    var m;
    while ((m = re.exec(text)) !== null) {
      push(m[0]);
    }

    // 再按行兜底：整行就是一个域名的情况
    String(text)
      .split(/\r?\n/)
      .forEach(function (line) {
        var s = line.trim();
        if (!s) return;
        if (/^https?:\/\//i.test(s) || /^www\./i.test(s)) return; // 上面已处理
        if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(\/|$)/i.test(s)) push(s);
      });

    return found;
  };

  /* ---------------- 导出 ---------------- */

  P.exportBackupJson = function (bookmarks) {
    return JSON.stringify(
      {
        app: 'bookmark-manager',
        version: 1,
        exportedAt: new Date().toISOString(),
        count: bookmarks.length,
        bookmarks: bookmarks
      },
      null,
      2
    );
  };

  /** 导出为浏览器可直接导入的 Netscape HTML，按 folder 还原目录树 */
  P.exportNetscape = function (bookmarks) {
    var esc = U.escapeHtml;
    var lines = [];
    lines.push('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    lines.push('<!-- This is an automatically generated file.');
    lines.push('     It will not be changed by the browser.');
    lines.push('     DO NOT EDIT! -->');
    lines.push('<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">');
    lines.push('<TITLE>Bookmarks</TITLE>');
    lines.push('<H1>Bookmarks</H1>');
    lines.push('');
    lines.push('<DL><p>');

    // 构建目录树
    var tree = { children: {}, items: [] };
    bookmarks.forEach(function (b) {
      var parts = (b.folder || '').split('/').filter(Boolean);
      var node = tree;
      parts.forEach(function (p) {
        if (!node.children[p]) node.children[p] = { children: {}, items: [] };
        node = node.children[p];
      });
      node.items.push(b);
    });

    var renderNode = function (node, depth) {
      var pad = new Array(depth + 1).join('    ');
      var names = Object.keys(node.children);
      names.forEach(function (name) {
        lines.push(pad + '<DT><H3>' + esc(name) + '</H3>');
        lines.push(pad + '<DL><p>');
        renderNode(node.children[name], depth + 1);
        lines.push(pad + '</DL><p>');
      });
      node.items.forEach(function (b) {
        var add = Math.floor((b.addedAt || Date.now()) / 1000);
        lines.push(
          pad + '<DT><A HREF="' + esc(b.url) + '" ADD_DATE="' + add + '"' +
          (b.icon ? ' ICON="' + esc(b.icon) + '"' : '') +
          '>' + esc(b.title || U.titleFromUrl(b.url)) + '</A>'
        );
      });
    };
    renderNode(tree, 1);

    lines.push('</DL><p>');
    return lines.join('\n');
  };

  /** 导出为 CSV（Excel 可打开，UTF-8 BOM） */
  P.exportCsv = function (bookmarks) {
    var rows = [['标题', '网址', '标签', '文件夹', '收藏', '稍后读', '添加时间']];
    bookmarks.forEach(function (b) {
      rows.push([
        b.title || '',
        b.url || '',
        (b.tags || []).join(' '),
        b.folder || '',
        b.starred ? '是' : '',
        b.later ? '是' : '',
        b.addedAt ? new Date(b.addedAt).toISOString() : ''
      ]);
    });
    var csv = rows
      .map(function (r) {
        return r
          .map(function (c) {
            var s = String(c === null || c === undefined ? '' : c);
            return '"' + s.replace(/"/g, '""') + '"';
          })
          .join(',');
      })
      .join('\r\n');
    return '\ufeff' + csv;
  };

  P.download = function (filename, content, mime) {
    var blob = new Blob([content], { type: (mime || 'text/plain') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 0);
  };

  global.BMParser = P;
})(window);
