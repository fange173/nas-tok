"""系统管理员的转换设置、任务与缓存操作。"""
from __future__ import annotations

import hashlib
import json
import shutil
import time
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import transcode as tc
from app.auth import require_sysadmin
from app.database import Library, User, get_db, write_audit_log
from app.transcode_plan import Settings, candidates, grants, interval, source
from app.transcode_worker import Worker

router = APIRouter(prefix="/api/admin/transcode")


def worker(request: Request) -> Worker:
    service = getattr(request.app.state, "conversion", None)
    if not service:
        raise HTTPException(503, "转换调度未启动，请检查服务日志和转换目录")
    return service


def identity(user):
    return [user.id, user.username]


def validate_scope(selected, allowed):
    if set(selected) - allowed.keys():
        raise HTTPException(403, "部分存储库未启用或无权访问")


@router.get("")
def overview(page: int = 1, state: str = "", db: Session = Depends(get_db),
             user: User = Depends(require_sysadmin), service: Worker = Depends(worker)):
    allowed = grants(db, user)
    size, count = tc.usage()
    root = tc.CACHE_DIR
    while not root.exists() and root.parent != root:
        root = root.parent
    free = shutil.disk_usage(root).free
    hw = tc._vaapi_usable()
    with service.lock:
        cfg = service.settings
        now = datetime.now()
        start, end = interval(cfg.windows, now)
        counts = {"running": 0, "queued": 0, "done": 0, "error": 0, "cancelled": 0}
        rows = []
        for t in service.tasks.values():
            if t["lib"] not in allowed:
                continue
            counts[t["state"]] += 1
            if not state or state == t["state"]:
                rows.append(t)
        rows.sort(key=lambda row: list(counts).index(row["state"]))
        offset = max(0, page - 1) * 30
        tasks = []
        for t in rows[offset:offset + 30]:
            row = {k: t[k] for k in ("path", "mode", "state", "error", "immediate", "attempts")}
            row["encoder"] = t.get("encoder", "")
            if t["state"] == "running":
                with tc._jobs_lock:
                    job = tc._jobs.get(t["key"])
                    if job:
                        row.update(progress=job.progress, encoder=job.encoder)
            tasks.append(row)
        preview = service.preview
        if preview and preview["owner"] == identity(user):
            names = [allowed[k][1] for k in preview["scope"] if k in allowed]
            preview = {"token": preview["token"], "stats": preview["stats"],
                       "scope": "、".join(names) if preview["scope"] else "全部已授权存储库"}
        else:
            preview = None
        return dict(settings=cfg.model_dump(), available=tc.available(), hardware=hw,
                    libraries=[dict(id=k, name=v[1]) for k, v in allowed.items()],
                    cache=dict(bytes=size, count=count, free=free), tasks=tasks, total=len(rows),
                    counts=counts, preview=preview, paused=service.paused, message=service.notice,
                    scanning=dict(service.scanning) if service.scanning is not None else None,
                    requested=bool(service.request), baseline=service.baseline, summary=service.summary,
                    last_scan=service.last_scan, timezone=time.strftime("%Z (UTC%z)"), inside=start <= now,
                    next_window=(end if start <= now else start).strftime("%m-%d %H:%M"))


@router.put("/settings")
def settings(body: Settings, user: User = Depends(require_sysadmin), db: Session = Depends(get_db),
             service: Worker = Depends(worker)):
    allowed = grants(db, user)
    validate_scope(body.libraries, allowed)
    if body.enabled and (not allowed or not tc.available()):
        raise HTTPException(409, "需要可用的存储库、FFmpeg和ffprobe")
    with service.edit():
        service.configure(body, identity(user))
    write_audit_log(db, user=user, action="edit", detail=f"调整转码设置：后台={body.enabled}，自动扫描={body.automatic}")
    service.wake.set()
    return {"ok": True}


class Control(BaseModel):
    action: Literal["scan", "now", "schedule", "pause", "resume", "cancel", "retry"]
    libraries: list[int] | None = None
    token: str | None = None
    path: str | None = Field(default=None, max_length=2048)


@router.post("/control")
def control(body: Control, user: User = Depends(require_sysadmin), db: Session = Depends(get_db),
            service: Worker = Depends(worker)):
    allowed = grants(db, user)
    with service.edit():
        scope = body.libraries if body.libraries is not None else service.settings.libraries
        if body.action == "scan":
            validate_scope(scope, allowed)
        if body.path and (body.path not in service.tasks or service.tasks[body.path]["lib"] not in allowed):
            raise HTTPException(404, "任务不存在或无权访问")
        if body.action in ("now", "schedule") and service.preview:
            validate_scope({t["lib"] for t in service.preview["items"]}, allowed)
        service.control(body.action, identity(user), scope, body.token, body.path)
    write_audit_log(db, user=user, action="edit", detail=f"后台转码：{body.action} {body.path or ''}")
    service.wake.set()
    return {"ok": True}


class Clean(BaseModel):
    kind: Literal["stale", "all"]
    revision: str | None = None


@router.post("/cache")
def clean(body: Clean, user: User = Depends(require_sysadmin), db: Session = Depends(get_db),
          service: Worker = Depends(worker)):
    allowed = grants(db, user)
    if not allowed or set(db.scalars(select(Library.id))) != set(allowed):
        raise HTTPException(409, "清理前请确保全部存储库均启用且有权访问")
    live = set()
    if body.kind == "stale":
        try:
            for _, rel, _ in candidates(allowed, [], lambda: False):
                for mode in tc.MODES:
                    live.add(tc._cache_key(source(rel), mode))
        except OSError as exc:
            raise HTTPException(409, "无法核对全部原片，未清理缓存") from exc
    with tc._publish_lock:
        with tc._jobs_lock:
            busy = {j.key for j in tc._jobs.values() if j.status in ("running", "queued")}
        items = []
        for path in sorted(tc.outputs()):
            if path.stem not in live and path.stem not in busy:
                st = path.stat()
                items.append((path.name, st.st_ino, st.st_mtime_ns, st.st_size))
        revision = hashlib.sha256(json.dumps([user.id, body.kind, items]).encode()).hexdigest()
        if not body.revision:
            return dict(revision=revision, count=len(items), bytes=sum(i[-1] for i in items))
        if body.revision != revision:
            raise HTTPException(409, "缓存已变化，请重新确认")
        failed = 0
        for name, *_ in items:
            try:
                (tc.CACHE_DIR / name).unlink()
            except OSError:
                failed += 1
    write_audit_log(db, user=user, action="delete", detail=f"清理转换缓存：{body.kind}，共{len(items)-failed}个")
    service.wake.set()
    return dict(removed=len(items) - failed, failed=failed)
