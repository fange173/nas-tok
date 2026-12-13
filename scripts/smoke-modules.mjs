/**
 * smoke-modules.mjs — 无浏览器环境下 import 全部前端模块。
 * 能抓住:语法错误、import 未解析、TDZ/eval 顺序崩溃(模块顶层副作用真实执行)。
 * 用法:node scripts/smoke-modules.mjs
 */
const noop = () => {};

function fakeEl() {
  return {
    canPlayType: type => type.includes("avc1") ? "probably" : "",
    addEventListener: noop,
    removeEventListener: noop,
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    style: {},
    dataset: {},
    value: "",
    checked: false,
    textContent: "",
    innerHTML: "",
    insertAdjacentHTML: noop,
    disabled: false,
    title: "",
    append: noop,
    appendChild: noop,
    insertBefore: noop,
    remove: noop,
    setAttribute: noop,
    getAttribute: () => null,
    removeAttribute: noop,
    click: noop,
    closest: () => null,
    querySelector: () => fakeEl(),
    querySelectorAll: () => [],
    scrollIntoView: noop,
    setPointerCapture: noop,
    releasePointerCapture: noop,
    focus: noop,
    play: () => Promise.resolve(),
    pause: noop,
    load: noop,
  };
}

const store = new Map([["nastok_muted", "false"]]);
globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.addEventListener = noop;
globalThis.removeEventListener = noop;
globalThis.dispatchEvent = () => true;
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.location = { pathname: "/", href: "http://x/", origin: "http://x" };
// node >= 21 自带只读 navigator,无需注入;代码内对 navigator.* 均有判空
globalThis.matchMedia = () => ({ matches: false, media: "", addEventListener: noop });
const progress = Object.assign(new EventTarget(), fakeEl(), {
  addEventListener: EventTarget.prototype.addEventListener,
  getBoundingClientRect: () => ({ left:0, width:320 }),
  setAttribute(name, value) { this[name] = value; },
});
globalThis.document = {
  querySelector: selector => selector === "#global-progress" ? progress : fakeEl(),
  querySelectorAll: () => [],
  getElementById: () => fakeEl(),
  createElement: () => fakeEl(),
  addEventListener: noop,
  dispatchEvent: () => true,
  removeEventListener: noop,
  body: fakeEl(),
  fullscreenElement: null,
  execCommand: () => false,
};
globalThis.fetch = () => Promise.reject(new TypeError("smoke: no network"));
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = noop;
globalThis.HTMLMediaElement = { NETWORK_NO_SOURCE: 3 };

const base = "../app/static/js/";
const main = await import(base + "main.js");
const { state } = await import(base + "state.js");

if (!state || !Array.isArray(state.videos)) throw new Error("state 未正确导出");
if (typeof main.bootstrap !== "function") throw new Error("bootstrap 未导出");

const feed = await import(base + "feed.js");
const player = await import(base + "player.js");
for (const [m, fns] of [
  [feed, ["enterFeed", "resetAndLoad", "playCurrent", "nextVideo", "streamUrl", "showFeedToast"]],
  [player, ["revealChrome", "bumpChrome", "setAlbumIndex", "updateDockForKind"]],
]) {
  for (const fn of fns) {
    if (typeof m[fn] !== "function") throw new Error(`缺少导出: ${fn}`);
  }
}

// 已淘汰的转换文件需要重新排队，但权限失败或重复 404 不应触发无限转码。
const { convertedUrl, invalidateMissingConversion, decidePlan } = await import(base + "playback.js");
const row = { path: "sample/media.avi", mtime: 99, _plan: "transcode", _ready: true };
const url = convertedUrl(row, row._plan);
if (invalidateMissingConversion(row, url, 403) || invalidateMissingConversion(row, "/original", 404) ||
    !invalidateMissingConversion(row, url, 404) || row._ready) throw new Error("转换缓存失效判断不正确");
row._ready = true;
if (invalidateMissingConversion(row, url, 404)) throw new Error("同一播放失败反复尝试重建");

// 媒体库按网格路径交接，不从第一页查找，也不漏掉50/8分页交界处的条目。
const assert = (await import("node:assert/strict")).default;
const prepared = { ffmpeg: true, probe: { video: { codec: "h264" } }, transcode: { status: "done" } };
assert.equal(decidePlan("sample.mp4", prepared), "direct");
assert.equal(decidePlan("sample.mkv", prepared), "transcode");
prepared.remux = { status: "done" };
assert.equal(decidePlan("sample.mkv", prepared), "remux");
assert.equal(state.muted, true);
assert.equal(state.immersiveMobile, false);
assert.equal(state.resumePlayback, false);
const rows = Array.from({ length: 220 }, (_, n) => ({ path: "qa/" + (n + 1) + ".png", kind: "image" }));
const select = (count, index) => feed.openLibrarySelection({
  rows: rows.slice(0, count), path: rows[index].path, consumed: count, total: rows.length, query: "qa", mode: "images",
});
assert.equal(select(200, 178), true);
assert.equal(state.videos[state.index].path, rows[178].path);
assert.equal(select(50, 178), false);
assert.equal(state.index, 178);
assert.equal(select(50, 42), true);
let requests = 0;
const json = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
globalThis.fetch = async input => {
  const url = new URL(input, "http://fixture.test");
  assert.equal(url.pathname, "/api/videos/list");
  assert.equal(url.searchParams.get("page"), "7");
  assert.equal(url.searchParams.get("limit"), "8");
  requests++;
  return json({ items: rows.slice(48, 56), page: 7, limit: 8, total: 220 });
};
await feed.loadVideos(false, false, true);
assert.equal(requests, 1);
assert.deepEqual(state.videos.map(r => r.path), rows.slice(0, 56).map(r => r.path));
assert.equal(state.index, 42);

