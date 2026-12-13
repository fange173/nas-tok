/* player.js — 音量/画面适配/沉浸模式/全局进度条 + 事件绑定(由 split_frontend.py 机械切割,勿手改顺序) */
import { nextVideo, positionRail, prevVideo, resetAndLoad, showFeedToast, streamUrl, syncDesktopPlayerControls, togglePlayPause } from './feed.js';
import { ICON } from './icons.js';
import { MEDIA_MODES, VIDEO_KEEP_BEHIND, VIDEO_METADATA_AHEAD, albumImageCount, currentItem, itemKind, persistSetting, state } from './state.js';
import { $, $$, api, fmtTime, isMobileFeed, lsGet, lsSet } from './util.js';

    /* ---------- 音量 / 画面模式 ---------- */
    export function persistAudio() {
      lsSet("nastok_volume", String(state.volume));
    }

    export function updateMuteBtn() {
      const icon = state.muted ? ICON.mute() : ICON.volume();
      const title = state.muted ? "取消静音" : "静音";
      const btn = $("#mute-btn");
      if (btn) {
        btn.innerHTML = icon;
        btn.title = title;
        btn.setAttribute("aria-label", title);
      }
      const dockMute = $("#dock-mute-btn");
      if (dockMute) {
        const ic = dockMute.querySelector(".rail-ic");
        if (ic) ic.innerHTML = icon;
        dockMute.title = title;
        dockMute.setAttribute("aria-label", title);
        dockMute.classList.toggle("is-muted", !!state.muted);
      }
    }

    export function syncScrubTime(cur, dur) {
      const text = `${fmtTime(cur || 0)} / ${fmtTime(dur || 0)}`;
      const a = $("#global-time");
      const b = $("#scrub-time");
      if (a) a.textContent = text;
      if (b) b.textContent = text;
    }

    export function syncMediaLabel(cur, total) {
      const text = `${cur} / ${total}`;
      const a = $("#global-time");
      const b = $("#scrub-time");
      if (a) a.textContent = text;
      if (b) b.textContent = text;
    }

    export function updateDockForKind(kind) {
      // 图片也保留音量控件（视觉常驻、布局稳定）；音量操作仅对视频生效(handler 按 kind 守卫)
      // 供 CSS 按当前条目类型调整底栏(移动端图片隐藏静音钮)
      const page = $("#page-feed");
      if (page) page.dataset.kind = kind;
      const dockMute = $("#dock-mute-btn");
      if (dockMute) {
        dockMute.disabled = kind !== "video";
        dockMute.title = kind === "video" ? (state.muted ? "取消静音" : "静音") : "图片无声音";
      }
    }

    // 底栏左下角标题（PC 端显示，替代 slide 内的 video-meta）
    export function setDockTitle(title) {
      const el = $("#dock-title");
      if (el) el.textContent = title || "";
    }

    // 合集图片按需加载：列表接口不再内联 images，首次用到时拉取并缓存回 state.videos
    export function ensureAlbumImages(feedIdx) {
      const item = state.videos[feedIdx];
      if (!item || itemKind(item) !== "album") return Promise.resolve(null);
      if (Array.isArray(item.images) && item.images.length) return Promise.resolve(item.images);
      if (item._imagesPromise) return item._imagesPromise;
      item._imagesPromise = api(`/api/albums/images?path=${encodeURIComponent(item.path)}`)
        .then((data) => {
          item.images = data.images || [];
          return item.images;
        })
        .catch(() => {
          // 失败不缓存为空列表（否则瞬时错误被永久显示为「相册为空」），返回 null 让调用方提示可重试
          return null;
        })
        .finally(() => { item._imagesPromise = null; });
      return item._imagesPromise;
    }

    export function loadStill(slide, img, src) {
      let attempt = 0;
      img.onerror = () => {
        if (!slide.contains(img)) return;
        img.hidden = true;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-ghost still-retry";
        button.textContent = "重试图片";
        const sync = () => {
          const track = slide.querySelector(".album-track");
          button.hidden = !!track && track.children[Number(slide.dataset.albumIdx || 0)] !== img.parentElement;
        };
        sync();
        button.onclick = e => {
          e.stopPropagation();
          button.remove();
          img.hidden = false;
          const url = new URL(src, location.href);
          url.searchParams.set("_retry", String(++attempt));
          img.src = url.href;
        };
        button.syncPosition = sync;
        slide.appendChild(button);
      };
      img.src = src;
    }

    export function fillAlbumTrack(slide, item, images) {
      const albumTrack = slide.querySelector(".album-track");
      if (!albumTrack) return;
      albumTrack.innerHTML = "";
      if (!images.length) {
        const cell = document.createElement("div");
        cell.className = "album-slide";
        cell.innerHTML = '<div class="error-msg" style="color:#fff;text-align:center">相册为空</div>';
        albumTrack.appendChild(cell);
        return;
      }
      images.forEach((im) => {
        const cell = document.createElement("div");
        cell.className = "album-slide";
        const img = document.createElement("img");
        img.className = "feed-image";
        img.alt = im.title || "";
        img.draggable = false;
        img.loading = "lazy";
        cell.appendChild(img);
        loadStill(slide, img, streamUrl(im));
        albumTrack.appendChild(cell);
      });
      // 维持当前停留的图片位置
      const idx = Number(slide.dataset.albumIdx || 0);
      updateAlbumProgress(slide, idx, images.length);
    }

    export function updateAlbumProgress(slide, idx, n) {
      const count = Math.max(1, n || 1);
      const i = Math.min(count - 1, Math.max(0, idx));
      if (slide) {
        slide.dataset.albumIdx = String(i);
        slide.querySelectorAll(".still-retry").forEach(button => button.syncPosition?.());
        const ind = slide.querySelector(".album-indicator");
        if (ind) {
          ind.textContent = `${i + 1} / ${count}`;
          ind.classList.toggle("hidden", count <= 1);
        }
        const albumTrack = slide.querySelector(".album-track");
        if (albumTrack) {
          albumTrack.style.transition = "";
          albumTrack.style.transform = `translateX(${-i * 100}%)`;
        }
      }
      // 只在相册是当前条目时写全局进度/页码；构建非当前相册 slide 时不得覆盖当前条目显示
      if (!slide || String(slide.dataset.index) !== String(state.index)) return;
      setAmbientSource(slide.querySelectorAll(".album-track .feed-image")[i] || null);
      setProgressUI(count ? ((i + 1) / count) * 100 : 0);
      syncMediaLabel(i + 1, count);
    }

    export function setAlbumIndex(feedIdx, imgIdx, animate) {
      const slide = $(`#feed-track .video-slide[data-index="${feedIdx}"]`);
      const item = state.videos[feedIdx];
      if (!slide || !item || itemKind(item) !== "album") return;
      const n = albumImageCount(item);
      const i = Math.min(n - 1, Math.max(0, imgIdx));
      // 回写到条目：slide 被窗口修剪重建后可恢复停留位置
      item._albumIdx = i;
      const albumTrack = slide.querySelector(".album-track");
      if (albumTrack && animate === false) albumTrack.style.transition = "none";
      updateAlbumProgress(slide, i, n);
      if (albumTrack && animate === false) {
        void albumTrack.offsetHeight;
        albumTrack.style.transition = "";
      }
    }

    export function bumpChrome(opts) {
      const force = opts && opts.force;
      const page = $("#page-feed");
      page.classList.remove("chrome-dimmed");
      if (state._chromeTimer) {
        clearTimeout(state._chromeTimer);
        state._chromeTimer = 0;
      }
      if (!isMobileFeed() || state.immersive || !state.immersiveMobile) return;
      const video = getCurrentVideo();
      const playing = video && !video.paused;
      if (!force && !playing) return;
      state._chromeTimer = setTimeout(() => {
        state._chromeTimer = 0;
        if (state.immersive || state.scrubbing) return;
        const v = getCurrentVideo();
        if (v && !v.paused) page.classList.add("chrome-dimmed");
      }, 2600);
    }

    export function revealChrome() {
      bumpChrome({ force: true });
    }

    export function applyAudioToVideos() {
      // 只同步窗口内视频，避免扫全表
      $$("#feed-track .video-slide").forEach((slide) => {
        const i = Number(slide.dataset.index);
        if (i < state.index - VIDEO_KEEP_BEHIND || i > state.index + VIDEO_METADATA_AHEAD) return;
        const v = slide.querySelector("video");
        if (!v || !v.getAttribute("src")) return;
        v.volume = state.volume;
        v.muted = state.muted;
      });
      // 静音时滑块仍显示记忆音量，避免误解为音量被清零
      $("#volume-slider").value = String(state.volume);
      updateMuteBtn();
    }

    const POS_KEY = "nastok_pos";
    export function readWatchPos() {
      try { return JSON.parse(lsGet(POS_KEY) || "{}") || {}; } catch (_) { return {}; }
    }
    export function saveWatchPos(path, t, d) {
      if (!state.resumePlayback) return;
      if (!path || !d || !Number.isFinite(t)) return;
      if (t < 3 || t > d - 5) {
        const all = readWatchPos();
        if (all[path]) { delete all[path]; lsSet(POS_KEY, JSON.stringify(all)); }
        return;
      }
      const all = readWatchPos();
      all[path] = { t, d, at: Date.now() };
      const keys = Object.keys(all);
      if (keys.length > 200) {
        keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0));
        keys.slice(0, keys.length - 200).forEach((k) => delete all[k]);
      }
      lsSet(POS_KEY, JSON.stringify(all));
    }
    let dismissResume = null;
    function restoreWatchPos(video) {
      dismissResume?.();
      if (!video) return;
      const path = video.dataset.path;
      const rec = state.resumePlayback ? readWatchPos()[path] : null;
      // 相邻视频会复用播放器，没有有效记录时清掉缓存的播放位置。
      const restart = () => { if (video.currentTime > 0) video.currentTime = 0; };
      if (!Number.isFinite(rec?.t) || rec.t < 3) return restart();
      const btn = $("#resume-prompt");
      let timer;
      const hide = () => {
        clearTimeout(timer);
        video.removeEventListener("loadedmetadata", show);
        btn.hidden = true;
        btn.classList.remove("show");
        btn.onclick = null;
        dismissResume = null;
      };
      const show = () => {
        if (video !== getCurrentVideo() || video.dataset.path !== path) return hide();
        if (!state.resumePlayback || !(rec.t <= video.duration - 5)) {
          restart();
          return hide();
        }
        try { video.currentTime = rec.t; } catch (_) { return hide(); }
        btn.textContent = `已续播至 ${fmtTime(rec.t)} · 从头播放`;
        btn.hidden = false;
        btn.classList.add("show");
        btn.onclick = (event) => {
          event.stopPropagation();
          hide();
          if (state.resumePlayback && video === getCurrentVideo() && video.dataset.path === path) {
            restart();
            saveWatchPos(path, 0, video.duration);
            state._lastPosSave = 0;
          }
        };
        timer = setTimeout(hide, 4000);
      };
      dismissResume = hide;
      if (video.readyState >= 1) show();
      else video.addEventListener("loadedmetadata", show, { once: true });
    }
    export function syncRateButtons() {
      const n = Number(state.playbackRate) || 1;
      const sel = $("#rate-select");
      if (sel) sel.value = String(n);
      const btn = $("#rate-btn");
      if (btn) btn.textContent = `${n}×`;
    }
    export function setPlaybackRate(rate) {
      persistSetting("rate", rate);
      const n = Number(state.playbackRate) || 1;
      syncRateButtons();
      $$("#feed-track video").forEach((v) => { try { v.playbackRate = n; } catch (_) {} });
      const toast = $("#speed-toast");
      if (toast && n !== 1) {
        toast.textContent = n + "x";
        toast.classList.add("show");
        clearTimeout(toast._t);
        toast._t = setTimeout(() => toast.classList.remove("show"), 900);
      }
    }
    export function applyFitMode() {
      const vp = $("#feed-viewport");
      vp.classList.remove("fit-contain", "fit-cover", "fit-fill", "fit-width", "fit-height");
      vp.classList.add("fit-" + state.fitMode);
      $("#fit-mode").value = state.fitMode;
    }

    const PLAY_MODE_META = {
      order: { label: "顺序", icon: () => ICON.listOrder(), sort: "newest" },
      random: { label: "随机", icon: () => ICON.shuffle(), sort: "random" },
      loop: { label: "单个循环", icon: () => ICON.repeatOne(), sort: "newest" },
    };

    export function setPlayMode(mode, reload, persist) {
      if (!PLAY_MODE_META[mode]) mode = "order";
      state.playMode = mode;
      if (persist) persistSetting("play_mode", mode);
      const newSort = PLAY_MODE_META[mode].sort;
      const sortChanged = newSort !== state.sort;
      state.sort = newSort;
      const btn = $("#dock-sort-btn");
      if (btn) {
        const meta = PLAY_MODE_META[mode];
        btn.innerHTML = meta.icon();
        btn.title = `播放顺序：${meta.label}（点按切换）`;
        btn.setAttribute("aria-label", `切换播放顺序，当前${meta.label}`);
      }
      $$("#order-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.order === mode)));
      const ipOrder = $("#ip-order");
      if (ipOrder) ipOrder.textContent = PLAY_MODE_META[mode].label;
      // 顺序↔单个循环 列表都是按时间排，无需重载；切进/切出随机才重排列表
      if (reload && sortChanged) {
        state.seed = null;
        resetAndLoad();
      }
    }

    export function setMediaMode(mode, reload, persist) {
      state.mediaMode = MEDIA_MODES.includes(mode) ? mode : "video";
      if (persist) persistSetting("media_mode", state.mediaMode);
      $$("#media-seg button, #me-media-seg button").forEach((b) => {
        b.setAttribute("aria-pressed", String(b.dataset.mode === state.mediaMode));
      });
      if (reload) {
        state.seed = null;
        resetAndLoad();
      }
    }

    updateMuteBtn();
    setPlayMode(state.playMode, false);
    setMediaMode(state.mediaMode, false);

    $("#volume-slider").addEventListener("input", (e) => {
      if (itemKind(currentItem()) !== "video") return;
      const val = parseFloat(e.target.value);
      state.volume = val;
      state.muted = val === 0;
      persistAudio();
      applyAudioToVideos();
    });

    $("#mute-btn").addEventListener("click", () => {
      if (itemKind(currentItem()) !== "video") return;
      if (state.muted) {
        state.muted = false;
        if (state.volume === 0) state.volume = 0.5;
      } else {
        state.muted = true;
      }
      persistAudio();
      applyAudioToVideos();
    });

    $$("#order-seg button").forEach((b) => b.addEventListener("click", () => setPlayMode(b.dataset.order, true, true)));
    const RATE_CYCLE = [1, 1.25, 1.5, 2, 0.5, 0.75];
    $("#rate-btn")?.addEventListener("click", () => {
      const cur = Number(state.playbackRate) || 1;
      const i = RATE_CYCLE.findIndex((r) => Math.abs(r - cur) < 0.01);
      setPlaybackRate(RATE_CYCLE[(i + 1) % RATE_CYCLE.length]);
    });

    $("#fit-mode").addEventListener("change", (e) => {
      persistSetting("fit_mode", e.target.value);
      applyFitMode();
      positionRail();
    });

    /* 设置面板开关：续播 / 自动隐藏控件 */
    function syncSettingsSwitches() {
      const r = $("#resume-playback-switch");
      if (r) r.checked = state.resumePlayback;
      const i = $("#immersive-playback-switch");
      if (i) i.checked = state.immersiveMobile;
    }
    export { syncSettingsSwitches };
    /** 登录拉取 DB 设置后,把各设置值刷新到界面(纯渲染,不触发持久化)。 */
    export function syncSettingsUi() {
      syncSettingsSwitches();
      syncRateButtons();
      applyFitMode();
      setPlayMode(state.playMode, false);
      setMediaMode(state.mediaMode, false);
    }
    $("#resume-playback-switch")?.addEventListener("change", (e) => {
      if (!e.target.checked) dismissResume?.();
      persistSetting("resume_playback", !!e.target.checked);
    });
    $("#immersive-playback-switch")?.addEventListener("change", (e) => {
      persistSetting("immersive_mobile", !!e.target.checked);
      if (state.immersiveMobile) showFeedToast("自动隐藏控件仅在移动端生效", 2000);
      else revealChrome();
    });
    syncSettingsSwitches();

    // 桌面播放控制栏按钮
    $("#pc-prev-btn").addEventListener("click", () => {
      if (state._swipeLock) return;
      prevVideo();
    });
    $("#pc-next-btn").addEventListener("click", () => {
      if (state._swipeLock) return;
      nextVideo();
    });
    $("#pc-playpause-btn").addEventListener("click", () => {
      const video = getCurrentVideo();
      const slide = video ? video.closest(".video-slide") : null;
      togglePlayPause(video, slide);
      syncDesktopPlayerControls();
    });

    export function syncImmersiveUi() {
      const btn = $("#fullscreen-btn");
      const exitBtn = $("#exit-immersive-btn");
      const on = !!state.immersive && !isMobileFeed();
      const page = $("#page-feed");
      page.classList.toggle("is-immersive", on);
      if (on) page.classList.remove("chrome-dimmed");
      if (exitBtn) {
        exitBtn.classList.toggle("hidden", !on);
        if (on) exitBtn.innerHTML = ICON.fullscreenExit() + "<span>退出全屏</span>";
      }
      if (!btn) return;
      const fsIcon = on ? ICON.fullscreenExit() : ICON.fullscreen();
      const fsTitle = on ? "退出全屏" : "全屏";
      btn.innerHTML = fsIcon;
      btn.setAttribute("title", fsTitle);
      btn.setAttribute("aria-label", fsTitle);
    }

    export function enterImmersive() {
      // 移动端不做全屏（系统 API 不可靠），仅桌面
      if (isMobileFeed()) return;
      if (state.immersive) return;
      state.immersive = true;
      syncImmersiveUi();
      const el = $("#page-feed");
      if (!document.fullscreenElement) {
        const req = el.requestFullscreen || el.webkitRequestFullscreen;
        if (req) {
          try {
            const p = req.call(el);
            if (p && typeof p.catch === "function") p.catch(() => {});
          } catch (_) {}
        }
      }
    }

    export function exitImmersive() {
      if (!state.immersive) return;
      state.immersive = false;
      syncImmersiveUi();
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) {
          try {
            const p = exit.call(document);
            if (p && typeof p.catch === "function") p.catch(() => {});
          } catch (_) {}
        }
      }
      bumpChrome();
    }

    export function toggleImmersive() {
      if (isMobileFeed()) return;
      if (state.immersive) exitImmersive();
      else enterImmersive();
    }

    $("#fullscreen-btn").innerHTML = ICON.fullscreen();
    $("#fullscreen-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      toggleImmersive();
    });
    export const exitImmersiveBtn = $("#exit-immersive-btn");
    if (exitImmersiveBtn) {
      exitImmersiveBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        exitImmersive();
      });
    }
    export const onFsChange = () => {
      if (isMobileFeed()) {
        state.immersive = false;
        syncImmersiveUi();
        return;
      }
      const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (!fs && state.immersive) {
        state.immersive = false;
        syncImmersiveUi();
      } else if (fs && !state.immersive) {
        state.immersive = true;
        syncImmersiveUi();
      } else {
        syncImmersiveUi();
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);

    updateMuteBtn();
    $("#volume-slider").value = String(state.volume || 0);
    applyFitMode();
    setPlayMode(state.playMode, false);
    if ($("#rate-select")) {
      $("#rate-select").addEventListener("change", () => setPlaybackRate($("#rate-select").value));
    }
    syncRateButtons();


    /* ---------- 桌面环境光背景 ---------- */
    const ambientCanvas = $("#ambient-canvas");
    let _ambientSrc = null;
    let _ambientTimer = 0;

    function drawAmbient() {
      if (!ambientCanvas || !_ambientSrc || isMobileFeed()) return;
      const el = _ambientSrc;
      if (el.tagName === "VIDEO" ? el.readyState < 2 : !(el.complete && el.naturalWidth)) return;
      try {
        ambientCanvas.getContext("2d").drawImage(el, 0, 0, ambientCanvas.width, ambientCanvas.height);
        ambientCanvas.classList.add("on");
      } catch (_) { /* 解码中/跨源等异常:保持上一帧 */ }
    }

    /** 设置环境光取色来源(当前视频/图片);null 时淡出。视频每秒采样一帧,开销只是一次 48×27 的 drawImage */
    export function setAmbientSource(el) {
      if (_ambientTimer) {
        clearInterval(_ambientTimer);
        _ambientTimer = 0;
      }
      _ambientSrc = el || null;
      if (!ambientCanvas) return;
      if (!el) {
        ambientCanvas.classList.remove("on");
        return;
      }
      // 移动端不显示环境光(CSS 隐藏),不必起采样计时器
      if (isMobileFeed()) return;
      if (el.tagName === "VIDEO") {
        el.addEventListener("loadeddata", drawAmbient, { once: true });
        _ambientTimer = setInterval(() => {
          if (!document.hidden && _ambientSrc === el && !el.paused) drawAmbient();
        }, 1000);
      } else if (!el.complete) {
        el.addEventListener("load", () => { if (_ambientSrc === el) drawAmbient(); }, { once: true });
      }
      drawAmbient();
    }

    /* ---------- 全局进度条 ---------- */
    export function getCurrentVideo() {
      const slide = $(`#feed-track .video-slide[data-index="${state.index}"]`);
      return slide ? slide.querySelector("video") : null;
    }

    export function bindGlobalProgress(video) {
      if (state.progressVideo && state.onTimeUpdate) {
        state.progressVideo.removeEventListener("timeupdate", state.onTimeUpdate);
      }
      if (state._progressRaf) {
        cancelAnimationFrame(state._progressRaf);
        state._progressRaf = 0;
      }
      if (state.progressVideo !== video) restoreWatchPos(video);
      state.progressVideo = video;
      state.onTimeUpdate = () => {
        if (state.scrubbing) return;
        if (!video || !video.duration) return;
        if (state._progressRaf) return;
        state._progressRaf = requestAnimationFrame(() => {
          state._progressRaf = 0;
          if (!video || !video.duration || state.scrubbing) return;
          const pct = (video.currentTime / video.duration) * 100;
          // 变化极小时跳过 DOM 写入
          if (state._lastProgressPct != null && Math.abs(pct - state._lastProgressPct) < 0.35) return;
          state._lastProgressPct = pct;
          setProgressUI(pct);
          syncScrubTime(video.currentTime, video.duration);
          // 每 ~8s 存一次续播位置;旧写法按「秒数 %8==0」判断,同一秒内 rAF 会触发多次整表 JSON 读写
          const path = video.dataset.path;
          if (path && Math.abs(video.currentTime - (state._lastPosSave || 0)) >= 8) {
            state._lastPosSave = video.currentTime;
            saveWatchPos(path, video.currentTime, video.duration);
          }
        });
      };
      if (video) {
        video.addEventListener("timeupdate", state.onTimeUpdate);
        state._lastProgressPct = null;
        state._lastPosSave = video.currentTime || 0;
        state.onTimeUpdate();
      } else {
        setProgressUI(0);
        syncScrubTime(0, 0);
      }
    }

    export function setProgressUI(pct) {
      const p = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
      $("#global-progress").setAttribute("aria-valuenow", String(Math.round(p)));
      $("#global-progress-fill").style.width = p + "%";
      const thumb = $("#global-progress-thumb");
      if (thumb) thumb.style.left = p + "%";
    }

    export function seekFromClientX(clientX) {
      const bar = $("#global-progress");
      if (!bar) return;
      const rect = bar.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const item = currentItem();
      const kind = itemKind(item);
      if (kind === "album") {
        const n = albumImageCount(item);
        const idx = Math.min(n - 1, Math.max(0, Math.floor(ratio * n - 1e-9)));
        setAlbumIndex(state.index, idx);
        return;
      }
      if (kind === "image") {
        setProgressUI(100);
        syncMediaLabel(1, 1);
        return;
      }
      const video = getCurrentVideo();
      if (!video || !video.duration) return;
      video.currentTime = ratio * video.duration;
      setProgressUI(ratio * 100);
      syncScrubTime(video.currentTime, video.duration);
    }

    (function bindProgressScrub() {
      const bar = $("#global-progress");
      if (!bar) return;

      let pointerId = null;
      const onStart = (clientX) => {
        state.scrubbing = true;
        bar.classList.add("is-dragging");
        $("#bottom-dock").classList.add("is-scrubbing");
        revealChrome();
        seekFromClientX(clientX);
      };
      const onEnd = (ev) => {
        if (ev.pointerId !== pointerId) return;
        pointerId = null;
        state.scrubbing = false;
        bar.classList.remove("is-dragging");
        $("#bottom-dock").classList.remove("is-scrubbing");
        bumpChrome();
      };

      bar.addEventListener("pointerdown", (ev) => {
        if (pointerId !== null || !ev.isPrimary || ev.button !== 0) return;
        ev.preventDefault();
        bar.setPointerCapture(ev.pointerId);
        pointerId = ev.pointerId;
        onStart(ev.clientX);
      });
      bar.addEventListener("pointermove", (ev) => {
        if (ev.pointerId === pointerId) seekFromClientX(ev.clientX);
      });
      bar.addEventListener("pointerup", onEnd);
      bar.addEventListener("pointercancel", onEnd);
      bar.addEventListener("lostpointercapture", onEnd);
      bar.addEventListener("keydown", (ev) => {
        const video = getCurrentVideo();
        if (!video || !video.duration) return;
        if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
          ev.preventDefault();
          ev.stopPropagation();
          video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + (ev.key === "ArrowRight" ? 5 : -5)));
        }
      });
    })();

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        const v = getCurrentVideo();
        if (v && !v.paused) {
          v.pause();
          state._resumeOnVisible = true;
        }
      } else if (state._resumeOnVisible) {
        state._resumeOnVisible = false;
        const v = getCurrentVideo();
        if (v) v.play().catch(() => {});
      }
    });

    export function bindMediaSession(info, video) {
      if (!navigator.mediaSession || !info) return;
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: info.title || "NasTok",
          artist: "NasTok",
          album: info.library || "",
        });
        navigator.mediaSession.setActionHandler("play", () => video && video.play().catch(() => {}));
        navigator.mediaSession.setActionHandler("pause", () => video && video.pause());
        navigator.mediaSession.setActionHandler("previoustrack", () => prevVideo());
        navigator.mediaSession.setActionHandler("nexttrack", () => nextVideo());
        navigator.mediaSession.setActionHandler("seekbackward", () => { if (video) video.currentTime = Math.max(0, video.currentTime - 10); });
        navigator.mediaSession.setActionHandler("seekforward", () => { if (video) video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); });
      } catch (_) {}
    }
