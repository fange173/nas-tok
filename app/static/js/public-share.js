/* 匿名分享：读取信息与重试媒体分开，避免重复使用打开次数。 */
import { $, api, copyText, showPage } from "./util.js";

function setShareAlbumIndex(i, animate) {
  const album = $("#share-album");
  if (!album || album.classList.contains("hidden")) return;
  const slides = album.querySelectorAll(".album-slide");
  const n = slides.length;
  const idx = Math.max(0, Math.min(Math.max(0, n - 1), i));
  const previous = slides[Number(album.dataset.idx || 0)];
  if (previous) previous.inert = true;
  if (slides[idx]) slides[idx].inert = false;
  album.dataset.idx = String(idx);
  for (const [selector, disabled] of [["#share-prev", idx === 0], ["#share-next", idx >= n - 1]]) {
    const button = $(selector);
    button.classList.toggle("hidden", n < 2);
    button.disabled = disabled;
  }
  album.style.transition = animate === false ? "none" : "";
  album.style.transform = `translateX(${-idx * 100}%)`;
  const wrap = album.parentElement;
  let indicator = wrap && wrap.querySelector(".album-page-indicator");
  if (n > 1) {
    if (!indicator && wrap) {
      indicator = document.createElement("div");
      indicator.className = "album-page-indicator";
      wrap.appendChild(indicator);
    }
    if (indicator) {
      indicator.classList.remove("hidden");
      indicator.textContent = `${idx + 1} / ${n}`;
    }
  } else if (indicator) {
    indicator.classList.add("hidden");
  }
}

function bindShareAlbumSwipe() {
  const album = $("#share-album");
  const wrap = album && album.parentElement;
  if (!wrap || wrap.dataset.albumSwipe === "1") return;
  wrap.dataset.albumSwipe = "1";
  let dragging = false;
  let axis = null;
  let pid = 0;
  let x0 = 0;
  let y0 = 0;
  let startIdx = 0;
  const cancel = () => {
    dragging = false;
    axis = null;
    setShareAlbumIndex(startIdx, true);
  };
  wrap.addEventListener("pointerdown", (e) => {
    if (dragging) return cancel();
    if (e.isPrimary === false) return;
    if (!album || album.classList.contains("hidden")) return;
    if (e.target.closest("button") || (e.button && e.button !== 0)) return;
    dragging = true;
    axis = null;
    pid = e.pointerId;
    x0 = e.clientX;
    y0 = e.clientY;
    startIdx = Number(album.dataset.idx || 0);
    try { wrap.setPointerCapture(pid); } catch (_) {}
  });
  wrap.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== pid) return;
    const dx = e.clientX - x0;
    const dy = e.clientY - y0;
    if (axis == null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
      axis = Math.abs(dx) >= Math.abs(dy) ? "h" : "v";
    }
    if (axis !== "h") return;
    const w = wrap.clientWidth || 1;
    album.style.transition = "none";
    album.style.transform = `translateX(${-startIdx * 100 + (dx / w) * 100}%)`;
  });
  const end = (e) => {
    if (!dragging || e.pointerId !== pid) return;
    dragging = false;
    const dx = e.clientX - x0;
    const w = wrap.clientWidth || 1;
    if (axis === "h" && Math.abs(dx) > w * 0.18) {
      setShareAlbumIndex(startIdx + (dx < 0 ? 1 : -1), true);
    } else {
      setShareAlbumIndex(startIdx, true);
    }
    axis = null;
  };
  wrap.addEventListener("pointerup", end);
  const onCancel = (e) => {
    if (dragging && e.pointerId === pid) cancel();
  };
  wrap.addEventListener("pointercancel", onCancel);
  wrap.addEventListener("lostpointercapture", onCancel);
  // 桌面键盘翻页（与 feed 页方向键约定一致）；仅在分享页且相册可见时生效
  document.addEventListener("keydown", (e) => {
    if (!$("#page-share").classList.contains("active")) return;
    if (!album || album.classList.contains("hidden")) return;
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setShareAlbumIndex(Number(album.dataset.idx || 0) - 1, true);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setShareAlbumIndex(Number(album.dataset.idx || 0) + 1, true);
    }
  });
}

let current = null;
let controlsBound = false;

function videoActions(visible) {
  for (const id of ["#share-play-btn", "#share-mute-btn"]) $(id).classList.toggle("hidden", !visible);
}

