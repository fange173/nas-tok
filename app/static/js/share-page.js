/* 管理员分享入口：创建、停用与界面状态。匿名浏览见 public-share.js。 */
import { showFeedToast } from './feed.js';
import { ICON } from './icons.js';
import { state } from './state.js';
import { $, $$, api, copyText } from './util.js';

    let _shareTarget = null;
    export async function shareVideo(videoInfo) {
      if (!videoInfo || !videoInfo.path) return false;
      _shareTarget = videoInfo;
      $("#share-modal-sub").textContent = videoInfo.title || videoInfo.path;
      // 默认 7 天有效期(不默认永久);用户仍可手动选回永久
      $("#share-expire").value = "168";
      $("#share-pass").value = "";
      $("#share-max-views").value = "";
      $("#share-modal").classList.add("open");
      return true;
    }
    async function confirmShare() {
      const videoInfo = _shareTarget;
      if (!videoInfo || !videoInfo.path) return false;
      const body = { path: videoInfo.path };
      const hours = $("#share-expire").value;
      if (hours) body.expires_in_hours = Number(hours);
      const pass = ($("#share-pass").value || "").trim();
      if (pass) body.password = pass;
      const maxv = ($("#share-max-views").value || "").trim();
      if (maxv) body.max_views = Number(maxv);
      try {
        const data = await api("/api/shares", {
          method: "POST",
          body: JSON.stringify(body),
        });
        syncFeedShareState(videoInfo.path, true);
        const url = data.url || `${location.origin}/s/${data.token}`;
        const ok = await copyText(url);
        const tip = data.rotated ? "已重新分享（新链接）并复制" : (data.restored ? "已恢复分享并复制链接" : "分享链接已复制");
        showFeedToast(ok ? tip : `分享链接：${url}`, ok ? 2200 : 5000);
        $("#share-modal").classList.remove("open");
        _shareTarget = null;
        return true;
      } catch (ex) {
        showFeedToast(ex.message || "分享失败", 2500);
        return false;
      }
    }
    $("#share-modal-ok")?.addEventListener("click", confirmShare);
    $("#share-modal-cancel")?.addEventListener("click", () => {
      $("#share-modal").classList.remove("open");
      _shareTarget = null;
    });
    $("#share-modal")?.addEventListener("click", (e) => {
      if (e.target === $("#share-modal")) {
        $("#share-modal").classList.remove("open");
        _shareTarget = null;
      }
    });

    export async function unshareVideo(videoInfo) {
      if (!videoInfo || !videoInfo.path) return false;
      try {
        await api("/api/shares", {
          method: "DELETE",
          body: JSON.stringify({ path: videoInfo.path }),
        });
        syncFeedShareState(videoInfo.path, false);
        showFeedToast("已取消分享", 1800);
        return true;
      } catch (ex) {
        showFeedToast(ex.message || "取消分享失败", 2500);
        return false;
      }
    }

    export function setShareMenuItem(shareItem, shared) {
      if (!shareItem) return;
      const on = !!shared;
      shareItem.dataset.shared = on ? "1" : "0";
      shareItem.innerHTML = `${ICON.share()}<span>${on ? "取消分享" : "分享"}</span>`;
    }

    export function syncFeedShareState(path, shared) {
      if (!path) return;
      const on = !!shared;
      document.dispatchEvent(new Event("nastok:catalog"));
      state.videos.forEach((v) => {
        if (v && v.path === path) v.shared = on;
      });
      $$(".side-more-item[data-share-path]").forEach((btn) => {
        if (btn.dataset.sharePath === path) setShareMenuItem(btn, on);
      });
      document.dispatchEvent(new CustomEvent("nastok:item"));
    }
