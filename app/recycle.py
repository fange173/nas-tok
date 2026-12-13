"""Recoverable media operations. Archives live outside all served media paths."""
from __future__ import annotations

import errno
import json
import os
import shutil
import tempfile
import threading
import uuid
import zipfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException

from app import video_handler as media
from app.database import sqlite_db_file


media_lock = threading.RLock()


def _bin() -> Path:
    db_file = sqlite_db_file()
    base = Path(db_file).parent if db_file else Path("data")
    root = Path(os.getenv("MEDIA_TRASH_DIR") or base / "media-trash").resolve()
    if root.is_relative_to(media.MEDIA_ROOT) or media.MEDIA_ROOT.is_relative_to(root):
        raise HTTPException(503, "媒体回收站必须位于媒体库之外")
    return root


def _source(rel: str) -> Path:
    root = media.MEDIA_ROOT
    parts = Path(rel).parts
    if not parts or Path(rel).is_absolute() or ".." in parts or "\\" in rel:
        raise HTTPException(400, "非法媒体路径")
    candidate = root.joinpath(*parts)
    if candidate.resolve() != candidate or not candidate.is_relative_to(root):
        raise HTTPException(409, "不处理符号链接，请在存储端核对")
    return candidate


def signature(path: Path) -> tuple:
    st = path.stat()
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns


def selection(rel_path: str) -> dict:
    """列出删除范围及版本指纹；不遍历符号链接，也不选择目录内的非图片。"""
    rel = media._normalize_rel(rel_path)
    src = _source(rel)
    files = {}
    counts = {"images": 0, "videos": 0, "other": 0}
    if src.is_dir():
        media._assert_safe_nested_media_dir(rel, src)
        kind = "album"

        def fail(exc):
            raise exc

        for base, dirs, names in os.walk(src, followlinks=False, onerror=fail):
            dirs.sort()
            for d in dirs[:]:
                if (Path(base) / d).is_symlink():
                    dirs.remove(d)
                    counts["other"] += 1
            for name in sorted(names):
                f = Path(base) / name
                if f.is_symlink() or not f.is_file():
                    counts["other"] += 1
                elif f.suffix.lower() in media.IMAGE_EXTENSIONS:
                    counts["images"] += 1
                    files[f.relative_to(media.MEDIA_ROOT).as_posix()] = signature(f)
                elif f.suffix.lower() in media.VIDEO_EXTENSIONS:
                    counts["videos"] += 1
                else:
                    counts["other"] += 1
        if not files:
            raise HTTPException(400, "只能删除图片合集目录")
    else:
        if not src.is_file():
            raise HTTPException(404, "文件不存在")
        if src.suffix.lower() not in media.MEDIA_EXTENSIONS:
            raise HTTPException(400, "只能删除视频或图片文件")
        kind = "file"
        files[rel] = signature(src)
        counts["images" if src.suffix.lower() in media.IMAGE_EXTENSIONS else "videos"] = 1
    return {"path": rel, "kind": kind, "files": files, "counts": counts}


def get_archive(item_id: str) -> Path:
    try:
        if uuid.UUID(hex=item_id).hex != item_id:
            raise ValueError()
    except ValueError as exc:
        raise HTTPException(404, "回收项不存在") from exc
    path = _bin() / (item_id + ".zip")
    if not path.is_file() or path.is_symlink():
        raise HTTPException(404, "回收项不存在")
    return path


def manifest(archive: Path) -> dict:
    with zipfile.ZipFile(archive) as z:
        return json.loads(z.read("manifest.json"))


def list_archives():
    for path in _bin().glob("*.zip"):
        try:
            archive = get_archive(path.stem)
            before = signature(archive)
            with zipfile.ZipFile(archive) as z:
                info = json.loads(z.read("manifest.json"))
                if info["id"] != path.stem or info["kind"] not in ("album", "file") or not info["files"]:
                    continue
                if not isinstance(info["path"], str) or not info["path"]:
                    continue
                if len(z.infolist()) != len(info["files"]) + 1:
                    continue
                if any(not isinstance(e["path"], str) or not e["path"] or
                       z.getinfo(f"files/{i}").file_size != e["size"] for i, e in enumerate(info["files"])):
                    continue
            if signature(archive) != before:
                continue
            info["_signature"] = before
        except (OSError, ValueError, TypeError, KeyError, RuntimeError, HTTPException, zipfile.BadZipFile):
            continue
        yield info