// 加载末尾时切换列表，迟到的下一页不能让新列表跳过一项。
const feedPage = fakeEl();
feedPage.classList.contains = name => name === "active";
const query = document.querySelector;
document.querySelector = selector => selector === "#page-feed" ? feedPage : query(selector);
state.index = state.videos.length - 1;
let resolvePage;
globalThis.fetch = () => new Promise(resolve => { resolvePage = resolve; });
const advancing = feed.nextVideo();
select(50, 12);
resolvePage(json({ items: rows.slice(56, 64), page: 8, total: 220 }));
await advancing;
assert.equal(state.index, 12);

Object.assign(state, { dragging:true, _pointerId:4, _dragCommitted:true, dragY:-300, _swipeLock:false });
feed.endPointerDrag({ type:"pointercancel", pointerId:4 });
assert.equal(state.index, 12);
assert.equal(state.dragging, false);
// 列表更新可能让一整页与上一页重叠，下一页仍有新媒体。
state.index = 49;
const pages = [];
globalThis.fetch = async input => {
  const page = Number(new URL(input, "http://fixture.test").searchParams.get("page"));
  pages.push(page);
  return json({ items: page === 7 ? rows.slice(42, 50) : rows.slice(50, 58), page, limit: 8, total: 220 });
};
await feed.nextVideo();
assert.deepEqual(pages, [7, 8]);
assert.equal(state.index, 50);
assert.equal(state.videos[50].path, rows[50].path);
document.querySelector = query;

// 删除中间项继续原下一条，末尾回退，删空后清除当前项。
Object.assign(state, { videos: rows.slice(0, 4), index: 1, total: 4, hasMore: false });
feed.removeSlideAt(1);
assert.equal(state.videos[state.index].path, rows[2].path);
state.index = 2;
feed.removeSlideAt(2);
assert.equal(state.videos[state.index].path, rows[2].path);
feed.removeSlideAt(1);
feed.removeSlideAt(0);
assert.equal(state.videos.length, 0);
assert.equal(state.currentVideo, null);
Object.assign(state, { videos: rows.slice(0, 24), index: 5, total: 220, hasMore: true, sort: "random" });
feed.removeSlideAt(5);
assert.equal(state.videos[state.index].path, rows[6].path);
assert.equal(state.page, 1);
state.sort = "newest";

// 在请求返回前换列表，旧的索引不可指向另一个条目或另一个账号。
const origin = { path: "qa/a.png", favorited: true };
const other = { path: "qa/b.png", favorited: true };
let finish;
globalThis.fetch = () => new Promise(resolve => { finish = () => resolve(json({ ok: true })); });
state.tab = "fav"; state.user = { id: 1 }; state.videos = [origin]; state.index = 0;
const inflight = feed.toggleFavorite(origin, null);
state.videos = [other];
finish();
await inflight;
assert.deepEqual(state.videos, [other]);
assert.equal(other.favorited, true);
state.videos = [origin];
const another = feed.toggleFavorite(origin, null);
state.user = { id: 2 };
state.videos = [{ ...origin }];
finish();
await another;
assert.equal(state.videos[0].favorited, true);

// 首屏503可原地重试，忽略返回值的事件处理器不会产生未处理的拒绝。
const emptyActions = fakeEl();
let retry;
emptyActions.replaceChildren = button => { retry = button; };
document.querySelector = selector => selector === "#feed-empty-actions" ? emptyActions : query(selector);
const warn = console.error;
const errors = [];
console.error = err => errors.push(err);
try {
  globalThis.fetch = async () => new Response("busy", { status:503 });
  feed.resetAndLoad();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors[0]?.status, 503);
  assert.equal(retry.textContent, "重新加载");
  assert.equal(state.total, 0);
  assert.equal(state.hasMore, false);
  await feed.nextVideo();
  assert.equal(errors.length, 1);
  await assert.rejects(feed.resetAndLoad(), { status:503 });
  globalThis.fetch = async () => json({ items:rows.slice(0,8), page:1, total:220 });
  await retry.onclick();
  assert.equal(state.videos[0].path, rows[0].path);
  assert.equal(state.loading, false);
} finally {
  console.error = warn;
  document.querySelector = query;
}