function message(ctx, text, action, label = "重试") {
  if (ctx !== current) return;
  ctx.retry = action;
  $("#share-loader").classList.add("hidden");
  $("#share-error-msg").textContent = text;
  $("#share-error").classList.add("show");
  const button = $("#share-retry");
  button.textContent = label;
  button.classList.toggle("hidden", !action);
}

function loading(ctx) {
  if (ctx !== current) return;
  ctx.retry = null;
  $("#share-error").classList.remove("show");
  $("#share-retry").classList.add("hidden");
  $("#share-loader").classList.remove("hidden");
}

// Reload only the media stream: reopening the metadata URL may consume a limited share's last open.
function streamSource(src, retry) {
  if (!retry) return src;
  const url = new URL(src, location.href);
  url.searchParams.set("_retry", String(retry));
  return url.href;
}

function mountShareMedia(data, ctx) {
  if (ctx !== current) return;
  const video = $("#share-video"), img = $("#share-image"), album = $("#share-album");
  const loader = $("#share-loader");
  $("#share-title").textContent = data.title || "分享";
  $("#share-sub").textContent = data.view_count != null ? "已打开 " + data.view_count + " 次" : "NasTok 公开分享";
  $("#share-password-card").classList.toggle("hidden", !data.needs_password);
  if (data.needs_password) {
    loader.classList.add("hidden");
    return;
  }
  const ready = () => {
    if (ctx === current) loader.classList.add("hidden");
  };
  if (data.kind === "album") {
    const images = data.images || [];
    if (!images.length) { message(ctx, "此相册目前没有可显示的图片", null); return; }
    album.classList.remove("hidden");
    for (const entry of images) {
      const cell = document.createElement("div"), el = document.createElement("img");
      cell.className = "album-slide";
      cell.inert = true;
      el.className = "feed-image";
      el.alt = entry.title || "";
      el.loading = "lazy";
      let attempt = 0;
      const load = () => {
        if (ctx !== current) return;
        cell.querySelector(".share-slide-retry")?.remove();
        el.src = streamSource(entry.stream_url, attempt++);
      };
      el.onerror = () => {
        if (ctx !== current || cell.querySelector(".share-slide-retry")) return;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn btn-ghost btn-sm share-slide-retry";
        button.textContent = "图片加载失败，重试这张";
        button.onclick = load;
        cell.appendChild(button);
      };
      cell.appendChild(el);
      album.appendChild(cell);
      load();
    }
    bindShareAlbumSwipe();
    setShareAlbumIndex(0, false);
    ready();
    return;
  }
  let attempt = 0;
  if (data.kind === "image") {
    img.classList.remove("hidden");
    img.alt = data.title || "分享图片";
    img.onload = ready;
    const load = () => { loading(ctx); img.src = streamSource(data.stream_url, attempt++); };
    img.onerror = () => message(ctx, "图片加载失败", load, "重试图片");
    load();
    return;
  }

  video.classList.remove("hidden");
  video.muted = true;
  video.playsInline = video.controls = true;
  let position = 0, paused = false, restoring = false;
  video.ontimeupdate = () => {
    if (!restoring && !video.error && Number.isFinite(video.currentTime)) position = video.currentTime;
  };
  video.onpause = () => { if (!restoring && !video.error) paused = true; };
  video.onplay = () => { paused = false; };
  const load = () => {
    loading(ctx);
    restoring = true;
    video.onloadedmetadata = () => {
      if (ctx !== current || !position || !(position < video.duration)) return;
      try { video.currentTime = position; } catch { /* 不支持定位的媒体从头播放 */ }
    };
    video.oncanplay = () => {
      restoring = false;
      if (ctx !== current) return;
      video.oncanplay = null;
      ready();
      videoActions(true);
      if (!paused && !document.hidden) video.play().catch(() => {});
    };
    video.src = streamSource(data.stream_url, attempt++);
    video.load();
  };
  video.onerror = () => {
    if (ctx !== current) return;
    videoActions(false);
    message(ctx, "视频加载失败，请检查连接或浏览器是否支持此格式", load, "重试视频");
  };
  load();
  updateShareMuteBtn();
}

function validBody(data, ctx) {
  if (!data || data.ok !== true || data.token !== ctx.token || typeof data.needs_password !== "boolean") return false;
  if (data.needs_password) return true;
  if (data.kind === "album") return Array.isArray(data.images) && data.images.every(im => typeof im?.stream_url === "string" && im.stream_url);
  return ["image", "video"].includes(data.kind) && typeof data.stream_url === "string" && Boolean(data.stream_url);
}

