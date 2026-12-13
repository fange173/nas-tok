/* 后台转码：仅首次加载及保存后回填表单，轮询不覆盖正在编辑的规则。 */
import { $, $$, api, escapeHtml, fmtBytes } from './util.js';

const labels = { running: "处理中", queued: "待处理", error: "失败", done: "已完成", cancelled: "已取消" };
let page = 1, timer, seq = 0, latest, toast, shortcut, dirty = false;

export function scanLibrary(id) {
  shortcut = id;
}

function addWindow(w = { weekdays: [0,1,2,3,4,5,6], start: "01:00", end: "06:00" }) {
  const el = document.createElement("div");
  el.innerHTML = `<div class="tc-week">${[..."一二三四五六日"].map((d, i) =>
    `<label><input type="checkbox" value="${i}" aria-label="星期${d}" ${w.weekdays.includes(i) ? "checked" : ""}>${d}</label>`).join("")}</div>
    <div class="tc-times"><label>开始<input type="time" required value="${w.start}"></label>
    <label>结束<input type="time" required value="${w.end}"></label>
    <button type="button" class="btn btn-danger-ghost btn-sm">移除</button></div>`;
  el.querySelector("button").onclick = () => { el.remove(); dirty = true; };
  $("#tc-windows").appendChild(el);
}

function populate(d) {
  const c = d.settings;
  $("#tc-demand").checked = c.on_demand;
  $("#tc-enabled").checked = c.enabled;
  $("#tc-auto").value = c.automatic ? "auto" : "manual";
  $("#tc-new").checked = c.only_new;
  const showNew = () => $(".tc-new").classList.toggle("hidden", $("#tc-auto").value !== "auto");
  $("#tc-auto").onchange = showNew;
  showNew();
  $("#tc-profile").value = c.profile;
  $("#tc-limit").value = c.limit_gb;
  $("#tc-reserve").value = c.reserve_gb;
  $("#tc-zone").textContent = "服务器时区 " + d.timezone;
  $("#tc-libraries").innerHTML = d.libraries.map(lib =>
    `<label><input type="checkbox" value="${lib.id}" ${c.libraries.includes(lib.id) ? "checked" : ""}>${escapeHtml(lib.name)}</label>`).join("") || "暂无可用存储库";
  for (const id of c.libraries.filter(id => !d.libraries.some(lib => lib.id === id))) {
    const label = document.createElement("label");
    label.innerHTML = `<input type="checkbox" value="${id}" checked>已停用或无权限的库 #${id}`;
    $("#tc-libraries").appendChild(label);
  }
  $("#tc-windows").replaceChildren();
  c.windows.forEach(addWindow);
  dirty = false;
}

function settings() {
  const windows = $$("#tc-windows > div").map(el => {
    const weekdays = [...el.querySelectorAll("input:checked")].map(n => Number(n.value));
    const [start, end] = [...el.querySelectorAll("input[type=time]")].map(n => n.value);
    if (!weekdays.length || start === end) throw new Error("每个时段需选择星期，且起止时间不能相同");
    return { weekdays, start, end };
  });
  return {
    enabled: $("#tc-enabled").checked, on_demand: $("#tc-demand").checked,
    automatic: $("#tc-auto").value === "auto", only_new: $("#tc-new").checked,
    profile: $("#tc-profile").value, limit_gb: Number($("#tc-limit").value),
    reserve_gb: Number($("#tc-reserve").value), windows,
    libraries: $$("#tc-libraries input:checked").map(n => Number(n.value)),
  };
}

function summary(s) {
  return `共${s.total || 0}个 · 直放 ${s.direct || 0} · 转封装 ${s.remux || 0} · 完整转码 ${s.transcode || 0} · 已缓存 ${s.cached || 0} · 未变化 ${s.unchanged || 0} · 暂跳过 ${s.unstable || 0} · 探测失败 ${s.error || 0}${s.deferred ? " · 留待下次 " + s.deferred : ""} · 预估新增 ${fmtBytes(s.estimate)}`;
}