// 重复点媒体库标签不应把正在输入的检索词替换成上一次播放的检索词。
const search = await import(base + "search.js");
const input = fakeEl(), grid = fakeEl();
grid.replaceChildren = noop;
const events = new EventTarget();
const { addEventListener, dispatchEvent } = document;
document.addEventListener = (...args) => events.addEventListener(...args);
document.dispatchEvent = event => events.dispatchEvent(event);
document.querySelector = selector => selector === "#search-input" ? input : selector === "#search-grid" ? grid : query(selector);
globalThis.fetch = async () => json({ items:[], page:1, total:0 });
search.bindSearchPage();
search.openSearch();
await new Promise(resolve => setImmediate(resolve));
input.value = "落日";
search.openSearch();
assert.equal(input.value, "落日");
Object.assign(document, { addEventListener, dispatchEvent });
document.querySelector = query;

// 第二根手指和右键都不应抢走进度条，读屏值随有效拖动更新。
const video = { duration:20, currentTime:0 };
document.querySelector = selector => selector.startsWith("#feed-track .video-slide") ? { querySelector: () => video } : query(selector);
state.videos = [{ kind:"video" }];
state.index = 0;
const sendPointer = (type, pointerId, clientX, button=0) => progress.dispatchEvent(Object.assign(
  new Event(type), { pointerId, clientX, button, isPrimary:pointerId===1 }));
sendPointer("pointerdown", 1, 80);
sendPointer("pointerdown", 2, 250);
sendPointer("pointerup", 2, 250);
assert.equal(state.scrubbing, true);
assert.equal(video.currentTime, 5);
sendPointer("pointermove", 1, 160);
sendPointer("lostpointercapture", 1, 160);
sendPointer("pointerdown", 1, 250, 2);
assert.equal(state.scrubbing, false);
assert.equal(video.currentTime, 10);
assert.equal(progress["aria-valuenow"], "50");
document.querySelector = query;

// 关闭时不使用缓存位置，也不覆盖原有记录。
const prompt = fakeEl();
const clip = Object.assign(new EventTarget(), { duration:90, currentTime:12, readyState:1, dataset:{ path:"clip.mp4" } });
document.querySelector = selector => selector === "#resume-prompt" ? prompt :
  selector.startsWith("#feed-track .video-slide") ? { querySelector: () => clip } : query(selector);
const path = clip.dataset.path;
state.resumePlayback = true;
player.saveWatchPos(path, 23, 90);
state.resumePlayback = false;
player.saveWatchPos(path, 12, 90);
player.bindGlobalProgress(clip);
assert.equal(clip.currentTime, 0);
assert.equal(player.readWatchPos()[path].t, 23);
player.bindGlobalProgress(null);

// 自动续播，同一视频重新绑定不跳回旧位置，点击从头播放清除旧进度。
state.resumePlayback = true;
player.bindGlobalProgress(clip);
assert.equal(clip.currentTime, 23);
assert.equal(prompt.hidden, false);
assert.match(prompt.textContent, /0:23.*从头播放/);
clip.currentTime = 25;
player.bindGlobalProgress(clip);
assert.equal(clip.currentTime, 25);
prompt.onclick({ stopPropagation:noop });
assert.equal(clip.currentTime, 0);
assert.equal(player.readWatchPos()[path], undefined);
assert.equal(prompt.hidden, true);
player.bindGlobalProgress(null);

for (const t of [2.9, 85.1]) {
  player.saveWatchPos(path, 23, 90);
  player.saveWatchPos(path, t, 90);
  assert.equal(player.readWatchPos()[path], undefined);
}

// 切走后到达的元数据不能触发旧视频续播。
player.saveWatchPos(path, 3, 90);
clip.readyState = 0;
player.bindGlobalProgress(clip);
player.bindGlobalProgress(null);
clip.dispatchEvent(new Event("loadedmetadata"));
assert.equal(clip.currentTime, 0);
let expirePrompt;
const originalTimeout = globalThis.setTimeout;
try {
  globalThis.setTimeout = (fn, ms) => { assert.equal(ms, 4000); expirePrompt = fn; };
  player.bindGlobalProgress(clip);
  clip.dispatchEvent(new Event("loadedmetadata"));
} finally {
  globalThis.setTimeout = originalTimeout;
}
assert.equal(clip.currentTime, 3);
assert.equal(prompt.hidden, false);
expirePrompt();
assert.equal(prompt.hidden, true);
assert.equal(clip.currentTime, 3);
player.bindGlobalProgress(null);
assert.equal(prompt.hidden, true);
assert.equal(prompt.onclick, null);
document.querySelector = query;

// 顶层副作用(事件绑定/bootstrap())已在 import 时执行过;至此无异常即通过
console.log("SMOKE OK: 全部模块链接成功,顶层副作用无崩溃,关键导出齐全");
