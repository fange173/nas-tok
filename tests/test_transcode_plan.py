"""预转码时间、增量、队列、权限和缓存边界。"""
from datetime import datetime
import os
from pathlib import Path

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app import transcode as tc, transcode_plan as plan, transcode_worker as scheduler
from app.transcode_plan import Settings, Window, classify, interval
from app.transcode_worker import Worker


def test_cross_midnight_and_week_rollover():
    fri = Window(weekdays=[4], start="23:00", end="06:00")
    sat = Window(weekdays=[5], start="05:30", end="07:00")
    assert interval([fri, sat], datetime(2026, 12, 12, 1)) == (
        datetime(2026, 12, 11, 23), datetime(2026, 12, 12, 7))
    assert interval([fri, sat], datetime(2026, 12, 12, 7))[0] == datetime(2026, 12, 18, 23)
    assert interval([fri], datetime(2026, 12, 11, 23))[0] == datetime(2026, 12, 11, 23)


@pytest.mark.parametrize("field", [dict(start="25:00"), dict(end="01:00"), dict(weekdays=[-1]), dict(weekdays=[])])
def test_invalid_windows(field):
    with pytest.raises(ValidationError):
        Window(**field)


def probe(codec="h264", audio="aac"):
    return {"video": {"codec": codec, "pix_fmt": "yuv420p", "tag": "hvc1"},
            "container": "mov", "audio": {"codec": audio}, "duration": 2}


def test_plans():
    src = Path("movie.mp4")
    assert classify(src, probe(), "compatible") == "direct"
    assert classify(src, probe(audio="dts"), "compatible") == "remux"
    assert classify(Path("movie.mkv"), probe(), "compatible") == "remux"
    assert classify(src, probe("hevc"), "compatible") == "transcode"
    assert classify(src, probe("hevc"), "hevc") == "direct"
    assert classify(src, probe("mpeg4"), "hevc") == "transcode"
    assert classify(src, None, "compatible") == "error"
    info = probe()
    info["video"]["bit_depth"] = 10
    assert classify(src, info, "compatible") == "transcode"


@pytest.fixture
def work(tmp_path, monkeypatch):
    root = tmp_path / "media"
    (root / "a").mkdir(parents=True)
    (root / "a" / "private").mkdir()
    (root / "a/private/hidden.mkv").write_bytes(b"private")
    (root / "a/link.mkv").symlink_to(root / "a/private/hidden.mkv")
    (root / "a/linkdir").symlink_to(root / "a/private")
    (root / "ignored.mkv").write_bytes(b"other")
    src = root / "a/gltest_old.mkv"
    src.write_bytes(b"original")
    os.utime(src, (1000, 1000))
    monkeypatch.setattr(tc, "CACHE_DIR", tmp_path / "cache")
    tc.CACHE_DIR.mkdir()
    monkeypatch.setattr(tc, "_jobs", {})
    monkeypatch.setattr(tc, "ON_DEMAND", True)
    monkeypatch.setattr(tc, "CACHE_MAX_BYTES", 1024**3)
    monkeypatch.setattr(tc, "RESERVE_BYTES", 1)
    monkeypatch.setattr(tc, "available", lambda: True)
    monkeypatch.setattr(tc, "probe", lambda path: probe())
    monkeypatch.setattr(plan.media, "MEDIA_ROOT", root)
    allowed = {1: ("a", "A", ("a/private",))}
    monkeypatch.setattr(plan, "access", lambda owner: allowed)
    monkeypatch.setattr(scheduler, "access", lambda owner: allowed)
    worker = Worker()
    worker.configure(Settings(enabled=True), [1, "admin"])
    return worker, src, allowed


def test_manual_preview_scope_and_restore(work):
    worker, src, allowed = work
    worker.control("scan", worker.owner, [1])
    worker.tick()
    assert not worker.tasks
    assert [t["path"] for t in worker.preview["items"]] == ["a/gltest_old.mkv"]
    with pytest.raises(HTTPException):
        worker.control("now", worker.owner, token="unknown")
    worker.control("schedule", worker.owner, token=worker.preview["token"])
    t = worker.tasks["a/gltest_old.mkv"]
    assert not t["immediate"] and plan.eligible(t)
    t["state"] = "running"
    worker.save()
    restarted = Worker()
    restarted.restore()
    assert restarted.tasks[t["path"]]["state"] == "queued"
    allowed.clear()
    assert not plan.eligible(t)
    assert src.read_bytes() == b"original"