function render(d) {
  const c = d.settings;
  const busy = d.requested || d.scanning;
  const info = !d.available ? "未检测到 FFmpeg 和 ffprobe" : d.hardware ? "VAAPI 硬件加速可用" : "CPU 软件编码";
  $("#tc-info").textContent = [info, c.on_demand ? "播放时按需转换" : "点播仅用原片和已有缓存", d.message].filter(Boolean).join(" · ");
  $("#tc-status").textContent = d.scanning ? `扫描中 ${d.scanning.scanned || 0} / ${d.scanning.total || 0}` :
    d.requested ? "等待扫描" : !c.enabled ? "后台预转码已关闭" : d.paused ? "已暂停" :
    d.counts.running ? "正在处理" : d.counts.queued ? "等待执行" : "暂无待处理任务";
  $("#tc-schedule").textContent = c.enabled
    ? (d.inside ? "当前时段结束于 " : "下个时段开始于 ") + d.next_window
    : "可先扫描查看结果，开启后台预转码后再执行。";
  $("#tc-usage").textContent = `${fmtBytes(d.cache.bytes)} / ${c.limit_gb} GB`;
  $("#tc-bar").value = Math.min(100, d.cache.bytes / (c.limit_gb * 1024 ** 3) * 100);
  $("#tc-free").textContent = `${d.cache.count}个副本 · 磁盘剩余 ${fmtBytes(d.cache.free)}`;
  $("#tc-scan").disabled = !!busy || !d.available;
  $("#tc-pause").textContent = d.paused ? "继续" : "暂停";
  $("#tc-pause").disabled = !c.enabled || !!busy;
  $("#tc-cancel").disabled = !busy && !d.counts.queued && !d.counts.running;
  $("#tc-retry").disabled = !d.counts.error;
  $("#tc-preview").classList.toggle("hidden", !d.preview);
  if (d.preview) {
    const s = d.preview.stats;
    $("#tc-result").textContent = d.preview.scope + " · " + summary(s) + (c.enabled ? "" : "。开启后台预转码并保存后可执行。");
    $("#tc-queue").disabled = $("#tc-now").disabled = !c.enabled || !(s.remux || s.transcode);
  }
  $("#tc-summary").textContent = d.last_scan ? "上次自动检查 " + new Date(d.last_scan * 1000).toLocaleString() + " · " + summary(d.summary) : "";
  const filter = $("#tc-filter");
  const chosen = filter.value;
  filter.innerHTML = '<option value="">全部任务</option>' + Object.entries(labels).map(([k, v]) =>
    `<option value="${k}">${v} (${d.counts[k]})</option>`).join("");
  filter.value = chosen;
  const rows = $("#tc-rows");
  rows.replaceChildren();
  for (const t of d.tasks) {
    const tr = document.createElement("tr");
    const detail = t.state === "running" ? `${t.encoder || "准备中"} · ${Math.round((t.progress || 0) * 100)}%`
      : t.error || t.encoder || (t.immediate ? "立即执行" : "按计划");
    tr.innerHTML = `<td class="wrap">${escapeHtml(t.path)}</td><td>${t.mode === "remux" ? "转封装" : "转码"}</td>
      <td>${labels[t.state]}</td><td class="wrap">${escapeHtml(detail)}</td><td></td>`;
    if (["error", "running", "queued"].includes(t.state)) {
      const btn = document.createElement("button");
      btn.className = "btn btn-ghost btn-sm";
      btn.textContent = t.state === "error" ? "重试" : "取消";
      btn.onclick = () => control(t.state === "error" ? "retry" : "cancel", { path: t.path });
      tr.lastElementChild.appendChild(btn);
    }
    rows.appendChild(tr);
  }
  if (!d.tasks.length) rows.innerHTML = '<tr><td colspan="5" class="table-empty">暂无任务</td></tr>';
  const pages = Math.max(1, Math.ceil(d.total / 30));
  $("#tc-page").textContent = `${page} / ${pages}`;
  $("#tc-prev").disabled = page <= 1;
  $("#tc-next").disabled = page >= pages;
}