def _sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _sync_restored_paths(paths) -> None:
    root = media.MEDIA_ROOT
    directories = {p for path in paths for p in path.parents if p.is_relative_to(root)}
    for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
        _sync_directory(directory)


def _restore_one(z, entry: dict, index: int) -> None:
    dst = _source(entry["path"])
    dst.parent.mkdir(parents=True, exist_ok=True)
    # 完整读取（含 CRC 校验）才发布回原路径；恢复时绝不覆盖同名文件。
    fd, tmp = tempfile.mkstemp(prefix=".nastok-restore-", dir=dst.parent)
    try:
        with os.fdopen(fd, "wb") as out, z.open(f"files/{index}") as inp:
            shutil.copyfileobj(inp, out)
            out.flush()
            st = os.fstat(out.fileno())
            uid, gid = entry.get("uid", st.st_uid), entry.get("gid", st.st_gid)
            if (uid, gid) != (st.st_uid, st.st_gid):
                os.fchown(out.fileno(), uid, gid)
            os.fchmod(out.fileno(), entry["mode"] & 0o777)
            os.utime(tmp, ns=(entry["mtime_ns"], entry["mtime_ns"]))
            os.fsync(out.fileno())
        try:
            with dst.open("xb"):
                pass
        except FileExistsError as exc:
            raise HTTPException(409, "原位置已有文件，未覆盖，请先处理重名") from exc
        try:
            os.replace(tmp, dst)
        except OSError:
            dst.unlink(missing_ok=True)
            raise
    finally:
        Path(tmp).unlink(missing_ok=True)


@contextmanager
def restoring(archive: Path):
    info = manifest(archive)
    entries = info["files"]
    existing = {}
    restored = []
    try:
        with zipfile.ZipFile(archive) as z:
            # 中断重试时只接受逐字节相同的现有文件，不覆盖任何已存在内容。
            for i, entry in enumerate(entries):
                dst = _source(entry["path"])
                if not os.path.lexists(dst):
                    continue
                if not dst.is_file() or dst.stat().st_size != entry["size"]:
                    raise HTTPException(409, "原位置已有不同文件，未覆盖；回收项仍然保留")
                sig = signature(dst)
                with dst.open("rb") as current, z.open(f"files/{i}") as saved:
                    while True:
                        block = current.read(1024 * 1024)
                        if block != saved.read(1024 * 1024):
                            raise HTTPException(409, "原位置已有不同文件，未覆盖；回收项仍然保留")
                        if not block:
                            break
                existing[dst] = sig
            for i, entry in enumerate(entries):
                if _source(entry["path"]) in existing:
                    continue
                _restore_one(z, entry, i)
                dst = _source(entry["path"])
                restored.append((dst, signature(dst)))
        if any(not dst.is_file() or signature(dst) != sig for dst, sig in existing.items()):
            raise HTTPException(409, "恢复期间原位置发生变化，回收项仍然保留")
        _sync_restored_paths(_source(e["path"]) for e in entries)
        result = {"ok": True, "restored": len(entries), "path": info["path"]}
        yield result
    except Exception:
        # 冲突或空间不足时保留整个归档；只撤回本次写入且未变更的文件。
        for dst, sig in reversed(restored):
            if dst.exists() and signature(dst) == sig:
                dst.unlink()
        raise
    else:
        try:
            archive.unlink()
        except OSError:
            # 文件与审计已提交；清理失败不应把成功的恢复报告为失败。
            result["archive_retained"] = True
    finally:
        if restored:
            media.invalidate_scan_cache()


def restore(archive: Path) -> dict:
    with restoring(archive) as result:
        return result


