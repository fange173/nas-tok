"""单进程预转码调度。扫描记录与待处理队列独立于业务数据库。"""
from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
import time
import uuid
from collections import Counter
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime

from fastapi import HTTPException

from app import transcode as tc
from app.transcode_plan import Settings, access, candidates, classify, eligible, interval, signature, source

log = logging.getLogger(__name__)
SPACE_ERRORS = {"磁盘剩余空间不足", "转换缓存已达上限"}


class Worker:
    def __init__(self):
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.stop = threading.Event()
        self.thread = None
        self.settings = Settings()
        self.owner = None
        self.index = {}
        self.tasks = {}
        self.preview = None
        self.request = None
        self.scanning = None
        self.paused = False
        self.baseline = False
        self.last_scan = 0
        self.summary = {}
        self.active = None
        self.notice = ""
        self.generation = 0
        self.file = tc.CACHE_DIR / ".nastok-tasks.json"

    @contextmanager
    def edit(self):
        """管理操作持久化失败时恢复原设置，避免显示保存失败却开始执行。"""
        with self.lock:
            previous = self.__dict__.copy()
            previous["tasks"], previous["index"], previous["current"] = deepcopy(
                (self.tasks, self.index, getattr(self, "current", None)))
            try:
                yield
                self.save()
            except OSError as exc:
                self.__dict__.update(previous)
                self.apply()
                raise HTTPException(503, "无法保存转码设置或队列，请检查缓存目录权限和空间") from exc

    def apply(self):
        tc.ON_DEMAND = self.settings.on_demand
        tc.CACHE_MAX_BYTES = int(self.settings.limit_gb * 1024**3)
        tc.RESERVE_BYTES = int(self.settings.reserve_gb * 1024**3)

    def save(self):
        tc.check_cache_dir()
        self.file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        data = dict(settings=self.settings.model_dump(), owner=self.owner, index=self.index,
                    tasks=self.tasks, paused=self.paused, baseline=self.baseline,
                    last_scan=self.last_scan, summary=self.summary)
        fd, tmp = tempfile.mkstemp(dir=self.file.parent, suffix=".json.tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.file)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def restore(self):
        tc.check_cache_dir()
        if self.file.is_symlink():
            raise ValueError("任务文件不能是软链接")
        if self.file.exists():
            data = json.loads(self.file.read_text())
            self.settings = Settings.model_validate(data["settings"])
            self.owner = data["owner"]
            self.index = data["index"]
            self.tasks = data["tasks"]
            self.paused = data["paused"]
            self.baseline = data["baseline"]
            self.last_scan = data["last_scan"]
            self.summary = data["summary"]
            if not isinstance(self.index, dict) or not isinstance(self.tasks, dict):
                raise ValueError("任务索引格式无效")
            for rel, t in self.tasks.items():
                if t["mode"] not in tc.MODES or t["path"] != rel or not isinstance(t["key"], str):
                    raise ValueError("转换任务格式无效")
                if t["state"] == "running":
                    t["state"] = "queued"
        self.apply()

    def launch(self):
        self.restore()
        self.thread = threading.Thread(target=self.loop, name="media-preparation", daemon=True)
        self.thread.start()

    def shutdown(self):
        self.stop.set()
        self.wake.set()
        with self.lock:
            if self.active:
                tc.interrupt(self.active)
        if self.thread:
            self.thread.join(timeout=25)

    def configure(self, settings, owner):
        old = self.settings
        changed = (settings.profile != old.profile or set(settings.libraries) != set(old.libraries)
                   or (self.owner is not None and self.owner != owner) or settings.only_new != old.only_new)
        if changed and any(t["state"] in ("queued", "running") for t in self.tasks.values()):
            raise HTTPException(409, "请先完成或取消原队列，再更改范围、策略或新增模式")
        if changed:
            self.summary = {}
            self.index = {}
            self.preview = None
            self.tasks = {}
        if changed or (settings.automatic and not old.automatic):
            self.baseline = settings.only_new
            self.last_scan = 0
        if settings.enabled and not old.enabled:
            self.last_scan = 0
            self.paused = False
        self.settings = settings
        self.owner = owner
        self.apply()
        self.generation += 1
        self.request = None
        if not settings.enabled and self.active:
            tc.interrupt(self.active)
        self.notice = ""

    def control(self, action, owner, scope=None, token=None, path=None):
        if action == "scan":
            if self.request or self.scanning is not None:
                raise HTTPException(409, "扫描正在进行")
            if not tc.available():
                raise HTTPException(503, "未安装FFmpeg或ffprobe")
            self.preview = None
            self.request = (owner, scope, "manual")
        elif action in ("now", "schedule"):
            if not self.settings.enabled:
                raise HTTPException(409, "请先开启后台预转码并保存")
            if not self.preview or token != self.preview["token"] or owner != self.preview["owner"]:
                raise HTTPException(409, "请重新扫描后确认")
            self.enqueue(self.preview["items"], action == "now")
            self.preview = None
            self.paused = False
        elif action == "pause":
            self.paused = True
            self.generation += 1
            if self.active:
                tc.interrupt(self.active)
        elif action == "resume":
            self.paused = False
        elif action in ("cancel", "retry"):
            if action == "cancel" and not path:
                if self.scanning is not None and self.settings.automatic:
                    self.last_scan = time.time()
                self.generation += 1
                self.request = self.preview = None
            for rel, t in self.tasks.items():
                if path and rel != path:
                    continue
                if action == "cancel" and t["state"] in ("queued", "running"):
                    if t["state"] == "running":
                        tc.interrupt(t["key"], "取消")
                    t["state"] = "cancelled"
                elif action == "retry" and t["state"] == "error":
                    t.update(state="queued", error="", attempts=0, retry_at=0)
        self.notice = ""

    def enqueue(self, items, immediate):
        for item in items:
            rel = item["path"]
            old = self.tasks.get(rel)
            if old and old["state"] == "running" and old["key"] != item["key"]:
                tc.interrupt(old["key"], "原片已变化")
            if old and old["state"] in ("running", "queued") and old["key"] == item["key"]:
                old["immediate"] |= immediate
                continue
            self.tasks[rel] = dict(item, state="queued", immediate=immediate, error="", attempts=0, retry_at=0)
            if not self.settings.libraries or item["lib"] in self.settings.libraries:
                self.index[rel] = item["sig"]

    def scan(self, owner, scope, kind):
        with self.lock:
            generation = self.generation
            settings = self.settings
            stats = Counter()
            self.scanning = stats
            self.notice = ""

        def stopped():
            return self.stop.is_set() or generation != self.generation

        try:
            if not tc.available():
                raise RuntimeError("未安装FFmpeg或ffprobe")
            allowed = access(owner)
            if not allowed or set(scope) - allowed.keys():
                raise PermissionError("存储库不可用或授权已变更")
            now = datetime.now()
            if kind == "auto":
                start, deadline = interval(settings.windows, now)
                if start > now:
                    return
            else:
                deadline = None
            entries = list(candidates(allowed, scope, stopped))
            stats["total"] = len(entries)
            initial = time.monotonic()
            index, items = {}, []
            for lid, rel, sig in entries:
                if stopped():
                    return
                if deadline and datetime.now() >= deadline:
                    # 只合并已检查部分，余下的文件留到下个窗口。
                    stats["deferred"] = len(entries) - stats["scanned"]
                    index = {**self.index, **index}
                    break
                stats["scanned"] += 1
                if kind == "baseline" or (kind == "auto" and self.index.get(rel) == sig):
                    stats["unchanged"] += 1
                    index[rel] = sig
                    continue
                # 新文件至少两次观测一致；自动模式额外避开最近一分钟的写入。
                if kind == "auto" and time.time_ns() - sig[2] < 60_000_000_000:
                    stats["unstable"] += 1
                    continue
                if time.monotonic() - initial < 1:
                    self.stop.wait(1 - (time.monotonic() - initial))
                try:
                    path = source(rel)
                    if stopped():
                        return
                    if not sig[3] or signature(path) != sig:
                        stats["unstable"] += 1
                        continue
                    info = tc.probe(path)
                    if signature(path) != sig:
                        stats["unstable"] += 1
                        continue
                    mode = classify(path, info, settings.profile)
                    if mode == "error":
                        stats["error"] += 1
                        continue
                    index[rel] = sig
                    if mode == "direct":
                        stats["direct"] += 1
                        continue
                    if tc.cached_output(path, mode, touch=False) or tc.cached_output(path, "transcode", touch=False):
                        stats["cached"] += 1
                        continue
                    size = sig[3] if mode == "remux" else int((info["duration"] or 0) * 520000) or sig[3]
                    stats["estimate"] += size
                    stats[mode] += 1
                    items.append(dict(path=rel, lib=lid, sig=sig, mode=mode, owner=owner,
                                      key=tc._cache_key(path, mode), estimate=size))
                except (OSError, ValueError, RuntimeError, OverflowError):
                    stats["error"] += 1
            with self.lock:
                if stopped():
                    return
                if kind == "manual":
                    self.preview = dict(items=items, token=uuid.uuid4().hex, owner=owner,
                                        scope=scope, stats=dict(stats))
                else:
                    self.index = index
                    self.baseline = False
                    self.last_scan = now.timestamp() if stats["deferred"] else time.time()
                    self.enqueue(items, False)
                    self.summary = dict(stats)
                    self.save()
        finally:
            with self.lock:
                self.scanning = None

    def tick(self):
        with self.lock:
            cfg = self.settings
            now = datetime.now()
            start, _ = interval(cfg.windows, now)
            inside = start <= now
            request, self.request = self.request, None
            if self.active:
                self.collect()
            if not request:
                if not cfg.enabled or self.paused:
                    return 1 if self.active else 30
                if cfg.automatic and (self.baseline or (inside and
                        (self.last_scan < start.timestamp() or time.time() - self.last_scan >= 1800))):
                    request = (self.owner, cfg.libraries, "baseline" if self.baseline else "auto")
        if request:
            self.scan(*request)
            return 0
        with self.lock:
            if self.active or cfg is not self.settings or self.paused or self.stop.is_set():
                return 1
            ready = [t for t in self.tasks.values() if t["state"] == "queued" and
                     (inside or t["immediate"]) and t["retry_at"] <= time.time()]
            if not ready:
                return 10
            if not tc.available():
                self.notice = "未安装FFmpeg或ffprobe"
                return 60
            # 大文件暂时放不下时，仍允许后面较小的任务使用剩余配额。
            ready.sort(key=lambda row: not row["immediate"])
            budget = tc.available_budget()
            t = next((row for row in ready if row["estimate"] <= budget), ready[0])
            if not eligible(t):
                t.update(state="error", error="原片或授权已变化，请重新扫描")
                self.save()
                return 0
            src = source(t["path"])
            if tc.cached_output(src, t["mode"], touch=False) or tc.cached_output(src, "transcode", touch=False):
                t.update(state="done", error="")
                self.save()
                return 0
            if tc._cache_key(src, t["mode"]) != t["key"]:
                t.update(state="error", error="原片已变化，请重新扫描")
                self.save()
                return 0
            self.notice = tc.space_error(t["estimate"])
            if self.notice:
                return 30
            try:
                result = tc.start(src, t["mode"], guard=lambda: eligible(t), expected_key=t["key"])
            except FileNotFoundError:
                t.update(state="error", error="原片已变化，请重新扫描")
                self.save()
                return 0
            except tc.QueueFull:
                self.notice = "等待点播任务完成"
                return 2
            self.notice = ""
            if result["status"] == "done":
                t.update(state="done", error="")
                self.save()
                return 0
            self.active = t["key"]
            self.current = t
            t.update(state="running", error="")
            return 1

    def collect(self):
        """轮询当前任务，长视频转换期间仍可接收扫描请求。"""
        t = self.current
        with tc._jobs_lock:
            job = tc._jobs.get(self.active)
            if job and job.status in ("running", "queued"):
                return
        self.active = None
        if t["state"] == "cancelled":
            return
        if job and job.status == "done":
            t.update(state="done", error="", encoder=job.encoder)
        elif job and job.interrupted:
            self.notice = job.interrupted
            if job.interrupted in SPACE_ERRORS:
                t["estimate"] = max(t["estimate"], job.required_bytes + 1)
            t.update(state="queued", retry_at=time.time() + (60 if job.interrupted in SPACE_ERRORS else 1))
        else:
            t["attempts"] += 1
            t.update(state="error" if t["attempts"] >= 3 else "queued",
                     error=job.error if job else "转换中断", retry_at=time.time() + 30)
        self.save()

    def loop(self):
        while not self.stop.is_set():
            self.wake.clear()
            try:
                wait = self.tick()
            except Exception as exc:
                self.notice = str(exc) if isinstance(exc, (PermissionError, RuntimeError)) else "扫描或调度失败，请检查服务日志"
                log.exception("后台转码调度失败")
                wait = 60
            self.wake.wait(wait)
