/* admin.js — 后台管理(用户/库/分享/日志/标记)(由 split_frontend.py 机械切割,勿手改顺序) */
import { loadTranscode, scanLibrary } from './transcode.js';
import { canAssignLibraries, canManageUser, isSysadmin, roleLabel } from './auth.js';
import { markFeedStale, pauseAll, resetAndLoad } from './feed.js';
import { syncFeedShareState } from './share-page.js';
import { state } from './state.js';
import { $, $$, api, copyText, escapeHtml, fmtBytes, fmtUtc, scanModeLabel, showPage } from './util.js';

    /* ---------- 后台 ---------- */
    export function showAdminToast(msg, ms) {
      const el = $("#admin-toast");
      if (!el) return;
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove("show"), ms || 2400);
    }

    /* 移动端表格以卡片呈现:每个单元格带上对应表头作为 data-label(CSS ::before 显示) */
    function labelTableCells(tbody) {
      const heads = [...tbody.closest("table").querySelectorAll("thead th")].map((th) => th.textContent.trim());
      tbody.querySelectorAll("tr").forEach((tr) => {
        [...tr.children].forEach((td, i) => {
          if (!td.classList.contains("table-empty") && heads[i]) td.dataset.label = heads[i];
        });
      });
    }
    $$("#page-admin .table-wrap tbody").forEach((tbody) => {
      new MutationObserver(() => labelTableCells(tbody)).observe(tbody, { childList: true });
    });

    export const ADMIN_PANEL_LOADERS = {
      overview: () => loadOverview(),
      logs: () => loadLogs(),
      users: () => loadUsers(),
      libs: () => loadLibs(),
      transcode: () => loadTranscode(showAdminToast),
      shares: () => loadShares(),
      tags: () => loadAdminTags(),
      trash: () => loadTrash(),
    };

    let trashRequest = 0;
    async function loadTrash() {
      const seq = ++trashRequest;
      const body = $("#trash-list");
      const status = $("#trash-status");
      const clear = $("#trash-clear");
      const days = $("#trash-days");
      clear.classList.add("hidden");
      $("#trash-settings").classList.add("hidden");
      status.textContent = "正在读取回收站…";
      body.replaceChildren();
      try {
        const { items, revision, days: retention } = await api("/api/media-trash");
        if (seq !== trashRequest) return;
        const summary = `${items.reduce((n, r) => n + r.count, 0)}个文件，${fmtBytes(items.reduce((n, r) => n + r.bytes, 0))}`;
        const period = retention ? `保留${retention}天` : "永不清理";
        status.textContent = `${items.length ? summary : "回收站为空"} · ${period}`;
        const purge = async (item) => {
          const target = item ? `「${item.path}」的${item.count}个文件（${fmtBytes(item.bytes)}）` : `当前可见的全部回收项（${summary}）`;
          if (!confirm(`彻底删除${target}？此操作无法撤销。`)) return;
          if (!item && !confirm("再次确认清空回收站？删除后无法恢复原片。")) return;
          try {
            const result = await api("/api/media-trash/purge", { method: "POST",
              body: JSON.stringify({ item_id: item?.id || "all", revision, confirm: true }) });
            showAdminToast(`已清除${result.removed}项` + (result.failed ? `，${result.failed}项失败` : ""));
          } catch (ex) { showAdminToast(ex.message || "清理失败"); }
          await loadTrash();
        };
        if (isSysadmin()) {
          clear.classList.toggle("hidden", !items.length);
          clear.onclick = () => purge(null);
          $("#trash-settings").classList.remove("hidden");
          days.value = String(retention);
          days.disabled = false;
          days.onchange = async () => {
            const value = Number(days.value);
            days.disabled = true;
            const update = revision => api("/api/media-trash/retention", {
              method: "POST", body: JSON.stringify({ days: value, revision }),
            });
            try {
              const preview = await update();
              const label = value ? `保留${value}天` : "永不清理";
              const message = `全站改为${label}？涉及${preview.count}个文件（${fmtBytes(preview.bytes)}）。
其中${preview.expired}个文件（${fmtBytes(preview.expired_bytes)}）已达到新期限，下次检查时将永久删除。`;
              if (seq === trashRequest && confirm(message)) {
                await update(preview.revision);
                showAdminToast("已更新回收站保留期限");
              }
            } catch (ex) { showAdminToast(ex.message || "修改失败"); }
            await loadTrash();
          };
        }
        for (const item of items) {
          const row = document.createElement("tr");
          for (const value of [item.path, item.count, fmtBytes(item.bytes), fmtUtc(item.deleted_at)]) {
            const cell = document.createElement("td");
            cell.textContent = String(value);
            row.appendChild(cell);
          }
          const remaining = document.createElement("td");
          remaining.textContent = item.remaining == null ? "永久保留" : item.remaining ? `${item.remaining}天` : "等待清理";
          if (item.remaining != null && item.remaining <= 3) remaining.className = "trash-danger";
          row.appendChild(remaining);
          const cell = document.createElement("td");
          cell.className = "cell-actions";
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-ghost btn-sm";
          btn.textContent = "恢复到原位置";
          btn.addEventListener("click", async () => {
            if (!confirm(`恢复「${item.path}」的${item.count}个文件？同名文件不会被覆盖。`)) return;
            btn.disabled = true;
            try {
              const result = await api(`/api/media-trash/${encodeURIComponent(item.id)}/restore`, { method: "POST" });
              markFeedStale();
              document.dispatchEvent(new Event("nastok:catalog"));
              showAdminToast(result.archive_retained ? "原片已恢复，回收副本未能清理" : "原片已恢复");
              await loadTrash();
            } catch (ex) {
              status.textContent = ex.message || "恢复失败";
              btn.disabled = false;
            }
          });
          cell.appendChild(btn);
          if (isSysadmin()) {
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "btn btn-danger-ghost btn-sm";
            remove.textContent = "彻底删除";
            remove.onclick = () => purge(item);
            cell.appendChild(remove);
          }
          row.appendChild(cell);
          body.appendChild(row);
        }
      } catch (ex) {
        if (seq === trashRequest) status.textContent = ex.message || "回收站读取失败";
      }
    }
    $("#trash-refresh")?.addEventListener("click", loadTrash);

    export function loadAdminPanel(panel) {
      const loader = ADMIN_PANEL_LOADERS[panel];
      if (loader) loader();
    }

    // 用一份用户列表刷新日志/标记面板的用户筛选下拉
    export function fillUserFilters(data) {
      const logSel = $("#log-user-filter");
      const logCur = logSel.value;
      logSel.innerHTML = '<option value="">全部用户</option>';
      const tagSel = $("#tags-user-filter");
      const tagCur = tagSel.value;
      tagSel.innerHTML = '<option value="">全部可管理用户</option>';
      (data.items || []).forEach((u) => {
        const logOpt = document.createElement("option");
        logOpt.value = u.username;
        logOpt.textContent = u.username;
        logSel.appendChild(logOpt);
        const tagOpt = document.createElement("option");
        tagOpt.value = String(u.id);
        tagOpt.textContent = u.username;
        tagSel.appendChild(tagOpt);
      });
      logSel.value = logCur;
      tagSel.value = tagCur;
    }

    export function openAdmin(panel) {
      pauseAll();
      showPage("page-admin");
      // 备份与重置面板仅系统管理员可见
      $("#admin-transcode-tab")?.classList.toggle("hidden", !isSysadmin());
      $("#admin-backup-tab")?.classList.toggle("hidden", !isSysadmin());
      const target = panel || "overview";
      $$(".admin-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.panel === target));
      $$(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${target}`));
      loadAdminPanel(target);
      const activeTab = $(`.admin-tabs button[data-panel="${target}"]`);
      if (activeTab) activeTab.scrollIntoView({ block: "nearest", inline: "nearest" });
      requestAnimationFrame(updateAdminTabsMask);
      // users 面板的 loadUsers 已请求同一接口并刷新下拉，避免重复请求
      if (target !== "users") {
        api("/api/admin/users").then(fillUserFilters).catch(() => {});
      }
    }

    // 移动端 tab 条横向滚动：滚到底去掉渐隐遮罩
    export const adminTabsEl = $(".admin-tabs");
    export function updateAdminTabsMask() {
      if (!adminTabsEl) return;
      const atEnd = adminTabsEl.scrollLeft + adminTabsEl.clientWidth >= adminTabsEl.scrollWidth - 2;
      adminTabsEl.classList.toggle("scrolled-end", atEnd);
    }
    if (adminTabsEl) {
      adminTabsEl.addEventListener("scroll", updateAdminTabsMask, { passive: true });
      window.addEventListener("resize", updateAdminTabsMask);
    }

    $$(".admin-tabs button").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$(".admin-tabs button").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        $$(".panel").forEach((p) => p.classList.remove("active"));
        $(`#panel-${btn.dataset.panel}`).classList.add("active");
        loadAdminPanel(btn.dataset.panel);
        // 确保被点击的 tab 滚进可视区域
        btn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
        setTimeout(updateAdminTabsMask, 320);
      });
    });

    const ACTION_LABEL = { login: "登录", view: "观看", edit: "编辑", delete: "删除", share: "分享", admin: "管理", tag_create: "新建标记", tag_update: "修改标记", tag_delete: "删除标记", tag_assign: "视频标记" };

    /* ---------- 概览 ---------- */
    let _overviewSeq = 0;
    export async function loadOverview() {
      const seq = ++_overviewSeq;
      const owner = state.user;
      const current = () => seq === _overviewSeq && state.user === owner;
      const stats = $("#overview-stats");
      const columns = $("#panel-overview .overview-cols");
      columns.classList.add("hidden");
      stats.innerHTML = '<p class="overview-status" role="status">正在加载概览…</p>';
      try {
        const d = await api("/api/admin/overview");
        if (!current()) return;
        const m = d.media || {};
        const stat = (k, v, sub) => `<div class="stat"><div class="stat-k">${k}</div><div class="stat-v">${v}</div><div class="stat-s">${sub}</div></div>`;
        const kinds = [["视频", m.video], ["图片", m.image], ["相册", m.album]]
          .filter(([, count]) => count > 0)
          .map(([label, count]) => `${label} ${count}`);
        const size = fmtBytes(m.bytes || 0).split(" ");
        stats.innerHTML = [
          stat("媒体", m.total ?? 0, kinds.join(" · ")),
          stat("占用空间", `${escapeHtml(size[0])}<small>${escapeHtml(size[1] || "")}</small>`, `${(d.libraries || []).length} 个存储库`),
          stat("用户", d.users?.total ?? 0, `24小时内 ${d.users?.viewers_24h ?? 0} 人观看`),
          stat("有效分享", d.shares?.active ?? 0, d.shares?.expiring_7d ? `${d.shares.expiring_7d} 个将在 7 天内过期` : "7天内无到期分享"),
        ].join("");
        const libs = d.libraries || [];
        const maxBytes = Math.max(1, ...libs.map((l) => l.bytes || 0));
        $("#overview-libs").innerHTML = libs.length
          ? libs.map((l) => `<div class="bar-row"><span title="${escapeHtml(l.name)}">${escapeHtml(l.name)}${l.enabled ? "" : " · 停用"}</span><span class="bar-track"><i style="width:${Math.max(1, Math.round(((l.bytes || 0) / maxBytes) * 100))}%"></i></span><span class="bar-n">${fmtBytes(l.bytes || 0)}</span></div>`).join("")
          : '<p class="box-empty">还没有存储库</p>';
        const recent = d.recent || [];
        $("#overview-activity").innerHTML = recent.length
          ? recent.map((r) => `<div class="act"><time>${escapeHtml(fmtUtc(r.created_at).slice(5, 16))}</time><span><b>${escapeHtml(r.username)}</b> ${escapeHtml(ACTION_LABEL[r.action] || r.action)} · ${escapeHtml(r.detail || "")}</span></div>`).join("")
          : '<p class="box-empty">暂无操作记录</p>';
        columns.classList.remove("hidden");
      } catch {
        if (!current()) return;
        stats.innerHTML = '<div class="overview-status"><span role="alert">概览加载失败</span><button type="button" class="btn btn-ghost btn-sm">重试</button></div>';
        stats.querySelector("button").onclick = loadOverview;
      }
    }

    let _logsReqSeq = 0;
    export async function loadLogs() {
      const seq = ++_logsReqSeq;
      const username = $("#log-user-filter").value;
      const action = $("#log-action-filter").value;
      const qs = new URLSearchParams({
        page: String(state.logsPage),
        limit: "30",
      });
      if (username) qs.set("username", username);
      if (action) qs.set("action", action);
      try {
        const data = await api(`/api/admin/logs?${qs}`);
        if (seq !== _logsReqSeq) return; // 已有更新的分页请求，丢弃旧响应
        state.logsTotal = data.total;
        const tbody = $("#logs-tbody");
        tbody.innerHTML = "";
        const actionMap = ACTION_LABEL;
        data.items.forEach((log) => {
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td>${escapeHtml(fmtUtc(log.created_at))}</td>
            <td>${escapeHtml(log.username)}</td>
            <td>${escapeHtml(actionMap[log.action] || log.action)}</td>
            <td class="wrap">${escapeHtml(log.detail)}</td>`;
          tbody.appendChild(tr);
        });
        if (!data.items.length) {
          tbody.innerHTML = '<tr><td class="table-empty" colspan="4">暂无操作记录</td></tr>';
        }
        const pages = Math.max(1, Math.ceil(data.total / data.limit));
        $("#logs-page-info").textContent = `${data.page} / ${pages}（共 ${data.total}）`;
        $("#logs-prev").disabled = (data.page || 1) <= 1;
        $("#logs-next").disabled = (data.page || 1) >= pages;
      } catch (ex) {
        if (seq !== _logsReqSeq) return; // 旧请求失败晚归，不再打扰新结果
        showAdminToast(ex.message || "加载日志失败");
      }
    }

    $("#log-refresh").addEventListener("click", () => { state.logsPage = 1; loadLogs(); });
    $("#log-user-filter").addEventListener("change", () => { state.logsPage = 1; loadLogs(); });
    $("#log-action-filter").addEventListener("change", () => { state.logsPage = 1; loadLogs(); });
    $("#logs-prev").addEventListener("click", () => {
      if (state.logsPage > 1) { state.logsPage--; loadLogs(); }
    });
    $("#logs-next").addEventListener("click", () => {
      const pages = Math.max(1, Math.ceil(state.logsTotal / 30));
      if (state.logsPage < pages) { state.logsPage++; loadLogs(); }
    });

    export let _userLibsTarget = null;

    /* ---------- 添加用户/存储库 弹窗 ---------- */

    function openCreateModal(id) {
      $(id).classList.add("open");
    }
    function closeCreateModal(id) {
      $(id).classList.remove("open");
    }
    $("#user-add-btn").addEventListener("click", () => openCreateModal("#user-create-modal"));
    $("#user-create-cancel").addEventListener("click", () => closeCreateModal("#user-create-modal"));
    $("#user-create-modal").addEventListener("click", (e) => {
      if (e.target === $("#user-create-modal")) closeCreateModal("#user-create-modal");
    });
    $("#lib-add-btn").addEventListener("click", () => openCreateModal("#lib-create-modal"));
    $("#lib-create-cancel").addEventListener("click", () => closeCreateModal("#lib-create-modal"));
    $("#lib-create-modal").addEventListener("click", (e) => {
      if (e.target === $("#lib-create-modal")) closeCreateModal("#lib-create-modal");
    });

    export function closeUserLibsModal() {
      _userLibsTarget = null;
      $("#user-libs-modal").classList.remove("open");
    }

    export async function openUserLibsModal(user) {
      _userLibsTarget = user;
      $("#user-libs-title").textContent = `配置存储库 · ${user.username}`;
      $("#user-libs-sub").textContent = "勾选后该用户只能看到对应存储库中的媒体。";
      const box = $("#user-libs-checks");
      box.innerHTML = '<div class="empty-sub">加载中…</div>';
      $("#user-libs-modal").classList.add("open");
      const seq = ++state._userLibsSeq;
      const targetId = user.id;
      try {
        const [libsData, userData] = await Promise.all([
          api("/api/admin/libraries"),
          api(`/api/admin/users/${user.id}/libraries`),
        ]);
        if (seq !== state._userLibsSeq || !_userLibsTarget || _userLibsTarget.id !== targetId) return;
        const selected = new Set(userData.library_ids || []);
        const libs = libsData.items || [];
        box.innerHTML = "";
        if (!libs.length) {
          box.innerHTML = '<div class="empty-sub">暂无存储库，请先在「存储库」面板添加</div>';
          return;
        }
        libs.forEach((lib) => {
          const label = document.createElement("label");
          label.className = "user-lib-check";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.value = String(lib.id);
          cb.checked = selected.has(lib.id);
          const text = document.createElement("span");
          text.textContent = `${lib.name}（${lib.path || "/"}）${lib.enabled ? "" : " · 已停用"}`;
          label.append(cb, text);
          box.appendChild(label);
        });
      } catch (ex) {
        box.innerHTML = `<div class="empty-sub">${escapeHtml(ex.message || "加载失败")}</div>`;
      }
    }

    $("#user-libs-cancel").addEventListener("click", closeUserLibsModal);
    $("#user-libs-modal").addEventListener("click", (e) => {
      if (e.target === $("#user-libs-modal")) closeUserLibsModal();
    });
    $("#user-libs-save").addEventListener("click", async () => {
      if (!_userLibsTarget) return;
      const targetId = _userLibsTarget.id;
      const ids = [...$$("#user-libs-checks input[type=checkbox]:checked")].map((el) => Number(el.value));
      try {
        await api(`/api/admin/users/${targetId}/libraries`, {
          method: "PUT",
          body: JSON.stringify({ library_ids: ids }),
        });
        showAdminToast("存储库已更新", 1800);
        closeUserLibsModal();
        loadUsers();
        if (targetId === state.user?.id) {
          state.seed = null;
          resetAndLoad(true);
        }
      } catch (ex) {
        showAdminToast(ex.message || "保存失败");
      }
    });

    export async function loadUsers() {
      try {
        const data = await api("/api/admin/users");
        fillUserFilters(data);
        const tbody = $("#users-tbody");
        tbody.innerHTML = "";
        const roleSel = $("#new-user-role");
        if (roleSel) {
          [...roleSel.options].forEach((opt) => {
            if (opt.value === "admin") opt.hidden = !isSysadmin();
          });
          if (!isSysadmin()) roleSel.value = "user";
        }
        if (!data.items.length) {
          tbody.innerHTML = '<tr><td class="table-empty" colspan="6">暂无用户</td></tr>';
          return;
        }
        data.items.forEach((u) => {
          const tr = document.createElement("tr");
          const badgeClass =
            u.role === "sysadmin" ? "badge-admin" : u.role === "admin" ? "badge-admin" : "badge-user";
          const libNames = (u.libraries || []).map((l) => l.name);
          const libText = libNames.length ? libNames.join("、") : "未分配";
          tr.innerHTML = `
            <td>${u.id}</td>
            <td>${escapeHtml(u.username)}</td>
            <td><span class="badge ${badgeClass}">${escapeHtml(roleLabel(u.role))}</span></td>
            <td title="${escapeHtml(libText)}">${escapeHtml(libText)}</td>
            <td><span class="badge ${u.is_active ? "badge-on" : "badge-off"}">${u.is_active ? "启用" : "禁用"}</span></td>
            <td></td>`;
          const td = tr.lastElementChild;
          td.className = "cell-actions";

          if (canAssignLibraries(u)) {
            const libsBtn = document.createElement("button");
            libsBtn.type = "button";
            libsBtn.className = "btn btn-ghost btn-sm";
            libsBtn.textContent = "分配库";
            libsBtn.addEventListener("click", () => openUserLibsModal(u));
            td.appendChild(libsBtn);
          }

          if (canManageUser(u)) {
            const toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = "btn btn-ghost btn-sm";
            toggleBtn.textContent = u.is_active ? "禁用" : "启用";
            toggleBtn.addEventListener("click", async () => {
              try {
                await api(`/api/admin/users/${u.id}/status`, {
                  method: "PUT",
                  body: JSON.stringify({ is_active: !u.is_active }),
                });
                showAdminToast(u.is_active ? "已禁用用户" : "已启用用户", 1800);
                loadUsers();
              } catch (ex) {
                showAdminToast(ex.message);
              }
            });

            const resetBtn = document.createElement("button");
            resetBtn.type = "button";
            resetBtn.className = "btn btn-ghost btn-sm";
            resetBtn.textContent = "重置密码";
            resetBtn.addEventListener("click", async () => {
              const pwd = prompt(`为 ${u.username} 设置新密码（至少 6 位）`);
              if (pwd == null) return;
              if (pwd.trim().length < 6) {
                showAdminToast("密码至少 6 位");
                return;
              }
              try {
                await api(`/api/admin/users/${u.id}/password`, {
                  method: "PUT",
                  body: JSON.stringify({ password: pwd.trim() }),
                });
                showAdminToast("密码已重置", 1800);
              } catch (ex) {
                showAdminToast(ex.message);
              }
            });

            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "btn btn-sm btn-danger-ghost";
            delBtn.textContent = "删除";
            delBtn.addEventListener("click", async () => {
              if (!confirm(`确定删除用户「${u.username}」？此操作不可恢复。`)) return;
              try {
                await api(`/api/admin/users/${u.id}`, { method: "DELETE" });
                showAdminToast("用户已删除", 1800);
                loadUsers();
              } catch (ex) {
                showAdminToast(ex.message);
              }
            });

            td.append(toggleBtn, resetBtn, delBtn);
          } else if (!canAssignLibraries(u) && !td.childNodes.length) {
            td.textContent = u.id === state.user?.id ? "当前账户" : "—";
          }
          tbody.appendChild(tr);
        });
      } catch (ex) {
        showAdminToast(ex.message);
      }
    }

    $("#create-user-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/admin/users", {
          method: "POST",
          body: JSON.stringify({
            username: $("#new-user-name").value.trim(),
            password: $("#new-user-pass").value,
            role: $("#new-user-role").value,
          }),
        });
        $("#new-user-name").value = "";
        $("#new-user-pass").value = "";
        closeCreateModal("#user-create-modal");
        showAdminToast("用户已创建", 1800);
        loadUsers();
      } catch (ex) {
        showAdminToast(ex.message || "创建失败");
      }
    });

    export async function loadLibs() {
      try {
        const data = await api("/api/admin/libraries");
        $("#lib-hint").innerHTML = `<strong>媒体根目录：</strong>${escapeHtml(data.media_root)}<br>${escapeHtml(data.hint || "")}`;

        const discoverList = $("#discover-list");
        discoverList.innerHTML = "";
        if (data.discoverable && data.discoverable.length) {
          data.discoverable.forEach((d) => {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "discover-chip";
            chip.textContent = `快捷：${d.name}`;
            chip.addEventListener("click", () => {
              $("#new-lib-name").value = d.name;
              $("#new-lib-path").value = d.path || "";
              openCreateModal("#lib-create-modal");
            });
            discoverList.appendChild(chip);
          });
        }

        const tbody = $("#libs-tbody");
        tbody.innerHTML = "";
        if (!data.items.length) {
          tbody.innerHTML = '<tr><td class="table-empty" colspan="8">暂无存储库，可手动添加或浏览目录添加</td></tr>';
        }
        data.items.forEach((lib) => {
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td>${escapeHtml(lib.name)}</td>
            <td class="wrap">${escapeHtml(lib.path || "/")}</td>
            <td>${lib.video_count ?? 0}</td>
            <td>${fmtBytes(lib.byte_size)}</td>
            <td>${lib.exists ? "是" : "否"}</td>
            <td>${escapeHtml(scanModeLabel(lib.scan_mode))}</td>
            <td><span class="badge ${lib.enabled ? "badge-on" : "badge-off"}">${lib.enabled ? "启用" : "停用"}</span></td>
            <td></td>`;
          const actions = tr.lastElementChild;
          actions.className = "cell-actions";

          if (isSysadmin() && lib.enabled && lib.exists) {
            const scan = document.createElement("button");
            scan.type = "button";
            scan.className = "btn btn-ghost btn-sm";
            scan.textContent = "扫描转码";
            scan.onclick = () => {
              scanLibrary(lib.id);
              $("#admin-transcode-tab").click();
            };
            actions.appendChild(scan);
          }

          const toggleBtn = document.createElement("button");
          toggleBtn.type = "button";
          toggleBtn.className = "btn btn-ghost btn-sm";
          toggleBtn.textContent = lib.enabled ? "停用" : "启用";
          toggleBtn.addEventListener("click", async () => {
            try {
              await api(`/api/admin/libraries/${lib.id}`, {
                method: "PUT",
                body: JSON.stringify({ enabled: !lib.enabled }),
              });
              showAdminToast(lib.enabled ? "已停用存储库" : "已启用存储库", 1800);
              loadLibs();
              refreshBrowserIfOpen();
            } catch (ex) {
              showAdminToast(ex.message);
            }
          });

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn btn-sm btn-danger-ghost";
          delBtn.textContent = "删除";
          delBtn.addEventListener("click", async () => {
            if (!confirm(`删除存储库「${lib.name}」？\n仅删除配置，不会删除磁盘视频文件。`)) return;
            try {
              await api(`/api/admin/libraries/${lib.id}`, { method: "DELETE" });
              showAdminToast("存储库已删除", 1800);
              loadLibs();
              refreshBrowserIfOpen();
            } catch (ex) {
              showAdminToast(ex.message || "删除失败");
            }
          });

          actions.append(toggleBtn, delBtn);
          tbody.appendChild(tr);
        });
      } catch (ex) {
        showAdminToast(ex.message);
      }
    }

    export function isBrowserModalOpen() {
      return $("#browser-modal").classList.contains("open");
    }

    export function refreshBrowserIfOpen() {
      if (isBrowserModalOpen()) loadBrowser(state.browserPath || "");
    }

    export function openBrowserModal() {
      $("#browser-modal").classList.add("open");
      loadBrowser(state.browserPath || "");
    }

    export function closeBrowserModal() {
      $("#browser-modal").classList.remove("open");
    }

    export async function loadBrowser(path) {
      try {
        const qs = new URLSearchParams();
        if (path) qs.set("path", path);
        const data = await api(`/api/admin/libraries/browse?${qs}`);
        state.browserPath = data.path || "";
        state.browserParent = data.parent || "";
        state.browserRegistered = !!data.registered;

        const label = data.path ? `/${data.path}` : "/";
        $("#browser-path-label").textContent = label;
        $("#browser-up").disabled = !data.path;
        $("#browser-add-current").disabled = !!data.registered;
        $("#browser-add-current").textContent = data.registered
          ? (data.path ? "当前目录已添加" : "根目录已作为默认库")
          : "添加当前目录为库";

        const list = $("#browser-list");
        list.innerHTML = "";
        if (!data.children.length) {
          list.innerHTML = '<div class="browser-empty">此目录下没有子文件夹</div>';
          return;
        }
        data.children.forEach((child) => {
          const row = document.createElement("div");
          row.className = "browser-row";
          const name = document.createElement("div");
          name.className = "name";
          name.textContent = `📁 ${child.name}`;
          name.title = "进入目录";
          name.addEventListener("click", () => loadBrowser(child.path));

          const meta = document.createElement("div");
          meta.className = "meta";
          meta.textContent = child.registered
            ? `已添加 · ${child.library?.name || ""}`
            : `视频约 ${child.direct_video_count || 0} 个${child.has_subdir ? " · 有子目录" : ""}`;

          const addBtn = document.createElement("button");
          addBtn.type = "button";
          addBtn.className = "btn btn-sm " + (child.registered ? "btn-ghost" : "btn-primary");
          addBtn.textContent = child.registered ? "已添加" : "添加";
          addBtn.disabled = !!child.registered;
          addBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            await addLibraryFromPath(child.path, child.name);
          });

          row.append(name, meta, addBtn);
          list.appendChild(row);
        });
      } catch (ex) {
        showAdminToast(ex.message || "浏览目录失败");
      }
    }

    export async function addLibraryFromPath(path, defaultName) {
      const name = prompt("存储库名称", defaultName || path.split("/").pop() || "新媒体库");
      if (name == null) return;
      const trimmed = name.trim();
      if (!trimmed) {
        showAdminToast("名称不能为空");
        return;
      }
      try {
        await api("/api/admin/libraries", {
          method: "POST",
          body: JSON.stringify({ name: trimmed, path: path || "", enabled: true }),
        });
        showAdminToast(`已添加存储库「${trimmed}」`, 2000);
        loadLibs();
        refreshBrowserIfOpen();
      } catch (ex) {
        showAdminToast(ex.message || "添加失败");
      }
    }

    $("#open-browser-btn").addEventListener("click", () => openBrowserModal());
    $("#browser-close").addEventListener("click", () => closeBrowserModal());
    $("#browser-modal").addEventListener("click", (e) => {
      if (e.target === $("#browser-modal")) closeBrowserModal();
    });

    $("#browser-up").addEventListener("click", () => {
      loadBrowser(state.browserParent || "");
    });
    $("#browser-root").addEventListener("click", () => loadBrowser(""));
    $("#browser-add-current").addEventListener("click", () => {
      const path = state.browserPath || "";
      const defaultName = path ? path.split("/").pop() : "默认库";
      addLibraryFromPath(path, defaultName);
    });

    $("#backup-download-btn")?.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/admin/backup", { method: "POST", credentials: "include" });
        if (!res.ok) {
          let detail = res.statusText;
          try { const j = await res.json(); detail = j.detail || detail; } catch (_) {}
          throw new Error(detail);
        }
        const blob = await res.blob();
        const a = document.createElement("a");
        const cd = res.headers.get("Content-Disposition") || "";
        const m = cd.match(/filename="?([^"]+)"?/);
        a.href = URL.createObjectURL(blob);
        a.download = (m && m[1]) || "nasTok-backup.db";
        document.body.appendChild(a);
        a.click();
        a.remove();
        // 同步 revoke 会让 Safari/Firefox 的下载被中断:延后释放
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        showAdminToast("备份已开始下载");
      } catch (ex) {
        showAdminToast(ex.message || "备份失败");
      }
    });
    $("#backup-restore-input")?.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      if (!confirm("恢复备份会替换当前数据库，确定继续？")) return;
      const fd = new FormData();
      fd.append("file", file);
      try {
        const res = await fetch("/api/admin/restore", { method: "POST", credentials: "include", body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || res.statusText);
        showAdminToast("恢复成功，请重新登录");
        setTimeout(() => location.reload(), 800);
      } catch (ex) {
        showAdminToast(ex.message || "恢复失败");
      }
    });
    $("#backup-reset-btn")?.addEventListener("click", async () => {
      if (!confirm("恢复默认设置将清空全部用户、存储库、标记、分享与喜欢（媒体文件保留），确定继续？")) return;
      // 第二重确认:输入指定文字,防手滑
      const word = prompt("请输入「重置」二字确认操作：");
      if ((word || "").trim() !== "重置") return;
      try {
        const data = await api("/api/admin/reset", {
          method: "POST",
          body: JSON.stringify({ confirm: "RESET" }),
        });
        const tip = data && typeof data === "object" && data.safety ? `（重置前快照 ${data.safety}）` : "";
        showAdminToast(`已恢复默认设置${tip}，请用 admin / admin123 重新登录`);
        setTimeout(() => location.reload(), 2600);
      } catch (ex) {
        showAdminToast(ex.message || "重置失败");
      }
    });
    $("#lib-sync-btn").addEventListener("click", async () => {
      const btn = $("#lib-sync-btn");
      btn.disabled = true;
      btn.textContent = "同步中…";
      try {
        const data = await api("/api/admin/libraries/sync", { method: "POST" });
        if (data.added && data.added.length) {
          const names = data.added.slice(0, 3).join("、");
          const more = data.added.length > 3 ? ` 等 ${data.added.length} 个` : "";
          showAdminToast(`已同步：${names}${more}`, 2800);
        } else {
          showAdminToast("没有新的一级子目录需要同步", 2200);
        }
        loadLibs();
        refreshBrowserIfOpen();
      } catch (ex) {
        showAdminToast(ex.message || "同步失败");
      } finally {
        btn.disabled = false;
        btn.textContent = "同步一级子目录";
      }
    });

    $("#create-lib-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/admin/libraries", {
          method: "POST",
          body: JSON.stringify({
            name: $("#new-lib-name").value.trim(),
            path: $("#new-lib-path").value.trim(),
            enabled: true,
          }),
        });
        $("#new-lib-name").value = "";
        $("#new-lib-path").value = "";
        closeCreateModal("#lib-create-modal");
        showAdminToast("存储库已添加", 1800);
        loadLibs();
        refreshBrowserIfOpen();
      } catch (ex) {
        showAdminToast(ex.message || "添加失败");
      }
    });

    let _sharesReqSeq = 0;
    export async function loadShares() {
      const seq = ++_sharesReqSeq;
      try {
        const qs = new URLSearchParams({
          page: String(state.sharesPage || 1),
          limit: "30",
        });
        const data = await api(`/api/admin/shares?${qs}`);
        if (seq !== _sharesReqSeq) return; // 已有更新的分页请求，丢弃旧响应
        state.sharesTotal = data.total || 0;
        const pages = Math.max(1, Math.ceil((data.total || 0) / (data.limit || 30)));
        $("#shares-page-info").textContent = `${data.page || 1} / ${pages}`;
        $("#shares-prev").disabled = (data.page || 1) <= 1;
        $("#shares-next").disabled = (data.page || 1) >= pages;

        const tbody = $("#shares-tbody");
        tbody.innerHTML = "";
        if (!data.items || !data.items.length) {
          tbody.innerHTML = '<tr><td class="table-empty" colspan="6">暂无分享</td></tr>';
          return;
        }
        data.items.forEach((s) => {
          // expires_at 为 UTC naive（后端 _share_expired 按 UTC 判定），解析须补 Z，
          // 否则非 UTC 时区下会提前显示「已过期」
          const expired = !!(s.expires_at && Date.parse(`${String(s.expires_at).replace(" ", "T")}Z`) < Date.now());
          const capped = s.max_views != null && (s.view_count ?? 0) >= s.max_views;
          let status = "有效";
          let badge = "badge-on";
          if (!s.is_active) { status = "已停用"; badge = "badge-off"; }
          else if (expired) { status = "已过期"; badge = "badge-off"; }
          else if (capped) { status = "已达上限"; badge = "badge-off"; }
          // 12 列合并为 6 列:媒体(标题+路径)/创建(人+时间)/访问(次数+访客+最近)/限制(有效期·密码·上限)
          const limits = [
            s.expires_at ? `至 ${fmtUtc(s.expires_at)}` : "永久",
            s.has_password ? "有密码" : "",
            s.max_views != null ? `限 ${s.max_views} 次` : "",
          ].filter(Boolean).join(" · ");
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td class="cell-stack"><b title="${escapeHtml(s.title || "")}">${escapeHtml(s.title || "")}</b><small title="${escapeHtml(s.path || "")}">${escapeHtml(s.path || "")}</small></td>
            <td class="cell-stack"><span>${escapeHtml(s.created_by_name || "")}</span><small>${escapeHtml(fmtUtc(s.created_at))}</small></td>
            <td class="cell-stack"><span>打开 ${s.view_count ?? 0} · 访客 ${s.unique_view_count ?? 0}</span><small>${escapeHtml(s.last_viewed_at ? `最近 ${fmtUtc(s.last_viewed_at)}` : "尚未访问")}</small></td>
            <td>${escapeHtml(limits)}</td>
            <td><span class="badge ${badge}">${status}</span></td>
            <td class="cell-actions"></td>`;
          const actions = tr.lastElementChild;

          const copyBtn = document.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "btn btn-ghost btn-sm";
          copyBtn.textContent = "复制";
          copyBtn.addEventListener("click", async () => {
            const url = `${location.origin}${s.url}`;
            const ok = await copyText(url);
            showAdminToast(ok ? "已复制分享链接" : url, 2200);
          });

          const detailBtn = document.createElement("button");
          detailBtn.type = "button";
          detailBtn.className = "btn btn-ghost btn-sm";
          detailBtn.textContent = "明细";
          detailBtn.addEventListener("click", () => openShareDetail(s.id, s.title));

          const toggleBtn = document.createElement("button");
          toggleBtn.type = "button";
          toggleBtn.className = "btn btn-ghost btn-sm";
          toggleBtn.textContent = s.is_active ? "停用" : "启用";
          toggleBtn.addEventListener("click", async () => {
            try {
              const nextActive = !s.is_active;
              await api(`/api/admin/shares/${s.id}`, {
                method: "PUT",
                body: JSON.stringify({ is_active: nextActive }),
              });
              showAdminToast(nextActive ? "已启用分享" : "已停用分享", 1800);
              syncFeedShareState(s.path, nextActive);
              loadShares();
            } catch (ex) {
              showAdminToast(ex.message || "操作失败");
            }
          });

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn btn-sm btn-danger-ghost";
          delBtn.textContent = "删除";
          delBtn.addEventListener("click", async () => {
            if (!confirm(`删除分享「${s.title}」？\n公开链接将立即失效。`)) return;
            try {
              await api(`/api/admin/shares/${s.id}`, { method: "DELETE" });
              showAdminToast("分享已删除", 1800);
              syncFeedShareState(s.path, false);
              $("#share-detail-card").classList.add("hidden");
              loadShares();
            } catch (ex) {
              showAdminToast(ex.message || "删除失败");
            }
          });

          actions.append(copyBtn, detailBtn, toggleBtn, delBtn);
          tbody.appendChild(tr);
        });
      } catch (ex) {
        if (seq !== _sharesReqSeq) return; // 旧请求失败晚归，不再打扰新结果
        showAdminToast(ex.message || "加载分享失败");
      }
    }

    export async function openShareDetail(id, title) {
      try {
        const data = await api(`/api/admin/shares/${id}`);
        $("#share-detail-card").classList.remove("hidden");
        $("#share-detail-title").textContent = `访问明细 · ${title || ("#" + id)}`;
        const tbody = $("#share-detail-tbody");
        tbody.innerHTML = "";
        if (!data.recent_views || !data.recent_views.length) {
          tbody.innerHTML = '<tr><td class="table-empty" colspan="3">暂无访问记录</td></tr>';
          return;
        }
        data.recent_views.forEach((v) => {
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td>${escapeHtml(v.viewed_at ? fmtUtc(v.viewed_at) : "")}</td>
            <td>${escapeHtml((v.ip_hash || "").slice(0, 10))}</td>
            <td class="wrap">${escapeHtml(v.user_agent || "")}</td>`;
          tbody.appendChild(tr);
        });
      } catch (ex) {
        showAdminToast(ex.message || "加载明细失败");
      }
    }

    $("#shares-refresh").addEventListener("click", () => loadShares());
    $("#shares-prev").addEventListener("click", () => {
      if (state.sharesPage > 1) {
        state.sharesPage -= 1;
        loadShares();
      }
    });
    $("#shares-next").addEventListener("click", () => {
      const pages = Math.max(1, Math.ceil((state.sharesTotal || 0) / 30));
      if (state.sharesPage < pages) {
        state.sharesPage += 1;
        loadShares();
      }
    });
    $("#share-detail-close").addEventListener("click", () => {
      $("#share-detail-card").classList.add("hidden");
    });


    /* ---------- 后台标记管理 ---------- */

    let _tagsReqSeq = 0;
    export async function loadAdminTags() {
      if (!$("#panel-tags") || !$("#panel-tags").classList.contains("active")) return;
      const seq = ++_tagsReqSeq;
      try {
        const uf = $("#tags-user-filter");
        const userId = uf ? uf.value : "";
        const params = new URLSearchParams({ page: String(state.tagsAdminPage || 1), limit: "50" });
        if (userId) params.set("user_id", userId);
        const data = await api(`/api/admin/tags?${params}`);
        if (seq !== _tagsReqSeq) return; // 已有更新的分页请求，丢弃旧响应
        state.tagsAdminTotal = data.total;
        const tbody = $("#tags-tbody");
        tbody.innerHTML = "";
        data.items.forEach((t) => {
          const tr = document.createElement("tr");
          tr.innerHTML = `<td>${escapeHtml(t.username)}</td><td>${escapeHtml(t.name)}</td><td>${escapeHtml(fmtUtc(t.created_at))}</td><td>${escapeHtml(fmtUtc(t.updated_at))}</td><td></td>`;
          const td = tr.querySelector("td:last-child");
          td.className = "cell-actions";
          const renameBtn = document.createElement("button");
          renameBtn.type = "button";
          renameBtn.className = "btn btn-ghost btn-sm";
          renameBtn.textContent = "重命名";
          renameBtn.addEventListener("click", () => {
            const newName = prompt("重命名标记", t.name);
            if (!newName || !newName.trim() || newName.trim() === t.name) return;
            api(`/api/admin/users/${t.user_id}/tags/${t.id}`, {
              method: "PUT",
              body: JSON.stringify({ name: newName.trim() }),
            }).then(() => loadAdminTags()).catch((ex) => showAdminToast(ex.message || "失败", 2000));
          });
          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn btn-ghost btn-sm btn-danger-ghost";
          delBtn.textContent = "删除";
          delBtn.addEventListener("click", () => {
            if (!confirm(`确定删除用户 ${t.username} 的标记「${t.name}」？`)) return;
            api(`/api/admin/users/${t.user_id}/tags/${t.id}`, { method: "DELETE" })
              .then(() => loadAdminTags()).catch((ex) => showAdminToast(ex.message || "失败", 2000));
          });
          td.append(renameBtn, delBtn);
          tbody.appendChild(tr);
        });
        if (!data.items.length) {
          tbody.innerHTML = '<tr><td class="table-empty" colspan="5">暂无标记</td></tr>';
        }
        const pages = Math.max(1, Math.ceil(data.total / 50));
        state.tagsAdminPage = data.page;
        $("#tags-page-info").textContent = `${data.page} / ${pages}`;
        $("#tags-prev").disabled = data.page <= 1;
        $("#tags-next").disabled = data.page >= pages;
      } catch (ex) {
        if (seq !== _tagsReqSeq) return; // 旧请求失败晚归，不再打扰新结果
        showAdminToast(ex.message || "加载失败", 2200);
      }
    }

    $("#tags-user-filter").addEventListener("change", () => { state.tagsAdminPage = 1; loadAdminTags(); });
    $("#tags-refresh").addEventListener("click", () => { state.tagsAdminPage = 1; loadAdminTags(); });
    $("#tags-prev").addEventListener("click", () => {
      if ((state.tagsAdminPage || 1) > 1) { state.tagsAdminPage = (state.tagsAdminPage || 1) - 1; loadAdminTags(); }
    });
    $("#tags-next").addEventListener("click", () => {
      const pages = Math.max(1, Math.ceil((state.tagsAdminTotal || 0) / 50));
      if ((state.tagsAdminPage || 1) < pages) { state.tagsAdminPage = (state.tagsAdminPage || 1) + 1; loadAdminTags(); }
    });
