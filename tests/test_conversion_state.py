"""Conversion job state without a real encoder or worker thread."""
import pytest

from app import transcode as tc


@pytest.fixture
def cache(tmp_path, monkeypatch):
    monkeypatch.setattr(tc, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(tc, "_jobs", {})
    tc.CACHE_DIR.mkdir()
    src = tmp_path / "clip.mkv"
    src.touch()
    key = tc._cache_key(src, "transcode")
    job = tc.Job(key, "transcode", tc.CACHE_DIR / f"{key}.mp4")
    tc._jobs[key] = job
    return src, job


@pytest.mark.parametrize("state", ["queued", "running"])
def test_repeat_prepare_reuses_job(cache, monkeypatch, state):
    src, job = cache
    job.status = state
    # Fail fast if code calls a lock-taking status query from the critical section.
    monkeypatch.setattr(tc, "status", lambda *_: pytest.fail("queried status while holding job lock"))
    assert tc.start(src, "transcode")["status"] == state
    assert list(tc._jobs.values()) == [job]


def test_evict_counts_kept_output_and_invalidates_done_state(cache, monkeypatch):
    src, job = cache
    job.out.write_bytes(b"a" * 60)
    job.status = "done"
    newest = tc.CACHE_DIR / "new.mp4"
    newest.write_bytes(b"b" * 60)
    monkeypatch.setattr(tc, "CACHE_MAX_BYTES", 100)
    tc._evict(keep=newest)
    assert newest.exists() and not job.out.exists()
    assert tc.status(src, "transcode")["status"] == "none"


def test_worker_io_failure_releases_queue_entry(cache, monkeypatch):
    src, job = cache
    def fail(*_):
        raise OSError("read-only cache")
    monkeypatch.setattr(tc, "_convert", fail)
    tc._run_job(job, src)
    assert tc.status(src, "transcode")["status"] == "error"