export async function openPublicShare(token) {
  bindShareControls();
  const ctx = { token, busy: false, retry: null };
  clearInterval(current?.timer);
  current = ctx;
  showPage("page-share");
  const video = $("#share-video"), img = $("#share-image"), album = $("#share-album");
  video.onloadedmetadata = video.ontimeupdate = video.onplay = video.onpause = null;
  video.oncanplay = video.onerror = img.onerror = img.onload = null;
  if (video.getAttribute("src")) { video.pause(); video.removeAttribute("src"); video.load(); }
  img.removeAttribute("src");
  video.classList.add("hidden"); img.classList.add("hidden"); album.classList.add("hidden");
  album.replaceChildren();
  album.style.transform = "";
  album.parentElement?.querySelector(".album-page-indicator")?.remove();
  for (const id of ["#share-prev", "#share-next", "#share-password-card"]) $(id).classList.add("hidden");
  videoActions(false);
  $("#share-password-input").value = "";
  $("#share-password-error").textContent = "";
  $("#share-password-btn").disabled = false;
  $("#share-title").textContent = "加载中…";
  $("#share-sub").textContent = "NasTok 公开分享";
  loading(ctx);
  try {
    const data = await api("/api/share/" + encodeURIComponent(token));
    if (ctx !== current) return;
    if (!validBody(data, ctx)) throw new Error("未收到有效的分享信息");
    mountShareMedia(data, ctx);
  } catch (ex) {
    if (ctx !== current) return;
    $("#share-title").textContent = "无法打开分享";
    message(ctx, ex.message || "暂时无法读取分享", [403, 404, 410].includes(ex.status) ? null :
      () => openPublicShare(token), "重试打开分享");
  }
}

function updateShareMuteBtn() {
  $("#share-mute-btn").textContent = $("#share-video").muted ? "取消静音" : "静音";
}

async function submitSharePassword() {
  const ctx = current, input = $("#share-password-input"), err = $("#share-password-error");
  if (!ctx || ctx.busy || ctx.timer || $("#share-password-card").classList.contains("hidden")) return;
  if (!input.value) { err.textContent = "请输入密码"; input.focus(); return; }
  ctx.busy = true;
  const btn = $("#share-password-btn");
  btn.disabled = true;
  err.textContent = "";
  try {
    const data = await api("/api/share/" + encodeURIComponent(ctx.token) + "/auth", {
      method: "POST", body: JSON.stringify({ password: input.value }),
    });
    if (ctx !== current) return;
    if (!validBody(data, ctx) || data.needs_password) throw new Error("未收到解锁确认，请重试");
    input.value = "";
    mountShareMedia(data, ctx);
  } catch (ex) {
    if (ctx === current && ex.status === 429 && ex.retryAfter > 0) {
      const until = Date.now() + ex.retryAfter * 1000;
      const tick = () => {
        if (current !== ctx) { clearInterval(ctx.timer); return; }
        const left = Math.ceil((until - Date.now()) / 1000);
        err.textContent = left > 0 ? `请在 ${left} 秒后重试` : "";
        if (left <= 0) { clearInterval(ctx.timer); ctx.timer = null; btn.disabled = false; }
      };
      ctx.timer = setInterval(tick, 1000);
      tick();
    } else if (ctx === current) { err.textContent = ex.message || "解锁失败，请重试"; input.select(); }
  } finally {
    ctx.busy = false;
    if (ctx === current && !ctx.timer) btn.disabled = false;
  }
}

function bindShareControls() {
  if (controlsBound) return;
  controlsBound = true;
  $("#share-retry").onclick = () => current?.retry?.();
  $("#share-prev").onclick = () => setShareAlbumIndex(Number($("#share-album").dataset.idx || 0) - 1, true);
  $("#share-next").onclick = () => setShareAlbumIndex(Number($("#share-album").dataset.idx || 0) + 1, true);
  const video = $("#share-video");
  const toggle = () => {
    if (video.classList.contains("hidden")) return;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };
  $("#share-play-btn").onclick = toggle;
  video.onclick = event => { event.preventDefault(); toggle(); };
  video.onvolumechange = updateShareMuteBtn;
  $("#share-mute-btn").onclick = () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.8;
    updateShareMuteBtn();
  };
  $("#share-password-btn").onclick = submitSharePassword;
  $("#share-password-input").addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submitSharePassword(); }
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && !video.paused) video.pause(); });
  $("#share-copy-btn").onclick = async () => {
    const ctx = current;
    const url = location.origin + "/s/" + ctx.token;
    const ok = await copyText(url);
    if (ctx === current) $("#share-sub").textContent = ok ? "链接已复制" : url;
  };
}
