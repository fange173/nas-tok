"""Staff-facing preview and recovery; all operations use current library grants."""
from __future__ import annotations

import errno
import hashlib
import json
from pathlib import PurePosixPath

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from pydantic import BaseModel, Field, StrictBool, StrictInt

from app import recycle, trash_policy as trash
from app.auth import require_staff, require_sysadmin, is_sysadmin
from app.database import AuditLog, Favorite, Library, ShareLink, User, VideoTagAssignment, get_db, write_audit_log
from app.video_handler import IMAGE_EXTENSIONS, VideoDeleteRequest, user_can_access_media_path

router = APIRouter()
media_lock = recycle.media_lock


def check_scope(db: Session, user: User, rel: str) -> None:
    if not user_can_access_media_path(db, user.id, rel):
        raise HTTPException(403, "没有此媒体的存储库权限")
    # 一级以下也可能是单独配置的库；绝不整批操作库根或跨越其他库。
    if any(p and (p == rel or p.startswith(rel + "/")) for p in db.scalars(select(Library.path))):
        raise HTTPException(409, "不能回收或恢复存储库根目录或包含其他库的目录")


def related_paths(files) -> set:
    paths = set(files)
    for name in files:
        p = PurePosixPath(name)
        if p.suffix.lower() in IMAGE_EXTENSIONS:
            paths.update(str(parent) for parent in p.parents if parent.parts)
    return paths


def chunks(values):
    ordered = sorted(values)
    for i in range(0, len(ordered), 400):
        yield ordered[i:i + 400]


def active_shares(db: Session, paths: set):
    # 存量分享可能使用非规范路径或库内别名；按真实位置判断是否会重新公开。
    affected = []
    root = recycle.media.MEDIA_ROOT
    for row in db.scalars(select(ShareLink).where(ShareLink.is_active.is_(True))):
        try:
            real = (root / row.video_path.lstrip("/")).resolve().relative_to(root).as_posix()
        except (OSError, ValueError, RuntimeError):
            continue
        if real in paths:
            affected.append(row)
    return affected


def describe(db: Session, user: User, path: str):
    rel = recycle.media._normalize_rel(path)
    check_scope(db, user, rel)
    plan = recycle.selection(rel)
    shares = active_shares(db, related_paths(plan["files"]))
    if any(not user_can_access_media_path(db, user.id, row.video_path) for row in shares):
        raise HTTPException(409, "涉及其他库的公开目录分享，请先由相应管理员停用")
    days = trash.policy()["days"]
    fingerprint = [user.id, days, rel, plan["files"], plan["counts"], sorted(s.id for s in shares)]
    digest = hashlib.sha256(json.dumps(fingerprint, sort_keys=True).encode()).hexdigest()
    preview = {"path": rel, "kind": plan["kind"], **plan["counts"], "selected": len(plan["files"]),
               "bytes": sum(sig[2] for sig in plan["files"].values()), "shares": len(shares),
               "revision": digest, "days": days}
    if is_sysadmin(user):
        preview["permanent_revision"] = trash.digest(["permanent", digest])
    return preview, plan, shares


@router.get("/api/videos/delete-preview")
def preview(path: str = Query(..., min_length=1, max_length=1024),
            db: Session = Depends(get_db), user: User = Depends(require_staff)):
    with media_lock:
        return describe(db, user, path)[0]


@router.get("/api/media-trash")
def trash_list(db: Session = Depends(get_db), user: User = Depends(require_staff)):
    with media_lock:
        settings = trash.policy()
        rows = visible_rows(db, user, settings)
        return {"items": rows, "days": settings["days"], "revision": trash.snapshot(rows, settings)}


def visible_rows(db, user, settings):
    return trash.inventory(settings, lambda path: user_can_access_media_path(db, user.id, path))


class PurgeRequest(BaseModel):
    revision: str
    item_id: str = Field(pattern="^([0-9a-f]{32}|all)$")
    confirm: StrictBool


@router.post("/api/media-trash/purge")
def purge_trash(body: PurgeRequest, db: Session = Depends(get_db), user: User = Depends(require_sysadmin)):
    with media_lock:
        settings = trash.policy()
        rows = visible_rows(db, user, settings)
        if not body.confirm or body.revision != trash.snapshot(rows, settings):
            raise HTTPException(409, "回收站已变化，请刷新并重新确认")
        if body.item_id != "all":
            rows = [r for r in rows if r["id"] == body.item_id]
            if not rows:
                raise HTTPException(404, "回收项不存在或无权限")
        for row in rows:
            check_scope(db, user, row["path"])
        return trash.purge(db, rows, user)


