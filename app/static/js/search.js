/* search.js — 全屏搜索页：关键词搜索 + 结果卡片 + 点击定位播放 */
import { MEDIA_MODE_ICON } from './icons.js';
import { openLibrarySelection, exitSearchFeed, streamUrl } from './feed.js';
import { itemKind, state } from './state.js';
import { $, $$, api, escapeHtml, showPage } from './util.js';

    const KIND_LABEL = { video: "视频", image: "图片", album: "相册" };
    const PAGE_LIMIT = 50;
    let _timer = 0;
    let _gen = 0;
    let _q = null; // 当前网格对应的查询词；"" = 全部媒体；null = 尚未加载过
    let _lib = null; // 当前网格对应的存储库过滤(切库后需重载)
    let _mode = "mixed"; // 网格媒体类型筛选:mixed 全部 / video / images(含相册)
    let _page = 1;
    let _hasMore = false;
    let _loadingMore = false;
    let _visible = false, _ready = false, _retryPage = 0;
    let _total = 0, _consumed = 0, _owner = null;
    const rows = new Map();
    let anchor = null, duplicatePages = 0;

    /** 打开媒体库;focus 为真时聚焦搜索框(手机从底部导航进入时不弹键盘) */
    export function openSearch(opts = {}) {
      const input = $("#search-input");
      // 再次点当前媒体库时，保留尚未用于播放的关键词和输入法组合状态。
      if (_visible && _owner === state.user?.id && _lib === (state.libraryId || null)) {
        if (opts.focus) input.focus();
        return;
      }
      input.value = state.query || "";
      syncClearBtn();
      showPage("page-search");
      const q = (input.value || "").trim();
      if (!_ready || _q !== q || _lib !== (state.libraryId || null) || _owner !== state.user?.id) runSearch(q);
      else {
        observePosters($("#search-grid"));
        if (anchor?.node.isConnected) {
          $("#search-body").scrollTop = anchor.top;
          anchor.node.focus({ preventScroll: true });
          anchor = null;
          opts = { ...opts, focus: false };
        }
        ensureGridFill().catch(() => {});
      }
      if (opts.focus) setTimeout(() => { if (_visible) input.focus(); }, 60);
    }

    function syncClearBtn() {
      $("#search-clear-btn").classList.toggle("hidden", !$("#search-input").value);
    }

    function gridQs(q, page) {
      const qs = new URLSearchParams({
        sort: "newest",
        media_mode: _mode,
        page: String(page),
        limit: String(PAGE_LIMIT),
      });
      if (q) qs.set("q", q);
      // 与 feed 使用同一存储库过滤:否则点选的结果可能不在 feed 列表里,定位失败只能播第一条
      if (state.libraryId) qs.set("library_id", String(state.libraryId));
      return qs;
    }

    function clearResults() {
      clearTimeout(_timer);
      ++_gen;
      releasePosters();
      rows.clear();
      anchor = null;
      duplicatePages = 0;
      _ready = _loadingMore = _hasMore = false;
      _retryPage = _total = _consumed = 0;
      _q = _owner = null;
      $("#search-grid").replaceChildren();
      $("#search-grid").classList.add("hidden");
      $("#search-empty").classList.add("hidden");
      $("#search-recovery")?.classList.add("hidden");
      $("#search-spinner").classList.add("hidden");
    }

    function rememberPage(data, page) {
      const items = data.items || [];
      const fresh = [];
      for (const row of items) {
        if (!rows.has(row.path)) fresh.push(row);
        rows.set(row.path, row);
      }
      _page = data.page || page;
      _consumed = (_page - 1) * (data.limit || PAGE_LIMIT) + items.length;
      _total = data.total || 0;
      _hasMore = items.length > 0 && _consumed < _total;
      return fresh;
    }

    function showRetry(page, ex) {
      _retryPage = page;
      const label = $("#search-recovery-message");
      if (label) label.textContent = (page === 1 ? "媒体库加载失败" : "下一页加载失败，已有结果保留") + (ex.message ? "：" + ex.message : "。");
      $("#search-recovery")?.classList.remove("hidden");
    }

    async function runSearch(q) {
      clearResults();
      q = (q || "").trim();
      const gen = _gen;
      _q = q;
      _lib = state.libraryId || null;
      _owner = state.user?.id;
      _page = 1;
      $("#search-spinner").classList.remove("hidden");
      try {
        const data = await api("/api/videos/list?" + gridQs(q, 1));
        if (gen !== _gen) return;
        renderResults(rememberPage(data, 1), q);
        _ready = true;
      } catch (ex) {
        if (gen === _gen) showRetry(1, ex);
      } finally {
        if (gen === _gen) $("#search-spinner").classList.add("hidden");
      }
      if (gen === _gen && _ready) await ensureGridFill();
    }

    async function loadMore() {
      if (!_visible || !_hasMore || _loadingMore || _retryPage) return false;
      _loadingMore = true;
      const gen = _gen, page = _page + 1;
      $("#search-spinner").classList.remove("hidden");
      try {
        const data = await api("/api/videos/list?" + gridQs(_q, page));
        if (gen !== _gen) return false;
        const fresh = rememberPage(data, page);
        $("#search-grid").insertAdjacentHTML("beforeend", fresh.map(resultCardHtml).join(""));
        observePosters($("#search-grid"));
        duplicatePages = fresh.length ? 0 : duplicatePages + 1;
        if (!fresh.length && _hasMore) {
          if (duplicatePages < 3) {
            _loadingMore = false;
            return await loadMore();
          }
          duplicatePages = 0;
          _retryPage = _page + 1;
          $("#search-recovery-message").textContent = "媒体库有变化，继续查看后续内容";
          $("#search-recovery").classList.remove("hidden");
        }
        return fresh.length > 0;
      } catch (ex) {
        if (gen === _gen) showRetry(page, ex);
        return false;
      } finally {
        if (gen === _gen) {
          _loadingMore = false;
          $("#search-spinner").classList.add("hidden");
        }
      }
    }

    async function ensureGridFill() {
      const el = $("#search-body"), gen = _gen;
      while (gen === _gen && _visible && _hasMore && el?.clientHeight > 0 && el.scrollHeight <= el.clientHeight) {
        if (!await loadMore()) break;
      }
    }

    /** 省流量模式或 2G 网络下不取视频首帧封面(每个约几百 KB~1MB),只显示图标。
     * 与播放页「预载下一条」同一判断;Safari 不提供 navigator.connection,照常加载 */
    export function posterAllowed() {
      const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      return !(c && (c.saveData || c.effectiveType === "slow-2g" || c.effectiveType === "2g"));
    }

    function resultCardHtml(v) {
      const kind = itemKind(v);
      const title = v.title || (v.path || "").split("/").pop() || "未命名";
      const iconFn = MEDIA_MODE_ICON[kind === "album" || kind === "image" ? "images" : kind] || MEDIA_MODE_ICON.video;
      const parent = (v.path || "").split("/").slice(0,-1).slice(-2).join(" / ");
      let cover;
      if (kind === "image") {
        cover = `<img src="${streamUrl(v)}" loading="lazy" alt="" />`;
      } else if (kind === "album" && v.cover) {
        // 相册封面 = 第一张图(列表接口带 cover 相对路径)
        cover = `<img src="${streamUrl({ path: v.cover })}" loading="lazy" alt="" />`;
      } else if (kind === "video" && v.playable !== false && posterAllowed()) {
        // 视频封面:进入可视区后才挂 src 只拉元数据,取约第 1 秒画面;加载失败保留图标兜底
        const src = streamUrl(v).split("?")[0] + "#t=1";
        cover = `${iconFn()}<video class="search-card-poster" muted playsinline preload="none" data-src="${escapeHtml(src)}"></video>`;
      } else {
        cover = iconFn();
      }
      const label = [KIND_LABEL[kind], title, parent].filter(Boolean).join("，");
      return `<div class="search-card" data-path="${escapeHtml(v.path)}" role="button" tabindex="0" aria-label="${escapeHtml(label)}">
        <div class="search-card-cover">${cover}<span class="search-kind-badge">${KIND_LABEL[kind] || "视频"}</span></div>
        <div class="search-card-info">
          <div class="search-card-title">${escapeHtml(title)}</div>
          <div class="search-card-path" title="${escapeHtml(v.path || "")}">${escapeHtml(parent || KIND_LABEL[kind])}</div>
        </div>
      </div>`;
    }

    let _posterObserver = null;
    const loadedPosters = new Set();
    const nearPosters = new Set();

    function unloadPoster(vid) {
      loadedPosters.delete(vid);
      vid.onloadeddata = vid.onerror = null;
      vid.classList.remove("ready");
      if (vid.hasAttribute("src")) {
        vid.removeAttribute("src");
        vid.load();
      }
    }

    function observePosters(root) {
      if (!("IntersectionObserver" in window)) return;
      if (!_posterObserver) {
        _posterObserver = new IntersectionObserver(entries => {
          for (const {target:vid, isIntersecting} of entries) {
            if (!vid.isConnected || !vid.dataset.observed || !_visible) continue;
            if (!isIntersecting) { nearPosters.delete(vid); continue; }
            nearPosters.add(vid);
            loadedPosters.delete(vid);
            loadedPosters.add(vid);
            if (vid.hasAttribute("src")) continue;
            vid.onloadeddata = () => vid.classList.add("ready");
            vid.onerror = () => {
              if (!vid.error) return;
              _posterObserver.unobserve(vid);
              nearPosters.delete(vid);
              unloadPoster(vid);
              vid.remove();
            };
            vid.preload = "metadata";
            vid.src = vid.dataset.src;
          }
          // 留住附近几屏，返回浏览时不用立即重新下载。
          for (const vid of loadedPosters) {
            if (loadedPosters.size <= 24) break;
            if (!nearPosters.has(vid)) unloadPoster(vid);
          }
        }, { root: $("#search-body"), rootMargin: "200px 0px" });
      }
      root.querySelectorAll("video.search-card-poster[data-src]:not([data-observed])").forEach(vid => {
        vid.dataset.observed = "1";
        _posterObserver.observe(vid);
      });
    }

    export function releasePosters() {
      _posterObserver?.disconnect();
      nearPosters.clear();
      for (const vid of loadedPosters) unloadPoster(vid);
      $$("#search-grid video.search-card-poster").forEach(vid => { delete vid.dataset.observed; });
    }

    function renderResults(items, q) {
      const grid = $("#search-grid");
      const empty = $("#search-empty");
      if (!items.length) {
        grid.classList.add("hidden");
        empty.textContent = q ? `没有找到「${q}」` : "暂无媒体";
        empty.classList.remove("hidden");
        return;
      }
      empty.classList.add("hidden");
      grid.innerHTML = items.map(resultCardHtml).join("");
      grid.classList.remove("hidden");
      observePosters(grid);
    }

    function chooseResult(card) {
      const path = card.dataset.path;
      if ($("#search-input").value.trim() !== _q) return;
      if (!_visible || !_ready || _owner !== state.user?.id || _lib !== (state.libraryId || null)) return;
      anchor = {node:card, top:$("#search-body").scrollTop};
      openLibrarySelection({ rows: [...rows.values()], path, consumed: _consumed, total: _total, query: _q, mode: _mode });
    }

    export function bindSearchPage() {
      document.addEventListener("nastok:page", ({ detail }) => {
        _visible = detail === "page-search";
        if (detail === "page-login") clearResults();
        else if (!_visible) {
          releasePosters();
          clearTimeout(_timer);
          ++_gen;
          _loadingMore = false;
          $("#search-spinner").classList.add("hidden");
        }
      });
      document.addEventListener("nastok:catalog", () => {
        if (_visible) runSearch($("#search-input").value);
        else clearResults();
      });
      $("#search-retry")?.addEventListener("click", async () => {
        if (!_retryPage) return;
        if (_retryPage === 1) { await runSearch($("#search-input").value); return; }
        _retryPage = 0;
        $("#search-recovery").classList.add("hidden");
        if (await loadMore()) await ensureGridFill();
      });
      $("#search-input").addEventListener("compositionend", e => {
        clearTimeout(_timer);
        const query = e.target.value;
        _timer = setTimeout(() => runSearch(query), 320);
      });
      $("#search-input").addEventListener("input", e => {
        syncClearBtn();
        clearTimeout(_timer);
        if (e.isComposing) return;
        const val = $("#search-input").value;
        const empty = !val.trim();
        if (empty && state.query) exitSearchFeed({ reload: true });
        _timer = setTimeout(() => runSearch(val), empty ? 80 : 320);
      });
      $("#search-input").addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          clearTimeout(_timer);
          runSearch($("#search-input").value);
        }
      });
      $("#search-clear-btn").addEventListener("click", () => {
        const input = $("#search-input");
        input.value = "";
        syncClearBtn();
        clearTimeout(_timer);
        // 若 feed 正处于搜索过滤态,重置标志外还要真正重载回普通列表,
        // 否则返回播放页仍是搜索过滤的列表(仅清标志不够)
        const reload = state.query !== "";
        exitSearchFeed({ reload });
        runSearch("");
        input.focus();
      });
      $("#search-grid").addEventListener("error", e => {
        const img = e.target;
        if (img.matches(".search-card-cover img")) {
          img.insertAdjacentHTML("beforebegin", MEDIA_MODE_ICON.images());
          img.remove();
        }
      }, true);
      $("#search-grid").addEventListener("click", (e) => {
        const card = e.target.closest(".search-card");
        if (card) chooseResult(card);
      });
      $("#search-grid").addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const card = e.target.closest(".search-card");
        if (card) {
          e.preventDefault();
          chooseResult(card);
        }
      });
      $("#search-filters").addEventListener("click", (e) => {
        const btn = e.target.closest(".search-filter");
        if (!btn || btn.dataset.mode === _mode) return;
        _mode = btn.dataset.mode;
        $$("#search-filters .search-filter").forEach((b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-selected", on ? "true" : "false");
        });
        runSearch($("#search-input").value);
      });
      // 无限滚动：接近底部 300px 时加载下一页
      $("#search-body").addEventListener("scroll", () => {
        const el = $("#search-body");
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 300) loadMore();
      });
    }
