"""媒体回收站保留策略与归档清理。"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import tempfile
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from app import recycle
from app.database import AuditLog, SessionLocal

DAYS = (0, 7, 15, 30, 90)
log = logging.getLogger(__name__)


def now():
    return datetime.now(timezone.utc)


def timestamp(value):
    dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        raise ValueError("missing time zone")
    return dt


def save_policy(settings):
    root = recycle._bin()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=root, suffix=".part")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(settings, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, root / "retention.json")
        recycle._sync_directory(root)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def policy():
    """首次启用时给存量归档完整保留期，策略损坏时禁止清理。"""
    path = recycle._bin() / "retention.json"
    try:
        if path.is_symlink():
            raise ValueError
        if not path.exists():
            settings = {"days": 30, "since": now().isoformat()}
            save_policy(settings)
            return settings
        settings = json.loads(path.read_text())
        if type(settings["days"]) is not int or settings["days"] not in DAYS:
            raise ValueError
        timestamp(settings["since"])
        return settings
    except (ValueError, KeyError, TypeError, OSError, OverflowError) as exc:
        raise HTTPException(503, "回收站期限配置不可用，已暂停清理") from exc


def digest(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def inventory(settings, allowed=None):
    current = now()
    since = timestamp(settings["since"])
    rows = []
    for info in recycle.list_archives():
        try:
            paths = [info["path"], *(entry["path"] for entry in info["files"])]
            if allowed and not all(allowed(path) for path in paths):
                continue
            start = max(since, timestamp(info["deleted_at"]))
            days = settings["days"]
            expiry = start + timedelta(days=days) if days else None
            remaining = max(0, math.ceil((expiry - current).total_seconds() / 86400)) if expiry else None
            sig = info["_signature"]
            rows.append(dict(id=info["id"], path=info["path"], deleted_at=info["deleted_at"],
                             count=len(info["files"]), bytes=sig[2], remaining=remaining,
                             revision=digest([info["id"], sig])))
        except (HTTPException, OSError, ValueError, TypeError, KeyError, OverflowError):
            log.warning("跳过异常回收项 %s", info.get("id"))
    return sorted(rows, key=lambda r: (r["deleted_at"], r["id"]), reverse=True)


def snapshot(rows, settings):
    return digest([settings, [r["revision"] for r in rows]])


def purge(db, rows, user=None):
    """逐项记账，部分失败时保留未完成的归档。"""
    failed = 0
    for row in rows:
        try:
            path = recycle.get_archive(row["id"])
            if digest([row["id"], recycle.signature(path)]) != row["revision"]:
                raise HTTPException(409, "归档已变更")
            action = "手动清除" if user else "自动到期清除"
            audit = AuditLog(user_id=user.id if user else None, username=user.username if user else "system",
                             action="delete", detail=f"{action}回收项：{row['path']}（{row['count']}个文件，{row['id']}）")
            db.add(audit)
            # 提交审计前只改名；提交失败时回到回收站，不能丢失唯一副本。
            staged = path.with_suffix(".purging")
            if os.path.lexists(staged):
                raise FileExistsError(staged)
            path.rename(staged)
            try:
                if staged.is_symlink() or digest([row["id"], recycle.signature(staged)]) != row["revision"]:
                    raise HTTPException(409, "归档已变更")
                db.commit()
                staged.unlink()
            except Exception:
                if not os.path.lexists(path):
                    staged.rename(path)
                raise
        except (OSError, HTTPException):
            db.rollback()
            failed += 1
            log.exception("未能清除回收项 %s", row["id"])
    return {"removed": len(rows) - failed, "failed": failed}


def sweep():
    with recycle.media_lock:
        settings = policy()
        if settings["days"]:
            expired = [r for r in inventory(settings) if r["remaining"] == 0]
            if expired:
                with SessionLocal() as db:
                    purge(db, expired)