def test_baseline_then_new_and_changed_without_eviction_loop(work, monkeypatch):
    worker, src, _ = work
    worker.configure(Settings(enabled=True, automatic=True, only_new=True), worker.owner)
    worker.tick()
    assert not worker.tasks and list(worker.index) == ["a/gltest_old.mkv"]
    monkeypatch.setattr(scheduler, "interval", lambda windows, now: (datetime(2020, 1, 1), datetime(2099, 1, 1)))
    new = src.with_name("new.mkv")
    new.write_bytes(b"new")
    os.utime(new, (100, 100))
    worker.scan(worker.owner, [], "auto")
    assert list(worker.tasks) == ["a/new.mkv"]
    worker.control("cancel", worker.owner)
    worker.scan(worker.owner, [], "auto")
    assert worker.tasks["a/new.mkv"]["state"] == "cancelled"
    src.write_bytes(b"changed")
    worker.scan(worker.owner, [], "auto")
    assert worker.summary["unstable"] == 1
    os.utime(src, (101, 101))
    worker.scan(worker.owner, [], "auto")
    assert worker.tasks["a/gltest_old.mkv"]["state"] == "queued"
    assert worker.summary["unchanged"] == 1


def test_priority_promotes_existing_and_yields_other(work, monkeypatch):
    worker, src, _ = work
    monkeypatch.setattr(tc.threading.Thread, "start", lambda self: None)
    tc.start(src, "transcode", guard=lambda: True)
    job = next(iter(tc._jobs.values()))
    tc.start(src, "transcode")
    assert not job.background and len(tc._jobs) == 1
    tc.interrupt(job.key)
    assert not job.interrupted
    job.background = True
    tc.start(src.parent.parent / "ignored.mkv", "transcode")
    assert job.interrupted == "点播优先"


def test_source_replaced_during_encode_and_failed_hardware_fallback(work, monkeypatch):
    _, src, _ = work
    key = tc._cache_key(src, "transcode")
    job = tc.Job(key, "transcode", tc.CACHE_DIR / (key + ".mp4"))
    monkeypatch.setattr(tc, "_commands", lambda *args: [("hw", ["hw"]), ("cpu", ["cpu"])])

    def encode(job, argv, duration, tmp):
        if argv == ["hw"]:
            return 1, "hardware unavailable"
        tmp.write_bytes(b"result")
        src.write_bytes(b"replaced file")
        return 0, ""

    monkeypatch.setattr(tc, "_encode", encode)
    tc._run_job(job, src)
    assert job.status == "error" and job.encoder == "cpu"
    assert not job.out.exists() and not list(tc.CACHE_DIR.glob("*.part.mp4"))


def test_limits_pause_retry_and_cancel(work, monkeypatch):
    worker, src, allowed = work
    worker.scan(worker.owner, [], "manual")
    worker.control("now", worker.owner, token=worker.preview["token"])
    task = next(iter(worker.tasks.values()))
    monkeypatch.setattr(tc, "CACHE_MAX_BYTES", 1)
    assert worker.tick() == 30 and "缓存" in worker.notice
    assert task["state"] == "queued" and not tc._jobs
    worker.control("pause", worker.owner)
    monkeypatch.setattr(tc, "CACHE_MAX_BYTES", 1024**3)
    assert worker.tick() == 30
    worker.control("resume", worker.owner)
    monkeypatch.setattr(tc, "RESERVE_BYTES", 10**18)
    assert worker.tick() == 30 and "磁盘" in worker.notice
    monkeypatch.setattr(tc, "RESERVE_BYTES", 1)
    monkeypatch.setattr(tc.threading.Thread, "start", lambda self: None)
    for attempt in range(3):
        task["retry_at"] = 0
        worker.tick()
        job = tc._jobs[task["key"]]
        job.status = "error"
        worker.tick()
    assert task["state"] == "error"
    worker.control("retry", worker.owner)
    assert task["state"] == "queued"
    worker.control("cancel", worker.owner)
    assert task["state"] == "cancelled"


def test_cache_probe_does_not_touch_or_consume_other_files(work):
    _, src, _ = work
    result = tc.CACHE_DIR / (tc._cache_key(src, "remux") + ".mp4")
    result.write_bytes(b"ok")
    os.utime(result, (100, 100))
    (tc.CACHE_DIR / "keep.mp4").write_bytes(b"not managed")
    (tc.CACHE_DIR / ("1" * 40 + ".mp4")).symlink_to(src)
    assert tc.status(src, "remux")["status"] == "done"
    assert result.stat().st_atime == 100
    assert list(tc.outputs()) == [result]


