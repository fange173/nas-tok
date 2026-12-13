import os

import pytest
from fastapi import HTTPException

from app import recycle


@pytest.fixture
def media(tmp_path, monkeypatch):
    base = tmp_path / "media"
    base.mkdir()
    monkeypatch.setattr(recycle.media, "MEDIA_ROOT", base)
    monkeypatch.setenv("MEDIA_TRASH_DIR", str(tmp_path / "private-bin"))
    return base


def test_quarantine_and_restore_cross_directory(media):
    album = media / "lib" / "photos"
    album.mkdir(parents=True)
    src = album / "p.jpg"
    src.write_bytes(b"original")
    ts = src.stat().st_mtime_ns
    sel = recycle.selection("lib/photos")
    with recycle.quarantine(sel["path"], sel["kind"], sel["files"]) as result:
        assert not src.exists()
    assert not album.exists()
    archive = recycle.get_archive(result["trash_id"])
    assert not archive.is_relative_to(media)
    assert len(list(recycle.list_archives())) == 1
    recycle.restore(archive)
    assert src.read_bytes() == b"original" and src.stat().st_mtime_ns == ts
    assert not archive.exists()


def test_rollback_keeps_original_and_restore_refuses_overwrite(media):
    src = media / "one.mp4"
    src.write_bytes(b"old")
    sel = recycle.selection("one.mp4")
    with pytest.raises(RuntimeError):
        with recycle.quarantine(sel["path"], sel["kind"], sel["files"]):
            raise RuntimeError("transaction failed")
    assert src.read_bytes() == b"old"
    with recycle.quarantine(sel["path"], sel["kind"], recycle.selection("one.mp4")["files"]) as result:
        pass
    src.write_bytes(b"new")
    archive = recycle.get_archive(result["trash_id"])
    with pytest.raises(HTTPException) as e:
        recycle.restore(archive)
    assert e.value.status_code == 409 and archive.exists()
    assert src.read_bytes() == b"new"


def test_archive_failure_never_removes_originals(media, monkeypatch):
    src = media / "test.jpg"
    src.write_bytes(b"abc")
    sel = recycle.selection("test.jpg")
    def fail(_):
        raise OSError("disk full")
    monkeypatch.setattr(os, "fsync", fail)
    with pytest.raises(OSError):
        with recycle.quarantine(sel["path"], sel["kind"], sel["files"]):
            pytest.fail("should not commit")
    assert src.read_bytes() == b"abc"
    assert not list(recycle.list_archives())


def test_mixed_preview_counts_only_regular_images_as_candidates(media):
    album = media / "lib" / "album"
    album.mkdir(parents=True)
    for name in ("a.jpg", "clip.mov", "notes.txt"):
        (album / name).touch()
    (album / "link.jpg").symlink_to(album / "a.jpg")
    sel = recycle.selection("lib/album")
    assert sel["counts"] == {"images": 1, "videos": 1, "other": 2}
    assert list(sel["files"]) == ["lib/album/a.jpg"]


def test_restore_sync_failure_retains_archive_and_removes_partial_output(media, monkeypatch):
    src = media / "clip.mp4"
    src.write_bytes(b"original")
    plan = recycle.selection("clip.mp4")
    with recycle.quarantine(plan["path"], plan["kind"], plan["files"]) as receipt:
        pass
    archive = recycle.get_archive(receipt["trash_id"])
    with monkeypatch.context() as m:
        def sync_failed(_):
            raise OSError("unavailable volume")
        m.setattr(recycle, "_sync_directory", sync_failed)
        with pytest.raises(OSError):
            recycle.restore(archive)
    assert archive.exists() and not src.exists()
    recycle.restore(archive)
    assert src.read_bytes() == b"original"


def test_failed_restore_audit_can_be_retried(media):
    src = media / "clip.jpg"
    src.write_bytes(b"original")
    plan = recycle.selection("clip.jpg")
    with recycle.quarantine(plan["path"], plan["kind"], plan["files"]) as receipt:
        pass
    archive = recycle.get_archive(receipt["trash_id"])
    with pytest.raises(RuntimeError):
        with recycle.restoring(archive):
            raise RuntimeError("audit commit failed")
    assert archive.exists() and not src.exists()


def test_permanent_rollback_and_mixed_album(media):
    album = media / "lib" / "photos"
    album.mkdir(parents=True)
    for name in ["a.jpg", "b.png", "c.mp4", "d.srt"]:
        (album / name).write_bytes(name.encode())
    plan = recycle.selection("lib/photos")
    with pytest.raises(RuntimeError):
        with recycle.permanent(plan["path"], plan["kind"], plan["files"]):
            raise RuntimeError("database failure")
    assert (album / "a.jpg").read_bytes() == b"a.jpg"
    assert (album / "b.png").read_bytes() == b"b.png"
    with recycle.permanent(plan["path"], plan["kind"], plan["files"]):
        pass
    assert sorted(f.name for f in album.iterdir()) == ["c.mp4", "d.srt"]


def test_invalid_retention_cannot_trigger_purge(media):
    from app import trash_policy

    root = recycle._bin()
    root.mkdir()
    config = root / "retention.json"
    config.write_text('{"days":-1}')
    with pytest.raises(HTTPException):
        trash_policy.sweep()
    assert config.read_text() == '{"days":-1}'
