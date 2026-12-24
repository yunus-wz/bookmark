/* global window, document */
(function (global) {
  'use strict';

  var U = global.BMUtil;
  var Store = global.BMStore;
  var P = global.BMParser;

  var PAGE = 60;
  var CLIP = 'application/x-bm';

  var state = {
    all: [],
    folders: [],
    query: '',
    view: 'all', // all | duplicates
    activeFolderId: '',
    expanded: Object.create(null),
    sort: 'manual',
    mode: 'card',
    limit: PAGE,
    selected: Object.create(null),
    clipboard: null, // { mode: 'copy'|'cut', bookmarkIds: [], folderIds: [] }
    dupKeys: null,
    pendingImport: null
  };

  var $ = function (id) {
    return document.getElementById(id);
  };
  var esc = U.escapeHtml;

  /* ================= 启动 ================= */

  function boot() {
    // 初始化深色模式
    if (localStorage.getItem('bm-dark-mode') === '1') {
      document.documentElement.classList.add('dark');
      var btn = $('btnDarkMode');
      if (btn) btn.textContent = '☀️';
    }
    
    Store.init()
      .then(function (name) {
        console.log('[bookmark] 存储引擎：' + name);
        bindEvents();
        return migrate();
      })
      .then(load)
      .catch(function (err) {
        console.error(err);
        toast('初始化失败：' + err.message, 'err');
      });
  }

  /**
   * 旧数据迁移：
   *  - v1 书签只有 folder 路径字符串 → 按路径创建文件夹实体并回填 folderId
   *  - 缺 order 字段 → 在各自文件夹内按添加时间编号
   */
  function migrate() {
    return Promise.all([Store.getAllFolders(), Store.getAll()]).then(function (res) {
      var folders = res[0] || [];
      var all = res[1] || [];

      var byPath = Object.create(null);
      folders.forEach(function (f) {
        byPath[pathOfEntity(f)] = f.id;
      });

      var foldersDirty = [];
      var marksDirty = [];
      var folderSeq = Object.create(null); // parentId -> 下一个 order

      var ensurePath = function (path) {
        if (!path) return '';
        if (byPath[path]) return byPath[path];
        var parts = path.split('/');
        var parent = '';
        var cur = '';
        for (var i = 0; i < parts.length; i++) {
          cur = cur ? cur + '/' + parts[i] : parts[i];
          if (!byPath[cur]) {
            var f = Store.createFolder({
              name: parts[i],
              parentId: parent,
              order: (folderSeq[parent] = (folderSeq[parent] || 0) + 1) - 1
            });
            folders.push(f);
            byPath[cur] = f.id;
            foldersDirty.push(f);
          }
          parent = byPath[cur];
        }
        return byPath[path];
      };

      all.forEach(function (b) {
        var needPut = false;
        if (!b.folderId && b.folder) {
          b.folderId = ensurePath(b.folder);
          needPut = true;
        }
        if (typeof b.order !== 'number') {
          needPut = true;
        }
        if (needPut) marksDirty.push(b);
      });

      // 为缺 order 的书签按文件夹分组、按添加时间编号
      if (marksDirty.length) {
        var groups = Object.create(null);
        all.forEach(function (b) {
          var k = b.folderId || '';
          (groups[k] = groups[k] || []).push(b);
        });
        Object.keys(groups).forEach(function (k) {
          groups[k]
            .slice()
            .sort(function (a, b) {
              return (a.addedAt || 0) - (b.addedAt || 0);
            })
            .forEach(function (b, i) {
              b.order = i;
            });
        });
      }

      state.folders = folders;
      state.all = all;

      var jobs = [];
      if (foldersDirty.length) jobs.push(Store.putManyFolders(foldersDirty));
      if (marksDirty.length) jobs.push(Store.putMany(marksDirty));
      return Promise.all(jobs);
    });
  }

  function load() {
    return Promise.all([Store.getAllFolders(), Store.getAll()]).then(function (res) {
      state.folders = res[0] || [];
      state.all = res[1] || [];
      state.dupKeys = null;
      renderAll();
    });
  }

  function renderAll() {
    renderSidebar();
    renderList();
  }

  /* ================= 文件夹树 ================= */

  function folderById(id) {
    for (var i = 0; i < state.folders.length; i++) {
      if (state.folders[i].id === id) return state.folders[i];
    }
    return null;
  }

  function childrenOf(parentId) {
    return state.folders
      .filter(function (f) {
        return (f.parentId || '') === (parentId || '');
      })
      .sort(function (a, b) {
        return (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name), 'zh-Hans-CN');
      });
  }

  function pathOfEntity(f) {
    var parts = [f.name];
    var cur = f;
    var guard = 0;
    while (cur.parentId && guard < 50) {
      cur = folderById(cur.parentId);
      if (!cur) break;
      parts.unshift(cur.name);
      guard++;
    }
    return parts.join('/');
  }

  function pathOf(id) {
    var f = folderById(id);
    return f ? pathOfEntity(f) : '';
  }

  function descendantFolderIds(id) {
    var out = [];
    var walk = function (pid) {
      childrenOf(pid).forEach(function (f) {
        out.push(f.id);
        walk(f.id);
      });
    };
    walk(id);
    return out;
  }

  /** 文件夹内（含子文件夹）书签总数 */
  function folderBookmarkCount(id) {
    var ids = [id].concat(descendantFolderIds(id));
    var set = Object.create(null);
    ids.forEach(function (i) {
      set[i] = true;
    });
    return state.all.filter(function (b) {
      return set[b.folderId || ''];
    }).length;
  }

  function isDescendantFolder(id, maybeAncestor) {
    return descendantFolderIds(maybeAncestor).indexOf(id) > -1;
  }

  /** 同级最大 order */
  function maxOrderOf(parentId) {
    var kids = childrenOf(parentId);
    return kids.length ? kids[kids.length - 1].order || 0 : -1;
  }

  function maxBookmarkOrder(folderId) {
    var max = -1;
    state.all.forEach(function (b) {
      if ((b.folderId || '') === (folderId || '')) {
        max = Math.max(max, typeof b.order === 'number' ? b.order : -1);
      }
    });
    return max;
  }

  /** 同步一条书签的 folder 路径字符串（搜索与导出用） */
  function syncFolderString(b) {
    b.folder = b.folderId ? pathOf(b.folderId) : '';
  }

  /** 同步某个文件夹（含后代）下所有书签的路径字符串 */
  function syncFolderStringsUnder(folderId) {
    var ids = [folderId].concat(descendantFolderIds(folderId));
    var changed = [];
    state.all.forEach(function (b) {
      if (ids.indexOf(b.folderId || '') > -1) {
        var p = pathOf(b.folderId);
        if (b.folder !== p) {
          b.folder = p;
          changed.push(b);
        }
      }
    });
    return changed;
  }

  /* ================= 过滤与排序 ================= */

  function tokenize(q) {
    return String(q || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
  }

  function dupKeySet() {
    if (state.dupKeys) return state.dupKeys;
    var seen = Object.create(null);
    var dups = Object.create(null);
    state.all.forEach(function (b) {
      var k = b.dedupeKey || U.dedupeKey(b.url);
      if (seen[k]) dups[k] = true;
      seen[k] = true;
    });
    state.dupKeys = dups;
    return dups;
  }

  function matchesQuery(b, tokens) {
    if (!tokens.length) return true;
    var hay = [b.title, b.url, b.folder, b.note].join(' ').toLowerCase();
    for (var i = 0; i < tokens.length; i++) {
      if (hay.indexOf(tokens[i]) === -1) return false;
    }
    return true;
  }

  function filterList() {
    var tokens = tokenize(state.query);
    var dups = state.view === 'duplicates' ? dupKeySet() : null;
    var fid = state.activeFolderId;
    // 文件夹筛选：只显示该文件夹“直接归属”的书签（不含子文件夹下的书签）
    var fidSet = null;
    if (fid) {
      fidSet = Object.create(null);
      fidSet[fid] = true;
    }

    return state.all.filter(function (b) {
      if (dups && !dups[b.dedupeKey || U.dedupeKey(b.url)]) return false;
      if (fidSet && !fidSet[b.folderId || '']) return false;
      // 全部书签视图且未选中文件夹且无搜索关键词时，只显示根级别书签
      if (state.view === 'all' && !fid && !tokens.length && b.folderId) return false;
      return matchesQuery(b, tokens);
    });
  }

  function sortList(list) {
    var s = state.sort;
    var arr = list.slice();
    arr.sort(function (a, b) {
      switch (s) {
        case 'addedAt-asc':
          return (a.addedAt || 0) - (b.addedAt || 0);
        case 'addedAt-desc':
          return (b.addedAt || 0) - (a.addedAt || 0);
        case 'title-asc':
          return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        case 'host-asc': {
          var ha = U.hostOf(a.url);
          var hb = U.hostOf(b.url);
          if (ha !== hb) return ha < hb ? -1 : 1;
          return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
        }
        default:
          // 手动排序：同文件夹内按 order，其余按添加时间
          if ((a.order || 0) !== (b.order || 0)) return (a.order || 0) - (b.order || 0);
          return (a.addedAt || 0) - (b.addedAt || 0);
      }
    });
    return arr;
  }

  /**
   * 当前视图下要在网格里展示的文件夹：
   *  - 重复项视图不展示文件夹
   *  - 没有 activeFolderId：顶层文件夹
   *  - 有 activeFolderId：该文件夹的直接子文件夹
   *  - 搜索关键词会按名字 / 路径过滤
   */
  function filterVisibleFolders() {
    if (state.view !== 'all') return [];
    var tokens = tokenize(state.query);
    var folders = childrenOf(state.activeFolderId || '');
    if (!tokens.length) return folders;
    return folders.filter(function (f) {
      var name = String(f.name || '').toLowerCase();
      var path = pathOfEntity(f).toLowerCase();
      for (var i = 0; i < tokens.length; i++) {
        if (name.indexOf(tokens[i]) === -1 && path.indexOf(tokens[i]) === -1) return false;
      }
      return true;
    });
  }

  /* ================= 侧边栏 ================= */

  var VIEWS = [
    { key: 'all', icon: '🗂️', label: '全部书签' },
    { key: 'duplicates', icon: '👥', label: '重复项' }
  ];

  function viewCount(key) {
    if (key === 'duplicates') {
      var d = dupKeySet();
      return state.all.filter(function (b) {
        return d[b.dedupeKey || U.dedupeKey(b.url)];
      }).length;
    }
    return state.all.length;
  }

  function renderSidebar() {
    $('viewList').innerHTML = VIEWS.map(function (v) {
      return (
        '<div class="side-item' +
        (state.view === v.key ? ' active' : '') +
        '" data-view="' +
        v.key +
        '">' +
        '<span class="ico">' + v.icon + '</span>' +
        '<span class="label">' + v.label + '</span>' +
        '<span class="count">' + viewCount(v.key) + '</span>' +
        '</div>'
      );
    }).join('');
    renderFolderTree();
  }

  function renderFolderTree() {
    var roots = childrenOf('');
    var html = '';

    var walk = function (parentId, depth) {
      childrenOf(parentId).forEach(function (f) {
        var kids = childrenOf(f.id);
        var hasKids = kids.length > 0;
        var isOpen = !!state.expanded[f.id];
        var active = state.activeFolderId === f.id;
        html +=
          '<div class="tree-row' + (active ? ' active' : '') + '" data-id="' + esc(f.id) + '" draggable="true">' +
          '<span class="tree-caret' + (hasKids && isOpen ? ' open' : '') + '" data-caret="1">' +
          (hasKids ? '▶' : '') +
          '</span>' +
          '<span class="tree-ico">📁</span>' +
          '<span class="tree-name" title="' + esc(pathOfEntity(f)) + '">' + esc(f.name) + '</span>' +
          '<span class="tree-count">' + folderBookmarkCount(f.id) + '</span>' +
          '<span class="tree-ops">' +
          '<button class="tree-btn" data-op="rename" title="重命名">✎</button>' +
          '<button class="tree-btn" data-op="del" title="删除">🗑</button>' +
          '</span>' +
          '</div>';
        if (hasKids && isOpen) {
          html += '<div class="tree-children">';
          walk(f.id, depth + 1);
          html += '</div>';
        }
      });
    };
    walk('', 0);

    if (!html) {
      $('folderTree').innerHTML = '<div class="tag-empty">暂无文件夹，点右上角 ＋ 新建</div>';
    } else {
      $('folderTree').innerHTML = html;
    }
  }

  /* ================= 列表 ================= */

  var _favObserver = null;

  /** 首字母色块上的图标占位；加载成功前透明，失败则移除露出首字母 */
  function faviconHtml(b) {
    if (!U.hostOf(b.url)) return '';
    return '<img data-favicon="' + esc(b.url) + '" alt="" decoding="async" referrerpolicy="no-referrer" />';
  }

  function observeFavicons(container) {
    if (!('IntersectionObserver' in window)) {
      var imgs = container.querySelectorAll('img[data-favicon]');
      for (var i = 0; i < imgs.length; i++) {
        loadFavicon(imgs[i]);
      }
      return;
    }
    if (_favObserver) _favObserver.disconnect();
    _favObserver = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (!entries[i].isIntersecting) continue;
        loadFavicon(entries[i].target);
        _favObserver.unobserve(entries[i].target);
      }
    }, { rootMargin: '200px' });
    var imgs = container.querySelectorAll('img[data-favicon]');
    for (var i = 0; i < imgs.length; i++) {
      _favObserver.observe(imgs[i]);
    }
  }

  /**
   * 图标候选源依次尝试：成功加载且不是 1×1 占位图才显示；
   * 失败就试下一个，全部失败移除 <img>，露出底下的首字母。
   */
  function loadFavicon(img) {
    var raw = img.getAttribute('data-favicon');
    img.removeAttribute('data-favicon');
    if (!raw) return;
    var candidates = U.faviconCandidates(raw);
    var index = 0;
    var next = function () {
      if (index >= candidates.length) {
        img.remove();
        return;
      }
      if (img.isConnected === false) return;
      img.onload = function () {
        img.onload = img.onerror = null;
        // Yandex 对没收录的站点返回 1×1 透明 PNG，视为无图标继续降级
        if (img.naturalWidth <= 1 && img.naturalHeight <= 1) {
          next();
          return;
        }
        img.classList.add('show');
      };
      img.onerror = function () {
        img.onload = img.onerror = null;
        if (img.isConnected === false) return;
        next();
      };
      img.src = candidates[index++];
    };
    next();
  }

  function renderList() {
    var bookmarks = sortList(filterList());
    var folders = filterVisibleFolders();
    var totalB = bookmarks.length;
    var totalF = folders.length;
    var shown = Math.min(totalB, state.limit);
    var grid = $('grid');
    var empty = $('emptyState');

    grid.className = 'grid ' + (state.mode === 'card' ? 'cards' : 'compact');

    var parts = [];
    if (state.activeFolderId) parts.push('文件夹「' + pathOf(state.activeFolderId) + '」');
    if (state.query) parts.push('"' + state.query + '"');
    var labelParts = [];
    if (totalF) labelParts.push('<b>' + totalF + '</b> 个文件夹');
    if (totalB) labelParts.push('<b>' + totalB + '</b> 条书签');
    $('resultCount').innerHTML =
      (labelParts.length ? '共 ' + labelParts.join(' + ') : '共 0 项') +
      (parts.length ? ' · ' + esc(parts.join(' · ')) : '');

    updateSelectAllBox(bookmarks, folders);

    if (!totalB && !totalF) {
      grid.innerHTML = '';
      empty.style.display = 'block';
      $('loadmore').style.display = 'none';
      setEmptyCopy();
      return;
    }
    empty.style.display = 'none';

    var html = '';
    if (totalF) html += folders.map(folderItemHtml).join('');
    if (totalB) html += bookmarks.slice(0, shown).map(itemHtml).join('');
    grid.innerHTML = html;

    observeFavicons(grid);

    $('loadmore').style.display = totalB > shown ? 'block' : 'none';
    $('btnLoadMore').textContent = '加载更多（还有 ' + (totalB - shown) + ' 条）';
  }

  function updateSelectAllBox(bookmarks, folders) {
    var box = $('selectAll');
    if (!box) return;
    var bLen = bookmarks ? bookmarks.length : 0;
    var fLen = folders ? folders.length : 0;
    var totalIds = bLen + fLen;
    var bSel = bookmarks ? bookmarks.filter(function (b) {
      return state.selected[b.id];
    }).length : 0;
    var fSel = folders ? folders.filter(function (f) {
      return state.selected[f.id];
    }).length : 0;
    var selCount = bSel + fSel;
    box.checked = totalIds > 0 && selCount === totalIds;
    box.indeterminate = selCount > 0 && selCount < totalIds;
  }

  function setEmptyCopy() {
    var t = $('emptyTitle');
    var d = $('emptyDesc');
    if (!state.all.length) {
      t.textContent = '还没有书签';
      d.textContent = '导入浏览器书签文件，或者手动添加第一条。';
    } else if (state.view === 'duplicates') {
      t.textContent = '没有发现重复书签';
      d.textContent = '当前库里的链接都是唯一的。';
    } else if (state.query || state.activeFolderId) {
      t.textContent = '这里没有书签';
      d.textContent = '换个关键词、换个文件夹，或者把书签拖进来。';
    } else {
      t.textContent = '这个视图是空的';
      d.textContent = '换一个视图看看。';
    }
  }

  function itemHtml(b) {
    var tokens = state.query;
    var title = U.highlight(esc(b.title || U.titleFromUrl(b.url)), tokens);
    var path = String(b.url).replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
    var qi = path.search(/[?#]/);
    path = qi > -1 ? path.slice(0, qi) : path;
    if (path.length > 90) path = path.slice(0, 90) + '…';
    var urlLine = U.highlight(esc(path), tokens);
    var sel = !!state.selected[b.id];
    var folderName = b.folderId ? (folderById(b.folderId) || {}).name : '';

    return (
      '<div class="item' + (sel ? ' selected' : '') + '" data-id="' + b.id + '" data-type="bookmark" draggable="true">' +
      '<label class="item-check"><input type="checkbox" data-act="select"' + (sel ? ' checked' : '') + ' /></label>' +
      '<div class="favicon"><span>' + esc(U.initialOf(b.title, b.url)) + '</span>' + faviconHtml(b) + '</div>' +
      '<div class="item-body">' +
      '<a class="item-title" href="' + esc(b.url) + '" target="_blank" rel="noreferrer noopener" data-act="visit" data-url="' + esc(b.url) + '">' + title + '</a>' +
      '<div class="item-url" title="' + esc(b.url) + '">' + urlLine + '</div>' +
      '<div class="item-meta">' +
      (b.folderId
        ? '<span class="folder-badge" data-folder="' + esc(b.folderId) + '">📁 ' + esc(folderName || '未知') + '</span>'
        : '') +
      '<span class="time-badge">' + U.formatDate(b.addedAt) + '</span>' +
      '</div>' +
      '</div>' +
      '<div class="item-actions">' +
      '<button class="icon-btn" data-act="copy" title="复制链接">⧉</button>' +
      '<button class="icon-btn" data-act="edit" title="编辑">✎</button>' +
      '<button class="icon-btn danger" data-act="del" title="删除">🗑</button>' +
      '</div>' +
      '</div>'
    );
  }

  // 文件夹卡片：复选框 + 📁 + 名字 + 子文件夹 / 书签计数 + 单删按钮
  function folderItemHtml(f) {
    var tokens = state.query;
    var name = U.highlight(esc(f.name), tokens);
    var subCount = childrenOf(f.id).length;
    var bmCount = folderBookmarkCount(f.id);
    var detail = (subCount ? subCount + ' 个子文件夹 · ' : '') + bmCount + ' 条书签';
    var sel = !!state.selected[f.id];
    return (
      '<div class="item folder-item' + (sel ? ' selected' : '') + '" data-id="' + esc(f.id) + '" data-type="folder">' +
      '<label class="item-check"><input type="checkbox" data-act="select"' + (sel ? ' checked' : '') + ' /></label>' +
      '<div class="favicon folder"><span>📁</span></div>' +
      '<div class="item-body">' +
      '<a class="item-title" data-act="openfolder" title="' + esc(pathOfEntity(f)) + '">' + name + '</a>' +
      '<div class="item-url">' + esc(detail) + '</div>' +
      '</div>' +
      '<div class="item-actions">' +
      '<button class="icon-btn danger" data-act="delfolder" title="删除文件夹">🗑</button>' +
      '</div>' +
      '</div>'
    );
  }

  /* ================= 通用 UI ================= */

  var toastTimer = null;
  function toast(msg, type) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast show' + (type ? ' ' + type : '');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = 'toast' + (type ? ' ' + type : '');
    }, 2600);
  }

  function openModal(id) {
    $(id).classList.add('show');
  }
  function closeModal(id) {
    $(id).classList.remove('show');
    // 释放焦点，否则快捷键（Ctrl+C/V）会因“正在输入”保护被吞掉
    var modal = $(id);
    var ae = document.activeElement;
    if (ae && modal.contains(ae)) ae.blur();
  }
  function closeAllModals() {
    Array.prototype.forEach.call(document.querySelectorAll('.mask.show'), function (m) {
      m.classList.remove('show');
    });
  }

  var promptResolve = null;
  function openPrompt(title, label, value) {
    $('promptTitle').textContent = title;
    $('promptLabel').textContent = label;
    $('promptInput').value = value || '';
    openModal('maskPrompt');
    setTimeout(function () {
      $('promptInput').focus();
      $('promptInput').select();
    }, 30);
    return new Promise(function (resolve) {
      promptResolve = resolve;
    });
  }
  function resolvePrompt(v) {
    closeModal('maskPrompt');
    if (promptResolve) {
      var r = promptResolve;
      promptResolve = null;
      r(v);
    }
  }

  var confirmResolve = null;
  function openConfirm(title, msg) {
    $('confirmTitle').textContent = title;
    $('confirmMsg').textContent = msg;
    openModal('maskConfirm');
    return new Promise(function (resolve) {
      confirmResolve = resolve;
    });
  }
  function resolveConfirm(v) {
    closeModal('maskConfirm');
    if (confirmResolve) {
      var r = confirmResolve;
      confirmResolve = null;
      r(v);
    }
  }

  $('confirmCancel').addEventListener('click', function () {
    resolveConfirm(false);
  });
  $('confirmOk').addEventListener('click', function () {
    resolveConfirm(true);
  });

  /* ================= 增删改 ================= */

  function findById(id) {
    for (var i = 0; i < state.all.length; i++) {
      if (state.all[i].id === id) return state.all[i];
    }
    return null;
  }

  function saveBookmark(data) {
    var rec;
    if (data.id) {
      rec = findById(data.id);
      if (!rec) return Promise.reject(new Error('记录不存在'));
      if (data.url !== rec.url) rec.icon = ''; // 换了网址，旧图标作废
      rec.url = data.url;
      rec.title = data.title;
      rec.titleManual = !!data.titleManual;
      rec.note = data.note;
      if (data.folderId !== undefined) rec.folderId = data.folderId;
      syncFolderString(rec);
      rec.updatedAt = Date.now();
      rec.dedupeKey = U.dedupeKey(data.url);
    } else {
      rec = Store.create({
        url: data.url,
        title: data.title,
        titleManual: !!data.titleManual,
        folderId: data.folderId || '',
        note: data.note,
        order: maxBookmarkOrder(data.folderId || '') + 1
      });
      syncFolderString(rec);
      state.all.push(rec);
    }
    return Store.put(rec).then(function () {
      state.dupKeys = null;
      return rec;
    });
  }

  function removeBookmarks(ids) {
    var set = Object.create(null);
    ids.forEach(function (id) {
      set[id] = true;
      delete state.selected[id];
    });
    state.all = state.all.filter(function (b) {
      return !set[b.id];
    });
    state.dupKeys = null;
    return Store.remove(ids);
  }

  /** 级联删除文件夹（含子文件夹与其中书签） */
  function deleteFolder(id, opts) {
    opts = opts || {};
    var ids = [id].concat(descendantFolderIds(id));
    var set = Object.create(null);
    ids.forEach(function (i) {
      set[i] = true;
    });
    var marks = state.all.filter(function (b) {
      return set[b.folderId || ''];
    });
    if (!opts.silent) {
      var msg =
        '删除文件夹「' + pathOf(id) + '」？\n\n' +
        '其中包含 ' + (ids.length - 1) + ' 个子文件夹和 ' + marks.length + ' 条书签，将一并删除。';
      if (!confirm(msg)) return Promise.resolve(false);
    }
    return Promise.all([
      Store.removeFolders(ids),
      marks.length ? Store.remove(marks.map(function (b) { return b.id; })) : Promise.resolve()
    ]).then(function () {
      var mset = Object.create(null);
      marks.forEach(function (b) {
        mset[b.id] = true;
        delete state.selected[b.id];
      });
      state.folders = state.folders.filter(function (f) {
        return !set[f.id];
      });
      state.all = state.all.filter(function (b) {
        return !mset[b.id];
      });
      if (set[state.activeFolderId]) state.activeFolderId = '';
      state.dupKeys = null;
      if (!opts.silent) {
        renderAll();
        toast('文件夹已删除', 'ok');
      }
      return true;
    });
  }

  function createFolderUnder(parentId, name) {
    var f = Store.createFolder({ name: name, parentId: parentId, order: maxOrderOf(parentId) + 1 });
    state.folders.push(f);
    state.expanded[parentId] = true;
    return Store.putManyFolders([f]).then(function () {
      renderAll();
      return f;
    });
  }

  function renameFolder(id, newName) {
    var f = folderById(id);
    if (!f) return Promise.resolve();
    f.name = newName;
    return Store.putManyFolders([f]).then(function () {
      // 后代书签的路径字符串随名称变化
      var changed = syncFolderStringsUnder(id);
      var jobs = [Store.putManyFolders([f])];
      if (changed.length) jobs.push(Store.putMany(changed));
      return Promise.all(jobs).then(function () {
        renderAll();
      });
    });
  }

  /** 移动文件夹：beforeId/afterId 用于同级排序 */
  function moveFolder(id, newParentId, beforeId, afterId) {
    if (id === newParentId) return Promise.reject(new Error('不能移动到自身'));
    if (newParentId && (newParentId === id || isDescendantFolder(newParentId, id))) {
      return Promise.reject(new Error('不能移动到自己的子文件夹里'));
    }
    var f = folderById(id);
    if (!f) return Promise.reject(new Error('文件夹不存在'));

    var changedFolders = [];
    var siblings = childrenOf(newParentId).filter(function (s) {
      return s.id !== id;
    });
    var targetIndex = siblings.length;
    if (beforeId) {
      for (var i = 0; i < siblings.length; i++) {
        if (siblings[i].id === beforeId) {
          targetIndex = i;
          break;
        }
      }
    } else if (afterId) {
      for (var j = 0; j < siblings.length; j++) {
        if (siblings[j].id === afterId) {
          targetIndex = j + 1;
          break;
        }
      }
    }
    siblings.splice(targetIndex, 0, f);
    siblings.forEach(function (s, idx) {
      if (s.order !== idx) {
        s.order = idx;
        changedFolders.push(s);
      }
    });
    f.parentId = newParentId || '';
    if (changedFolders.indexOf(f) === -1) changedFolders.push(f);

    var changedMarks = [];
    [id].concat(descendantFolderIds(id)).forEach(function (fid) {
      changedMarks = changedMarks.concat(syncFolderStringsUnder(fid));
    });
    // syncFolderStringsUnder 只处理一个文件夹，这里对每个后代都要跑
    var seen = Object.create(null);
    changedMarks = changedMarks.filter(function (b) {
      if (seen[b.id]) return false;
      seen[b.id] = true;
      return true;
    });

    var jobs = [Store.putManyFolders(changedFolders)];
    if (changedMarks.length) jobs.push(Store.putMany(changedMarks));
    return Promise.all(jobs).then(function () {
      renderAll();
    });
  }

  /** 把书签移动/排序到某个文件夹（可指定插到 beforeId 前 / afterId 后） */
  function placeBookmarks(dragIds, folderId, beforeId, afterId) {
    var idSet = Object.create(null);
    dragIds.forEach(function (i) {
      idSet[i] = true;
    });

    // 目标文件夹内的有序列表（排除被拖动的）
    var list = state.all
      .filter(function (b) {
        return (b.folderId || '') === (folderId || '') && !idSet[b.id];
      })
      .sort(function (a, b) {
        return (a.order || 0) - (b.order || 0);
      });

    var index = list.length;
    if (beforeId) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === beforeId) {
          index = i;
          break;
        }
      }
    } else if (afterId) {
      for (var j = 0; j < list.length; j++) {
        if (list[j].id === afterId) {
          index = j + 1;
          break;
        }
      }
    }

    var dragged = dragIds.map(findById).filter(Boolean);
    list.splice.apply(list, [index, 0].concat(dragged));

    var changed = [];
    list.forEach(function (b, idx) {
      b.order = idx;
      if ((b.folderId || '') !== (folderId || '')) {
        b.folderId = folderId || '';
        syncFolderString(b);
      }
      changed.push(b);
    });

    return Store.putMany(changed).then(function () {
      state.dupKeys = null;
      renderAll();
    });
  }

  /* ================= 剪贴板（Ctrl+C / X / V） ================= */

  function copySelectionToClipboard(mode) {
    var ids = selectedIds();
    var folderIds = [];
    if (!ids.length && state.activeFolderId) {
      folderIds = [state.activeFolderId];
    }
    if (!ids.length && !folderIds.length) {
      toast('先选中要' + (mode === 'cut' ? '剪切' : '复制') + '的内容', 'err');
      return;
    }
    state.clipboard = { mode: mode, bookmarkIds: ids, folderIds: folderIds };
    toast(
      (mode === 'cut' ? '已剪切 ' : '已复制 ') +
        (ids.length ? ids.length + ' 条书签' : '') +
        (ids.length && folderIds.length ? ' + ' : '') +
        (folderIds.length ? '文件夹「' + pathOf(folderIds[0]) + '」' : '') +
        '，选中目标文件夹后 Ctrl+V 粘贴',
      'ok'
    );
  }

  function deepCopyFolder(folderId, newParentId, out) {
    var src = folderById(folderId);
    if (!src) return;
    var clone = Store.createFolder({
      name: src.name,
      parentId: newParentId,
      order: maxOrderOf(newParentId) + out.folders.length + 1
    });
    out.folders.push(clone);
    var baseOrder = maxBookmarkOrder(clone.id);
    var marks = state.all
      .filter(function (b) {
        return (b.folderId || '') === folderId;
      })
      .sort(function (a, b) {
        return (a.order || 0) - (b.order || 0);
      });
    marks.forEach(function (b, i) {
      var nb = Store.create({
        url: b.url,
        title: b.title,
        titleManual: b.titleManual,
        icon: b.icon,
        note: b.note,
        addedAt: b.addedAt,
        source: 'copy'
      });
      nb.id = U.uid();
      nb.folderId = clone.id;
      nb.order = baseOrder + 1 + i;
      syncFolderString(nb);
      out.bookmarks.push(nb);
    });
    childrenOf(folderId).forEach(function (child) {
      deepCopyFolder(child.id, clone.id, out);
    });
  }

  function pasteClipboard() {
    var clip = state.clipboard;
    if (!clip) {
      toast('剪贴板是空的，先 Ctrl+C 复制或 Ctrl+X 剪切', 'err');
      return;
    }
    var target = state.activeFolderId || '';

    if (clip.mode === 'cut') {
      // 移动：防循环
      for (var i = 0; i < clip.folderIds.length; i++) {
        var fid = clip.folderIds[i];
        if (fid === target || isDescendantFolder(target, fid)) {
          toast('不能移动到自己的子文件夹里', 'err');
          return;
        }
      }
      var jobs = [];
      if (clip.bookmarkIds.length) {
        jobs.push(
          placeBookmarks(clip.bookmarkIds, target, null, null).then(function () {
            toast('已移动 ' + clip.bookmarkIds.length + ' 条书签', 'ok');
          })
        );
      }
      clip.folderIds.forEach(function (id) {
        jobs.push(
          moveFolder(id, target, null, null).then(function () {
            toast('已移动文件夹「' + pathOf(id) + '」', 'ok');
          })
        );
      });
      Promise.all(jobs).then(function () {
        state.clipboard = null;
      });
      return;
    }

    // 复制：深拷贝
    var out = { folders: [], bookmarks: [] };
    clip.folderIds.forEach(function (id) {
      deepCopyFolder(id, target, out);
    });
    var baseOrder = maxBookmarkOrder(target);
    var copiedMarks = clip.bookmarkIds.map(findById).filter(Boolean);
    copiedMarks.forEach(function (b, i) {
      var nb = Store.create({
        url: b.url,
        title: b.title,
        titleManual: b.titleManual,
        icon: b.icon,
        note: b.note,
        addedAt: b.addedAt,
        source: 'copy'
      });
      nb.id = U.uid();
      nb.folderId = target;
      nb.order = baseOrder + 1 + i;
      syncFolderString(nb);
      out.bookmarks.push(nb);
    });

    var jobs = [];
    if (out.folders.length) jobs.push(Store.putManyFolders(out.folders));
    if (out.bookmarks.length) {
      state.all = state.all.concat(out.bookmarks);
      jobs.push(Store.putMany(out.bookmarks));
    }
    if (out.folders.length) {
      state.folders = state.folders.concat(out.folders);
    }
    state.dupKeys = null;
    Promise.all(jobs).then(function () {
      renderAll();
      toast(
        '已粘贴 ' +
          (out.bookmarks.length ? out.bookmarks.length + ' 条书签' : '') +
          (out.bookmarks.length && out.folders.length ? ' + ' : '') +
          (out.folders.length ? out.folders.length + ' 个文件夹' : ''),
        'ok'
      );
    });
  }

  /* ================= 事件绑定 ================= */

  function bindEvents() {
    var search = $('searchInput');
    search.addEventListener(
      'input',
      U.debounce(function () {
        state.query = search.value;
        state.limit = PAGE;
        $('searchClear').classList.toggle('show', !!search.value);
        renderList();
      }, 180)
    );
    $('searchClear').addEventListener('click', function () {
      search.value = '';
      state.query = '';
      state.limit = PAGE;
      this.classList.remove('show');
      renderList();
      search.focus();
    });

    $('btnAdd').addEventListener('click', function () {
      openEdit(null);
    });
    $('btnImport').addEventListener('click', function () {
      openImport();
    });
    $('btnDarkMode').addEventListener('click', function () {
      document.documentElement.classList.toggle('dark');
      var isDark = document.documentElement.classList.contains('dark');
      localStorage.setItem('bm-dark-mode', isDark ? '1' : '0');
      this.textContent = isDark ? '☀️' : '🌙';
    });
    $('btnMore').addEventListener('click', function (e) {
      e.stopPropagation();
      var old = $('moreMenu');
      if (old) {
        old.remove();
        return;
      }
      showMoreMenu(e.currentTarget);
    });

    $('sortSelect').addEventListener('change', function () {
      state.sort = this.value;
      state.limit = PAGE;
      renderList();
    });

    $('viewCard').addEventListener('click', function () {
      state.mode = 'card';
      this.classList.add('active');
      $('viewCompact').classList.remove('active');
      renderList();
    });
    $('viewCompact').addEventListener('click', function () {
      state.mode = 'compact';
      this.classList.add('active');
      $('viewCard').classList.remove('active');
      renderList();
    });

    $('btnLoadMore').addEventListener('click', function () {
      state.limit += PAGE;
      renderList();
    });

    // 全选当前列表（同时选中可见的书签和文件夹卡片）
    $('selectAll').addEventListener('change', function () {
      state.selected = Object.create(null);
      if (this.checked) {
        filterList().forEach(function (b) {
          state.selected[b.id] = true;
        });
        filterVisibleFolders().forEach(function (f) {
          state.selected[f.id] = true;
        });
      }
      renderList();
      updateBulkBar();
    });

    // 侧边栏视图
    $('viewList').addEventListener('click', function (e) {
      var row = e.target.closest('[data-view]');
      if (!row) return;
      state.view = row.getAttribute('data-view');
      if (state.view === 'all') state.activeFolderId = ''; // 「全部书签」同时清除文件夹筛选
      state.limit = PAGE;
      state.selected = Object.create(null);
      renderAll();
      updateBulkBar();
    });

    // 最近打开：点击菜单弹出，点击别处关闭
    $('recentMenu').addEventListener('click', function (e) {
      e.stopPropagation();
      toggleRecentPop();
    });
    $('recentPop').addEventListener('click', function (e) {
      var a = e.target.closest('a[data-id]');
      if (a) {
        pushRecent(a.getAttribute('data-id'));
        $('recentPop').style.display = 'none';
      }
    });
    document.addEventListener('click', function (e) {
      var pop = $('recentPop');
      if (pop.style.display === 'none') return;
      if (e.target.closest('#recentPop') || e.target.closest('#recentMenu')) return;
      pop.style.display = 'none';
    });

    bindFolderTree();

    // 列表：事件委托
    $('grid').addEventListener('click', onGridClick);
    $('grid').addEventListener('change', function (e) {
      var cb = e.target.closest('input[data-act="select"]');
      if (!cb) return;
      var id = e.target.closest('.item').getAttribute('data-id');
      if (cb.checked) state.selected[id] = true;
      else delete state.selected[id];
      e.target.closest('.item').classList.toggle('selected', cb.checked);
      updateBulkBar();
    });

    // 列表拖拽（书签排序 / 移入当前文件夹）
    bindListDnd();

    // 空状态按钮
    $('emptyState').addEventListener('click', function (e) {
      var act = e.target.getAttribute && e.target.getAttribute('data-act');
      if (!act) return;
      if (act === 'import') openImport();
      else if (act === 'bulk') {
        openImport();
        switchImportTab('bulk');
      } else if (act === 'add') openEdit(null);
      else if (act === 'demo') loadDemo();
    });

    // 批量操作
    $('bulkCopy').addEventListener('click', function () {
      copySelectionToClipboard('copy');
    });
    $('bulkCut').addEventListener('click', function () {
      copySelectionToClipboard('cut');
    });
    $('bulkDelete').addEventListener('click', bulkDelete);
    $('bulkClear').addEventListener('click', function () {
      state.selected = Object.create(null);
      renderList();
      updateBulkBar();
    });

    // 弹窗关闭
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (btn) {
      btn.addEventListener('click', function () {
        closeModal(btn.getAttribute('data-close'));
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.mask'), function (mask) {
      mask.addEventListener('mousedown', function (e) {
        if (e.target === mask) {
          if (mask.id === 'maskPrompt') resolvePrompt(null);
          else mask.classList.remove('show');
        }
      });
    });

    bindEditModal();
    bindImportModal();
    bindDupModal();

    $('btnPromptOk').addEventListener('click', function () {
      resolvePrompt($('promptInput').value);
    });
    $('promptInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') resolvePrompt(this.value);
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (document.querySelector('.mask.show')) {
          if ($('maskPrompt').classList.contains('show')) resolvePrompt(null);
          else closeAllModals();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        $('searchInput').focus();
        $('searchInput').select();
        return;
      }
      // 应用内剪贴板快捷键（文本输入框内不劫持，checkbox / select 上放行）
      var ae = document.activeElement;
      var typing =
        !!ae &&
        (ae.tagName === 'TEXTAREA' ||
          ae.isContentEditable ||
          (ae.tagName === 'INPUT' && !/^(checkbox|radio|button|submit)$/i.test(ae.type || '')));
      if (typing || e.altKey || (!e.ctrlKey && !e.metaKey)) return;
      var k = e.key.toLowerCase();
      if (k === 'c') {
        copySelectionToClipboard('copy');
      } else if (k === 'x') {
        copySelectionToClipboard('cut');
      } else if (k === 'v') {
        e.preventDefault();
        pasteClipboard();
      } else if (k === 'a') {
        e.preventDefault();
        filterList().forEach(function (b) {
          state.selected[b.id] = true;
        });
        renderList();
        updateBulkBar();
      }
    });

    document.addEventListener('click', function () {
      var menu = $('moreMenu');
      if (menu) menu.remove();
    });
  }

  /* ---------- 文件夹树事件（含拖拽） ---------- */

  function bindFolderTree() {
    $('btnAddFolder').addEventListener('click', function () {
      openPrompt(
        '新建文件夹',
        state.activeFolderId
          ? '在「' + pathOf(state.activeFolderId) + '」下的名称'
          : '顶层文件夹名称',
        ''
      ).then(function (v) {
        var name = String(v || '').trim();
        if (!name) return;
        createFolderUnder(state.activeFolderId || '', name).then(function () {
          toast('已创建', 'ok');
        });
      });
    });

    var tree = $('folderTree');

    tree.addEventListener('click', function (e) {
      var row = e.target.closest('.tree-row');
      if (!row) return;
      var id = row.getAttribute('data-id');
      var op = e.target.getAttribute && e.target.getAttribute('data-op');
      if (op === 'rename') {
        e.stopPropagation();
        var f = folderById(id);
        openPrompt('重命名文件夹', '新名称', f ? f.name : '').then(function (v) {
          var name = String(v || '').trim();
          if (!name || !f || name === f.name) return;
          renameFolder(id, name).then(function () {
            toast('已重命名', 'ok');
          });
        });
        return;
      }
      if (op === 'del') {
        e.stopPropagation();
        deleteFolder(id);
        return;
      }
      if (e.target.getAttribute('data-caret')) {
        state.expanded[id] = !state.expanded[id];
        renderFolderTree();
        return;
      }
      setActiveFolder(id);
    });

    // ---- 拖拽 ----
    tree.addEventListener(
      'dragstart',
      function (e) {
        var row = e.target.closest('.tree-row');
        if (!row) return;
        dragState = { type: 'folder', id: row.getAttribute('data-id') };
        e.dataTransfer.setData('text/plain', dragState.id);
        e.dataTransfer.effectAllowed = 'move';
        try {
          e.dataTransfer.setData(CLIP, dragState.id);
        } catch (err) {
          /* ignore */
        }
      },
      false
    );

    tree.addEventListener(
      'dragover',
      function (e) {
        var row = e.target.closest('.tree-row');
        if (!row || !dragState) return;
        if (dragState.type === 'folder' && dragState.id === row.getAttribute('data-id')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        var zone = dropZone(e, row);
        markDrop(row, zone);
      },
      false
    );

    tree.addEventListener(
      'drop',
      function (e) {
        var row = e.target.closest('.tree-row');
        clearDropMarks();
        if (!row || !dragState) return;
        e.preventDefault();
        var id = row.getAttribute('data-id');
        var zone = dropZone(e, row);

        if (dragState.type === 'folder') {
          var pid = folderById(id) ? folderById(id).parentId : '';
          if (zone === 'into') {
            moveFolder(dragState.id, id, null, null)
              .then(function () {
                state.expanded[id] = true;
                toast('已移动到「' + pathOf(id) + '」', 'ok');
              })
              .catch(function (err) {
                toast(err.message, 'err');
              });
          } else {
            moveFolder(dragState.id, pid || '', zone === 'before' ? id : null, zone === 'after' ? id : null)
              .then(function () {
                toast('已调整顺序', 'ok');
              })
              .catch(function (err) {
                toast(err.message, 'err');
              });
          }
        } else if (dragState.type === 'bookmarks') {
          // 书签拖到树上：一律移入该文件夹（追加到末尾）
          var movedCount = dragState.ids.length;
          placeBookmarks(dragState.ids, id, null, null).then(function () {
            state.expanded[id] = true;
            toast('已移动 ' + movedCount + ' 条到「' + pathOf(id) + '」', 'ok');
          });
        }
        dragState = null;
      },
      false
    );

    tree.addEventListener('dragend', function () {
      dragState = null;
      clearDropMarks();
    });
  }

  function setActiveFolder(id) {
    state.activeFolderId = id || '';
    // 展开祖先，保证选中项可见
    var cur = folderById(id);
    while (cur) {
      state.expanded[cur.id] = true;
      cur = cur.parentId ? folderById(cur.parentId) : null;
    }
    state.limit = PAGE;
    renderAll();
  }

  /* ---------- 列表拖拽 ---------- */

  var dragState = null;

  function bindListDnd() {
    var list = $('list');

    list.addEventListener(
      'dragstart',
      function (e) {
        var item = e.target.closest('.item');
        if (!item) return;
        var id = item.getAttribute('data-id');
        var ids = state.selected[id] ? selectedIds() : [id];
        if (!state.selected[id]) {
          state.selected = Object.create(null);
          state.selected[id] = true;
          // dragstart 里同步重绘会中断浏览器的拖拽手势，放到下一帧
          setTimeout(function () {
            renderList();
            updateBulkBar();
          }, 0);
        }
        dragState = { type: 'bookmarks', ids: ids };
        e.dataTransfer.effectAllowed = 'move';
        try {
          e.dataTransfer.setData(CLIP, JSON.stringify(ids));
          e.dataTransfer.setData('text/plain', ids[0]);
        } catch (err) {
          /* ignore */
        }
      },
      false
    );

    list.addEventListener(
      'dragover',
      function (e) {
        if (!dragState || dragState.type !== 'bookmarks') return;
        var item = e.target.closest('.item');
        if (item) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          markDrop(item, dropZone(e, item));
        } else {
          // 空白处（含空状态提示）= 移入当前文件夹
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
        }
      },
      false
    );

    list.addEventListener(
      'drop',
      function (e) {
        clearDropMarks();
        if (!dragState || dragState.type !== 'bookmarks') return;
        var item = e.target.closest('.item');
        if (item) {
          e.preventDefault();
          var targetId = item.getAttribute('data-id');
          var target = findById(targetId);
          if (!target) return;
          var zone = dropZone(e, item);
          var folderId = target.folderId || '';
          var sameFolder = dragState.ids.every(function (id) {
            var b = findById(id);
            return b && (b.folderId || '') === folderId;
          });
          if (sameFolder || zone !== 'into') {
            placeBookmarks(dragState.ids, folderId, zone === 'before' ? targetId : null, zone === 'after' ? targetId : null);
          } else {
            placeBookmarks(dragState.ids, folderId, null, null);
          }
        } else {
          e.preventDefault();
          placeBookmarks(dragState.ids, state.activeFolderId || '', null, null);
        }
        dragState = null;
      },
      false
    );

    list.addEventListener('dragend', function () {
      dragState = null;
      clearDropMarks();
    });
  }

  /** 计算落点分区：before / into / after */
  function dropZone(e, el) {
    var rect = el.getBoundingClientRect();
    var y = e.clientY - rect.top;
    if (y < rect.height * 0.3) return 'before';
    if (y > rect.height * 0.7) return 'after';
    return 'into';
  }

  function markDrop(el, zone) {
    clearDropMarks();
    el.classList.add('drop-' + zone);
  }

  function clearDropMarks() {
    Array.prototype.forEach.call(document.querySelectorAll('.drop-into, .drop-before, .drop-after'), function (el) {
      el.classList.remove('drop-into', 'drop-before', 'drop-after');
    });
  }

  function onGridClick(e) {
    var item = e.target.closest('.item');
    if (!item) return;
    var id = item.getAttribute('data-id');
    var type = item.getAttribute('data-type');

    // 文件夹卡片：点击按钮 = 操作；其它区域 = 进入该文件夹
    if (type === 'folder') {
      var f = folderById(id);
      if (!f) return;
      var act = e.target.closest('[data-act]');
      if (act) {
        var action = act.getAttribute('data-act');
        if (action === 'select') return; // 复选框由 change 事件处理
        if (action === 'delfolder') {
          deleteFolder(f.id);
          return;
        }
      }
      setActiveFolder(f.id);
      return;
    }

    var b = findById(id);
    if (!b) return;

    var folderAttr = e.target.getAttribute && e.target.getAttribute('data-folder');
    if (folderAttr && e.target.classList.contains('folder-badge')) {
      setActiveFolder(folderAttr);
      return;
    }

    var act = e.target.closest('[data-act]');
    if (!act || act.getAttribute('data-act') === 'select') return;
    var action = act.getAttribute('data-act');

    if (action === 'copy') {
      copyText(b.url);
    } else if (action === 'edit') {
      openEdit(b);
    } else if (action === 'del') {
      if (confirm('确定删除这条书签？\n' + (b.title || b.url))) {
        removeBookmarks([b.id]).then(function () {
          renderAll();
          updateBulkBar();
          toast('已删除', 'ok');
        });
      }
    } else if (action === 'visit') {
      pushRecent(b.id);
      // 不再清缓存：一清就导致「最近打开」里刚访问过的几个图标每次都重新联网取
      refreshTitleOnVisit(b);
    }
  }

  /**
   * 每次打开书签都重新抓一次最新标题：页面改了标题就跟着更新，抓不到就保持原样。
   * 不做请求缓存 / 合并，连续点击每次都会真的发请求；并发时只认最后一次的结果。
   * 用户手填标题（titleManual）永远不覆盖。
   */
  var visitTitleSeq = Object.create(null);

  function refreshTitleOnVisit(b) {
    if (!b || b.titleManual) return;
    if (!/^https?:\/\//i.test(b.url)) return;
    var seq = (visitTitleSeq[b.id] || 0) + 1;
    visitTitleSeq[b.id] = seq;
    fetchTitle(b.url)
      .then(function (meta) {
        if (visitTitleSeq[b.id] !== seq) return;
        var changed = false;
        if (meta.icon && meta.icon !== b.icon) {
          b.icon = meta.icon;
          changed = true;
        }
        if (meta.title && meta.title !== b.title) {
          b.title = meta.title;
          changed = true;
        }
        if (!changed) return;
        return Store.putMany([b]).then(function () {
          renderAll();
        });
      })
      .catch(function (err) {
        console.warn('[title] 访问刷新标题失败', err);
      });
  }

  /* ================= 最近打开 ================= */

  // ponytail: 只存 id 列表（存 20 个，删掉的书签渲染时自动过滤），够筛出 5 条
  var RECENT_KEY = 'bm-recent-opens';

  function recentIds() {
    try {
      var arr = JSON.parse(localStorage.getItem(RECENT_KEY));
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function pushRecent(id) {
    var ids = recentIds().filter(function (x) {
      return x !== id;
    });
    ids.unshift(id);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(ids.slice(0, 20)));
    } catch (e) {
      /* ignore */
    }
  }

  function toggleRecentPop() {
    var pop = $('recentPop');
    if (pop.style.display !== 'none') {
      pop.style.display = 'none';
      return;
    }
    var items = recentIds().map(findById).filter(Boolean).slice(0, 5);
    pop.innerHTML = items.length
      ? items.map(function (b) {
          return (
            '<a class="rp-item" href="' + esc(b.url) + '" target="_blank" rel="noreferrer noopener" data-id="' + esc(b.id) + '">' +
            // 先显示首字母色块兜底，图标到了再盖上去，不会先空一块
            '<span class="favicon"><span>' + esc(U.initialOf(b.title, b.url)) + '</span>' + faviconHtml(b) +
            '</span>' +
            '<span class="rp-title" title="' + esc(b.title || b.url) + '">' + esc(b.title || U.titleFromUrl(b.url)) + '</span>' +
            '</a>'
          );
        }).join('')
      : '<div class="rp-empty">还没有打开记录<br>点击书签标题后会出现在这里</div>';
    var r = $('recentMenu').getBoundingClientRect();
    pop.style.display = 'block';
    pop.style.left = Math.max(8, Math.min(r.right + 8, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    pop.style.top = Math.min(r.top, window.innerHeight - 60) + 'px';
    observeFavicons(pop);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          toast('链接已复制', 'ok');
        },
        function () {
          fallbackCopy(text);
        }
      );
    } else {
      fallbackCopy(text);
    }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('链接已复制', 'ok');
    } catch (e) {
      toast('复制失败，请手动复制', 'err');
    }
    document.body.removeChild(ta);
  }

  function selectedIds() {
    return Object.keys(state.selected);
  }

  function updateBulkBar() {
    var ids = selectedIds();
    $('bulkbar').classList.toggle('show', ids.length > 0);
    $('bulkCount').textContent = ids.length;
  }

  function bulkDelete() {
    var ids = selectedIds();
    if (!ids.length) return;
    var folderIds = [];
    var bookmarkIds = [];
    ids.forEach(function (id) {
      if (folderById(id)) folderIds.push(id);
      else bookmarkIds.push(id);
    });
    // 计算级联影响：选中的文件夹 + 它们的子文件夹 + 这些文件夹下的书签
    var cascadeFolderSet = Object.create(null);
    folderIds.forEach(function (fid) {
      cascadeFolderSet[fid] = true;
    });
    folderIds.forEach(function (fid) {
      descendantFolderIds(fid).forEach(function (d) {
        cascadeFolderSet[d] = true;
      });
    });
    var cascadeBookmarkSet = Object.create(null);
    bookmarkIds.forEach(function (id) {
      cascadeBookmarkSet[id] = true;
    });
    folderIds.forEach(function (fid) {
      var fset = Object.create(null);
      [fid].concat(descendantFolderIds(fid)).forEach(function (i) {
        fset[i] = true;
      });
      state.all.forEach(function (b) {
        if (fset[b.folderId || '']) cascadeBookmarkSet[b.id] = true;
      });
    });
    var totalF = Object.keys(cascadeFolderSet).length;
    var totalB = Object.keys(cascadeBookmarkSet).length;
    var msg =
      '确定删除选中的 ' +
      totalF +
      ' 个文件夹 + ' +
      totalB +
      ' 条书签？\n删除文件夹会一并移除其中的子文件夹与书签。此操作不可撤销。';
    if (!confirm(msg)) return;

    var jobs = [];
    folderIds.forEach(function (fid) {
      jobs.push(deleteFolder(fid, { silent: true }));
    });
    if (bookmarkIds.length) jobs.push(removeBookmarks(bookmarkIds));
    Promise.all(jobs).then(function () {
      state.selected = Object.create(null);
      renderAll();
      updateBulkBar();
      toast('已删除 ' + totalF + ' 个文件夹 + ' + totalB + ' 条书签', 'ok');
    });
  }

  /* ================= 更多菜单 ================= */

  function showMoreMenu(anchor) {
    var old = $('moreMenu');
    if (old) old.remove();
    var rect = anchor.getBoundingClientRect();
    var isDark = document.documentElement.classList.contains('dark');
    var menu = document.createElement('div');
    menu.id = 'moreMenu';
    menu.style.cssText =
      'position:fixed;top:' +
      (rect.bottom + 6) +
      'px;right:' +
      (window.innerWidth - rect.right) +
      'px;background:' + (isDark ? '#25262b' : '#fff') +
      ';border:1px solid ' + (isDark ? '#373a40' : '#e5e7eb') +
      ';border-radius:10px;box-shadow:0 12px 40px ' + (isDark ? 'rgba(0,0,0,.4)' : 'rgba(16,24,40,.16)') +
      ';z-index:300;padding:6px;min-width:196px;color:' + (isDark ? '#e1e2e5' : '#1f2328') + ';';
    var items = [
      { k: 'dup', t: '👥 重复项检测' },
      { k: 'sep' },
      { k: 'export-html', t: '⬇️ 导出为浏览器书签' },
      { k: 'export-json', t: '⬇️ 导出 JSON 备份' },
      { k: 'export-csv', t: '⬇️ 导出 CSV' },
      { k: 'sep' },
      { k: 'settings', t: '⚙️ 设置' }
    ];
    menu.innerHTML = items
      .map(function (it) {
        if (it.k === 'sep') return '<div style="height:1px;background:' + (isDark ? '#373a40' : '#eef0f3') + ';margin:5px 4px"></div>';
        return (
          '<div data-k="' + it.k + '" style="padding:7px 10px;border-radius:6px;font-size:13px;cursor:pointer;white-space:nowrap">' +
          esc(it.t) + '</div>'
        );
      })
      .join('');
    menu.addEventListener('click', function (e) {
      e.stopPropagation();
      var k = e.target.getAttribute && e.target.getAttribute('data-k');
      if (!k) return;
      menu.remove();
      handleMoreAction(k);
    });
    menu.addEventListener('mouseover', function (e) {
      if (e.target.hasAttribute && e.target.hasAttribute('data-k')) e.target.style.background = isDark ? '#2c2e33' : '#f2f4f7';
    });
    menu.addEventListener('mouseout', function (e) {
      if (e.target.hasAttribute && e.target.hasAttribute('data-k')) e.target.style.background = '';
    });
    document.body.appendChild(menu);
  }

  function handleMoreAction(k) {
    switch (k) {
      case 'dup':
        openDup();
        break;
      case 'export-html':
        P.download('bookmarks-' + dateStamp() + '.html', P.exportNetscape(state.all), 'text/html');
        toast('已导出 HTML', 'ok');
        break;
      case 'export-json':
        P.download('bookmarks-' + dateStamp() + '.json', P.exportBackupJson(state.all), 'application/json');
        toast('已导出 JSON', 'ok');
        break;
      case 'export-csv':
        P.download('bookmarks-' + dateStamp() + '.csv', P.exportCsv(state.all), 'text/csv');
        toast('已导出 CSV', 'ok');
        break;
      case 'settings':
        openSettings();
        break;
    }
  }

  function dateStamp() {
    var d = new Date();
    var p = function (n) {
      return n < 10 ? '0' + n : '' + n;
    };
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }

  /* ================= 编辑弹窗 ================= */

  var editTitleDirty = false;

  function bindEditModal() {
    $('editName').addEventListener('input', function () {
      editTitleDirty = true;
      $('editTitleHint').textContent = '';
    });

    $('btnSaveEdit').addEventListener('click', function () {
      var raw = $('editUrl').value.trim();
      if (!raw) {
        toast('请填写网址', 'err');
        return;
      }
      var url = U.normalizeInputUrl(raw);
      if (!url) {
        toast('网址格式无法识别', 'err');
        return;
      }
      var typed = $('editName').value.trim();
      var isEdit = !!$('editId').value;
      var existing = isEdit ? findById($('editId').value) : null;
      // 用户手填的标题打上标记，后台刷新与访问时都不覆盖；清空标题则恢复自动获取
      var manualTitle = isEdit
        ? (editTitleDirty ? !!typed : !!(existing && existing.titleManual))
        : !!typed;

      // 不等抓标题：先用域名兜底立刻落库，标题后台补
      saveBookmark({
        id: $('editId').value || null,
        url: url,
        title: typed || U.titleFromUrl(url),
        titleManual: manualTitle,
        folderId: $('editFolderSelect').value || '',
        note: $('editNote').value.trim()
      }).then(function (rec) {
        closeModal('maskEdit');
        renderAll();
        toast(isEdit ? '已保存' : '已添加' + (manualTitle ? '' : '，正在后台读取标题…'), 'ok');
        if (!rec.titleManual) refreshTitlesInBackground([rec]);
      });
    });
  }

  function openEdit(b) {
    editTitleDirty = false;
    $('editTitle').textContent = b ? '编辑书签' : '添加书签';
    $('editId').value = b ? b.id : '';
    $('editUrl').value = b ? b.url : '';
    $('editName').value = b ? b.title || '' : '';
    $('editNote').value = b ? b.note || '' : '';
    $('editTitleHint').textContent =
      b && b.titleManual
        ? '这是你手填的标题，不会被自动覆盖；清空标题并保存可恢复自动获取'
        : b && titleLooksFallback(b)
          ? '当前是兜底标题，下次打开该网址时会自动更新'
          : '';
    refreshFolderSelect(b ? b.folderId || '' : state.activeFolderId || '');
    openModal('maskEdit');
    setTimeout(function () {
      if (b) $('editName').focus();
      else $('editUrl').focus();
    }, 40);
  }

  function refreshFolderSelect(selectedId) {
    var opts = ['<option value="">（未归类 · 根目录）</option>'];
    var walk = function (parentId, prefix) {
      childrenOf(parentId).forEach(function (f) {
        var p = prefix ? prefix + ' / ' + f.name : f.name;
        opts.push(
          '<option value="' + esc(f.id) + '"' + (f.id === selectedId ? ' selected' : '') + '>' +
          esc(p) + '</option>'
        );
        walk(f.id, p);
      });
    };
    walk('', '');
    $('editFolderSelect').innerHTML = opts.join('');
  }

  /* ================= 导入 ================= */

  function bindImportModal() {
    $('tabImportHtml').addEventListener('click', function () {
      switchImportTab('html');
    });
    $('tabImportBulk').addEventListener('click', function () {
      switchImportTab('bulk');
    });
    $('tabImportJson').addEventListener('click', function () {
      switchImportTab('json');
    });

    $('dropzone').addEventListener('click', function () {
      $('fileInput').click();
    });
    $('dropzoneJson').addEventListener('click', function () {
      $('fileInput').click();
    });
    $('fileInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (f) readFile(f);
      this.value = '';
    });

    ['dragenter', 'dragover'].forEach(function (ev) {
      $('dropzone').addEventListener(ev, function (e) {
        e.preventDefault();
        this.classList.add('over');
      });
      $('dropzoneJson').addEventListener(ev, function (e) {
        e.preventDefault();
        this.classList.add('over');
      });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      $('dropzone').addEventListener(ev, function (e) {
        e.preventDefault();
        this.classList.remove('over');
      });
      $('dropzoneJson').addEventListener(ev, function (e) {
        e.preventDefault();
        this.classList.remove('over');
      });
    });
    $('dropzone').addEventListener('drop', function (e) {
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) readFile(f);
    });
    $('dropzoneJson').addEventListener('drop', function (e) {
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) readFile(f);
    });

    $('btnParseBulk').addEventListener('click', parseBulk);
    $('btnDoImport').addEventListener('click', doImport);
  }

  function switchImportTab(tab) {
    var map = { html: 'paneHtml', bulk: 'paneBulk', json: 'paneJson' };
    Object.keys(map).forEach(function (k) {
      $(map[k]).style.display = k === tab ? 'block' : 'none';
    });
    var btns = { html: 'tabImportHtml', bulk: 'tabImportBulk', json: 'tabImportJson' };
    Object.keys(btns).forEach(function (k) {
      $(btns[k]).style.background = k === tab ? 'var(--accent-weak)' : '';
      $(btns[k]).style.borderColor = k === tab ? 'var(--accent)' : '';
      $(btns[k]).style.color = k === tab ? 'var(--accent)' : '';
    });
    if (tab !== 'bulk') resetImportPreview();
  }

  function resetImportPreview() {
    state.pendingImport = null;
    $('importPreview').style.display = 'none';
    $('importProgress').classList.remove('show');
    $('btnDoImport').disabled = true;
    $('previewBox').innerHTML = '';
  }

  function openImport() {
    switchImportTab('html');
    resetImportPreview();
    $('bulkText').value = '';
    openModal('maskImport');
  }

  function readFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      try {
        if (/\.json$/i.test(file.name) || /^\s*[{[]/.test(text)) {
          var list = P.parseBackupJson(text);
          setPreview(list, 'JSON 备份');
          fillMissingTitles(list);
        } else {
          var res = P.parseNetscape(text);
          if (!res.bookmarks.length) {
            toast('没解析到书签，确认这是浏览器导出的书签文件？', 'err');
            return;
          }
          setPreview(res.bookmarks, file.name);
          fillMissingTitles(res.bookmarks);
          if (res.skipped) console.log('[import] 跳过 ' + res.skipped + ' 条无效记录');
        }
      } catch (err) {
        console.error(err);
        toast('解析失败：' + err.message, 'err');
      }
    };
    reader.onerror = function () {
      toast('文件读取失败', 'err');
    };
    reader.readAsText(file, 'utf-8');
  }

  function setPreview(items, sourceName) {
    state.pendingImport = items;
    var folders = Object.create(null);
    items.forEach(function (b) {
      if (b.folder) folders[b.folder] = true;
    });
    $('previewBox').innerHTML =
      '<div><span class="k">来源</span><span class="v">' + esc(String(sourceName || '').slice(0, 40)) + '</span></div>' +
      '<div><span class="k">解析到</span><span class="v">' + items.length + ' 条书签</span></div>' +
      '<div><span class="k">文件夹</span><span class="v">' + Object.keys(folders).length + ' 个</span></div>' +
      '<div><span class="k">示例</span><span class="v">' +
      items
        .slice(0, 3)
        .map(function (b) {
          return esc((b.title || '').slice(0, 22));
        })
        .join(' · ') +
      '</span></div>';
    $('importPreview').style.display = 'block';
    $('btnDoImport').disabled = false;
  }

  function parseBulk() {
    var text = $('bulkText').value;
    if (!text.trim()) {
      toast('请先粘贴内容', 'err');
      return;
    }
    var urls = P.extractUrls(text);
    if (!urls.length) {
      toast('没识别出链接', 'err');
      return;
    }
    var items = urls.map(function (u) {
      return { url: u, title: U.titleFromUrl(u) }; // 先显示域名，导入后后台补
    });
    setPreview(items, '批量粘贴');
    fillMissingTitles(items);
  }

  /**
   * 预览阶段不再联网抓标题：先把域名兜底标题显示出来让用户确认，
   * 真正落库后由 refreshTitlesInBackground 在后台补齐。
   * 勾选框只用于决定「导入后要不要后台补标题」。
   */
  function fillMissingTitles(items) {
    var note = $('importProgress');
    if (!$('optFetchTitle').checked) {
      note.classList.remove('show');
      return;
    }
    var pending = items.filter(function (b) {
      return /^https?:\/\//i.test(b.url) && (!b.title || b.title === U.titleFromUrl(b.url));
    }).length;
    if (!pending) {
      note.classList.remove('show');
      return;
    }
    note.classList.add('show');
    note.textContent = '其中 ' + pending + ' 条暂无标题，导入后会后台自动补全。';
  }

  function runPool(items, size, worker) {
    var index = 0;
    var runners = [];
    for (var i = 0; i < Math.min(size, items.length); i++) {
      runners.push(
        (function next() {
          if (index >= items.length) return Promise.resolve();
          var it = items[index++];
          return Promise.resolve(worker(it)).then(next, next);
        })()
      );
    }
    return Promise.all(runners);
  }

  /* ================= 抓网页标题 ================= */

  var TITLE_BUDGET = 10000; // 单条总预算：远程解析接口 + microlink + 所有代理加起来不超过 10 秒
  var TITLE_TIMEOUT = 6000; // 单次远程请求上限

  /** 每次请求都带时间戳，配合 cache: 'no-store' 绕开浏览器缓存 */
  function cacheBust(url) {
    return url + (url.indexOf('?') > -1 ? '&' : '?') + '_=' + Date.now() + Math.random().toString(36).slice(2, 6);
  }

  /**
   * gogoing.work 同款远程解析接口：纯前端直连，无需任何本地服务。
   * 请求头 timestamp / version / sign，请求体 { url }，通常 100~300ms 返回 data.title 与 data.icon。
   * 返回 { title, icon }；超时 / 失败时两者都为空。
   */
  function fetchGogoingMeta(target, timeoutMs) {
    var ts = String(Math.floor(Date.now() / 1000));
    var ctrl = typeof global.AbortController === 'function' ? new global.AbortController() : null;
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (meta) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(meta || { title: null, icon: '' });
      };
      var timer = setTimeout(function () {
        if (ctrl) {
          try {
            ctrl.abort();
          } catch (e) {
            /* 忽略 */
          }
        }
        finish(null);
      }, timeoutMs);
      try {
        fetch(cacheBust(U.GOGOING_API), {
          method: 'POST',
          headers: U.gogoingHeaders(ts),
          body: JSON.stringify({ url: target }),
          cache: 'no-store',
          signal: ctrl ? ctrl.signal : undefined
        })
          .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return typeof r.json === 'function' ? r.json() : r.text().then(JSON.parse);
          })
          .then(function (j) {
            finish(U.metaFromGogoing(j, target));
          })
          .catch(function () {
            finish(null);
          });
      } catch (e) {
        finish(null);
      }
    });
  }

  /** 元数据接口：自带缓存，多数站点几百毫秒返回。注意不能加 meta=false，会把 title 一起删掉 */
  function TITLE_MICROLINK(url) {
    return 'https://api.microlink.io/?url=' + encodeURIComponent(url);
  }

  /** 公共 CORS 代理，按顺序降级 */
  var TITLE_PROXIES = [
    function (url) {
      return 'https://api.allorigins.win/raw?url=' + encodeURIComponent(url);
    },
    function (url) {
      return 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(url);
    },
    function (url) {
      return 'https://api.cors.lol/?url=' + encodeURIComponent(url);
    }
  ];

  /** 剩余预算（毫秒），至少给 1ms 让 fetch 有机会立刻返回 */
  function budgetLeft(deadline) {
    return Math.max(1, deadline - Date.now());
  }

  function fetchViaTimeout(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var finish = function (err, html) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(html);
      };
      var timer = setTimeout(function () {
        finish(new Error('timeout'));
      }, timeoutMs);
      try {
        fetch(url, { cache: 'no-store' })
          .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return readUntilTitle(r);
          })
          .then(function (html) {
            finish(null, html);
          })
          .catch(function (e) {
            finish(e);
          });
      } catch (e) {
        finish(e);
      }
    });
  }

  /**
   * 流式读响应：扫到 </title> 就取消读取。
   * 有些页面 600KB+，整份下完早就超时了，而标题总在 <head> 里。
   */
  function readUntilTitle(res) {
    if (!res.body || typeof res.body.getReader !== 'function' || typeof TextDecoder === 'undefined') {
      return typeof res.text === 'function' ? res.text() : Promise.resolve('');
    }
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var html = '';
    return new Promise(function (resolve, reject) {
      var pump = function () {
        reader.read().then(function (chunk) {
          if (chunk.done) {
            resolve(html);
            return;
          }
          html += decoder.decode(chunk.value, { stream: true });
          if (/<\/title>/i.test(html)) {
            try {
              reader.cancel();
            } catch (e) {
              /* 忽略 */
            }
            resolve(html);
            return;
          }
          pump();
        }, reject);
      };
      pump();
    });
  }

  /** 元数据接口返回的是 JSON；标题需通过有效性校验（如 www.douyin.com 会被丢弃） */
  function titleFromMicrolink(text, rawUrl) {
    try {
      var j = JSON.parse(text);
      var t = j && j.data && j.data.title;
      if (!t) return null;
      return U.normalizeTitle(U.normalizeKnownTitle(t, rawUrl), rawUrl);
    } catch (e) {
      return null;
    }
  }

  /** HTML 标题候选：依次尝试 <title> → og:title → <h1>，返回第一个有效标题 */
  function titleFromHtml(html, rawUrl) {
    if (!html) return null;
    var candidates = [];
    var m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (m && m[1]) candidates.push(m[1]);
    var metas = html.match(/<meta\b[^>]*>/gi) || [];
    for (var i = 0; i < metas.length; i++) {
      if (!/(?:property|name)\s*=\s*["']?og:title["']?/i.test(metas[i])) continue;
      var c = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(metas[i]);
      if (c) candidates.push(c[1] || c[2] || c[3] || '');
    }
    var h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
    if (h1 && h1[1]) candidates.push(h1[1].replace(/<[^>]*>/g, ' '));
    for (var k = 0; k < candidates.length; k++) {
      var t = U.normalizeTitle(U.normalizeKnownTitle(decodeEntities(candidates[k]), rawUrl), rawUrl);
      if (t) return t;
    }
    return null;
  }

  /**
   * 取网页真实标题与图标地址。10 秒总预算，超时 / 失败返回 { title: null, icon: '' }（调用方保持原名）。
   * 顺序：gogoing 远程解析接口（约 100~300ms，抖音等反爬站点也能取到真实标题，同时返回图标地址）
   *      → microlink → allorigins → codetabs → cors.lol（HTML 按 <title> → og:title → <h1> 提取）。
   * 只有 gogoing 会返回 icon；后续兜底只补标题，不丢弃已拿到的 icon。
   */
  function fetchTitle(rawUrl) {
    var target = U.titleFetchUrl(rawUrl);
    if (!target) return Promise.resolve({ title: null, icon: '' });
    var deadline = Date.now() + TITLE_BUDGET;

    var finish = function (title, icon) {
      return { title: title || null, icon: icon || '' };
    };

    var fromFallbacks = function (icon) {
      var left = Math.min(TITLE_TIMEOUT, budgetLeft(deadline));
      if (left <= 1) return Promise.resolve(finish(null, icon));
      return fetchViaTimeout(cacheBust(TITLE_MICROLINK(target)), left)
        .then(function (text) {
          return titleFromMicrolink(text, target);
        })
        .catch(function () {
          return null;
        })
        .then(function (t) {
          if (t) return finish(t, icon);
          var next = function (i) {
            if (i >= TITLE_PROXIES.length || budgetLeft(deadline) <= 1) return Promise.resolve(finish(null, icon));
            var timeout = Math.min(TITLE_TIMEOUT, budgetLeft(deadline));
            return fetchViaTimeout(cacheBust(TITLE_PROXIES[i](target)), timeout)
              .then(function (html) {
                return titleFromHtml(html, target);
              })
              .catch(function () {
                return null;
              })
              .then(function (v) {
                return v ? finish(v, icon) : next(i + 1);
              });
          };
          return next(0);
        });
    };

    return fetchGogoingMeta(target, Math.min(TITLE_TIMEOUT, budgetLeft(deadline))).then(function (meta) {
      if (meta.title) return meta;
      if (budgetLeft(deadline) <= 1) return meta;
      return fromFallbacks(meta.icon);
    });
  }

  /** 标题还等于「域名 / 路径」兜底值，说明从没抓到过真实标题 */
  function titleLooksFallback(b) {
    if (!b.title) return true;
    return b.title === U.titleFromUrl(b.url);
  }

  /**
   * 后台补标题：不阻塞界面，抓到就更新，抓不到就保持原样。
   * 添加、导入、访问书签都走这里——先让用户看到「域名」，标题随后自己长出来。
   * @returns {Promise<number>} 更新了几条
   */
  function refreshTitlesInBackground(records) {
    var targets = (records || []).filter(function (b) {
      // 用户手填的标题永远不覆盖
      return b && !b.titleManual && /^https?:\/\//i.test(b.url);
    });
    if (!targets.length) return Promise.resolve(0);

    var updated = [];
    var seq = 0;
    return runPool(targets, 3, function (b) {
      var wait = seq++ * 350; // 错峰，避免把远程解析接口 / 免费代理一次打满
      return new Promise(function (resolve) {
        setTimeout(resolve, wait);
      }).then(function () {
        return fetchTitle(b.url);
      }).then(function (meta) {
        // 没抓到就什么都不做：保持原来的名字，绝不用空标题覆盖
        var changed = false;
        if (meta.icon && meta.icon !== b.icon) {
          b.icon = meta.icon;
          changed = true;
        }
        if (meta.title && meta.title !== b.title) {
          b.title = meta.title;
          changed = true;
        }
        if (changed) updated.push(b);
      });
    })
      .then(function () {
        if (!updated.length) return 0;
        return Store.putMany(updated).then(function () {
          renderAll();
          return updated.length;
        });
      })
      .catch(function (err) {
        console.warn('[title] 后台补标题失败', err);
        return 0;
      });
  }

  /** 批量重抓：把兜底标题换成页面真实标题 */
  function refetchTitles(btn) {
    var targets = state.all.filter(function (b) {
      return !b.titleManual && /^https?:\/\//i.test(b.url) && titleLooksFallback(b);
    });
    if (!targets.length) {
      toast('没有需要修复的标题', 'ok');
      return;
    }
    openConfirm(
      '重新抓取标题',
      '将联网访问 ' + targets.length + ' 条书签，用页面真实标题替换当前的兜底标题（域名 / 路径）。继续？'
    ).then(function (ok) {
      if (!ok) return;
      var label = btn.textContent;
      var done = 0;
      var updated = [];
      btn.disabled = true;
      runPool(targets, 3, function (b) {
        return fetchTitle(b.url).then(function (meta) {
          var changed = false;
          if (meta.icon && meta.icon !== b.icon) {
            b.icon = meta.icon;
            changed = true;
          }
          if (meta.title && meta.title !== b.title) {
            b.title = meta.title;
            changed = true;
          }
          if (changed) updated.push(b);
          done++;
          btn.textContent = '抓取中 ' + done + ' / ' + targets.length;
        });
      })
        .then(function () {
          btn.disabled = false;
          btn.textContent = label;
          if (!updated.length) {
            toast('没有抓到新标题', 'err');
            return;
          }
          return Store.putMany(updated).then(function () {
            renderAll();
            toast('已更新 ' + updated.length + ' 条标题', 'ok');
          });
        })
        .catch(function (err) {
          btn.disabled = false;
          btn.textContent = label;
          toast(err.message || '抓取失败', 'err');
        });
    });
  }

  function decodeEntities(s) {
    try {
      var d = document.createElement('div');
      d.innerHTML = s;
      return d.textContent || s;
    } catch (e) {
      return s;
    }
  }

  function doImport() {
    var items = state.pendingImport;
    if (!items || !items.length) return;

    var skipDup = $('optSkipDup').checked;

    var existing = Object.create(null);
    if (skipDup) {
      state.all.forEach(function (b) {
        existing[b.dedupeKey || U.dedupeKey(b.url)] = true;
      });
    }

    var toAdd = [];
    var skipped = 0;
    var batchKeys = Object.create(null);
    var folderOrderSeq = Object.create(null);

    // 导入目标：当前选中的文件夹（在文件夹视图里导入 = 直接进该文件夹）
    var baseFolderId = state.activeFolderId || '';
    var createdFolders = [];

    var ensureEntity = function (path) {
      if (!path) return baseFolderId;
      var fullPath = baseFolderId ? pathOf(baseFolderId) + '/' + path : path;
      var parts = path.split('/');
      var parent = baseFolderId;
      var curRel = '';
      for (var i = 0; i < parts.length; i++) {
        curRel = curRel ? curRel + '/' + parts[i] : parts[i];
        var absPath = baseFolderId ? pathOf(baseFolderId) + '/' + curRel : curRel;
        // 在 parent 下找同名子文件夹
        var found = null;
        childrenOf(parent).forEach(function (f) {
          if (f.name === parts[i]) found = f;
        });
        if (!found) {
          found = Store.createFolder({
            name: parts[i],
            parentId: parent,
            order: (folderOrderSeq[parent] = (folderOrderSeq[parent] || maxOrderOf(parent) + 1) + 1) - 1
          });
          state.folders.push(found);
          createdFolders.push(found);
        }
        parent = found.id;
      }
      return parent;
    };

    items.forEach(function (raw) {
      var key = U.dedupeKey(raw.url);
      if (!key) return;
      if (skipDup && (existing[key] || batchKeys[key])) {
        skipped++;
        return;
      }
      batchKeys[key] = true;
      var fid = ensureEntity(P.stripRootFolder(raw.folder || ''));
      var order = maxBookmarkOrder(fid) + 1;
      var rec = Store.create({
        url: raw.url,
        title: raw.title || U.titleFromUrl(raw.url),
        titleManual: !!raw.titleManual,
        icon: raw.icon,
        folderId: fid,
        note: raw.note || '',
        addedAt: raw.addedAt || Date.now(),
        order: order + toAdd.filter(function (x) {
          return x.folderId === fid;
        }).length,
        source: raw.source || 'import'
      });
      syncFolderString(rec);
      toAdd.push(rec);
    });

    if (!toAdd.length && !createdFolders.length) {
      toast('没有新书签可导入（全部重复）', 'err');
      return;
    }

    $('btnDoImport').disabled = true;
    var jobs = [];
    if (createdFolders.length) jobs.push(Store.putManyFolders(createdFolders));
    if (toAdd.length) jobs.push(Store.putMany(toAdd));

    Promise.all(jobs)
      .then(function () {
        state.all = state.all.concat(toAdd);
        state.dupKeys = null;
        renderAll();
        resetImportPreview();
        closeModal('maskImport');

        // 兜底标题的条目，导入完成后在后台补真实标题（不阻塞界面）
        var needTitle = $('optFetchTitle').checked
          ? toAdd.filter(titleLooksFallback)
          : [];
        toast(
          '导入成功：新增 ' + toAdd.length + ' 条' +
            (createdFolders.length ? '、' + createdFolders.length + ' 个文件夹' : '') +
            (skipped ? '，跳过重复 ' + skipped + ' 条' : '') +
            (needTitle.length ? '，正在后台补 ' + needTitle.length + ' 条标题…' : ''),
          'ok'
        );
        if (needTitle.length) refreshTitlesInBackground(needTitle);
      })
      .catch(function (err) {
        $('btnDoImport').disabled = false;
        console.error(err);
        toast(err.message || '导入失败', 'err');
      });
  }

  /* ================= 去重 ================= */

  function bindDupModal() {
    $('btnKeepOldest').addEventListener('click', function () {
      keepOne('asc');
    });
    $('btnKeepNewest').addEventListener('click', function () {
      keepOne('desc');
    });
  }

  function dupGroups() {
    var map = Object.create(null);
    state.all.forEach(function (b) {
      var k = b.dedupeKey || U.dedupeKey(b.url);
      if (!map[k]) map[k] = [];
      map[k].push(b);
    });
    return Object.keys(map)
      .map(function (k) {
        return map[k];
      })
      .filter(function (g) {
        return g.length > 1;
      })
      .sort(function (a, b) {
        return b.length - a.length;
      });
  }

  function openDup() {
    var groups = dupGroups();
    var extra = groups.reduce(function (s, g) {
      return s + (g.length - 1);
    }, 0);
    $('dupSummary').innerHTML =
      '<div><span class="k">重复组</span><span class="v">' + groups.length + ' 组</span></div>' +
      '<div><span class="k">可清理</span><span class="v">' + extra + ' 条</span></div>' +
      '<div style="color:var(--dim);font-size:12.5px;margin-top:6px">' +
      '判定规则：忽略协议、www、末尾斜杠、#锚点以及 utm_ 等追踪参数后比较。' +
      '</div>';

    if (!groups.length) {
      $('dupList').innerHTML =
        '<div class="empty" style="padding:40px 0"><div class="big">✨</div><h3>没有重复项</h3></div>';
      $('btnKeepOldest').disabled = true;
      $('btnKeepNewest').disabled = true;
    } else {
      $('btnKeepOldest').disabled = false;
      $('btnKeepNewest').disabled = false;
      $('dupList').innerHTML = groups
        .map(function (g) {
          var sorted = g.slice().sort(function (a, b) {
            return (a.addedAt || 0) - (b.addedAt || 0);
          });
          return (
            '<div class="dup-group">' +
            '<div class="dup-head">🔗 ' + esc(sorted[0].url.slice(0, 68)) + '<span style="color:var(--dim-2)">×' + g.length + '</span></div>' +
            sorted
              .map(function (b) {
                return (
                  '<div class="dup-row">' +
                  '<span class="t" title="' + esc(b.title) + '">' + esc((b.title || '').slice(0, 46)) + '</span>' +
                  (b.folder ? '<span class="m">📁 ' + esc(b.folder) + '</span>' : '') +
                  '<span class="m">' + U.formatDate(b.addedAt) + '</span>' +
                  '<button class="btn sm" data-keep="' + b.id + '" data-group="' + esc(b.dedupeKey || U.dedupeKey(b.url)) + '">保留这条</button>' +
                  '</div>'
                );
              })
              .join('') +
            '</div>'
          );
        })
        .join('');
    }
    openModal('maskDup');
  }

  $('dupList').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-keep]');
    if (!btn) return;
    var keepId = btn.getAttribute('data-keep');
    var key = btn.getAttribute('data-group');
    var group = state.all.filter(function (b) {
      return (b.dedupeKey || U.dedupeKey(b.url)) === key;
    });
    var drop = group
      .filter(function (b) {
        return b.id !== keepId;
      })
      .map(function (b) {
        return b.id;
      });
    if (!drop.length) return;
    if (!confirm('删除该组另外 ' + drop.length + ' 条重复书签？')) return;
    removeBookmarks(drop).then(function () {
      renderAll();
      openDup();
      toast('已清理 ' + drop.length + ' 条', 'ok');
    });
  });

  function keepOne(order) {
    var groups = dupGroups();
    var drop = [];
    groups.forEach(function (g) {
      var sorted = g.slice().sort(function (a, b) {
        return (a.addedAt || 0) - (b.addedAt || 0);
      });
      var keep = order === 'asc' ? sorted[0] : sorted[sorted.length - 1];
      g.forEach(function (b) {
        if (b.id !== keep.id) drop.push(b.id);
      });
    });
    if (!drop.length) return;
    if (!confirm('将删除 ' + drop.length + ' 条重复书签，每组保留' + (order === 'asc' ? '最早' : '最新') + '的一条。继续？')) return;
    removeBookmarks(drop).then(function () {
      renderAll();
      openDup();
      toast('已清理 ' + drop.length + ' 条重复书签', 'ok');
    });
  }

  /* ================= 设置 ================= */

  function openSettings() {
    Store.usage().then(function (bytes) {
      $('settingsBody').innerHTML =
        '<div class="preview-box" style="margin-bottom:14px">' +
        '<div><span class="k">存储引擎</span><span class="v">' + esc(Store.driverName()) + '</span></div>' +
        '<div><span class="k">书签数量</span><span class="v">' + state.all.length + ' 条</span></div>' +
        '<div><span class="k">文件夹数量</span><span class="v">' + state.folders.length + ' 个</span></div>' +
        '<div><span class="k">占用空间</span><span class="v">' + U.formatSize(bytes) + '</span></div>' +
        '<div><span class="k">页面地址</span><span class="v" style="font-weight:400;font-size:12px">' +
        esc(location.protocol === 'file:' ? '本地文件（直接双击 index.html 即可使用，无需启动服务）' : location.origin + location.pathname) +
        '</span></div>' +
        '</div>' +
        '<div class="section-title" style="margin-top:0">数据导出</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="btn sm" data-s="html">导出浏览器书签 HTML</button>' +
        '<button class="btn sm" data-s="json">导出 JSON 备份</button>' +
        '<button class="btn sm" data-s="csv">导出 CSV</button>' +
        '</div>' +
        '<div class="section-title">数据管理</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="btn sm" data-s="retag">补全缺失的 dedupeKey</button>' +
        '<button class="btn sm" data-s="refetch">重新抓取缺失标题</button>' +
        '<button class="btn sm danger" data-s="clear">清空全部数据</button>' +
        '</div>' +
        '<div style="font-size:12.5px;color:var(--dim);margin-top:14px;line-height:1.7">' +
        '所有数据都保存在这台电脑的浏览器本地，不会上传到任何服务器。<br />' +
        '网页标题由纯前端直接向远程解析接口获取（gogoing.work 同款），无需启动任何本地服务；直接双击 <code>index.html</code> 即可使用。<br />' +
        '如果用 <code>file://</code> 直接打开文件，浏览器会禁用 IndexedDB，此时自动降级到 localStorage（上限约 5MB）。<br />' +
        '快捷键：<code>Ctrl+K</code> 搜索 · <code>Ctrl+A</code> 全选当前列表 · <code>Ctrl+C / X / V</code> 复制 / 剪切 / 粘贴（配合左侧文件夹使用）' +
        '</div>';
      openModal('maskSettings');
    });
  }

  $('settingsBody').addEventListener('click', function (e) {
    var s = e.target.getAttribute && e.target.getAttribute('data-s');
    if (!s) return;
    if (s === 'html' || s === 'json' || s === 'csv') handleMoreAction('export-' + s);
    else if (s === 'clear') {
      openConfirm(
        '清空全部数据',
        '确定清空全部 ' + state.all.length + ' 条书签和 ' + state.folders.length + ' 个文件夹？\n\n此操作不可撤销，建议先导出备份。'
      ).then(function (ok) {
        if (!ok) return;
        Promise.all([Store.clear(), Store.clearFolders()]).then(function () {
          state.all = [];
          state.folders = [];
          state.selected = Object.create(null);
          state.activeFolderId = '';
          state.clipboard = null;
          state.dupKeys = null;
          renderAll();
          updateBulkBar();
          closeModal('maskSettings');
          toast('已清空', 'ok');
        });
      });
    } else if (s === 'retag') {
      var changed = state.all.filter(function (b) {
        var k = U.dedupeKey(b.url);
        if (b.dedupeKey !== k) {
          b.dedupeKey = k;
          return true;
        }
        return false;
      });
      if (!changed.length) {
        toast('没有需要补全的记录', 'ok');
        return;
      }
      Store.putMany(changed).then(function () {
        state.dupKeys = null;
        renderAll();
        toast('已补全 ' + changed.length + ' 条', 'ok');
      });
    } else if (s === 'refetch') {
      refetchTitles(e.target);
    }
  });

  /* ================= 示例数据 ================= */

  function loadDemo() {
    var demo = [
      ['https://developer.mozilla.org/zh-CN/docs/Web/JavaScript', 'MDN JavaScript 文档', '技术/前端'],
      ['https://github.com/vuejs/core', 'Vue 3 源码仓库', '技术/前端'],
      ['https://github.com/facebook/react', 'React 官方仓库', '技术/前端'],
      ['https://www.typescriptlang.org/docs/', 'TypeScript 官方文档', '技术/前端'],
      ['https://vitejs.dev/guide/', 'Vite 构建工具指南', '技术/前端'],
      ['https://tailwindcss.com/docs/installation', 'Tailwind CSS 安装指南', '技术/前端'],
      ['https://web.dev/learn/', 'web.dev 学习中心', '技术'],
      ['https://css-tricks.com/snippets/css/complete-guide-grid/', 'CSS Grid 完全指南', '技术'],
      ['https://regex101.com/', '正则在线测试', '工具'],
      ['https://jsonhero.io/', 'JSON 可视化查看器', '工具'],
      ['https://excalidraw.com/', 'Excalidraw 手绘白板', '工具'],
      ['https://www.figma.com/community', 'Figma 社区资源', '设计'],
      ['https://coolors.co/palettes/trending', 'Coolors 配色方案', '设计'],
      ['https://fonts.google.com/', 'Google Fonts', '设计'],
      ['https://www.zhihu.com/', '知乎', '阅读'],
      ['https://juejin.cn/', '掘金技术社区', '阅读'],
      ['https://stackoverflow.com/', 'Stack Overflow', '阅读'],
      ['https://github.com/trending', 'GitHub Trending', '阅读'],
      ['https://news.ycombinator.com/', 'Hacker News', ''],
      ['https://www.producthunt.com/', 'Product Hunt', ''],
      ['https://roadmap.sh/', 'Roadmap.sh 成长路线图', ''],
      ['https://bigfrontend.dev/', 'BigFrontEnd 前端面试题', ''],
      ['https://caniuse.com/', 'Can I use 兼容性查询', '工具'],
      ['https://bundlephobia.com/', 'npm 包体积分析', '工具']
    ];

    var now = Date.now();
    var day = 86400000;
    var createdFolders = [];
    var folderCache = Object.create(null);

    var ensure = function (path) {
      if (!path) return '';
      if (folderCache[path]) return folderCache[path];
      var parts = path.split('/');
      var parent = '';
      var cur = '';
      for (var i = 0; i < parts.length; i++) {
        cur = cur ? cur + '/' + parts[i] : parts[i];
        if (!folderCache[cur]) {
          var f = Store.createFolder({
            name: parts[i],
            parentId: parent,
            order: maxOrderOf(parent) + 1 + createdFolders.length
          });
          state.folders.push(f);
          createdFolders.push(f);
          folderCache[cur] = f.id;
        }
        parent = folderCache[cur];
      }
      return folderCache[path];
    };

    var items = demo.map(function (row, i) {
      var url = U.normalizeInputUrl(row[0].trim());
      var rec = Store.create({
        url: url,
        title: row[1],
        folderId: ensure(row[2]),
        addedAt: now - Math.floor(Math.random() * 180 * day),
        order: i,
        source: 'demo'
      });
      syncFolderString(rec);
      return rec;
    });
    // 造两条重复，便于演示去重
    var dup = Store.create({
      url: 'https://developer.mozilla.org/zh-CN/docs/Web/JavaScript?utm_source=demo',
      title: 'MDN JS 文档（旧收藏）',
      folderId: items[0].folderId,
      addedAt: now - 400 * day,
      order: items.length,
      source: 'demo'
    });
    syncFolderString(dup);
    items.push(dup);

    var jobs = [];
    if (createdFolders.length) jobs.push(Store.putManyFolders(createdFolders));
    jobs.push(Store.putMany(items));
    Promise.all(jobs)
      .then(function () {
        state.all = state.all.concat(items);
        state.dupKeys = null;
        renderAll();
        closeModal('maskSettings');
        toast('已载入 ' + items.length + ' 条示例数据', 'ok');
      })
      .catch(function (err) {
        toast(err.message || '载入失败', 'err');
      });
  }

  /* ================= go ================= */

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