def test_schedule_waits_for_window_then_accepts_immediate_override(work, monkeypatch):
    worker, src, _ = work
    monkeypatch.setattr(scheduler, "interval", lambda windows, now: (datetime(2099, 1, 1), datetime(2099, 1, 2)))
    worker.scan(worker.owner, [], "manual")
    preview = worker.preview
    worker.control("schedule", worker.owner, token=preview["token"])
    worker.tick()
    assert not tc._jobs
    worker.enqueue(preview["items"], True)
    monkeypatch.setattr(tc.threading.Thread, "start", lambda self: None)
    worker.tick()
    assert len(tc._jobs) == 1
    task = next(iter(worker.tasks.values()))
    tc.start(src, task["mode"])
    worker.control("pause", worker.owner)
    assert not tc._jobs[task["key"]].interrupted


def test_background_wont_evict_cached_output(work, monkeypatch):
    _, src, _ = work
    key = tc._cache_key(src, "remux")
    job = tc.Job(key, "remux", tc.CACHE_DIR / (key + ".mp4"), background=True)
    prior = tc.CACHE_DIR / ("a" * 40 + ".mp4")
    prior.write_bytes(b"cached")
    monkeypatch.setattr(tc, "CACHE_MAX_BYTES", 8)

    def encode(job, argv, duration, tmp):
        tmp.write_bytes(b"too large")
        return 0, ""

    monkeypatch.setattr(tc, "_encode", encode)
    tc._run_job(job, src)
    assert job.status == "error" and job.interrupted in scheduler.SPACE_ERRORS
    assert not job.out.exists() and prior.read_bytes() == b"cached"


def test_publish_rechecks_library_permission(work, monkeypatch):
    worker, src, allowed = work
    worker.scan(worker.owner, [], "manual")
    task = worker.preview["items"][0]
    job = tc.Job(task["key"], "remux", tc.CACHE_DIR / (task["key"] + ".mp4"), guard=lambda: plan.eligible(task))

    def encode(job, argv, duration, tmp):
        tmp.write_bytes(b"ok")
        allowed.clear()
        return 0, ""

    monkeypatch.setattr(tc, "_encode", encode)
    tc._run_job(job, src)
    assert job.status == "error" and not job.out.exists()


def test_scan_preserves_partial_results_at_end_of_window(work, monkeypatch):
    worker, src, _ = work
    another = src.with_name("other.mkv")
    another.write_bytes(b"another")
    os.utime(another, (100, 100))
    clock = iter([datetime(2026, 12, 14, 5, 58), datetime(2026, 12, 14, 5, 59),
                  datetime(2026, 12, 14, 6, 0)])

    class Clock:
        @staticmethod
        def now():
            return next(clock)

    monkeypatch.setattr(scheduler, "datetime", Clock)
    worker.scan(worker.owner, [], "auto")
    assert len(worker.index) == len(worker.tasks) == worker.summary["deferred"] == 1


def test_settings_save_failure_does_not_activate_background(work, monkeypatch):
    worker, _, _ = work

    def fail():
        raise OSError("no space")

    monkeypatch.setattr(worker, "save", fail)
    with pytest.raises(HTTPException) as ex:
        with worker.edit():
            worker.configure(Settings(automatic=True, on_demand=False, enabled=True), worker.owner)
    assert ex.value.status_code == 503
    assert not worker.settings.automatic and tc.ON_DEMAND


def test_automatic_scan_not_repeated_until_due(work, monkeypatch):
    worker, _, _ = work
    worker.configure(Settings(enabled=True, automatic=True), worker.owner)
    monkeypatch.setattr(scheduler, "interval", lambda windows, now: (datetime(2020, 1, 1), datetime(2099, 1, 1)))
    worker.tick()
    assert worker.summary["remux"] == 1
    worker.control("cancel", worker.owner)
    calls = []
    monkeypatch.setattr(worker, "scan", lambda *args: calls.append(args))
    worker.tick()
    assert not calls
    worker.last_scan -= 1801
    worker.tick()
    assert len(calls) == 1


def test_oversize_job_does_not_block_smaller_one(work, monkeypatch):
    worker, src, _ = work
    src.with_name("smaller.mkv").write_bytes(b"small")
    worker.scan(worker.owner, [], "manual")
    worker.control("now", worker.owner, token=worker.preview["token"])
    large, small = worker.tasks.values()
    large["estimate"] = 2 * tc.CACHE_MAX_BYTES
    monkeypatch.setattr(tc.threading.Thread, "start", lambda self: None)
    worker.tick()
    assert small["state"] == "running" and large["state"] == "queued"
