/* feed.js — Feed 列表/播放/滑动/轮滚/键盘/帮助(由 split_frontend.py 机械切割,勿手改顺序) */
import { openAdmin } from './admin.js';
import { isStaff, isSysadmin } from './auth.js';
import { ERROR_ICON, ICON, PLAY_ICON } from './icons.js';
import { bindGlobalProgress, bindMediaSession, bumpChrome, setAmbientSource, ensureAlbumImages, loadStill, exitImmersive, fillAlbumTrack, getCurrentVideo, revealChrome, saveWatchPos, setAlbumIndex, setMediaMode, setPlaybackRate, setPlayMode, setProgressUI, setDockTitle, syncMediaLabel, updateAlbumProgress, updateDockForKind } from './player.js';
import { convertedUrl, conversionStatus, ensurePlan, invalidateMissingConversion, nativeContainer, startConversion } from './playback.js';
import { shareVideo, unshareVideo } from './share-page.js';
import { MEDIA_MODES, NEXT_PAGE_PREFETCH_THRESHOLD, VIDEO_KEEP_BEHIND, VIDEO_METADATA_AHEAD, albumImageCount, currentItem, itemKind, state } from './state.js';
import { openTagModal, refreshTagCache } from './tags.js';
import { $, $$, api, escapeHtml, fmtBytes, fmtDateTime, fmtUtc, isMobileFeed, lsGet, lsSet, showPage } from './util.js';

    /* ---------- 进入 Feed / 内容筛选 ---------- */
    const KIND_LABEL = { video: "视频", image: "图片", album: "相册" };
    const ROLE_LABEL = { sysadmin: "系统管理员", admin: "管理员", user: "用户" };

    /** 登录后进入 Feed：按角色装配入口与账户信息并首次加载（供 main.js/auth.js 调用） */
    export function enterFeed() {
      const staff = isStaff();
      $("#nav-admin")?.classList.toggle("hidden", !staff);
      $("#me-admin")?.classList.toggle("hidden", !staff);
      $("#rail-share-btn")?.classList.toggle("hidden", !staff);
      $("#backup-download-btn")?.classList.toggle("hidden", !isSysadmin());
      $("#backup-restore-label")?.classList.toggle("hidden", !isSysadmin());
      syncAccountUi();
      showPage("page-feed");
      setPlayMode(state.playMode, false);
      state.tagId = null;
      state.tagged = false;
      resetAndLoad();
      refreshTagCache().catch(() => {});
      maybeShowFirstHelp();
    }

    /** 侧栏与「设置」页的账户信息 */
    export function syncAccountUi() {
      const u = state.user;
      if (!u) return;
      const role = isSysadmin() ? "sysadmin" : (u.role || "user");
      const initial = (u.username || "?").slice(0, 1);
      for (const id of ["#side-avatar", "#me-avatar"]) { const el = $(id); if (el) el.textContent = initial; }
      if ($("#side-username")) $("#side-username").textContent = u.username;
      if ($("#side-role")) $("#side-role").textContent = ROLE_LABEL[role] || "用户";
      if ($("#me-name")) $("#me-name").textContent = u.username;
      if ($("#me-role")) $("#me-role").textContent = ROLE_LABEL[role] || "用户";
    }

    /** 首次进入:手机弹出手势说明,桌面提示快捷键 */
    function maybeShowFirstHelp() {
      if (isMobileFeed()) {
        if (lsGet("nastok_gesture_guide")) return;
        lsSet("nastok_gesture_guide", "1");
        setTimeout(() => { if ($("#page-feed").classList.contains("active")) $("#help-overlay").classList.remove("hidden"); }, 700);
      } else if (!lsGet("nastok_help_hint")) {
        lsSet("nastok_help_hint", "1");
        setTimeout(() => showFeedToast("按 ? 查看快捷键，双击画面可喜欢", 3200), 800);
      }
    }

    /** 由 state 推导当前筛选值：tag:{id} / __all__ / fav / all */
    export function currentTabValue() {
      if (state.tagId) return `tag:${state.tagId}`;
      if (state.tagged) return "__all__";
      return state.tab === "fav" ? "fav" : "all";
    }

    /** 同步侧栏、手机顶部标签的选中态 */
    export function syncFeedTabSelect() {
      const val = currentTabValue();
      const view = $("#app-shell")?.dataset.view || "feed";
      $$(".sidebar [data-filter], .sidebar .side-tag").forEach((el) => {
        const on = view === "feed" && el.dataset.filter === val;
        if (on) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
      });
      const tagMode = val === "__all__" || val.startsWith("tag:");
      $$("#feed-tabs button").forEach((b) => {
        const f = b.dataset.filter;
        b.setAttribute("aria-pressed", String(f === "tagged" ? tagMode : f === val));
      });
      const label = $("#tab-tag-label");
      if (label) {
        const tag = state.tagId && (state.tags || []).find((t) => t.id === state.tagId);
        label.textContent = tag ? tag.name : "标记";
      }
    }

    /** 应用内容筛选并回到播放页 */
    export function applyFilter(val) {
      if (val === "all" || val === "fav") {
        state.tab = val;
        state.tagId = null;
        state.tagged = false;
      } else if (val === "__all__") {
        state.tab = null;
        state.tagId = null;
        state.tagged = true;
      } else if (val.startsWith("tag:")) {
        state.tab = null;
        state.tagId = Number(val.slice(4)) || null;
        state.tagged = false;
      } else {
        return;
      }
      // 任何筛选切换都退出搜索结果态
      state.query = "";
      state.seed = null;
      if (!$("#page-feed").classList.contains("active")) showPage("page-feed");
      syncFeedTabSelect();
      resetAndLoad();
    }

    // 存储库切换：全部存储库 或 单一存储库；切库后回到“全部”筛选并重载
    export function switchLibrary(id) {
      const n = id ? Number(id) : null;
      if (n === state.libraryId) return;
      state.libraryId = n || null;
      lsSet("nastok_library", state.libraryId ? String(state.libraryId) : "");
      state.tab = "all";
      state.tagId = null;
      state.tagged = false;
      state.query = "";
      state.seed = null;
      syncFeedTabSelect();
      resetAndLoad();
    }
    export async function refreshLibraryOptions() {
      const sel = $("#library-select");
      if (!sel) return;
      try {
        const data = await api("/api/libraries");
        const libs = Array.isArray(data.items) ? data.items : [];
        sel.innerHTML =
          '<option value="">全部存储库</option>' +
          libs.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join("");
        sel.value = state.libraryId ? String(state.libraryId) : "";
      } catch (_) { /* 下拉取库失败不阻塞，保持“全部存储库” */ }
    }
    $("#library-select")?.addEventListener("change", (e) => switchLibrary(e.target.value));

    // 媒体类型分段(播放页顶部与设置页各一组)
    $$("#media-seg button, #me-media-seg button").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.mode === state.mediaMode) return;
        setMediaMode(btn.dataset.mode, true, true);
      });
    });

    // 播放顺序三态循环：顺序 → 随机 → 单个循环
    const PLAY_MODE_NEXT = { order: "random", random: "loop", loop: "order" };
    const PLAY_MODE_LABEL = { order: "顺序", random: "随机", loop: "单个循环" };
    $("#dock-sort-btn")?.addEventListener("click", () => {
      setPlayMode(PLAY_MODE_NEXT[state.playMode] || "order", true, true);
      showFeedToast(`播放顺序：${PLAY_MODE_LABEL[state.playMode]}`, 1400, true);
    });
    $("#dock-mute-btn")?.addEventListener("click", () => {
      revealChrome();
      $("#mute-btn").click();
    });

    export function showFeedToast(msg, ms, compact) {
      const el = $("#feed-toast");
      if (!el) return;
      el.textContent = msg;
      el.classList.toggle("compact", !!compact);
      el.classList.add("show");
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove("show"), ms || 2200);
    }

    export function updateFeedCounter() {
      $("#page-feed").classList.toggle("no-media", !state.videos.length);
      const el = $("#feed-counter");
      if (!el) return;
      const cur = state.videos.length ? state.index + 1 : 0;
      const total = state.total || state.videos.length || 0;
      const more = state.hasMore ? "+" : "";
      el.textContent = `${cur} / ${total}${more}`;
      el.title = state.hasMore
        ? `当前第 ${cur} 个，已加载 ${state.videos.length} 个，共约 ${total} 个（还可继续加载）`
        : `当前第 ${cur} 个，共 ${total} 个（已全部看完）`;
    }

    // 清空 slide 轨道前先中止在途视频请求（pause + 去 src + load()）；
    // 直接 innerHTML="" 会让 preload=auto 的下载持续到元素被 GC
    export function clearFeedTrack() {
      $$("#feed-track video").forEach(unmountVideoSrc);
      $("#feed-track").innerHTML = "";
    }

    let feedStale = false;
    export function markFeedStale() {
      feedStale = true;
      if ($("#app-shell").classList.contains("active") && $("#page-feed").classList.contains("active")) resumeFeed();
    }
    export function resumeFeed() {
      if (feedStale) resetAndLoad().catch(() => { feedStale = true; });
      else playCurrent();
    }

    export function resetAndLoad(forceRefresh) {
      feedStale = false;
      state.loadGen += 1;
      state.videos = [];
      state.index = 0;
      state.page = 1;
      state.total = 0;
      state.hasMore = true;
      setAmbientSource(null);
      closeDockMenu();
      state.viewed.clear();
      state.currentVideo = null;
      clearFeedTrack();
      bindGlobalProgress(null);
      updateFeedCounter();
      updateSearchExit();
      // 列表已清空,立即把喜欢按钮置为空心禁用态,加载期间不再残留上一条状态
      syncDockFav();
      // 切换标签等事件不等待请求，失败由 loadVideos 展示重试。主动等待的调用方仍能捕获原错误。
      const request = loadVideos(true, !!forceRefresh);
      request.catch(() => {});
      return request;
    }

    /** 直接从用户看到的结果接续播放；下一页按服务端已消费条数衔接，而不是从头找。 */
    export function openLibrarySelection({ rows, path, consumed, total, query, mode }) {
      const index = rows.findIndex(row => row.path === path);
      if (index < 0) return false;
      feedStale = false;
      invalidatePendingLoad();
      clearTimeout(_settleTimer);
      state._settling = false;
      pauseAll();
      clearFeedTrack();
      bindGlobalProgress(null);
      state.viewed.clear();
      state.query = query;
      state.seed = null;
      state.tab = "all";
      state.tagId = null;
      state.tagged = false;
      setMediaMode(mode, false);
      setPlayMode("order", false);
      state.videos = rows.map(row => ({ ...row }));
      state.index = index;
      state.total = total;
      state.hasMore = consumed < total;
      // 网格每页50条，播放流每页8条；边界重叠的路径由 loadVideos 去重。
      state.page = Math.floor(consumed / state.limit) + 1;
      $("#feed-empty").classList.add("hidden");
      updateSearchExit();
      showPage("page-feed");
      goTo(index, false);
      playCurrent();
      return true;
    }

    /** 作废在途分页请求并复位加载状态。
     * 删除条目后会重算 state.page，若放任在途响应返回，其末尾的
     * state.page = page + 1 会用旧值覆盖重算结果；而 loadVideos 的
     * finally 只在同代时清理，gen 递增后需在这里补清 loading/loader。 */
    export function invalidatePendingLoad() {
      state.loadGen += 1;
      state.loading = false;
      state.loadPromise = null;
      $("#feed-loader").classList.add("hidden");
    }

    export async function loadVideos(initial, forceRefresh, quiet = false) {
      if (!initial && !state.hasMore) return state.videos;
      // 加载更多可复用进行中的请求；初始加载绝不能复用「加载更多」的 Promise
      if (!initial && state.loading && state.loadPromise) return state.loadPromise;

      const myGen = state.loadGen;
      state.loading = true;
      if (initial) {
        $("#feed-loader").classList.remove("hidden");
        $("#feed-empty").classList.add("hidden");
      } else if (!quiet) {
        showFeedToast("正在加载更多…", 1200);
      }

      state.loadPromise = (async () => {
        try {
          const page = initial ? 1 : state.page;
          const qs = new URLSearchParams({
            sort: state.sort,
            page: String(page),
            limit: String(state.limit),
            media_mode: state.mediaMode || "video",
          });
          if (state.sort === "random" && state.seed) qs.set("seed", state.seed);
          if (forceRefresh) qs.set("refresh", "true");
          if (state.tab === "fav") qs.set("favorites", "true");
          if (state.tagId) qs.set("tag_id", String(state.tagId));
          else if (state.tagged) qs.set("tagged", "true");
          if (state.libraryId) qs.set("library_id", String(state.libraryId));
          if (state.query) qs.set("q", state.query);
          const data = await api(`/api/videos/list?${qs}`);
          // 已被刷新/切 Tab 作废
          if (myGen !== state.loadGen) return data;

          if (data.seed) state.seed = data.seed;
          state.total = data.total;
          if (Array.isArray(data.library_ids)) state.lastLibraryIds = data.library_ids;

          if (!data.items.length && page === 1) {
            state.hasMore = false;
            renderFeedEmpty();
          } else {
            $("#feed-empty").classList.add("hidden");
          }

          if (!data.items.length) {
            state.hasMore = false;
          } else {
            // 客户端删除过条目后服务端分页窗口整体前移，可能重复下发已加载项；
            // 按 path 去重，只追加新条目
            const known = new Set(state.videos.map((it) => it && it.path).filter(Boolean));
            const fresh = data.items.filter(it => {
              if (known.has(it.path)) return false;
              known.add(it.path);
              return true;
            });
            state.videos.push(...fresh);
            if (fresh.length) renderSlides();
            state.page = page + 1;
            state.hasMore = state.videos.length < data.total && page * state.limit < data.total;
          }

          if (initial && state.videos.length) {
            goTo(0, false);
            playCurrent();
          } else if (data.items.length) {
            syncVideoWindow();
            ensureUpcomingPage();
          }
          updateFeedCounter();
          return data;
        } catch (ex) {
          if (myGen !== state.loadGen) throw ex;
          if (ex.status === 403 && state.user && state.user.must_change_password) {
            showPage("page-change-pwd");
          } else if (ex.status === 403 && initial && state.libraryId) {
            // 本机记住的存储库已被删除/收回授权(或换了账户登录):回退到「全部存储库」,
            // 否则每次进入都 403 且无从恢复
            state.libraryId = null;
            lsSet("nastok_library", "");
            const sel = $("#library-select");
            if (sel) sel.value = "";
            showFeedToast("所选存储库已不可用，已切换为全部存储库", 2600);
            queueMicrotask(() => resetAndLoad());
            // 已自行恢复,不再向上抛(调用方多为不 catch 的 resetAndLoad(),否则产生未处理 rejection)
            return null;
          } else if (ex.status === 401) {
            showPage("page-login");
          } else {
            console.error(ex);
            if (initial) {
              state.hasMore = false;
              updateFeedCounter();
              $("#feed-empty").classList.remove("hidden");
              $("#feed-empty-title").textContent = "暂时无法加载媒体";
              $("#feed-empty-sub").textContent = ex.status ? `请求失败（${ex.status}）` : "请检查网络和 NAS 连接";
              const retry = document.createElement("button");
              retry.type = "button";
              retry.className = "btn btn-primary";
              retry.textContent = "重新加载";
              retry.onclick = () => resetAndLoad().catch(() => {});
              $("#feed-empty-actions").replaceChildren(retry);
            } else if (!quiet) showFeedToast("下一页暂时无法加载", 2800);
          }
          throw ex;
        } finally {
          if (myGen === state.loadGen) {
            state.loading = false;
            state.loadPromise = null;
            $("#feed-loader").classList.add("hidden");
          }
        }
      })();

      return state.loadPromise;
    }

    export function streamUrl(v) {
      const rel = (v && (v.path || "")) || "";
      // 按段编码，保留真实 `/`，避免整路径 %2F 在部分环境下歧义
      const encoded = rel
        .split("/")
        .filter((p) => p.length)
        .map((p) => encodeURIComponent(p))
        .join("/");
      const base = `/api/videos/stream/${encoded || (v && v.encoded_path) || ""}`;
      if (v && v.mtime != null && v.mtime !== "") return `${base}?v=${encodeURIComponent(v.mtime)}`;
      return base;
    }

    /* ---------- 格式转换:原文件 / 转封装 / 转码 ---------- */

    /** 实际用于播放的地址;转换未完成或尚未判断(非原生容器)时返回 null */
    export function playUrl(v) {
      if (!v || itemKind(v) !== "video") return v ? streamUrl(v) : null;
      if (!v._plan) return nativeContainer(v.path) ? streamUrl(v) : null;
      if (v._plan === "direct") return streamUrl(v);
      return v._ready ? convertedUrl(v, v._plan) : null;
    }

    function slideOf(v) {
      const i = state.videos.indexOf(v);
      return i < 0 ? null : $(`#feed-track .video-slide[data-index="${i}"]`);
    }

    function refreshItem(v) {
      const i = state.videos.indexOf(v);
      if (i < 0) return;
      if (i === state.index && $("#page-feed").classList.contains("active")) playCurrent();
      else syncVideoWindow();
    }

    function conversionText(v, st) {
      const pct = Math.round(((st && st.progress) || 0) * 100);
      return v._plan === "transcode"
        ? `正在转码 ${pct}%（首次播放需要等待，之后可直接打开）`
        : `正在转换格式 ${pct}%`;
    }

    /** 判断播放方式;需要转换时启动(转封装对当前与下一条预先启动,完整转码只对当前条) */
    function planVideo(i) {
      const v = state.videos[i];
      if (!v || itemKind(v) !== "video") return;
      if (v._plan) {
        const want = v._plan === "remux" || i === state.index;
        if (v._plan !== "direct" && !v._ready && !v._converting && !v._convError && want) runConversion(v);
        return;
      }
      ensurePlan(v).then((plan) => {
        const idx = state.videos.indexOf(v);
        if (idx < 0) return;
        if (plan === "direct") {
          if (!nativeContainer(v.path) && !(v._info && v._info.ffmpeg)) {
            const slide = slideOf(v);
            if (slide && !slide.querySelector(".unplayable-badge")) {
              const badge = document.createElement("div");
              badge.className = "unplayable-badge";
              badge.textContent = "浏览器可能无法播放，请下载";
              slide.appendChild(badge);
            }
          }
          if (!nativeContainer(v.path)) refreshItem(v);
          return;
        }
        if (!v._ready && (plan === "remux" || idx === state.index)) runConversion(v);
        refreshItem(v);
      });
    }

    async function runConversion(v) {
      if (v._converting) return;
      v._converting = true;
      const mode = v._plan;
      try {
        let st = await startConversion(v, mode);
        while (st.status === "queued" || st.status === "running") {
          const slide = slideOf(v);
          if (slide && state.videos.indexOf(v) === state.index) slide._showLoader?.(conversionText(v, st));
          await new Promise((r) => setTimeout(r, 1200));
          const idx = state.videos.indexOf(v);
          // 滑远或列表已重置就停止轮询,服务端继续转换,回来时再接着查
          if (idx < 0 || Math.abs(idx - state.index) > 1) return;
          st = await conversionStatus(v, mode);
        }
        if (st.status === "done") {
          v._ready = true;
          refreshItem(v);
        } else {
          failConversion(v, st.error);
        }
      } catch (ex) {
        if (ex.status === 429) {
          // 服务器转换队列已满:提示排队,稍后仍是当前条时再试
          const slide = slideOf(v);
          if (slide && state.videos.indexOf(v) === state.index) slide._showLoader?.("转换任务较多，排队中…");
          setTimeout(() => {
            if (state.videos.indexOf(v) === state.index) runConversion(v);
          }, 5000);
        } else {
          failConversion(v, ex.message);
        }
      } finally {
        v._converting = false;
      }
    }

    function failConversion(v, reason) {
      v._convError = reason || "转换失败";
      const slide = slideOf(v);
      if (slide && state.videos.indexOf(v) === state.index) {
        slide._showError?.(`格式转换失败（${v._convError}），可在「更多 → 下载原文件」后用本地播放器打开`);
      }
    }

    /** 原文件播放失败或只有声音时,若服务器能转换,改走完整转码(每条只回退一次) */
    function fallbackToTranscode(v) {
      if (!v || v._fellBack || !(v._info && v._info.ffmpeg) || v._plan === "transcode") return false;
      v._fellBack = true;
      v._plan = "transcode";
      v._ready = false;
      v._convError = "";
      const idx = state.videos.indexOf(v);
      if (idx === state.index) runConversion(v);
      refreshItem(v);
      return true;
    }

    export function downloadUrl(v) {
      return `${streamUrl(v).split("?")[0]}?download=1`;
    }

    export async function diagnoseMediaError(url) {
      if (!url) return null;
      try {
        const res = await fetch(url, {
          method: "GET",
          credentials: "include",
          headers: { Range: "bytes=0-0" },
        });
        if (res.status === 401 || res.status === 403) {
          let detail = "";
          try {
            const data = await res.json();
            detail = (data && data.detail) || "";
          } catch (_) {}
          return { status: res.status, message: res.status === 401 ? "登录已失效，请重新登录" : (detail || "无权限播放，请重新登录") };
        }
        if (res.status >= 400) return { status: res.status, message: `加载失败（${res.status}）` };
        return null;
      } catch (_) {
        return { status: 0, message: "网络错误，无法加载" };
      }
    }

    export function bumpLoadGen(video) {
      const g = Number(video.dataset.loadGen || 0) + 1;
      video.dataset.loadGen = String(g);
      return g;
    }

    export function isVideoDead(video) {
      if (!video) return true;
      if (video.error) return true;
      // 有 src 却完全无资源
      try {
        if (video.getAttribute("src") && video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) return true;
      } catch (_) {}
      return false;
    }

    export function mountVideoSrc(video, url, { force = false, preload = "auto" } = {}) {
      if (!video || !url) return 0;
      const cur = video.getAttribute("src");
      if (!force && cur === url && !isVideoDead(video)) {
        video.preload = preload;
        video.muted = state.muted;
        video.volume = state.volume;
        return Number(video.dataset.loadGen || 0);
      }
      const gen = bumpLoadGen(video);
      video.preload = preload;
      video.muted = state.muted;
      video.volume = state.volume;
      if (cur) {
        try { video.pause(); } catch (_) {}
        video.removeAttribute("src");
        try { video.load(); } catch (_) {}
      }
      video.src = url;
      try { video.load(); } catch (_) {}
      return gen;
    }

    export function unmountVideoSrc(video) {
      if (!video) return;
      bumpLoadGen(video);
      try { video.pause(); } catch (_) {}
      video.playbackRate = 1;
      if (video.getAttribute("src")) {
        video.removeAttribute("src");
        try { video.load(); } catch (_) {}
      }
      video.preload = "none";
    }


    export function renderFeedEmpty() {
      if (!state.videos.length) {
        state.hasMore = false;
        state.currentVideo = null;
        closeDockMenu();
        setAmbientSource(null);
      }
      const box = $("#feed-empty");
      const title = $("#feed-empty-title");
      const sub = $("#feed-empty-sub");
      const actions = $("#feed-empty-actions");
      box.classList.remove("hidden");
      actions.innerHTML = "";
      if (state.query) {
        title.textContent = "没有匹配的内容";
        sub.textContent = `没有找到「${state.query}」`;
      } else if (state.tab === "fav" || state.tagId || state.tagged) {
        const fav = state.tab === "fav";
        title.textContent = fav ? "还没有喜欢的内容" : "这个标记下还没有内容";
        sub.textContent = fav
          ? "播放时双击画面或点右侧爱心，就会收进这里"
          : "播放时点右侧「标记」，把内容归到这里";
        const go = document.createElement("button");
        go.type = "button";
        go.className = "btn btn-primary btn-sm";
        go.textContent = "去推荐看看";
        go.addEventListener("click", () => {
          state.tab = "all";
          state.tagId = null;
          state.tagged = false;
          syncFeedTabSelect();
          state.seed = null;
          resetAndLoad();
        });
        actions.appendChild(go);
      } else {
        const noLibs = Array.isArray(state.lastLibraryIds) && state.lastLibraryIds.length === 0;
        title.textContent = noLibs ? "未分配存储库" : "暂无媒体";
        sub.textContent = noLibs
          ? "请联系管理员为你分配可访问的存储库"
          : "请检查媒体类型和当前存储库";
        if (isStaff()) {
          const go = document.createElement("button");
          go.type = "button";
          go.className = "btn btn-primary btn-sm";
          go.textContent = noLibs ? "去分配存储库" : "去配置存储库";
          go.addEventListener("click", () => openAdmin(noLibs ? "users" : "libs"));
          actions.appendChild(go);
        }
        const refresh = document.createElement("button");
        refresh.type = "button";
        refresh.className = "btn btn-ghost btn-sm";
        refresh.textContent = "重新扫描";
        refresh.addEventListener("click", () => doPullRefresh());
        actions.appendChild(refresh);
      }
      syncDockFav();
      syncDesktopPlayerControls();
      updateFeedCounter();
      notifyItemChange();
    }

    export function removeSlideAt(idx) {
      // 先作废在途分页：下面重算的 state.page 不能被在途响应的旧值覆盖
      invalidatePendingLoad();
      state.videos.splice(idx, 1);
      state.total = Math.max(0, (state.total || 0) - 1);
      // 删除后按列表新长度重算下一页，防止偏移跳过条目。
      // 随机列表在媒体总数改变后会重新洗牌，从第一页补齐未加载的路径。
      state.page = state.sort === "random" ? 1 : Math.floor(state.videos.length / state.limit) + 1;
      clearTimeout(_settleTimer);
      state._settling = false;
      pauseAll();
      clearFeedTrack();
      if (!state.videos.length) {
        state.index = 0;
        renderFeedEmpty();
        bindGlobalProgress(null);
        return;
      }
      // 不必 renderSlides(0) 为整个列表建 DOM:goTo → syncVideoWindow 只重建窗口内 slide
      state.index = Math.min(state.index - (idx < state.index ? 1 : 0), state.videos.length - 1);
      goTo(state.index, false);
      playCurrent();
    }

    /** 切换喜欢;btn 为右侧操作栏的喜欢按钮(图标写在 .rail-ic 内) */
    export async function toggleFavorite(v, btn) {
      const path = v && v.path;
      if (!path || state._favInflight[path]) return;
      const isFav = !!v.favorited;
      const userId = state.user?.id;
      state._favInflight[path] = true;
      if (btn) btn.disabled = true;
      try {
        await api("/api/favorites", { method: isFav ? "DELETE" : "POST", body: JSON.stringify({ path }) });
        if (state.user?.id !== userId) return;
        const idx = state.videos.findIndex(row => row.path === path);
        if (idx >= 0) state.videos[idx].favorited = !isFav;
        document.dispatchEvent(new Event("nastok:catalog"));
        if (isFav) {
          showFeedToast("已取消喜欢", 1400, true);
          if (state.tab === "fav" && idx >= 0) removeSlideAt(idx);
        } else {
          showFeedToast("已加入喜欢", 1400, true);
          if (btn && currentItem()?.path === path) {
            btn.classList.remove("pop");
            void btn.offsetWidth;
            btn.classList.add("pop");
          }
        }
      } catch (ex) {
        showFeedToast(ex.message || "喜欢操作失败", 2500);
      } finally {
        if (btn) btn.disabled = false;
        delete state._favInflight[path];
        syncDockFav();
        notifyItemChange();
      }
    }

    /** 当前条目或其状态变化时通知(信息栏据此刷新) */
    export function notifyItemChange() {
      document.dispatchEvent(new CustomEvent("nastok:item"));
    }

    function setRailIcon(btn, svg) {
      const ic = btn && btn.querySelector(".rail-ic");
      if (ic) ic.innerHTML = svg;
    }

    /** 右侧操作栏:按当前条目刷新喜欢 / 分享状态与可用性 */
    export function syncDockFav() {
      const btn = $("#dock-fav-btn");
      if (!btn) return;
      const v = currentItem();
      const fav = !!(v && v.favorited);
      btn.classList.toggle("active", fav);
      setRailIcon(btn, ICON.heart(fav));
      btn.title = fav ? "取消喜欢" : "喜欢";
      btn.setAttribute("aria-label", fav ? "取消喜欢" : "喜欢");
      btn.setAttribute("aria-pressed", String(fav));
      btn.disabled = !v;
      const share = $("#rail-share-btn");
      if (share) {
        share.classList.toggle("is-on", !!(v && v.shared));
        share.querySelector(".rail-label").textContent = v && v.shared ? "已分享" : "分享";
        share.disabled = !v;
      }
      for (const id of ["#rail-tag-btn", "#dock-more-btn"]) {
        const b = $(id);
        if (b) b.disabled = !v;
      }
      const muteBtn = $("#dock-mute-btn");
      if (muteBtn && !v) muteBtn.disabled = true;
    }
    setRailIcon($("#rail-tag-btn"), ICON.tag(false));
    setRailIcon($("#rail-share-btn"), ICON.share());
    setRailIcon($("#dock-more-btn"), ICON.more());

    /* ---------- 「更多」菜单 ---------- */

    function chooseRemoval(p) {
      const dialog = $("#delete-dialog");
      const form = dialog.querySelector("form");
      const options = $("#delete-options");
      const warning = $("#delete-warning");
      form.reset();
      dialog.returnValue = "";
      options.hidden = false;
      $("#delete-heading").textContent = "删除媒体";
      $("#delete-path").textContent = p.path;
      $("#delete-scope").textContent = p.kind === "album"
        ? `含子目录共${p.selected}张图片（${fmtBytes(p.bytes)}），保留${p.videos}个视频和${p.other}个其他文件。`
        : `${p.videos ? "视频" : "图片"} · ${fmtBytes(p.bytes)}`;
      $("#delete-direct").hidden = !p.permanent_revision;
      $("#delete-retention").textContent = p.days ? `可在后台恢复，${p.days}天后自动彻底删除` : "可在后台恢复，不自动清理";
      warning.textContent = `同时移除相关喜欢、标记，停用${p.shares}个公开分享。恢复原片不会恢复这些记录。`;
      warning.classList.remove("trash-danger");
      $("#delete-submit").textContent = "确认删除";
      $("#delete-cancel").onclick = () => dialog.close();
      form.onsubmit = (event) => {
        event.preventDefault();
        if (form.elements.method.value !== "permanent") return dialog.close("recycle");
        if (options.hidden) return dialog.close("permanent");
        options.hidden = true;
        $("#delete-heading").textContent = "确认彻底删除？";
        warning.textContent = "原文件将被永久删除，无法从回收站恢复。";
        warning.classList.add("trash-danger");
        $("#delete-submit").textContent = "彻底删除";
        $("#delete-cancel").focus();
      };
      return new Promise(resolve => {
        dialog.onclose = () => resolve(dialog.returnValue);
        dialog.showModal();
      });
    }

    let deleting = false;
    async function deleteMedia(v) {
      if (deleting) return;
      deleting = true;
      const video = getCurrentVideo();
      const playing = video && !video.paused;
      video?.pause();
      try {
        const p = await api("/api/videos/delete-preview?path=" + encodeURIComponent(v.path));
        if (currentItem() !== v || !$("#page-feed").classList.contains("active")) return;
        const method = await chooseRemoval(p);
        if (!method || currentItem() !== v) return;
        const permanent = method === "permanent";
        // 先接上分页边界的下一条，避免删除后服务端偏移变化跳过它。
        while (state.hasMore && currentItem() === v && state.index === state.videos.length - 1) {
          const page = state.page;
          await loadVideos(false, false, true);
          if (state.page <= page) break;
        }
        if (currentItem() !== v) return;
        const result = await api("/api/videos/delete", { method: "DELETE", body: JSON.stringify({
          path: p.path, revision: permanent ? p.permanent_revision : p.revision, permanent, confirm: permanent,
        }) });
        document.dispatchEvent(new Event("nastok:catalog"));
        const idx = state.videos.indexOf(v);
        if (idx >= 0) removeSlideAt(idx);
        if (result.pending?.length) alert("部分暂存文件未能清除，请在存储端核对：" + result.pending.join("、"));
        else showFeedToast(permanent ? "已彻底删除" : "已移至媒体回收站", 2400);
      } catch (ex) {
        showFeedToast(ex.message || "删除失败，请刷新后核对", 4000);
      } finally {
        deleting = false;
        if (playing && video === getCurrentVideo() && $("#page-feed").classList.contains("active")) {
          video.play().catch(() => {});
        }
      }
    }

    function closeDockMenu() {
      $("#dock-more-menu")?.classList.add("hidden");
      $("#dock-more-btn")?.setAttribute("aria-expanded", "false");
    }

    function openDockMenu() {
      const menu = $("#dock-more-menu");
      const v = currentItem();
      if (!menu || !v) return;
      menu.innerHTML = "";
      const add = (icon, label, onClick) => {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "side-more-item";
        el.innerHTML = `${icon}<span>${label}</span>`;
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeDockMenu();
          onClick();
        });
        menu.appendChild(el);
      };
      add(ICON.info(), "媒体信息", () => openInfoModal(currentItem()));
      if (itemKind(v) !== "album") {
        add(ICON.download(), "下载原文件", () => {
          const a = document.createElement("a");
          a.href = downloadUrl(currentItem());
          a.download = "";
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
      }
      if (isStaff()) {
        add(ICON.archive(), "删除", () => deleteMedia(v));
      }
      menu.classList.remove("hidden");
      $("#dock-more-btn").setAttribute("aria-expanded", "true");
    }

    $("#dock-more-btn")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      revealChrome();
      if ($("#dock-more-menu").classList.contains("hidden")) openDockMenu();
      else closeDockMenu();
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#dock-more")) closeDockMenu();
    });

    $("#dock-fav-btn")?.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      revealChrome();
      const v = currentItem();
      if (!v) return;
      await toggleFavorite(v, $("#dock-fav-btn"));
    });
    $("#rail-tag-btn")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const v = currentItem();
      if (v) openTagModal(v);
    });
    $("#rail-share-btn")?.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const v = currentItem();
      if (!v || !isStaff()) return;
      if (v.shared) await unshareVideo(v);
      else await shareVideo(v);
    });
    // 模块加载即填入空心图标(此时无当前条目,呈禁用态),避免首次数据到达前按钮空白
    syncDockFav();
    document.addEventListener("nastok:item", syncDockFav);

    /* ---------- 双击喜欢 ---------- */
    const TAP_DELAY = 260;
    let _lastTap = { t: 0, x: 0, y: 0 };
    let _tapTimer = 0;

    /** 区分单击与双击:双击喜欢(只加不取消)并在点击处冒出爱心,单击延迟执行 single */
    function handleTap(e, single) {
      const now = Date.now();
      const near = Math.hypot(e.clientX - _lastTap.x, e.clientY - _lastTap.y) < 48;
      if (now - _lastTap.t < TAP_DELAY + 60 && near) {
        clearTimeout(_tapTimer);
        _lastTap = { t: 0, x: 0, y: 0 };
        likeByDoubleTap(e);
        return;
      }
      _lastTap = { t: now, x: e.clientX, y: e.clientY };
      clearTimeout(_tapTimer);
      _tapTimer = setTimeout(single, TAP_DELAY);
    }

    function likeByDoubleTap(e) {
      const vp = $("#feed-viewport");
      const r = vp.getBoundingClientRect();
      const heart = document.createElement("div");
      heart.className = "heart-burst";
      heart.style.left = `${e.clientX - r.left}px`;
      heart.style.top = `${e.clientY - r.top}px`;
      heart.style.setProperty("--rot", `${Math.round(Math.random() * 30 - 15)}deg`);
      heart.innerHTML = ICON.heart(true);
      vp.appendChild(heart);
      setTimeout(() => heart.remove(), 800);
      const v = currentItem();
      if (v && !v.favorited) toggleFavorite(v, $("#dock-fav-btn"));
    }

    /* ---------- 操作栏贴着画面右侧 ---------- */
    const RAIL_W = 52;
    const NAV_COL = 76;

    /** 桌面按当前画面实际显示宽度,把操作栏放到画面右侧;画面太宽时贴近右边缘 */
    export function positionRail() {
      const vp = $("#feed-viewport");
      if (!vp) return;
      if (isMobileFeed()) {
        vp.style.removeProperty("--rail-x");
        vp.classList.remove("rail-over-media");
        return;
      }
      const W = vp.clientWidth;
      const H = vp.clientHeight;
      const slide = $(`#feed-track .video-slide[data-index="${state.index}"]`);
      let cw = 0;
      let ch = 0;
      const video = slide && slide.querySelector("video");
      if (video && video.videoWidth) {
        cw = video.videoWidth;
        ch = video.videoHeight;
      } else if (slide) {
        const imgs = slide.querySelectorAll(".feed-image");
        const img = imgs[Number(slide.dataset.albumIdx || 0)] || imgs[0];
        if (img && img.naturalWidth) {
          cw = img.naturalWidth;
          ch = img.naturalHeight;
        }
      }
      let shown = W;
      if (cw && ch && state.fitMode === "contain") shown = Math.min(W, (H * cw) / ch);
      const gap = (W - shown) / 2;
      const x = Math.max(NAV_COL, gap - RAIL_W - 24);
      vp.style.setProperty("--rail-x", `${Math.round(x)}px`);
      const overMedia = gap < RAIL_W + NAV_COL + 16;
      vp.classList.toggle("rail-over-media", overMedia);
      if (overMedia) {
        wakeRail();
      } else {
        clearTimeout(_railIdleTimer);
        $("#page-feed")?.classList.remove("rail-idle");
      }
    }
    window.addEventListener("resize", () => positionRail());
    let _railIdleTimer = 0;
    function wakeRail() {
      const page = $("#page-feed");
      if (!page) return;
      page.classList.remove("rail-idle");
      clearTimeout(_railIdleTimer);
      if (isMobileFeed()) return;
      _railIdleTimer = setTimeout(() => {
        const vp = $("#feed-viewport");
        const menuOpen = !$("#dock-more-menu")?.classList.contains("hidden");
        if (vp && vp.classList.contains("rail-over-media") && !menuOpen) page.classList.add("rail-idle");
      }, 2500);
    }
    $("#page-feed")?.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "touch") wakeRail();
    });
    $("#page-feed")?.addEventListener("pointerdown", wakeRail);

    /* 「退出搜索」按钮：清空 state.query 后回到普通列表 */
    const exitLabel = ICON.back() + '<span class="btn-label">退出搜索</span>';
    if ($("#exit-search-btn")) $("#exit-search-btn").innerHTML = exitLabel;
    const exitSearchClick = () => {
      revealChrome();
      exitSearchFeed({ reload: true });
    };
    $("#exit-search-btn")?.addEventListener("click", exitSearchClick);

    /** 根据是否处于搜索过滤状态，切换两个「退出搜索」按钮的显隐 */
    export function updateSearchExit() {
      const active = !!state.query;
      $("#exit-search-btn")?.classList.toggle("hidden", !active);
    }

    /**
     * 彻底退出搜索：清空过滤条件并（可选）重载回普通列表。
     * reload=true 时重置分页并重载普通列表（resetAndLoad 内部也会调用
     * updateSearchExit()）；仅想在 feed 侧切按钮显隐时传 reload:false。
     */
    export function exitSearchFeed({ reload }) {
      state.query = "";
      const input = $("#search-input");
      if (input) input.value = "";
      // 只是换回普通列表,不需要 refresh=true 强制重扫磁盘(大库上很慢)
      if (reload) resetAndLoad();
      else updateSearchExit();
    }

    export function openInfoModal(v) {
      if (!v) return;
      const kind = itemKind(v);
      $("#info-modal-title").textContent = v.title || (v.path || "").split("/").pop() || "媒体信息";
      const rows = [
        ["类型", KIND_LABEL[kind] || "视频"],
        ["路径", v.path || "—"],
        ["存储库", v.library || "—"],
        ["修改时间", fmtDateTime(v.mtime || v.mtime_iso)],
      ];
      if (kind === "album") rows.push(["图片数", String(albumImageCount(v))]);
      if (isStaff()) rows.push(["分享", v.shared ? "已分享" : "未分享"]);
      $("#info-modal-rows").innerHTML = rows
        .map(([k, val]) => `<div class="info-row"><span>${k}</span><b>${escapeHtml(String(val))}</b></div>`)
        .join("");
      fillShareDetail(v);
      $("#info-modal").classList.add("open");
    }

    /** 已分享（staff）时在信息弹窗底部补充分享详情：链接 / 有效期 / 密码 / 访问数 */
    async function fillShareDetail(v) {
      const holder = $("#info-modal-share-detail");
      if (!holder) return;
      if (!isStaff() || !v.shared) {
        holder.innerHTML = "";
        return;
      }
      holder.innerHTML = '<div class="info-row"><span>链接</span><b>加载中…</b></div>';
      try {
        const qs = new URLSearchParams({ path: v.path || "", limit: "5" });
        const data = await api(`/api/admin/shares?${qs}`);
        const s = (data.items || []).find((it) => it.is_active) || (data.items || [])[0];
        if (!s) {
          holder.innerHTML = "";
          return;
        }
        const abs = location.origin + s.url;
        const bits = [`<a href="${escapeHtml(abs)}" target="_blank" rel="noopener" class="info-share-link">${escapeHtml(abs)}</a>`];
        bits.push(`访问 ${s.view_count} 次`);
        bits.push(s.expires_at ? `有效期至 ${escapeHtml(fmtUtc(s.expires_at))}` : "永久有效");
        if (s.has_password) bits.push("需密码访问");
        if (!s.is_active) bits.push("已停用");
        holder.innerHTML = `<div class="info-row"><span>链接</span><b>${bits.join("<br>")}</b></div>`;
      } catch (_) {
        holder.innerHTML = "";
      }
    }
    $("#info-modal-close")?.addEventListener("click", () => {
      $("#info-modal").classList.remove("open");
    });
    $("#info-modal")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) e.currentTarget.classList.remove("open");
    });


    /** 每条内容的标题与副标题(存储库 · 修改日期),随滑动一起移动 */
    function buildMeta(v) {
      const meta = document.createElement("div");
      meta.className = "video-meta";
      const date = (v.mtime_iso || "").slice(0, 10);
      const sub = [v.library, date].filter(Boolean).join(" · ");
      meta.innerHTML = `<h2>${escapeHtml(v.title)}</h2>${sub ? `<p>${escapeHtml(sub)}</p>` : ""}`;
      return meta;
    }

    export function buildStillSlide(slide, v, i, kind) {
      const pauseInd = document.createElement("div");
      pauseInd.className = "pause-indicator";
      pauseInd.innerHTML = `<div class="pause-badge">${PLAY_ICON}</div>`;

      if (kind === "album") {
        const albumTrack = document.createElement("div");
        albumTrack.className = "album-track";
        const indicator = document.createElement("div");
        indicator.className = "album-indicator";
        indicator.setAttribute("aria-hidden", "true");
        indicator.textContent = `1 / ${albumImageCount(v)}`;
        indicator.classList.toggle("hidden", albumImageCount(v) <= 1);
        slide.appendChild(indicator);
        // 恢复上次停留的图片位置（slide 被窗口修剪重建后不丢失）
        slide.dataset.albumIdx = String(v._albumIdx > 0 ? Math.floor(v._albumIdx) : 0);
        slide.appendChild(albumTrack);
        const images = Array.isArray(v.images) ? v.images : null;
        if (images && images.length) {
          fillAlbumTrack(slide, v, images);
        } else if (images && !images.length) {
          fillAlbumTrack(slide, v, []);
        } else {
          // images 未随列表下发 → 按需拉取（仅当 slide 仍在 DOM 且仍指向同一条目时填充）
          const loadingCell = document.createElement("div");
          loadingCell.className = "album-slide";
          loadingCell.innerHTML = '<div class="spinner" style="margin:auto"></div>';
          albumTrack.appendChild(loadingCell);
          const fetchAlbum = () => ensureAlbumImages(i).then((imgs) => {
            if (!slide.isConnected) return;
            if (state.videos[i] !== v) return;
            if (imgs === null) {
              albumTrack.replaceChildren();
              const retry = document.createElement("button");
              retry.type = "button";
              retry.className = "btn btn-ghost still-retry";
              retry.textContent = "重新加载相册";
              retry.onclick = event => {
                event.stopPropagation();
                if (state.videos[i] !== v || !slide.isConnected) return;
                retry.remove();
                albumTrack.appendChild(loadingCell);
                fetchAlbum();
              };
              slide.appendChild(retry);
              return;
            }
            fillAlbumTrack(slide, v, imgs || []);
          });
          fetchAlbum();
        }
      } else {
        const img = document.createElement("img");
        img.className = "feed-image";
        img.alt = v.title || "";
        img.draggable = false;
        img.loading = "lazy";
        slide.appendChild(img);
        loadStill(slide, img, streamUrl(v));
      }

      const meta = buildMeta(v);

      const zones = document.createElement("div");
      zones.className = "tap-zones";
      const left = document.createElement("div");
      left.className = "tap-zone left-zone";
      const mid = document.createElement("div");
      mid.className = "tap-zone mid-zone";
      const right = document.createElement("div");
      right.className = "tap-zone right-zone";
      zones.append(left, mid, right);

      const onStillTap = (sideName) => (e) => {
        e.stopPropagation();
        if (Date.now() < state.ignoreTapUntil) return;
        handleTap(e, () => {
          if (!isMobileFeed() && kind === "album" && (sideName === "left" || sideName === "right")) {
            const step = sideName === "left" ? -1 : 1;
            setAlbumIndex(Number(slide.dataset.index), Number(slide.dataset.albumIdx || 0) + step);
          }
          revealChrome();
        });
      };
      left.addEventListener("click", onStillTap("left"));
      mid.addEventListener("click", onStillTap("mid"));
      right.addEventListener("click", onStillTap("right"));

      slide.append(pauseInd, zones, meta);
    }

    // 视频 slide 的完整构建（含全部事件绑定）；供 renderSlides 与 ensureSlide 复用
    export function buildVideoSlide(slide, v, i) {
      const kind = "video";
      {

        const video = document.createElement("video");
        video.setAttribute("playsinline", "");
        video.setAttribute("webkit-playsinline", "");
        video.preload = "none";
        video.loop = false;
        video.muted = state.muted;
        video.volume = state.volume;
        video.playbackRate = state.playbackRate || 1;
        video.dataset.path = v.path;
        // src 由 syncVideoWindow 按邻接窗口挂载/卸载;地址由 playUrl 决定(原文件或转换缓存)

        video.addEventListener("ended", () => {
          if (String(state.index) !== slide.dataset.index) return;
          // 单个循环：播完当前重播
          if (state.playMode === "loop") {
            video.currentTime = 0;
            video.play().catch(() => {});
            return;
          }
          // 最后一条且没有更多：循环当前；否则切下一条
          if (!state.hasMore && state.index >= state.videos.length - 1) {
            video.currentTime = 0;
            video.play().catch(() => {});
            showFeedToast("已循环播放最后一条", 1600);
          } else {
            nextVideo();
          }
        });

        const pauseInd = document.createElement("div");
        pauseInd.className = "pause-indicator";
        pauseInd.innerHTML = `<div class="pause-badge">${PLAY_ICON}</div>`;

        const loader = document.createElement("div");
        loader.className = "loader-overlay hidden";
        loader.innerHTML = '<div class="spinner"></div><div class="loader-text">加载中…</div>';

        const netBadge = document.createElement("div");
        netBadge.className = "net-badge hidden";
        netBadge.innerHTML = `${ICON.signalWeak()}<span>网络不稳</span>`;

        const errBox = document.createElement("div");
        errBox.className = "error-overlay";
        errBox.innerHTML = `
          <div class="error-icon">${ERROR_ICON}</div>
          <div class="error-title">播放失败</div>
          <div class="error-msg">视频加载出错，请重试</div>
          <button type="button" class="btn btn-primary btn-sm retry-btn">重新加载</button>`;

        const showLoader = (text) => {
          netBadge.classList.add("hidden");
          loader.querySelector(".loader-text").textContent = text || "加载中…";
          loader.classList.remove("hidden");
          errBox.classList.remove("show");
        };
        const hideLoader = () => loader.classList.add("hidden");
        const showNetBadge = () => {
          // 还能继续播时只在角落提示，不挡画面
          if (!loader.classList.contains("hidden")) return;
          if (errBox.classList.contains("show")) return;
          netBadge.classList.remove("hidden");
        };
        const hideNetBadge = () => netBadge.classList.add("hidden");
        const showError = (msg) => {
          hideLoader();
          hideNetBadge();
          errBox.querySelector(".error-msg").textContent = msg || "视频加载出错，请重试";
          errBox.classList.add("show");
          updatePauseIndicator(slide, video);
        };
        slide._showLoader = showLoader;
        slide._showError = showError;
        const hideError = () => {
          if (slide.dataset.noVideo === "1") return;
          errBox.classList.remove("show");
          errBox.querySelector(".error-title").textContent = "播放失败";
          errBox.querySelector(".retry-btn").classList.remove("hidden");
        };

        errBox.querySelector(".retry-btn").addEventListener("click", (ev) => {
          ev.stopPropagation();
          hideError();
          showLoader("重新加载…");
          const info = state.videos[Number(slide.dataset.index)];
          if (info) info._evictionRetried = false;
          // 转换失败时重试转换本身,而不是重载已知放不了的原文件
          if (info && info._convError && info._plan !== "direct") {
            info._convError = "";
            runConversion(info);
            return;
          }
          const src = info ? (playUrl(info) || streamUrl(info)) : video.getAttribute("src");
          if (!src) return;
          mountVideoSrc(video, src, { force: true });
          if (String(state.index) === slide.dataset.index) {
            const gen = state.playGen;
            video.play().catch(() => {
              if (gen !== state.playGen) return;
              showError("无法播放，请重试");
            });
          }
        });

        const canSoftWarn = () => {
          // 已有可播数据 / 正在播 / 有缓冲进度 → 不占满屏
          if (video.readyState >= 2) return true;
          if (!video.paused && video.currentTime > 0.2) return true;
          try {
            if (video.buffered && video.buffered.length > 0) {
              const end = video.buffered.end(video.buffered.length - 1);
              if (end > video.currentTime + 0.5) return true;
            }
          } catch (_) {}
          return false;
        };

        const eventGenOk = () => {
          // 卸载/重挂后忽略过期媒体事件
          return !!video.getAttribute("src");
        };

        video.addEventListener("loadstart", () => {
          if (!eventGenOk()) return;
          delete slide.dataset.noVideo;
          hideNetBadge();
          showLoader("加载中…");
          updatePauseIndicator(slide, video);
        });
        video.addEventListener("waiting", () => {
          if (!eventGenOk()) return;
          if (state.scrubbing) { hideNetBadge(); return; }
          if (canSoftWarn()) showNetBadge();
          else showLoader("缓冲中…");
          updatePauseIndicator(slide, video);
        });
        video.addEventListener("stalled", () => {
          if (!eventGenOk()) return;
          if (state.scrubbing) { hideNetBadge(); return; }
          if (canSoftWarn()) showNetBadge();
          else showLoader("网络不稳…");
        });
        video.addEventListener("canplay", () => {
          if (!eventGenOk()) return;
          hideLoader();
          hideNetBadge();
          hideError();
          updatePauseIndicator(slide, video);
        });
        // 浏览器解不了视频轨(如 MPEG-4 Part 2、部分设备上的 HEVC/10bit)时不会报错,只播声音、画面全黑
        const videoTrackMissing = () => video.readyState >= 1 && !video.videoWidth && !video.videoHeight;
        video.addEventListener("loadeddata", () => {
          if (!eventGenOk() || !videoTrackMissing()) return;
          video.pause();
          if (fallbackToTranscode(state.videos[Number(slide.dataset.index)])) return;
          slide.dataset.noVideo = "1";
          showError("当前设备无法解码这个视频的画面编码，可在「更多 → 下载原文件」后用本地播放器打开");
          errBox.querySelector(".error-title").textContent = "画面无法显示";
          errBox.querySelector(".retry-btn").classList.add("hidden");
        });
        video.addEventListener("playing", () => {
          if (!eventGenOk()) return;
          if (slide.dataset.noVideo === "1") {
            video.pause();
            return;
          }
          hideLoader();
          hideNetBadge();
          hideError();
          updatePauseIndicator(slide, video);
          const playingItem = state.videos[Number(slide.dataset.index)];
          if (playingItem) playingItem._evictionRetried = false;
          if (video === state.currentVideo) {
            syncVideoWindow();
            syncDesktopPlayerControls();
            // 等待缓冲后才开始播放时，补上移动端控件隐藏计时。
            if (state.immersiveMobile && !state._chromeTimer && !$("#page-feed").classList.contains("chrome-dimmed")) bumpChrome();
          }
        });
        video.addEventListener("progress", () => {
          if (!eventGenOk()) return;
          if (!video.paused && video.readyState >= 3) hideNetBadge();
        });
        video.addEventListener("pause", () => updatePauseIndicator(slide, video));
        video.addEventListener("play", () => updatePauseIndicator(slide, video));
        video.addEventListener("error", () => {
          const gen = Number(video.dataset.loadGen || 0);
          // 等当前同步栈结束，避免卸载 abort / 紧接着重挂被误判
          queueMicrotask(async () => {
            if (Number(video.dataset.loadGen) !== gen) return;
            if (!video.getAttribute("src")) return;
            if (!video.error) return;
            if (video.readyState >= 2) return;
            const code = video.error.code;
            if (code === 1) {
              hideLoader();
              return;
            }
            const src = video.getAttribute("src");
            const failure = await diagnoseMediaError(src);
            if (Number(video.dataset.loadGen) !== gen || !slide.isConnected) return;
            const item = state.videos[Number(slide.dataset.index)];
            if (failure) {
              if (invalidateMissingConversion(item, src, failure.status)) {
                refreshItem(item);
              } else {
                showError(failure.message);
              }
              return;
            }
            // 格式问题:先等编码判断,需要转换就交给转换流程;直接播放仍失败则回退完整转码
            if (item && (code === 3 || code === 4)) {
              const plan = await ensurePlan(item);
              if (Number(video.dataset.loadGen) !== gen) return;
              if (plan !== "direct") {
                refreshItem(item);
                return;
              }
              if (fallbackToTranscode(item)) return;
            }
            const map = {
              2: "网络错误，无法加载",
              3: "视频解码失败",
              4: "格式不支持或地址无效",
            };
            showError(map[code] || "视频加载出错，请重试");
          });
        });

        const meta = buildMeta(v);

        const zones = document.createElement("div");
        zones.className = "tap-zones";
        const left = document.createElement("div");
        left.className = "tap-zone left-zone";
        left.dataset.flash = "−10s";
        const mid = document.createElement("div");
        mid.className = "tap-zone mid-zone";
        const right = document.createElement("div");
        right.className = "tap-zone right-zone";
        right.dataset.flash = "+10s";
        zones.append(left, mid, right);

        // 左/右：仅桌面单击快退/快进；移动端任意点按 = 播放/暂停
        // 中间：播放/暂停
        // 长按倍速结束后短暂忽略点击，避免误触暂停
        const onZonePointer = (sideName) => (e) => {
          e.stopPropagation();
          if (Date.now() < state.ignoreTapUntil) return;
          if (state.isFastForward) return;
          handleTap(e, () => {
            if (isMobileFeed()) {
              const dimmed = $("#page-feed").classList.contains("chrome-dimmed");
              revealChrome();
              if (!dimmed) togglePlayPause(video, slide);
              return;
            }
            if (sideName === "left") return seekBy(video, -10, left);
            if (sideName === "right") return seekBy(video, 10, right);
            revealChrome();
            togglePlayPause(video, slide);
          });
        };
        left.addEventListener("click", onZonePointer("left"));
        mid.addEventListener("click", onZonePointer("mid"));
        right.addEventListener("click", onZonePointer("right"));

        const startFF = (e) => {
          if (e.type === "mousedown" && e.button !== 0) return;
          const pt = e.touches && e.touches[0] ? e.touches[0] : e;
          state._ffStartX = pt.clientX;
          state._ffStartY = pt.clientY;
          clearTimeout(state.longPressTimer);
          state.longPressTimer = setTimeout(() => {
            state.isFastForward = true;
            video.playbackRate = 2;
            if (video.paused) video.play().catch(() => {});
            $("#speed-toast").textContent = "2x";
            $("#speed-toast").classList.add("show");
          }, 420);
        };
        const endFF = () => {
          clearTimeout(state.longPressTimer);
          if (state.isFastForward) {
            state.isFastForward = false;
            video.playbackRate = state.playbackRate || 1;
            $("#speed-toast").classList.remove("show");
            // 松手后的 click 会误触发暂停，短暂屏蔽
            state.ignoreTapUntil = Date.now() + 450;
          }
        };
        zones.addEventListener("touchstart", startFF, { passive: true });
        zones.addEventListener("touchend", endFF);
        zones.addEventListener("touchcancel", endFF);
        zones.addEventListener("mousedown", startFF);
        zones.addEventListener("mouseup", endFF);
        zones.addEventListener("mouseleave", endFF);
        zones.addEventListener("touchmove", (e) => {
          if (!state.longPressTimer && !state.isFastForward) return;
          const t = e.touches && e.touches[0];
          if (!t || state._ffStartX == null) return;
          const dx = t.clientX - state._ffStartX;
          const dy = t.clientY - state._ffStartY;
          if (dx * dx + dy * dy > 12 * 12) {
            clearTimeout(state.longPressTimer);
            if (state.isFastForward) endFF();
          }
        }, { passive: true });

        slide.append(video, pauseInd, loader, netBadge, errBox, zones, meta);
        updatePauseIndicator(slide, video);
      }
    }

    /** 新数据到达后补建窗口内的 slide(窗口外的等滑近时再由 ensureSlide 按需建);
     *  滑动动画进行中则交给 settleAndPlay 落定后统一处理 */
    export function renderSlides() {
      if (state._settling) return;
      syncVideoWindow();
    }

    export function updatePauseIndicator(slide, video) {
      if (!slide || !video) return;
      const ind = slide.querySelector(".pause-indicator");
      if (!ind) return;
      const loading = slide.querySelector(".loader-overlay:not(.hidden)");
      const errored = slide.querySelector(".error-overlay.show");
      if (video.paused && !loading && !errored) ind.classList.add("show");
      else ind.classList.remove("show");
    }

    export function togglePlayPause(video, slide) {
      if (!video) return;
      if (isVideoDead(video)) {
        const info = state.videos[Number((slide || video.closest(".video-slide")).dataset.index)];
        if (info) {
          mountVideoSrc(video, playUrl(info) || streamUrl(info), { force: true });
          const gen = ++state.playGen;
          const idx = state.index;
          video.play().then(() => {
            if (gen !== state.playGen || idx !== state.index) return;
            updatePauseIndicator(slide || video.closest(".video-slide"), video);
          }).catch(() => {
            if (gen !== state.playGen || idx !== state.index) return;
            updatePauseIndicator(slide || video.closest(".video-slide"), video);
          });
          return;
        }
      }
      if (video.paused) {
        const gen = ++state.playGen;
        const idx = state.index;
        video.play().then(() => {
          if (gen !== state.playGen || idx !== state.index) return;
          bumpChrome();
          updatePauseIndicator(slide || video.closest(".video-slide"), video);
          syncDesktopPlayerControls();
        }).catch(() => {
          if (gen !== state.playGen || idx !== state.index) return;
          updatePauseIndicator(slide || video.closest(".video-slide"), video);
          syncDesktopPlayerControls();
        });
      } else {
        video.pause();
        $("#page-feed").classList.remove("chrome-dimmed");
        if (state._chromeTimer) {
          clearTimeout(state._chromeTimer);
          state._chromeTimer = 0;
        }
        updatePauseIndicator(slide || video.closest(".video-slide"), video);
        syncDesktopPlayerControls();
      }
    }

    export function syncDesktopPlayerControls() {
      const prevBtn = $("#pc-prev-btn");
      const ppBtn = $("#pc-playpause-btn");
      const nextBtn = $("#pc-next-btn");
      if (!prevBtn || !ppBtn || !nextBtn) return;
      const video = getCurrentVideo();
      const info = currentItem();
      const kind = info ? itemKind(info) : "video";
      const isVideo = kind === "video";
      const isImage = kind === "image" || kind === "album";

      // prev/next 图标在 init 处设定一次即可，这里只管理 disabled/播放图标
      // 上一条：首条时禁用；下一条：始终可用（handler 内部处理边界）
      prevBtn.disabled = state.index <= 0;
      nextBtn.disabled = !state.hasMore && state.index >= state.videos.length - 1;

      // 播放/暂停
      let ppIcon, ppTitle, ppPressed, ppDisabled;
      if (!video || !isVideo || isVideoDead(video)) {
        ppIcon = ICON.play();
        ppTitle = isImage ? "无法播放图片" : (isVideo ? "加载中…" : "无法播放");
        ppPressed = "false";
        ppDisabled = isImage || !isVideo;
      } else if (!video.paused) {
        ppIcon = ICON.pause();
        ppTitle = "暂停";
        ppPressed = "true";
        ppDisabled = false;
      } else {
        ppIcon = ICON.play();
        ppTitle = "播放";
        ppPressed = "false";
        ppDisabled = false;
      }
      ppBtn.innerHTML = ppIcon;
      ppBtn.title = ppTitle;
      ppBtn.setAttribute("aria-label", ppTitle);
      ppBtn.setAttribute("aria-pressed", ppPressed);
      ppBtn.disabled = ppDisabled;
    }

    export function seekBy(video, delta, zoneEl) {
      if (!video.duration || Number.isNaN(video.duration)) return;
      const wasPaused = video.paused;
      video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + delta));
      // 快进/快退不改变播放状态
      if (!wasPaused && video.paused) {
        video.play().catch(() => {});
      }
      const toast = $("#seek-toast");
      toast.textContent = delta > 0 ? `快进 ${delta}s` : `快退 ${Math.abs(delta)}s`;
      toast.classList.add("show");
      clearTimeout(toast._t);
      toast._t = setTimeout(() => toast.classList.remove("show"), 700);
      if (zoneEl) {
        zoneEl.classList.add("seek-flash");
        clearTimeout(zoneEl._flashT);
        zoneEl._flashT = setTimeout(() => zoneEl.classList.remove("seek-flash"), 350);
      }
      // 屏蔽紧随其后的多余 click
      state.ignoreTapUntil = Date.now() + 280;
      updatePauseIndicator(video.closest(".video-slide"), video);
    }

    export function shouldAutoPreloadNext() {
      const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (connection && (connection.saveData || connection.effectiveType === "slow-2g" || connection.effectiveType === "2g")) {
        return false;
      }
      const current = state.currentVideo;
      return !!current && !current.paused && current.readyState >= 2 && !isVideoDead(current);
    }

    export function ensureUpcomingPage() {
      const remaining = state.videos.length - state.index - 1;
      if (state.hasMore && remaining < NEXT_PAGE_PREFETCH_THRESHOLD) {
        loadVideos(false, false, true).catch(() => {});
      }
    }

    export function goTo(idx, animate) {
      if (idx < 0 || idx >= state.videos.length) return;
      if (state.index !== idx) bindGlobalProgress(null);
      state.index = idx;
      closeDockMenu();
      const track = $("#feed-track");
      if (!animate) track.style.transition = "none";
      track.style.transform = `translateY(${-idx * 100}%)`;
      if (!animate) {
        void track.offsetHeight;
        track.style.transition = "";
      }
      updateFeedCounter();
      if (animate) ensureSlide(idx);
      else updateNeighborPreload();
      ensureUpcomingPage();
      revealChrome();
    }

    // 与 .feed-track 的 transform 过渡时长一致
    const SLIDE_MS = 360;
    let _settleTimer = 0;

    /** 滑动切换后:立即停掉上一条并刷新操作栏,等动画落定再挂载邻接视频、起播当前条。
     *  动画期间做 video.load()/解码会和滑动抢主线程与解码器,手机上表现为卡顿 */
    export function settleAndPlay() {
      if (state.currentVideo) {
        try { state.currentVideo.pause(); } catch (_) {}
      }
      syncDockFav();
      state._settling = true;
      clearTimeout(_settleTimer);
      const idx = state.index;
      _settleTimer = setTimeout(() => {
        state._settling = false;
        if (idx !== state.index || !$("#page-feed").classList.contains("active")) return;
        playCurrent();
      }, SLIDE_MS);
    }

    // 距离当前过远的 slide 直接从 DOM 移除（state.videos 保留），
    // 回到附近时由 syncVideoWindow 按需重建，避免长 feed 无限堆积节点。
    export const SLIDE_WINDOW_BEHIND = 4;
    export const SLIDE_WINDOW_AHEAD = 6;

    export function removeSlide(slide) {
      const video = slide.querySelector("video");
      if (video) {
        try { video.pause(); } catch (_) {}
        unmountVideoSrc(video);
      }
      slide.remove();
    }

    export function pruneSlides() {
      $$("#feed-track .video-slide").forEach((slide) => {
        const i = Number(slide.dataset.index);
        if (i < state.index - SLIDE_WINDOW_BEHIND || i > state.index + SLIDE_WINDOW_AHEAD) {
          removeSlide(slide);
        }
      });
    }

    export function ensureSlide(i) {
      let slide = $(`#feed-track .video-slide[data-index="${i}"]`);
      if (slide) return slide;
      const v = state.videos[i];
      if (!v) return null;
      const track = $("#feed-track");
      const kind = itemKind(v);
      slide = document.createElement("div");
      slide.className = "video-slide";
      slide.dataset.index = String(i);
      slide.dataset.kind = kind;
      slide.style.transform = `translateY(${i * 100}%)`;
      if (kind === "image" || kind === "album") {
        buildStillSlide(slide, v, i, kind);
      } else {
        buildVideoSlide(slide, v, i);
      }
      // 按 index 顺序插入正确位置
      let ref = null;
      for (const child of track.children) {
        if (Number(child.dataset.index) > i) { ref = child; break; }
      }
      track.insertBefore(slide, ref);
      return slide;
    }

    export function syncVideoWindow() {
      pruneSlides();
      for (let k = Math.max(0, state.index - SLIDE_WINDOW_BEHIND);
           k <= Math.min(state.videos.length - 1, state.index + SLIDE_WINDOW_AHEAD); k++) {
        ensureSlide(k);
      }
      const autoPreloadNext = shouldAutoPreloadNext();
      $$("#feed-track .video-slide").forEach((slide) => {
        const i = Number(slide.dataset.index);
        const info = state.videos[i];
        if (!info || itemKind(info) !== "video") return;
        const video = slide.querySelector("video");
        if (!video) return;
        const ahead = i - state.index;
        if (ahead === 0 || ahead === 1) planVideo(i);
        const want = playUrl(info);
        let preload = null;
        if (ahead === 0) preload = "auto";
        else if (ahead === 1) preload = autoPreloadNext ? "auto" : "metadata";
        else if ((ahead < 0 && ahead >= -VIDEO_KEEP_BEHIND) || (ahead >= 2 && ahead <= VIDEO_METADATA_AHEAD)) preload = "metadata";

        if (preload && want) {
          const force = isVideoDead(video) && !!video.getAttribute("src");
          mountVideoSrc(video, want, { force, preload });
        } else if (preload && video.getAttribute("src")) {
          // 判断出需要转换:卸掉先前挂上的原文件,等转换完成再挂
          unmountVideoSrc(video);
        } else if (!preload && (video.getAttribute("src") || video.error)) {
          unmountVideoSrc(video);
          const loader = slide.querySelector(".loader-overlay");
          if (loader) loader.classList.add("hidden");
          const netBadge = slide.querySelector(".net-badge");
          if (netBadge) netBadge.classList.add("hidden");
          const errBox = slide.querySelector(".error-overlay");
          if (errBox) errBox.classList.remove("show");
          updatePauseIndicator(slide, video);
        }
      });
    }

    export function updateNeighborPreload() {
      syncVideoWindow();
    }

    export function pauseAll() {
      ++state.playGen;
      clearTimeout(state._playTimer);
      $$("#feed-track video").forEach((v) => {
        if (!v.getAttribute("src")) return;
        v.pause();
        v.playbackRate = 1;
        updatePauseIndicator(v.closest(".video-slide"), v);
      });
      state.currentVideo = null;
    }

    export function playCurrent() {
      if (!$("#app-shell").classList.contains("active") || !$("#page-feed").classList.contains("active")) return;
      syncVideoWindow();
      const slide = $(`#feed-track .video-slide[data-index="${state.index}"]`);
      const info = state.videos[state.index];
      if (!slide || !info) {
        bindGlobalProgress(null);
        setAmbientSource(null);
        state.currentVideo = null;
        updateDockForKind("video");
        setDockTitle("");
        // 无当前条目(空列表/加载中/加载失败):同步为空心禁用态,避免按钮停留在旧状态
        syncDockFav();
        notifyItemChange();
        return;
      }
      const kind = itemKind(info);
      updateDockForKind(kind);
      setDockTitle(info.title || "");
      syncDockFav();
      notifyItemChange();
      positionRail();

      // 只暂停上一条视频
      if (state.currentVideo) {
        try {
          state.currentVideo.pause();
          state.currentVideo.playbackRate = 1;
          updatePauseIndicator(state.currentVideo.closest(".video-slide"), state.currentVideo);
        } catch (_) {}
      }
      state.currentVideo = null;

      if (kind !== "video") {
        bindGlobalProgress(null);
        const ind = slide.querySelector(".pause-indicator");
        if (ind) ind.classList.remove("show");
        if (kind === "image") {
          setAmbientSource(slide.querySelector("img.feed-image"));
          setProgressUI(100);
          syncMediaLabel(1, 1);
        } else {
          const idx = Number(slide.dataset.albumIdx || 0);
          updateAlbumProgress(slide, idx, albumImageCount(info));
        }
        updateFeedCounter();
        bumpChrome();
        syncDesktopPlayerControls();
        const path = info.path;
        if (path && !state.viewed.has(path)) {
          state.viewed.add(path);
          api("/api/videos/view", {
            method: "POST",
            body: JSON.stringify({ path }),
          }).catch(() => {});
        }
        return;
      }

      const video = slide.querySelector("video");
      if (!video) {
        bindGlobalProgress(null);
        return;
      }

      const url = playUrl(info);
      if (!url) {
        // 尚在判断格式或转换中:显示进度,完成后 refreshItem 会再次调用本函数
        slide._showLoader?.(info._plan && info._plan !== "direct" ? conversionText(info, null) : "正在准备播放…");
        if (info._convError) slide._showError?.(`格式转换失败（${info._convError}），可在「更多 → 下载原文件」后用本地播放器打开`);
        bindGlobalProgress(null);
        syncDesktopPlayerControls();
        return;
      }
      // 出错或空挂载时强制重挂，避免「有播放键但点了没反应」
      mountVideoSrc(video, url, { force: isVideoDead(video) });
      bindGlobalProgress(video);
      video.muted = state.muted;
      video.volume = state.volume;

      const errBox = slide.querySelector(".error-overlay");
      const loader = slide.querySelector(".loader-overlay");
      const playGen = ++state.playGen;
      const idx = state.index;

      const tryPlay = () => {
        if (playGen !== state.playGen || idx !== state.index) return;
        video.play().then(() => {
          if (playGen !== state.playGen || idx !== state.index) return;
          if (slide.dataset.noVideo === "1") {
            video.pause();
            return;
          }
          if (errBox) errBox.classList.remove("show");
          if (loader) loader.classList.add("hidden");
          updatePauseIndicator(slide, video);
        }).catch((err) => {
          if (playGen !== state.playGen || idx !== state.index) return;
          if (err && err.name === "AbortError") return;
          // 仍有媒体错误：露出重试，而不是假暂停键
          if (isVideoDead(video)) {
            if (loader) loader.classList.add("hidden");
            if (errBox) {
              errBox.querySelector(".error-msg").textContent = "播放失败，请重试";
              errBox.classList.add("show");
            }
          }
          updatePauseIndicator(slide, video);
        });
      };

      // 已有可播数据立刻播；否则等 canplay，并设超时兜底
      if (video.readyState >= 2 && !isVideoDead(video)) {
        tryPlay();
      } else {
        if (loader) {
          loader.querySelector(".loader-text").textContent = "加载中…";
          loader.classList.remove("hidden");
        }
        if (errBox) errBox.classList.remove("show");
        let canplayFired = false;
        const onReady = () => {
          canplayFired = true;
          video.removeEventListener("canplay", onReady);
          tryPlay();
        };
        video.addEventListener("canplay", onReady);
        if (state._playTimer) clearTimeout(state._playTimer);
        state._playTimer = setTimeout(() => {
          video.removeEventListener("canplay", onReady);
          if (playGen !== state.playGen || idx !== state.index) return;
          if (!canplayFired && video.paused) tryPlay();
        }, 8000);
      }

      state.currentVideo = video;
      try { video.playbackRate = state.playbackRate || 1; } catch (_) {}
      const attachSubs = () => {
        // 列表接口按页标注 has_subtitle;没有旁路字幕就不挂 <track>(否则每条视频都多一次 404)
        if (!info.has_subtitle) return;
        if (slide.querySelector("track[data-nastok]")) return;
        const track = document.createElement("track");
        track.kind = "subtitles";
        track.srclang = "zh";
        track.label = "字幕";
        track.default = true;
        track.dataset.nastok = "1";
        const rel = (info.path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
        track.src = `/api/videos/subtitles/${rel}`;
        video.appendChild(track);
      };
      if (video.readyState >= 1) attachSubs();
      else video.addEventListener("loadedmetadata", attachSubs, { once: true });
      if (!video.dataset.posBound) {
        video.dataset.posBound = "1";
        video.addEventListener("pause", () => {
          const p = video.dataset.path;
          saveWatchPos(p, video.currentTime, video.duration);
        });
      }
      setAmbientSource(video);
      bindMediaSession(info, video);
      updatePauseIndicator(slide, video);
      syncDesktopPlayerControls();
      updateFeedCounter();
      bumpChrome();
      const path = video.dataset.path;
      if (path && !state.viewed.has(path)) {
        state.viewed.add(path);
        api("/api/videos/view", {
          method: "POST",
          body: JSON.stringify({ path }),
        }).catch(() => {});
      }
    }

    export async function nextVideo() {
      if (!state.videos.length || state._swipeLock) return;
      if (state.index < state.videos.length - 1) {
        state._swipeLock = true;
        goTo(state.index + 1, true);
        settleAndPlay();
        setTimeout(() => { state._swipeLock = false; }, 180);
        return;
      }

      // 已到当前已加载列表末尾：先回弹，避免拖拽位移卡住
      goTo(state.index, true);

      if (!state.hasMore) {
        const total = state.total || state.videos.length;
        showFeedToast(
          total
            ? `已到最后一项（共 ${total} 个）\n可在播放顺序里选「随机」重新开始`
            : "没有更多内容了",
          2800
        );
        return;
      }

      const gen = state.loadGen, from = state.index;
      const current = () => gen === state.loadGen && from === state.index &&
        $("#page-feed").classList.contains("active");
      try {
        // 目录变化时分页可能整页重叠。限制一次滑动的追页次数，保留继续翻页的入口。
        for (let attempt = 0; attempt < 3; attempt++) {
          await loadVideos(false);
          if (!current()) return;
          if (state.index + 1 < state.videos.length || !state.hasMore) break;
        }
        if (state.index < state.videos.length - 1) {
          state._swipeLock = true;
          goTo(state.index + 1, true);
          settleAndPlay();
          setTimeout(() => { state._swipeLock = false; }, 180);
        } else if (state.hasMore) {
          showFeedToast("媒体库有变化，上滑继续查看", 2400);
        } else {
          const total = state.total || state.videos.length;
          showFeedToast(
            total
              ? `已到最后一项（共 ${total} 个）`
              : "没有更多内容了",
            2800
          );
          updateFeedCounter();
        }
      } catch (_) {
        if (current()) showFeedToast("加载失败，请稍后重试或点击刷新", 2500);
      }
    }

    export function prevVideo() {
      if (!state.videos.length || state._swipeLock) return;
      if (state.index > 0) {
        state._swipeLock = true;
        goTo(state.index - 1, true);
        settleAndPlay();
        setTimeout(() => { state._swipeLock = false; }, 180);
        return;
      }
      goTo(state.index, true);
      showFeedToast("已到第一项", 1800);
    }

    // 当前画面尺寸就绪(视频元数据 / 图片加载)后重新定位操作栏;load 不冒泡,用捕获
    for (const type of ["loadedmetadata", "load"]) {
      $("#feed-track")?.addEventListener(type, (e) => {
        const slide = e.target.closest && e.target.closest(".video-slide");
        if (slide && slide.dataset.index === String(state.index)) {
          positionRail();
          if (type === "loadedmetadata") document.dispatchEvent(new CustomEvent("nastok:meta"));
        }
      }, true);
    }

    /* ---------- 滑动手势 / 滚轮 / 键盘 ---------- */
    export const viewport = $("#feed-viewport");
    export const trackEl = $("#feed-track");

    viewport.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if ($("#help-overlay") && !$("#help-overlay").classList.contains("hidden")) return;
        if (document.querySelector(".modal-backdrop.open, #delete-dialog[open]")) return;
        if (state._wheelLock) return;
        state._wheelLock = true;
        if (e.deltaY > 30) nextVideo();
        else if (e.deltaY < -30) prevVideo();
        setTimeout(() => { state._wheelLock = false; }, 450);
      },
      { passive: false }
    );

    // 统一 Pointer：手机滑动 + 桌面拖拽切换
    viewport.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.target.closest(".action-rail, .feed-nav, .bottom-dock, .feed-top, .help-overlay, .exit-immersive-btn, button, a, select, input, .progress-bar")) return;
      if (state._swipeLock) return;
      state.dragging = true;
      state._dragCommitted = false;
      state.startY = e.clientY;
      state.startX = e.clientX;
      state.dragY = 0;
      state._lastY = e.clientY;
      state._lastT = performance.now();
      state._velocity = 0;
      state._pointerId = e.pointerId;
      const cur = currentItem();
      // 相册 slide 上的点按落在 tap-zones 上，仍允许判定横向翻图
      state._onAlbum = itemKind(cur) === "album" && !!e.target.closest(".video-slide");
      state._albumAxis = null;
      state._albumFeedIdx = state._onAlbum ? state.index : -1;
      state._pointerType = e.pointerType;
      state._vpH = viewport.clientHeight || 1;
    });

    /** 拖动真正开始后才对鼠标做 pointer capture:按下即捕获会让 click 改派到 viewport,
     *  画面上的单击/双击收不到;触摸不捕获(iOS Safari 会吞掉后续 pointermove) */
    function captureDrag(e) {
      if (state._pointerType === "touch") return;
      try { viewport.setPointerCapture(e.pointerId); } catch (_) {}
    }

    // 移动端长按禁止系统选中/呼出菜单
    $("#page-feed").addEventListener("contextmenu", (e) => {
      if (isMobileFeed()) e.preventDefault();
    });
    $("#page-feed").addEventListener("selectstart", (e) => {
      if (isMobileFeed()) e.preventDefault();
    });

    viewport.addEventListener("pointermove", (e) => {
      if (!state.dragging || e.pointerId !== state._pointerId) return;
      const dxTotal = e.clientX - state.startX;
      const dyTotal = e.clientY - state.startY;

      // 相册：先判定横/竖轴，横向翻图时不触发纵向 feed 滑动
      if (state._onAlbum && !state._albumAxis) {
        if (Math.abs(dxTotal) > 10 || Math.abs(dyTotal) > 10) {
          state._albumAxis = Math.abs(dxTotal) > Math.abs(dyTotal) * 1.15 ? "h" : "v";
          captureDrag(e);
          if (state._albumAxis === "h") {
            clearTimeout(state.longPressTimer);
            if (state.isFastForward) {
              state.isFastForward = false;
              const video = getCurrentVideo();
              if (video) video.playbackRate = state.playbackRate || 1;
              $("#speed-toast").classList.remove("show");
            }
          }
        }
      }

      if (state._albumAxis === "h") {
        const slide = $(`#feed-track .video-slide[data-index="${state._albumFeedIdx}"]`);
        const albumTrack = slide && slide.querySelector(".album-track");
        if (albumTrack) {
          const idx = Number(slide.dataset.albumIdx || 0);
          const w = viewport.clientWidth || 1;
          albumTrack.style.transition = "none";
          albumTrack.style.transform = `translateX(${-idx * 100 + (dxTotal / w) * 100}%)`;
        }
        return;
      }

      const now = performance.now();
      const dy = e.clientY - state._lastY;
      const dt = now - state._lastT;
      // 用短窗口速度，松手瞬间更准
      if (dt > 0) {
        const instant = dy / dt;
        state._velocity = Math.abs(dt) < 64 ? instant * 0.7 + state._velocity * 0.3 : instant;
      }
      state._lastY = e.clientY;
      state._lastT = now;
      state.dragY = dyTotal;
      if (!state._dragCommitted && Math.abs(state.dragY) > 10) {
        state._dragCommitted = true;
        captureDrag(e);
        clearTimeout(state.longPressTimer);
        if (state.isFastForward) {
          state.isFastForward = false;
          const video = getCurrentVideo();
          if (video) video.playbackRate = state.playbackRate || 1;
          $("#speed-toast").classList.remove("show");
        }
        trackEl.classList.add("dragging");
      }
      if (!state._dragCommitted) return;
      // 全程用百分比，与 goTo 单位一致，避免松手跳变;高频 pointermove 按帧合并写入
      if (!state._dragRaf) {
        state._dragRaf = requestAnimationFrame(() => {
          state._dragRaf = 0;
          if (!state.dragging || !state._dragCommitted) return;
          const pct = -state.index * 100 + (state.dragY / (state._vpH || 1)) * 100;
          trackEl.style.transform = `translateY(${pct}%)`;
        });
      }
    });

    async function doPullRefresh() {
      if (state._pullRefreshing) return;
      state._pullRefreshing = true;
      showFeedToast("正在刷新…", 1400);
      try {
        // refresh 接口本身已强制重扫并作废缓存,列表直接读新缓存即可(再带 refresh=true 会扫第二遍)
        await api("/api/videos/refresh", { method: "POST" });
        document.dispatchEvent(new Event("nastok:catalog"));
        state.seed = null;
        await resetAndLoad();
        showFeedToast(`已刷新，共 ${state.total ?? 0} 个媒体`, 2000);
      } catch (ex) {
        showFeedToast(ex.message || "刷新失败", 2400);
      } finally {
        state._pullRefreshing = false;
      }
    }

    export function endPointerDrag(e) {
      if (!state.dragging || (e && e.pointerId != null && e.pointerId !== state._pointerId)) return;
      state.dragging = false;
      trackEl.classList.remove("dragging");
      try {
        if (state._pointerId != null) viewport.releasePointerCapture(state._pointerId);
      } catch (_) {}

      // 指针捕获可能导致 zone 收不到 mouseup，在此统一结束倍速
      clearTimeout(state.longPressTimer);
      if (state.isFastForward) {
        state.isFastForward = false;
        const video = getCurrentVideo();
        if (video) video.playbackRate = state.playbackRate || 1;
        $("#speed-toast").classList.remove("show");
        state.ignoreTapUntil = Date.now() + 450;
      }

      const cancelled = e?.type === "pointercancel" || e?.type === "lostpointercapture";
      if (state._albumAxis === "h") {
        const feedIdx = state._albumFeedIdx;
        const slide = $(`#feed-track .video-slide[data-index="${feedIdx}"]`);
        const item = state.videos[feedIdx];
        const dx = (e && e.clientX != null ? e.clientX : state.startX) - state.startX;
        const w = viewport.clientWidth || 400;
        const idx = Number((slide && slide.dataset.albumIdx) || 0);
        state.ignoreTapUntil = Date.now() + 350;
        if (item && slide) {
          if (cancelled) setAlbumIndex(feedIdx, idx);
          else if (dx < -w * 0.15) setAlbumIndex(feedIdx, idx + 1);
          else if (dx > w * 0.15) setAlbumIndex(feedIdx, idx - 1);
          else setAlbumIndex(feedIdx, idx);
        }
        state._albumAxis = null;
        state._onAlbum = false;
        state._albumFeedIdx = -1;
        state.dragY = 0;
        state._velocity = 0;
        state._dragCommitted = false;
        state._pointerId = null;
        return;
      }

      if (state._dragCommitted) {
        state.ignoreTapUntil = Date.now() + 350;
        const h = viewport.clientHeight || 400;
        const distThreshold = h * 0.12;
        const velThreshold = 0.4; // px/ms ≈ 400px/s
        // 停顿过久则忽略速度，避免“滑一点停住又误切”
        const idle = performance.now() - (state._lastT || 0);
        const vy = idle > 120 ? 0 : (state._velocity || 0);
        if (cancelled) {
          goTo(state.index, true);
        } else if (state.dragY < -distThreshold || vy < -velThreshold) {
          nextVideo();
        } else if (state.dragY > distThreshold || vy > velThreshold) {
          prevVideo();
        } else {
          goTo(state.index, true);
          playCurrent();
        }
      }
      state.dragY = 0;
      state._velocity = 0;
      state._dragCommitted = false;
      state._pointerId = null;
      state._albumAxis = null;
      state._onAlbum = false;
      state._albumFeedIdx = -1;
    }
    viewport.addEventListener("pointerup", endPointerDrag);
    viewport.addEventListener("pointercancel", endPointerDrag);
    viewport.addEventListener("lostpointercapture", endPointerDrag);

    export function toggleHelp() {
      const ov = $("#help-overlay");
      ov.classList.toggle("hidden");
    }
    export function closeHelp() {
      $("#help-overlay").classList.add("hidden");
    }
    $("#help-btn").addEventListener("click", toggleHelp);
    $("#help-close").addEventListener("click", closeHelp);
    $("#help-overlay").addEventListener("click", (e) => {
      if (e.target === $("#help-overlay")) closeHelp();
    });

    window.addEventListener("keydown", (e) => {
      if (!$("#page-feed").classList.contains("active")) return;
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target.isContentEditable) return;
      if (document.querySelector(".modal-backdrop.open, #delete-dialog[open]")) return;

      if (e.key === "?" || (e.key === "/" && e.shiftKey)) {
        e.preventDefault();
        toggleHelp();
        return;
      }
      if (e.key === "Escape") {
        if (!$("#help-overlay").classList.contains("hidden")) {
          e.preventDefault();
          closeHelp();
          return;
        }
        if (!$("#dock-more-menu").classList.contains("hidden")) {
          e.preventDefault();
          closeDockMenu();
          return;
        }
        if (state.immersive) {
          e.preventDefault();
          exitImmersive();
        }
        return;
      }
      if (!$("#help-overlay").classList.contains("hidden")) return;

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        const item = currentItem();
        if (itemKind(item) === "album") {
          const slide = $(`#feed-track .video-slide[data-index="${state.index}"]`);
          setAlbumIndex(state.index, Number((slide && slide.dataset.albumIdx) || 0) - 1);
          return;
        }
        if (itemKind(item) !== "video") return;
        const video = getCurrentVideo();
        if (video) seekBy(video, e.shiftKey ? -30 : -5);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        const item = currentItem();
        if (itemKind(item) === "album") {
          const slide = $(`#feed-track .video-slide[data-index="${state.index}"]`);
          setAlbumIndex(state.index, Number((slide && slide.dataset.albumIdx) || 0) + 1);
          return;
        }
        if (itemKind(item) !== "video") return;
        const video = getCurrentVideo();
        if (video) seekBy(video, e.shiftKey ? 30 : 5);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        prevVideo();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        nextVideo();
        return;
      }
      if (e.key === "j" || e.key === "PageDown") {
        e.preventDefault();
        nextVideo();
        return;
      }
      if (e.key === "k" || e.key === "PageUp") {
        e.preventDefault();
        prevVideo();
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        if (itemKind(currentItem()) !== "video") return;
        const video = getCurrentVideo();
        if (video) togglePlayPause(video);
        return;
      }
      if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        const v = currentItem();
        if (v) toggleFavorite(v, $("#dock-fav-btn"));
        return;
      }
      if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        if (itemKind(currentItem()) !== "video") return;
        $("#mute-btn").click();
        return;
      }
      if (e.key === "<" || e.key === ",") {
        e.preventDefault();
        cycleRate(-1);
        return;
      }
      if (e.key === ">" || e.key === ".") {
        e.preventDefault();
        cycleRate(1);
      }
    });

    const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
    function cycleRate(dir) {
      const cur = Number(state.playbackRate) || 1;
      let i = RATES.findIndex((r) => Math.abs(r - cur) < 0.01);
      if (i < 0) i = 2;
      i = Math.max(0, Math.min(RATES.length - 1, i + dir));
      setPlaybackRate(RATES[i]);
    }
