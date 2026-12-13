"""API 级核心链路:安全响应头、登录限流、标签权限边界、改名级联。

与 test_frontend_routes.py 同一约定:fixture 内建独立内存库 + importlib.reload 重建 app 模块,
依赖注入替换 get_db,避免模块级单例污染。
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


@pytest.fixture()
def web(tmp_path, monkeypatch):
    root = tmp_path / "media"
    root.mkdir()
    (root / "clip.mp4").write_bytes(b"fake-video")
    monkeypatch.setenv("MEDIA_ROOT", str(root))
    monkeypatch.setenv("SECRET_KEY", "test-secret-key-with-enough-length-32")

    import importlib
    import app.database as database
    import app.video_handler as vh
    import app.auth as auth
    import app.admin as admin
    import app.share as share
    import app.main as main_mod

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    database.Base.metadata.create_all(bind=engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False)

    importlib.reload(vh)
    vh.MEDIA_ROOT = root.resolve()
    importlib.reload(auth)
    importlib.reload(admin)
    importlib.reload(share)
    importlib.reload(main_mod)

    def override_get_db():
        db = Session()
        try:
            yield db
        finally:
            db.close()

    main_mod.app.dependency_overrides[database.get_db] = override_get_db

    db = Session()
    admin_user = database.User(
        username="admin",
        password_hash=database.User.hash_password("admin123"),
        role="sysadmin",
        is_active=True,
        must_change_password=False,
    )
    db.add(admin_user)
    db.add(database.Library(name="默认库", path="", enabled=True))
    db.flush()
    # 与 init_db 一致:内置超管拥有全部存储库
    default_lib = db.query(database.Library).filter_by(name="默认库").one()
    db.add(database.UserLibrary(user_id=admin_user.id, library_id=default_lib.id))
    db.commit()
    db.close()

    from fastapi.testclient import TestClient

    client = TestClient(main_mod.app)
    yield {
        "client": client,
        "root": root,
        "main": main_mod,
        "database": database,
        "auth": auth,
        "session": Session,
    }
    main_mod.app.dependency_overrides.clear()


def _login(client, username="admin", password="admin123") -> None:
    r = client.post("/api/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text


def test_security_headers_present(web):
    r = web["client"].get("/api/health")
    assert r.status_code == 200
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert r.headers["X-Frame-Options"] == "DENY"
    assert r.headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
    assert "Permissions-Policy" in r.headers
    csp = r.headers["Content-Security-Policy"]
    assert "script-src 'self'" in csp, "全部 JS 已外置,CSP 必须收 script-src"
    assert "frame-ancestors 'none'" in csp


def test_login_rate_limit_locks_after_max_failures(web):
    client = web["client"]
    for _ in range(auth_max := 8):
        r = client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
        assert r.status_code == 401
    # 超限后连正确密码也被 429
    r = client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
    assert r.status_code == 429
    assert auth_max


def test_tag_permission_boundaries(web):
    """无库用户读/写标记 403;管理员打标后,tagged/tag_id 过滤生效;外部 tag_id 400。"""
    client = web["client"]
    _login(client)

    # 建一个普通用户(默认无库)
    r = client.post("/api/admin/users", json={"username": "viewer", "password": "viewer123", "role": "user"})
    assert r.status_code == 201, r.text

    # 管理员建标记并打到 clip.mp4
    r = client.post("/api/tags", json={"name": "精选"})
    tag_id = r.json()["id"]
    r = client.put("/api/videos/tags", json={"path": "clip.mp4", "tag_ids": [tag_id]})
    assert r.status_code == 200, r.text

    # 外部/不存在的 tag_id → 400
    r = client.put("/api/videos/tags", json={"path": "clip.mp4", "tag_ids": [999999]})
    assert r.status_code == 400

    # tagged / tag_id 过滤可见
    r = client.get("/api/videos/list", params={"tagged": "true", "refresh": "true"})
    assert [it["path"] for it in r.json()["items"]] == ["clip.mp4"]
    r = client.get("/api/videos/list", params={"tag_id": tag_id, "refresh": "true"})
    assert r.json()["tag_name"] == "精选"

    # 普通用户:无库 → 读/写 403
    from fastapi.testclient import TestClient

    vc = TestClient(web["main"].app)
    _login(vc, "viewer", "viewer123")
    assert vc.get("/api/videos/tags", params={"path": "clip.mp4"}).status_code == 403
    assert vc.put("/api/videos/tags", json={"path": "clip.mp4", "tag_ids": []}).status_code == 403


def test_rename_cascades_favorite_tag_and_share(web):
    """改名后 favorites/video_tag_assignments/share_links 的 video_path 同步。"""
    client = web["client"]
    _login(client)

    client.post("/api/favorites", json={"path": "clip.mp4"})
    tag_id = client.post("/api/tags", json={"name": "稍后"}).json()["id"]
    client.put("/api/videos/tags", json={"path": "clip.mp4", "tag_ids": [tag_id]})
    r = client.post("/api/shares", json={"path": "clip.mp4"})
    assert r.status_code == 201, r.text

    r = client.put("/api/videos/edit", json={"old_path": "clip.mp4", "new_name": "clip_new.mp4"})
    assert r.status_code == 200, r.text
    assert r.json()["path"] == "clip_new.mp4"
    assert (web["root"] / "clip_new.mp4").is_file()

    favs = client.get("/api/favorites").json()["items"]
    assert [f["path"] for f in favs] == ["clip_new.mp4"]

    tags = client.get("/api/videos/tags", params={"path": "clip_new.mp4"}).json()["items"]
    assert [t["id"] for t in tags if t["assigned"]] == [tag_id]

    # 分享仍有效且指向新路径
    shares = client.get("/api/admin/shares").json()["items"]
    assert shares and shares[0]["path"] == "clip_new.mp4"
    token = shares[0]["token"]
    r = client.get(f"/api/share/{token}")
    assert r.status_code == 200

    # 数据库层复核(防 API 表象)
    Session = web["session"]
    db = Session()
    try:
        from app.database import Favorite, ShareLink, VideoTagAssignment

        assert db.query(Favorite).one().video_path == "clip_new.mp4"
        assert db.query(VideoTagAssignment).one().video_path == "clip_new.mp4"
        assert db.query(ShareLink).one().video_path == "clip_new.mp4"
    finally:
        db.close()


def test_favorites_and_tag_filter_intersect(web):
    """喜欢页 + 标记筛选 = 交集（此前标记过滤会覆盖收藏过滤，显示全部带标视频）。"""
    client = web["client"]
    _login(client)

    (web["root"] / "b.mp4").write_bytes(b"fake-video-2")
    client.get("/api/videos/list", params={"refresh": "true"})

    # 只收藏 clip.mp4，但两个视频都打同一个标记
    client.post("/api/favorites", json={"path": "clip.mp4"})
    tag_id = client.post("/api/tags", json={"name": "测试"}).json()["id"]
    client.put("/api/videos/tags", json={"path": "clip.mp4", "tag_ids": [tag_id]})
    client.put("/api/videos/tags", json={"path": "b.mp4", "tag_ids": [tag_id]})

    r = client.get("/api/videos/list", params={"favorites": "true", "tag_id": tag_id, "refresh": "true"})
    assert r.status_code == 200
    assert [it["path"] for it in r.json()["items"]] == ["clip.mp4"]


def test_change_password_preserves_session_length(web):
    """未勾「记住登录」的 24h 会话，改密后刷新的 token 仍是短期会话，而非被延长成 10 年。"""
    client = web["client"]
    _login(client)  # 不带 remember

    import jwt as pyjwt

    def token_exp_remaining_hours():
        token = client.cookies.get("nastok_token")
        assert token, "改密后应刷新 cookie"
        data = pyjwt.decode(token, web["auth"].SECRET_KEY, algorithms=["HS256"])
        from datetime import datetime, timezone

        exp = datetime.fromtimestamp(int(data["exp"]), tz=timezone.utc)
        return (exp - datetime.now(timezone.utc)).total_seconds() / 3600

    assert token_exp_remaining_hours() <= 25
    r = client.post(
        "/api/auth/change-password",
        json={"old_password": "admin123", "new_password": "new-pass-456"},
    )
    assert r.status_code == 200, r.text
    remaining = token_exp_remaining_hours()
    assert remaining <= 25, f"改密后 token 有效期应保持 ~24h，实际 {remaining:.0f}h"


def test_delete_user_cleans_favorites(web):
    """删除用户须一并清理其收藏（此前 favorites 成为孤儿数据永久残留）。"""
    client = web["client"]
    _login(client)

    r = client.post("/api/admin/users", json={"username": "favuser", "password": "favuser123", "role": "user"})
    assert r.status_code == 201, r.text
    uid = r.json()["id"]

    from fastapi.testclient import TestClient

    Session = web["session"]
    db = Session()
    try:
        from app.database import Library, UserLibrary

        lib = db.query(Library).filter_by(name="默认库").one()
        db.add(UserLibrary(user_id=uid, library_id=lib.id))
        db.commit()
    finally:
        db.close()

    uc = TestClient(web["main"].app)
    _login(uc, "favuser", "favuser123")
    assert uc.post("/api/favorites", json={"path": "clip.mp4"}).status_code == 200

    Session = web["session"]
    db = Session()
    try:
        from app.database import Favorite

        assert db.query(Favorite).filter_by(user_id=uid).count() == 1
        r = client.delete(f"/api/admin/users/{uid}")
        assert r.status_code == 200, r.text
        assert db.query(Favorite).filter_by(user_id=uid).count() == 0, "删除用户后收藏应被清理"
    finally:
        db.close()


def test_js_modules_served_no_cache(web):
    """JS 子模块无版本号，必须 no-cache 防止浏览器启发式缓存造成新旧模块混跑；
    同时保留 304 协商（继承 StaticFiles），回源校验不重复下载。"""
    client = web["client"]
    r = client.get("/static/js/main.js")
    assert r.status_code == 200
    assert "no-cache" in r.headers.get("Cache-Control", "")
    # ETag 协商命中 → 304（且同样带 no-cache）
    r2 = client.get("/static/js/main.js", headers={"If-None-Match": r.headers["ETag"]})
    assert r2.status_code == 304
    assert "no-cache" in r2.headers.get("Cache-Control", "")
    # 越界/不存在一律 404
    assert client.get("/static/js/nope.js").status_code == 404
    assert client.get("/static/js/..%2F..%2Fauth.py").status_code == 404


def test_pwa_routes_and_spa_links(web):
    """PWA 契约:manifest/sw.js 可访问且头正确;SPA 已挂 manifest/icon/SW 注册。"""
    client = web["client"]

    m = client.get("/static/manifest.webmanifest")
    assert m.status_code == 200
    assert m.headers["Content-Type"].startswith("application/manifest+json")
    body = m.json()
    assert body["display"] == "standalone"
    assert body["icons"], "manifest 缺 icons"
    assert body["start_url"] == "/"

    sw = client.get("/static/sw.js")
    assert sw.status_code == 200
    assert sw.headers["Service-Worker-Allowed"] == "/"
    assert "no-cache" in sw.headers["Cache-Control"]
    assert "/api/" in sw.text  # SW 必须显式放行 API/流

    html = client.get("/").text
    assert '/static/manifest.webmanifest' in html
    assert '/static/icon.svg' in html
    # SW 注册逻辑在入口模块内(内联脚本已随模块化拆分移除)
    js = client.get("/static/js/main.js")
    assert js.status_code == 200
    assert "/static/sw.js" in js.text


def test_user_settings_roundtrip(web):
    """逐用户设置:DEFAULT '{}' → PUT 合并 → GET 取回;未登录 401。"""
    client = web["client"]
    dbmod = web["database"]

    # 未登录访问返回 401
    assert client.get("/api/auth/settings").status_code == 401

    _login(client)

    # 初始为空对象
    r = client.get("/api/auth/settings")
    assert r.status_code == 200
    assert r.json()["settings"] == {}

    # PUT 单键更新(服务端合并)
    r = client.put("/api/auth/settings", json={"settings": {"immersive_mobile": False}})
    assert r.status_code == 200
    assert r.json()["settings"] == {"immersive_mobile": False}

    # 再 PUT 追加另一键
    r = client.put("/api/auth/settings", json={"settings": {"resume_playback": True}})
    assert r.json()["settings"] == {"immersive_mobile": False, "resume_playback": True}

    # GET 读回完整对象
    r = client.get("/api/auth/settings")
    assert r.status_code == 200
    assert r.json()["settings"] == {"immersive_mobile": False, "resume_playback": True}

def test_preview_reports_shares_and_restore_refuses_active_share(web, tmp_path, monkeypatch):
    """回收区只对有权限的管理员可见；恢复不会重新公开内容。"""
    from app import recycle
    client = web["client"]
    monkeypatch.setenv("MEDIA_TRASH_DIR", str(tmp_path / "private-bin"))
    _login(client)
    media_path = "clip.mp4"
    assert client.post("/api/shares", json={"path": media_path}).status_code == 201
    preview = client.get("/api/videos/delete-preview", params={"path": media_path})
    assert preview.status_code == 200
    assert preview.json()["shares"] == preview.json()["videos"] == 1
    plan = recycle.selection(media_path)
    with recycle.quarantine(media_path, "file", plan["files"]) as receipt:
        pass
    ids = [r["id"] for r in client.get("/api/media-trash").json()["items"]]
    assert receipt["trash_id"] in ids
    url = "/api/media-trash/" + receipt["trash_id"] + "/restore"
    assert client.post(url).status_code == 409
    assert not (web["root"] / media_path).exists()
    assert client.request("DELETE", "/api/shares", json={"path": media_path}).status_code == 200
    assert client.post(url).status_code == 200
    assert (web["root"] / media_path).read_bytes() == b"fake-video"


def test_recycle_requires_fresh_preview_and_keeps_old_links_inactive(web, tmp_path, monkeypatch):
    from app.database import Favorite, ShareLink
    from fastapi.testclient import TestClient

    c = web["client"]
    path = "clip.mp4"
    source = web["root"] / path
    monkeypatch.setenv("MEDIA_TRASH_DIR", str(tmp_path / "private-bin"))
    assert TestClient(web["main"].app).get("/api/media-trash").status_code == 401
    _login(c)
    assert c.post("/api/favorites", json={"path": path}).status_code == 200
    assert c.post("/api/shares", json={"path": path}).status_code == 201
    params = {"path": path}
    prepare = lambda: c.get("/api/videos/delete-preview", params=params).json()
    delete_media = lambda body: c.request("DELETE", "/api/videos/delete", json=body)
    assert delete_media(params).status_code == 428
    before = prepare()
    source.write_bytes(b"updated video")
    assert delete_media({**params, "revision": before["revision"]}).status_code == 409
    assert source.read_bytes() == b"updated video"
    current = prepare()
    assert current["selected"] == 1 and current["shares"] == 1 and current["other"] == 0
    receipt = delete_media({**params, "revision": current["revision"]})
    assert receipt.status_code == 200 and not source.exists()
    with web["session"]() as db:
        assert db.query(Favorite).count() == 0
        assert not db.query(ShareLink).one().is_active
    restored = c.post("/api/media-trash/" + receipt.json()["trash_id"] + "/restore")
    assert restored.status_code == 200 and source.read_bytes() == b"updated video"
    with web["session"]() as db:
        assert not db.query(ShareLink).one().is_active


def test_batch_rename_conflict_keeps_database_paths(web):
    from app.database import Favorite, Library, ShareLink, User, UserLibrary
    from app.video_handler import invalidate_media_access_cache

    c = web["client"]
    _login(c)
    album = web["root"] / "photos" / "trip"
    album.mkdir(parents=True)
    for name in ("first.jpg", "second.jpg", "taken.jpg"):
        (album / name).write_bytes(name.encode())
    with web["session"]() as db:
        lib = Library(name="Photos", path="photos", enabled=True)
        db.add(lib)
        db.flush()
        db.add(UserLibrary(user_id=db.query(User).filter_by(username="admin").one().id, library_id=lib.id))
        db.commit()
    invalidate_media_access_cache()
    path = "photos/trip/first.jpg"
    assert c.post("/api/favorites", json={"path": path}).status_code == 200
    assert c.post("/api/shares", json={"path": path}).status_code == 201
    req = {"album_path": "photos/trip", "renames": [
        {"old_name": "first.jpg", "new_name": "new.jpg"},
        {"old_name": "second.jpg", "new_name": "taken.jpg"}]}
    assert c.put("/api/albums/images", json=req).status_code == 409
    assert (album / "first.jpg").read_bytes() == b"first.jpg" and not (album / "new.jpg").exists()
    with web["session"]() as db:
        assert db.query(Favorite).one().video_path == path
        assert db.query(ShareLink).one().video_path == path


def test_mixed_album_preserves_video_sidecars_shares_and_tags(web, tmp_path, monkeypatch):
    from app.database import Favorite, Library, ShareLink, User, UserLibrary, VideoTagAssignment
    from app.video_handler import invalidate_media_access_cache

    c = web["client"]
    _login(c)
    monkeypatch.setenv("MEDIA_TRASH_DIR", str(tmp_path / "bin"))
    album = web["root"] / "photos" / "trip"
    (album / "day").mkdir(parents=True)
    originals = {"still.jpg": b"still", "day/other.png": b"nested", "movie.mp4": b"movie",
                 "movie.srt": b"subtitles", "notes.txt": b"notes"}
    for name, data in originals.items():
        (album / name).write_bytes(data)
    with web["session"]() as db:
        lib = Library(name="Photos", path="photos", enabled=True)
        db.add(lib)
        db.flush()
        db.add(UserLibrary(user_id=db.query(User).filter_by(username="admin").one().id, library_id=lib.id))
        db.commit()
    invalidate_media_access_cache()
    group = "photos/trip"
    video, photo = group + "/movie.mp4", group + "/day/other.png"
    tag = c.post("/api/tags", json={"name": "旅行"}).json()["id"]
    for name in (group, video, photo):
        assert c.post("/api/shares", json={"path": name}).status_code == 201
        assert c.post("/api/favorites", json={"path": name}).status_code == 200
        assert c.put("/api/videos/tags", json={"path": name, "tag_ids": [tag]}).status_code == 200
    p = c.get("/api/videos/delete-preview", params={"path": group}).json()
    assert [p[k] for k in ("images", "videos", "other", "selected", "shares")] == [2, 1, 2, 2, 2]
    receipt = c.request("DELETE", "/api/videos/delete", json={"path": group, "revision": p["revision"]})
    assert receipt.status_code == 200
    for name in ("still.jpg", "day/other.png"):
        assert not (album / name).exists()
    for name in ("movie.mp4", "movie.srt", "notes.txt"):
        assert (album / name).read_bytes() == originals[name]
    with web["session"]() as db:
        assert {f.video_path for f in db.query(Favorite)} == {video}
        assert {t.video_path for t in db.query(VideoTagAssignment)} == {video}
        assert {s.video_path for s in db.query(ShareLink).filter_by(is_active=True)} == {video}
    # 模拟部分恢复已落盘：重试不能覆盖同名原件，仍应补回缺失的照片。
    (album / "still.jpg").write_bytes(originals["still.jpg"])
    before = (album / "still.jpg").stat().st_ino
    url = "/api/media-trash/" + receipt.json()["trash_id"] + "/restore"
    assert c.post(url).status_code == 200
    assert (album / "still.jpg").stat().st_ino == before
    assert {n: (album / n).read_bytes() for n in originals} == originals
    with web["session"]() as db:
        assert {s.video_path for s in db.query(ShareLink).filter_by(is_active=True)} == {video}


@pytest.fixture()
def trash_web(web, tmp_path, monkeypatch):
    from app import trash_policy

    monkeypatch.setenv("MEDIA_TRASH_DIR", str(tmp_path / "private-bin"))
    monkeypatch.setattr(trash_policy, "SessionLocal", web["session"])
    _login(web["client"])
    return web


def _recycle_clip(c, path="clip.mp4"):
    preview = c.get("/api/videos/delete-preview", params={"path": path}).json()
    response = c.request("DELETE", "/api/videos/delete", json={"path": path, "revision": preview["revision"]})
    assert response.status_code == 200, response.text
    return response.json()["trash_id"]


def test_permanent_requires_separate_confirmation_and_revision(trash_web):
    c = trash_web["client"]
    source = trash_web["root"] / "clip.mp4"
    assert c.post("/api/favorites", json={"path": source.name}).status_code == 200
    p = c.get("/api/videos/delete-preview", params={"path": source.name}).json()
    body = dict(path=source.name, permanent=True, revision=p["revision"])
    url = "/api/videos/delete"
    assert c.request("DELETE", url, json=body).status_code == 428
    body["confirm"] = True
    assert c.request("DELETE", url, json=body).status_code == 409
    body["revision"] = p["permanent_revision"]
    source.write_bytes(b"changed")
    assert c.request("DELETE", url, json=body).status_code == 409
    body["revision"] = c.get(url + "-preview", params={"path": source.name}).json()["permanent_revision"]
    assert c.request("DELETE", url, json=body).json()["pending"] == []
    assert not source.exists() and not list(source.parent.glob("*.pending"))
    assert not c.get("/api/media-trash").json()["items"]
    with trash_web["session"]() as db:
        assert not db.query(trash_web["database"].Favorite).count()
        assert db.query(trash_web["database"].AuditLog).filter_by(action="delete").count() == 1


def test_staff_cannot_purge_or_change_policy(trash_web):
    from app.database import User, UserLibrary
    from app.video_handler import invalidate_media_access_cache

    with trash_web["session"]() as db:
        staff = User(username="gltest_staff", role="admin", password_hash=User.hash_password("admin123"),
                     is_active=True, must_change_password=False)
        db.add(staff)
        db.flush()
        db.add(UserLibrary(user_id=staff.id, library_id=db.query(UserLibrary).first().library_id))
        db.commit()
    invalidate_media_access_cache()
    c = trash_web["client"]
    _login(c, "gltest_staff")
    p = c.get("/api/videos/delete-preview", params={"path": "clip.mp4"}).json()
    assert "permanent_revision" not in p
    assert c.request("DELETE", "/api/videos/delete", json=dict(path="clip.mp4", revision=p["revision"],
                                                               permanent=True, confirm=True)).status_code == 403
    item = _recycle_clip(c)
    listing = c.get("/api/media-trash").json()
    assert c.post("/api/media-trash/purge", json=dict(item_id=item, revision=listing["revision"],
                                                       confirm=True)).status_code == 403
    assert c.post("/api/media-trash/retention", json={"days": 7}).status_code == 403
    assert c.post(f"/api/media-trash/{item}/restore").status_code == 200


def test_purge_rejects_changed_list_and_preserves_new_items(trash_web):
    c = trash_web["client"]
    first = _recycle_clip(c)
    url = "/api/media-trash"
    body = dict(item_id="all", revision=c.get(url).json()["revision"], confirm=True)
    (trash_web["root"] / "two.jpg").write_bytes(b"photo")
    second = _recycle_clip(c, "two.jpg")
    assert c.post(url + "/purge", json=body).status_code == 409
    listing = c.get(url).json()
    assert len(listing["items"]) == 2
    body.update(revision=listing["revision"], item_id=first)
    assert c.post(url + "/purge", json=body).json()["removed"] == 1
    listing = c.get(url).json()
    assert [i["id"] for i in listing["items"]] == [second]
    body.update(revision=listing["revision"], item_id="all")
    assert c.post(url + "/purge", json=body).json()["removed"] == 1
    assert not c.get(url).json()["items"]


def test_retention_upgrade_grace_preview_never_and_expiry(trash_web, monkeypatch):
    from datetime import timedelta
    from app import trash_policy as policy, recycle

    c = trash_web["client"]
    source = trash_web["root"] / "clip.mp4"
    with recycle.quarantine(source.name, "file", {source.name: recycle.signature(source)}):
        pass
    start = policy.now() + timedelta(days=90)
    monkeypatch.setattr(policy, "now", lambda: start)
    policy.sweep()
    listing = c.get("/api/media-trash").json()
    assert listing["days"] == listing["items"][0]["remaining"] == 30
    monkeypatch.setattr(policy, "now", lambda: start + timedelta(days=28))
    assert c.get("/api/media-trash").json()["items"][0]["remaining"] == 2
    url = "/api/media-trash/retention"
    assert c.post(url, json={"days": 1}).status_code == 422
    preview = c.post(url, json={"days": 7}).json()
    assert preview["expired"] == preview["count"] == 1 and preview["expired_bytes"] > 0
    assert c.post(url, json={"days": 0, "revision": preview["revision"]}).status_code == 409
    for days in (0, 30):
        rev = c.post(url, json={"days": days}).json()["revision"]
        assert c.post(url, json={"days": days, "revision": rev}).json()["days"] == days
        monkeypatch.setattr(policy, "now", lambda: start + timedelta(days=30))
        policy.sweep()
        assert len(c.get("/api/media-trash").json()["items"]) == (1 if days == 0 else 0)
    with trash_web["session"]() as db:
        assert db.query(trash_web["database"].AuditLog).filter_by(username="system", action="delete").count() == 1


def test_archive_survives_audit_commit_failure(trash_web, monkeypatch):
    from app import trash_policy, recycle

    item = _recycle_clip(trash_web["client"])
    rows = trash_policy.inventory(trash_policy.policy())
    with trash_web["session"]() as db:
        def fail():
            raise RuntimeError("audit unavailable")

        monkeypatch.setattr(db, "commit", fail)
        with pytest.raises(RuntimeError):
            trash_policy.purge(db, rows)
    assert recycle.get_archive(item).is_file()
    assert not list(recycle._bin().glob("*.purging"))


@pytest.fixture()
def conversions(web, tmp_path, monkeypatch):
    from app import transcode as tc, transcode_plan
    from app.transcode_worker import Worker

    monkeypatch.setattr(tc, "CACHE_DIR", tmp_path / "conversion")
    monkeypatch.setattr(tc, "_jobs", {})
    monkeypatch.setattr(tc, "ON_DEMAND", True)
    monkeypatch.setattr(tc, "CACHE_MAX_BYTES", tc.DEFAULT_MAX_BYTES)
    monkeypatch.setattr(tc, "RESERVE_BYTES", 2 * 1024**3)
    monkeypatch.setattr(tc, "available", lambda: True)
    monkeypatch.setattr(tc, "_vaapi_usable", lambda: False)
    monkeypatch.setattr(transcode_plan, "SessionLocal", web["session"])
    service = Worker()
    web["main"].app.state.conversion = service
    return web["client"], service, tc


def test_conversion_admin_permissions_and_settings(web, conversions):
    c, service, tc = conversions
    url = "/api/admin/transcode"
    assert c.get(url).status_code == 401
    with web["session"]() as db:
        User = web["database"].User
        db.add(User(username="gltest_operator", password_hash=User.hash_password("admin123"),
                    role="admin", is_active=True))
        db.commit()
    _login(c, "gltest_operator")
    assert c.get(url).status_code == 403
    assert c.put(url + "/settings", json={"enabled": True}).status_code == 403
    assert c.post(url + "/control", json={"action": "scan"}).status_code == 403
    assert c.post(url + "/cache", json={"kind": "all"}).status_code == 403
    _login(c)
    cfg = c.get(url).json()["settings"]
    assert cfg["on_demand"] and not cfg["enabled"]
    assert c.put(url + "/settings", json={"libraries": [99999]}).status_code == 403
    assert c.put(url + "/settings", json={"windows": []}).status_code == 422
    assert c.put(url + "/settings", json={"on_demand": False}).status_code == 200
    assert c.post("/api/videos/prepare", json={"path": "clip.mp4", "mode": "remux"}).status_code == 409
    src = web["root"] / "clip.mp4"
    output = tc.CACHE_DIR / (tc._cache_key(src, "remux") + ".mp4")
    output.write_bytes(b"copy")
    assert c.post("/api/videos/prepare", json={"path": "clip.mp4", "mode": "remux"}).json()["status"] == "done"
    assert not tc._jobs
    assert service.file.exists()


def test_conversion_cache_preview_protects_media_and_running_jobs(web, conversions):
    c, service, tc = conversions
    _login(c)
    url = "/api/admin/transcode/cache"
    tc.CACHE_DIR.mkdir()
    original = web["root"] / "clip.mp4"
    complete = tc.CACHE_DIR / (tc._cache_key(original, "remux") + ".mp4")
    complete.write_bytes(b"ok")
    foreign = tc.CACHE_DIR / "other.mp4"
    foreign.write_bytes(b"other")
    link = tc.CACHE_DIR / ("1" * 40 + ".mp4")
    link.symlink_to(original)
    assert c.post(url, json={"kind": "stale"}).json()["count"] == 0
    original.write_bytes(b"replaced")
    preview = c.post(url, json={"kind": "stale"}).json()
    assert preview["count"] == 1
    complete.write_bytes(b"new cache")
    assert c.post(url, json={"kind": "stale", "revision": preview["revision"]}).status_code == 409
    tc._jobs[complete.stem] = tc.Job(complete.stem, "remux", complete)
    assert not c.post(url, json={"kind": "all"}).json()["count"]
    tc._jobs.clear()
    preview = c.post(url, json={"kind": "stale"}).json()
    result = c.post(url, json={"kind": "stale", "revision": preview["revision"]}).json()
    assert result["removed"] == 1 and not complete.exists()
    assert original.read_bytes() == b"replaced" and link.is_symlink() and foreign.exists()
