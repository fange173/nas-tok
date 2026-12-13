import assert from "node:assert/strict";
import test from "node:test";

let sequence = 0;
async function fixture(handler) {
  class Element extends EventTarget {
    dataset = {}; style = {}; children = []; textContent = ""; value = ""; src = ""; paused = true; volume = 1;
    constructor() {
      super(); const names = new Set();
      this.classList = {add:n=>names.add(n), remove:n=>names.delete(n), contains:n=>names.has(n),
        toggle:(n,on)=>on ? names.add(n) : names.delete(n)};
    }
    appendChild(el) { this.children.push(el); el.parentElement=this; }
    replaceChildren() { this.children=[]; }
    remove() { this.parentElement.children=this.parentElement.children.filter(el=>el!==this); }
    querySelectorAll(s) { return this.children.filter(el=>el.className?.split(" ").includes(s.slice(1))); }
    querySelector(s) { return this.querySelectorAll(s)[0]; }
    getAttribute(s) { return this[s] || null; }
    removeAttribute(s) { this[s]=""; }
    pause() { this.paused=true; }
    play() { this.paused=false; return Promise.resolve(); }
    load() {}
    select() {}
    focus() {}
  }
  const ids=new Map(), el=id=>{ if (!ids.has(id)) ids.set(id,new Element()); return ids.get(id); };
  el("wrap").appendChild(el("share-album"));
  globalThis.document=Object.assign(new EventTarget(),{getElementById:el,querySelector:s=>el(s.slice(1)),
    querySelectorAll:s=>s===".page"?[el("page-share")]:[],createElement:()=>new Element()});
  globalThis.location={origin:"http://fixture.invalid",href:"http://fixture.invalid/s/example"};
  const requests=[];
  globalThis.fetch=async (url,o)=>{requests.push([url,o.method || "GET"]);return handler(url,o);};
  const {openPublicShare:open}=await import("../app/static/js/public-share.js?case="+(++sequence));
  return {open,el,requests};
}
const reply=(v,status=200)=>Response.json(v,{status});
const body=(token,kind="image")=>({ok:true,token,kind,title:"sample",view_count:1,needs_password:false,
  stream_url:"/api/share/"+token+"/stream"});

test("图片重试只重载媒体流，不重新打开限次链接",async()=>{
  const {open,el,requests}=await fixture(()=>reply(body("photo")));
  await open("photo"); const img=el("share-image"); img.onerror();
  assert.equal(el("share-retry").textContent,"重试图片"); await el("share-retry").onclick();
  const url=new URL(img.src); assert.equal(url.pathname,"/api/share/photo/stream");
  assert.equal(url.searchParams.get("_retry"),"1"); img.onload();
  assert.ok(el("share-loader").classList.contains("hidden")); assert.ok(!el("share-error").classList.contains("show"));
  assert.deepEqual(requests,[["/api/share/photo","GET"]]);
});

test("分享信息暂不可读可以重试；已失效的链接不提供无效操作",async()=>{
  let n=0;
  const {open,el}=await fixture(url=>url.endsWith("/gone")?reply({detail:"已失效"},404):
    ++n===1?reply({detail:"暂不可用"},503):reply(body("page")));
  await open("page"); assert.equal(el("share-retry").textContent,"重试打开分享"); await el("share-retry").onclick();
  assert.equal(n,2); assert.equal(el("share-title").textContent,"sample"); await open("gone");
  assert.ok(el("share-error").classList.contains("show")); assert.ok(el("share-retry").classList.contains("hidden"));
  assert.equal(el("share-image").src,"");
});

test("相册只重试当前失败的图片，不能从末页翻过边界",async()=>{
  const album={...body("album","album"),images:[0,1,2].map(i=>({title:String(i),stream_url:"/api/share/album/stream?i="+i}))};
  const {open,el,requests}=await fixture(()=>reply(album)); await open("album");
  const deck=el("share-album"),first=deck.children[0].children[0],middle=deck.children[1].children[0];
  assert.ok(el("share-prev").disabled); el("share-next").onclick(); assert.equal(deck.dataset.idx,"1");
  assert.ok(deck.children[0].inert); assert.ok(!deck.children[1].inert);
  middle.onerror(); deck.children[1].querySelector(".share-slide-retry").onclick();
  const url=new URL(middle.src); assert.equal(url.searchParams.get("i"),"1");assert.equal(url.searchParams.get("_retry"),"1");
  assert.equal(first.src,album.images[0].stream_url); assert.equal(requests.length,1);
  el("share-next").onclick();assert.ok(el("share-next").disabled);
});