class RetentionRequest(BaseModel):
    days: StrictInt
    revision: str | None = None


@router.post("/api/media-trash/retention")
def retention(body: RetentionRequest, db: Session = Depends(get_db), user: User = Depends(require_sysadmin)):
    if body.days not in trash.DAYS:
        raise HTTPException(422, "无效的保留期限")
    with media_lock:
        settings = trash.policy()
        proposed = {**settings, "days": body.days}
        rows = trash.inventory(proposed)
        expired = [r for r in rows if r["remaining"] == 0]
        revision = trash.digest([user.id, settings, trash.snapshot(rows, proposed), [r["id"] for r in expired]])
        if body.revision is None:
            return {"revision": revision, "count": sum(r["count"] for r in rows),
                    "bytes": sum(r["bytes"] for r in rows), "expired": sum(r["count"] for r in expired),
                    "expired_bytes": sum(r["bytes"] for r in expired)}
        if body.revision != revision:
            raise HTTPException(409, "期限或回收项已变化，请重新确认")
        trash.save_policy(proposed)
        try:
            write_audit_log(db, user=user, action="edit",
                            detail=f"回收站期限调整：{settings['days']} → {body.days} 天（0为永不清理）")
        except Exception:
            trash.save_policy(settings)
            raise
        return {"days": body.days}


@router.post("/api/media-trash/{item_id}/restore")
def restore_item(item_id: str, db: Session = Depends(get_db), user: User = Depends(require_staff)):
    with media_lock:
        archive = recycle.get_archive(item_id)
        info = recycle.manifest(archive)
        check_scope(db, user, info["path"])
        paths = {e["path"] for e in info["files"]}
        if any(not user_can_access_media_path(db, user.id, p) for p in paths):
            raise HTTPException(403, "部分文件不再属于可访问的存储库")
        if active_shares(db, related_paths(paths)):
            raise HTTPException(409, "原位置目前有公开分享，请先停用再恢复")
        with recycle.restoring(archive) as result:
            write_audit_log(db, user=user, action="edit", detail=f"恢复媒体：{info['path']}")
        return result


class RemovalRequest(VideoDeleteRequest):
    permanent: StrictBool = False
    confirm: StrictBool = False


@router.delete("/api/videos/delete")
def remove_item(body: RemovalRequest, db: Session = Depends(get_db), user: User = Depends(require_staff)):
    if body.permanent and not is_sysadmin(user):
        raise HTTPException(403, "仅系统管理员可彻底删除")
    if body.permanent and not body.confirm:
        raise HTTPException(428, "请再次确认彻底删除")
    if not body.revision:
        raise HTTPException(428, "请先预览删除范围，再提交本次预览的版本")
    with media_lock:
        preview, plan, shares = describe(db, user, body.path)
        if body.revision != preview["permanent_revision" if body.permanent else "revision"]:
            raise HTTPException(409, "媒体或分享已变更，请重新预览")
        return apply_removal(db, user, plan, shares, body.permanent)


def apply_removal(db: Session, user: User, plan, shares, permanent=False):
    """文件暂存就绪后才提交元数据变更；失败时撤回文件操作。"""
    rel, files = plan["path"], plan["files"]
    removed_paths = set(files) | {rel}
    if plan["kind"] == "album":
        # 嵌套图片目录也可能被单独收藏；没有移除的视频、字幕和其他文件记录不动。
        album = PurePosixPath(rel)
        removed_paths.update(str(p) for name in files for p in PurePosixPath(name).parents
                             if p.is_relative_to(album))
    try:
        operation = recycle.permanent if permanent else recycle.quarantine
        label = "彻底删除" if permanent else "移至媒体回收站"
        with operation(rel, plan["kind"], files) as receipt:
            for batch in chunks(removed_paths):
                for model in (Favorite, VideoTagAssignment):
                    db.execute(delete(model).where(model.video_path.in_(batch)))
            for share in shares:
                share.is_active = False
            db.add(AuditLog(user_id=user.id, username=user.username, action="delete",
                            detail=f"{label}：{rel}（{len(files)}项，停用{len(shares)}个分享）"))
            db.commit()
    except OSError as exc:
        db.rollback()
        if exc.errno == errno.ENOSPC:
            raise HTTPException(507, "回收站空间不足，操作未完成，请核对原位置") from exc
        raise HTTPException(409, "媒体或回收区不可写，操作未完成，请核对原位置") from exc
    return receipt