async function refresh(fill = false) {
  const current = ++seq;
  clearTimeout(timer);
  try {
    const d = await api(`/api/admin/transcode?page=${page}&state=${$("#tc-filter").value}`);
    if (current !== seq) return;
    latest = d;
    if (fill) populate(d);
    render(d);
    timer = setTimeout(() => {
      if ($("#page-admin").classList.contains("active") && $("#panel-transcode").classList.contains("active")) refresh();
    }, d.scanning || d.requested || d.counts.running ? 2000 : 10000);
  } catch (e) { $("#tc-info").textContent = e.message; }
}

async function control(action, extra = {}) {
  if (dirty && ["scan", "now", "schedule"].includes(action)) return toast("请先保存设置");
  try {
    await api("/api/admin/transcode/control", { method: "POST", body: JSON.stringify({ action, ...extra }) });
    await refresh();
  } catch (e) { toast(e.message); }
}

async function clean(kind) {
  const post = revision => api("/api/admin/transcode/cache", { method: "POST", body: JSON.stringify({ kind, revision }) });
  try {
    const preview = await post();
    if (!preview.count) return toast("没有可清理的转换缓存");
    if (!confirm(`确认清理${preview.count}个${kind === "all" ? "" : "失效"}播放副本（${fmtBytes(preview.bytes)}）？原片不受影响，后续播放可能需要重新转换。`)) return;
    const result = await post(preview.revision);
    toast(`已清理${result.removed}个副本，失败${result.failed}个`);
    await refresh();
  } catch (e) { toast(e.message); }
}

export async function loadTranscode(showToast) {
  toast = showToast;
  page = 1;
  latest = null;
  $("#panel-transcode").inert = true;
  const lib = shortcut;
  shortcut = null;
  $("#tc-filter").value = "";
  $("#tc-filter").onchange = () => { page = 1; refresh(); };
  $("#tc-next").onclick = () => { page++; refresh(); };
  $("#tc-prev").onclick = () => { page--; refresh(); };
  $("#tc-settings").oninput = () => { dirty = true; };
  $("#tc-settings").onsubmit = async event => {
    event.preventDefault();
    try {
      const cfg = settings();
      if (cfg.automatic && cfg.enabled && !cfg.only_new && (!latest.settings.enabled || !latest.settings.automatic || latest.settings.only_new)) {
        if (!confirm("计划时段内会自动检查所选库中的存量视频，并为需要转换的视频生成缓存。确认开启？")) return;
      }
      await api("/api/admin/transcode/settings", { method: "PUT", body: JSON.stringify(cfg) });
      toast("转码设置已保存");
      await refresh(true);
    } catch (e) { toast(e.status === 422 ? "请检查时间和容量设置" : e.message); }
  };
  $("#tc-add").onclick = () => {
    if ($("#tc-windows").children.length >= 16) return toast("最多16个时段");
    addWindow(); dirty = true;
  };
  $("#tc-scan").onclick = () => control("scan");
  $("#tc-pause").onclick = () => control(latest.paused ? "resume" : "pause");
  $("#tc-cancel").onclick = () => {
    if (confirm("取消扫描和未完成的后台任务？已生成的缓存会保留，后续自动计划不受影响。")) control("cancel");
  };
  $("#tc-now").onclick = () => control("now", { token: latest.preview.token });
  $("#tc-queue").onclick = () => control("schedule", { token: latest.preview.token });
  $("#tc-retry").onclick = () => control("retry");
  $("#tc-clear").onclick = () => clean("all");
  $("#tc-stale").onclick = () => clean("stale");
  await refresh(true);
  $("#panel-transcode").inert = !latest;
  if (lib && latest) {
    toast("正在扫描指定存储库");
    await control("scan", { libraries: [lib] });
  }
}