test("解锁防重入，错误留在卡片，成功后清空输入并更新次数",async()=>{
  let respond;const info=body("locked");
  const {open,el,requests}=await fixture((_,o)=>o.method==="POST"?new Promise(r=>{respond=r;}):reply({...info,needs_password:true,view_count:0}));
  await open("locked"); assert.ok(el("share-play-btn").classList.contains("hidden"));
  const input=el("share-password-input");input.value=crypto.randomUUID();
  const attempt=el("share-password-btn").onclick(); await el("share-password-btn").onclick();
  respond(reply({detail:"分享密码错误"},401)); await attempt;
  assert.equal(el("share-password-error").textContent,"分享密码错误");assert.equal(requests.length,2);
  const retry=el("share-password-btn").onclick();respond(reply(info));await retry;
  assert.equal(input.value,"");assert.equal(el("share-sub").textContent,"已打开 1 次");assert.ok(el("share-password-card").classList.contains("hidden"));
  assert.equal(requests.length,3);
});

test("旧分享迟到时不覆盖当前项，取消静音不会自动起播",async()=>{
  let resolve;const {open,el}=await fixture(url=>url.endsWith("/old")?new Promise(r=>{resolve=r;}):reply(body("new","video")));
  const old=open("old");await open("new");resolve(reply(body("old")));await old;
  const v=el("share-video");assert.equal(v.src,"/api/share/new/stream");v.oncanplay();v.pause();
  el("share-mute-btn").onclick();assert.ok(v.paused);assert.ok(!v.muted);
});

test("分享视频断流后保留暂停位置，不重新计次", async () => {
  const {open,el,requests} = await fixture(() => reply(body("resume","video")));
  await open("resume");
  const video = el("share-video");
  video.oncanplay();
  video.currentTime = 30;
  video.ontimeupdate();
  video.pause();
  video.onpause();
  video.onerror();
  el("share-retry").onclick();
  video.currentTime = 0;
  video.duration = 90;
  video.onloadedmetadata();
  video.oncanplay();
  assert.equal(video.currentTime,30);
  assert.ok(video.paused);
  assert.equal(requests.length,1);
});

test("分享等待期内回车不会重复提交，切换链接清除等待", async () => {
  const {open,el,requests}=await fixture((url,opts)=>opts.method==="POST"
    ? Response.json({detail:"稍后再试"},{status:429,headers:{"Retry-After":"30"}})
    : reply({...body(url.split("/").pop()),needs_password:true}));
  await open("one");
  el("share-password-input").value=crypto.randomUUID();
  await el("share-password-btn").onclick();
  try {
    assert.equal(el("share-password-btn").disabled,true);
    await el("share-password-btn").onclick();
    assert.equal(requests.length,2);
  } finally { await open("two"); }
  assert.equal(el("share-password-btn").disabled,false);
  assert.equal(el("share-password-error").textContent,"");
});

test("分享相册在双指操作和丢失捕获时回到原图，单指仍能翻页",async()=>{
  const {open,el}=await fixture(()=>reply({...body("album","album"),images:[body("a"),body("b")]}));
  await open("album");
  const wrap=el("wrap"),deck=el("share-album");
  wrap.closest=()=>null;
  wrap.clientWidth=320;
  const send=(type,id,x)=>wrap.dispatchEvent(Object.assign(new Event(type),
    {pointerId:id,clientX:x,clientY:50,isPrimary:id===1}));
  for (const cancel of ["lostpointercapture","pointerdown","pointercancel"]) {
    send("pointerdown",1,250);
    send("pointermove",1,140);
    send(cancel,cancel==="pointerdown"?2:1,200);
    assert.equal(deck.style.transform,"translateX(0%)");
    send("pointermove",2,80);
    send("pointerup",2,80);
    send("pointerup",1,140);
    assert.equal(deck.dataset.idx,"0");
  }
  send("pointerdown",1,250);
  send("pointermove",1,140);
  send("pointerup",1,140);
  assert.equal(deck.dataset.idx,"1");
});