@contextmanager
def quarantine(rel: str, kind: str, files: dict):
    """先归档所有文件，后移除选中的原件；数据库清理失败时从归档回滚。"""
    root = _bin()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    item_id = uuid.uuid4().hex
    archive = root / (item_id + ".zip")
    entries = []
    removed = []
    fd, tmp = tempfile.mkstemp(suffix=".part", dir=root)
    try:
        with os.fdopen(fd, "w+b") as out:
            with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_STORED, strict_timestamps=False) as z:
                for i, (name, sig) in enumerate(files.items()):
                    src = _source(name)
                    if signature(src) != sig:
                        raise HTTPException(409, "文件已变更，请重新预览")
                    z.write(src, f"files/{i}")
                    if signature(src) != sig:
                        raise HTTPException(409, "归档时源文件已变更，未删除")
                    st = src.stat()
                    entries.append({"path": name, "size": sig[2], "mtime_ns": sig[3],
                                    "mode": st.st_mode, "uid": st.st_uid, "gid": st.st_gid})
                info = {"id": item_id, "path": rel, "kind": kind, "files": entries,
                        "deleted_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
                z.writestr("manifest.json", json.dumps(info, ensure_ascii=False))
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, archive)
        # 归档文件和目录项必须都已持久化，才允许移除原片。
        _sync_directory(root)
        _sync_directory(root.parent)
        for i, (name, sig) in enumerate(files.items()):
            src = _source(name)
            if signature(src) != sig:
                raise HTTPException(409, "文件已变更，删除已取消")
            src.unlink()
            removed.append(i)
        yield {"ok": True, "deleted": rel, "kind": kind, "trash_id": item_id, "files": len(entries)}
    except Exception:
        if archive.exists():
            # 回滚失败时保留 ZIP，管理员仍可恢复所有原片。
            with zipfile.ZipFile(archive) as z:
                for i in removed:
                    _restore_one(z, entries[i], i)
            _sync_restored_paths(_source(entries[i]["path"]) for i in removed)
            archive.unlink()
        raise
    finally:
        Path(tmp).unlink(missing_ok=True)
        if removed:
            media.invalidate_scan_cache()
    remove_empty_dirs(rel, kind, files)


def remove_empty_dirs(rel, kind, files):
    if kind == "album":
        album = _source(rel)
        directories = {d for name in files for d in (media.MEDIA_ROOT / name).parents
                       if d.is_relative_to(album)}
        for directory in sorted(directories, key=lambda d: len(d.parts), reverse=True):
            try:
                directory.rmdir()
            except OSError as exc:
                if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST, errno.ENOENT):
                    break


@contextmanager
def permanent(rel, kind, files):
    """先在原目录暂存，数据库提交失败时撤回；不复制媒体内容。"""
    staged = []
    result = {"ok": True, "deleted": rel, "kind": kind, "files": len(files), "pending": []}
    try:
        for name, sig in files.items():
            src = _source(name)
            if signature(src) != sig:
                raise HTTPException(409, "文件已变更，请重新预览")
            tmp = src.with_name(f".nastok-{uuid.uuid4().hex}.pending")
            src.rename(tmp)
            staged.append((src, tmp, sig))
            if tmp.is_symlink() or signature(tmp) != sig:
                raise HTTPException(409, "文件已变更，删除已取消")
        yield result
    except Exception:
        conflicts = []
        for src, tmp, sig in reversed(staged):
            try:
                if os.path.lexists(src) or tmp.is_symlink() or signature(tmp) != sig:
                    raise FileExistsError
                tmp.rename(src)
            except OSError:
                conflicts.append(tmp.relative_to(media.MEDIA_ROOT).as_posix())
        if conflicts:
            raise HTTPException(409, "撤回时原位置冲突，请核对暂存文件：" + "、".join(conflicts))
        raise
    else:
        for src, tmp, sig in staged:
            try:
                if tmp.is_symlink() or signature(tmp) != sig:
                    raise OSError
                tmp.unlink()
            except OSError:
                result["pending"].append(tmp.relative_to(media.MEDIA_ROOT).as_posix())
        remove_empty_dirs(rel, kind, files)
    finally:
        media.invalidate_scan_cache()
