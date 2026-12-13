"""后台转换的时间窗口、媒体范围和兼容策略。"""
from __future__ import annotations

import os
from datetime import timedelta
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select

from app import transcode as tc, video_handler as media
from app.auth import is_sysadmin
from app.database import Library, SessionLocal, User


class Window(BaseModel):
    weekdays: list[int] = Field(default_factory=lambda: list(range(7)), min_length=1, max_length=7)
    start: str = Field(default="01:00", pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")
    end: str = Field(default="06:00", pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")

    @model_validator(mode="after")
    def validate_days(self):
        if self.start == self.end or not set(self.weekdays) <= set(range(7)):
            raise ValueError("请选择有效的星期和不同的起止时间")
        return self


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    on_demand: bool = True
    enabled: bool = False
    automatic: bool = False
    only_new: bool = False
    profile: Literal["compatible", "hevc"] = "compatible"
    libraries: list[int] = Field(default_factory=list)
    windows: list[Window] = Field(default_factory=lambda: [Window()], min_length=1, max_length=16)
    limit_gb: float = Field(default_factory=lambda: tc.DEFAULT_MAX_BYTES / 1024**3, gt=0, le=100000)
    reserve_gb: float = Field(default=2, ge=0.1, le=100000)


def interval(windows, now):
    """以开始日为准合并跨夜、相邻或重叠时段，返回当前或下一个窗口。"""
    intervals = []
    for offset in range(-1, 9):
        day = now + timedelta(days=offset)
        for w in windows:
            if day.weekday() not in w.weekdays:
                continue
            start, end = [day.replace(hour=int(t[:2]), minute=int(t[3:]), second=0, microsecond=0)
                          for t in (w.start, w.end)]
            intervals.append((start, end if end > start else end + timedelta(days=1)))
    merged = []
    for start, end in sorted(intervals):
        if merged and merged[-1][1] >= start:
            merged[-1] = merged[-1][0], max(merged[-1][1], end)
        else:
            merged.append((start, end))
    return next(pair for pair in merged if pair[1] > now)


def classify(path, info, profile):
    video = (info or {}).get("video")
    if not video:
        return "error"
    codec = video["codec"]
    compatible = (codec == "h264" and video.get("bit_depth", 8) == 8
                  and video.get("pix_fmt") in ("yuv420p", "yuvj420p"))
    if not compatible and not (profile == "hevc" and codec == "hevc"):
        return "transcode"
    audio = info.get("audio")
    if (path.suffix.lower() in (".mp4", ".mov", ".m4v") and info.get("container") in ("mov", "mp4")
            and (codec != "hevc" or video.get("tag") == "hvc1")
            and (not audio or audio["codec"] in ("aac", "mp3"))):
        return "direct"
    return "remux"


def grants(db, user):
    allowed = media.get_user_library_ids(db, user.id)
    libs = list(db.scalars(select(Library)))
    # 历史配置可能有嵌套库，父库不能越过另一个库的边界。
    return {lib.id: (lib.path, lib.name, tuple(other.path for other in libs
                     if lib.path and other.path.startswith(lib.path + "/")))
            for lib in libs if lib.enabled and lib.id in allowed}


def access(owner):
    with SessionLocal() as db:
        user = db.get(User, owner[0])
        if not user or not user.is_active or user.username != owner[1] or not is_sysadmin(user) or user.must_change_password:
            raise PermissionError("任务账号已失效")
        return grants(db, user)


def source(rel):
    if not rel or Path(rel).is_absolute() or ".." in Path(rel).parts or "\\" in rel:
        raise FileNotFoundError("非法视频路径")
    path = media.MEDIA_ROOT / rel
    if (not path.is_relative_to(media.MEDIA_ROOT) or path.resolve() != path
            or path.suffix.lower() not in media.VIDEO_EXTENSIONS or not path.is_file()):
        raise FileNotFoundError("原片不可用")
    return path


def signature(path):
    stat = path.stat()
    return [stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size]


def eligible(task):
    try:
        allowed = access(task["owner"])
        prefix, _, nested = allowed[task["lib"]]
        rel = task["path"]
        inside = rel.startswith(prefix + "/") if prefix else "/" not in rel
        return (inside and not any(rel.startswith(p + "/") for p in nested)
                and signature(source(rel)) == task["sig"])
    except (KeyError, OSError, RuntimeError):
        return False


def candidates(allowed, selected, stop):
    """只遍历授权的启用库。默认库限根文件，子目录库递归，跳过链接。"""
    def fail(exc):
        raise exc

    for lid, (prefix, _, nested) in allowed.items():
        if selected and lid not in selected:
            continue
        root = media.MEDIA_ROOT / prefix
        if root.resolve() != root or not root.is_relative_to(media.MEDIA_ROOT) or not root.is_dir():
            raise OSError("存储库不可用")
        for base, dirs, files in os.walk(root, onerror=fail, followlinks=False):
            if stop():
                return
            dirs[:] = [d for d in dirs if prefix and not d.startswith(".") and not (Path(base) / d).is_symlink()
                       and (Path(base) / d).relative_to(media.MEDIA_ROOT).as_posix() not in nested]
            for name in files:
                if stop():
                    return
                path = Path(base) / name
                if name.startswith(".") or path.suffix.lower() not in media.VIDEO_EXTENSIONS or path.is_symlink():
                    continue
                rel = path.relative_to(media.MEDIA_ROOT).as_posix()
                try:
                    yield lid, rel, signature(source(rel))
                except FileNotFoundError:
                    continue
