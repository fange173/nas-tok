# NasTok

[English](README.md) | [中文](README.zh-CN.md)

> A self-hosted, TikTok-style browser for videos and photos on your NAS.

NasTok turns folders of clips and pictures into an immersive feed: shuffle or newest-first, favorites, tags, albums, search, and one-click public share links. The backend is a single FastAPI + SQLite process. The frontend is a zero-build native ES module SPA. One container is enough.

---

## Features

- **Immersive feed** — random or newest order, stable pagination (`seed` keeps the shuffle sequence), favorites, tagged-only, recently watched.
- **Search and library filter** — substring match on title/path; chip/select to stay inside one library.
- **Media modes** — video, photos, or mixed; photo albums load their images on demand.
- **Streaming + download** — HTTP `Range` / `206` and `If-Range` for Safari/iOS; separate download action.
- **Format conversion** — videos the browser cannot decode (MKV/AVI/WMV/FLV/TS, HEVC `hev1`, 10-bit H.264, AC3/DTS audio, …) are handled per device: remux only when the picture is decodable (seconds), otherwise transcode to H.264. Uses Intel VAAPI hardware encoding when available and falls back to the CPU. Results are cached and evicted least-recently-used beyond the size cap. Needs ffmpeg (bundled in the image).
- **Favorites and tags** — per-user; default tag `稍后再看` (“watch later”); `PUT` replaces the tag set atomically.
- **Public shares** — video, photo, or album at `/s/{token}`; optional expiry, password, and max opens; revoking then sharing again issues a **new** token. **Staff only** (admin / sysadmin); still requires library ACL. Retry a failed media stream or individual album photo in place, without reopening the link.
- **Library ACL** — first-level folders under the media root become libraries; new users get none until a sysadmin assigns them. The built-in `admin` account always has every library.
- **Admin** — users, libraries, audit log, share records; SQLite online backup **and restore** (sysadmin).
- **Player extras** — resume position (local), playback speed, sidecar `.vtt`/`.srt` subtitles, Media Session keys.
- **PWA** — manifest + service worker (shell stale-while-revalidate; `/api/**` and media never cached). PNG icons for iOS/Android home screen.
- **Security baseline** — CSP `script-src 'self'`, HttpOnly JWT cookie, login lockout, optional `Secure` cookie, `/docs` off by default.
- **Schema migrations** — `PRAGMA user_version` (currently **v3**), idempotent.

## Stack

| Layer | Choice |
|---|---|
| Backend | Python 3.11 · FastAPI 0.115 · SQLAlchemy 2.0 · SQLite (WAL) |
| Auth | PyJWT (HttpOnly cookie) · PBKDF2-SHA256 (260k iterations) |
| Frontend | Native ES modules (no bundler) · `style.css` · PWA |
| Deploy | Docker Hub `fange173/nastok` (linux/amd64) · docker compose |
| CI | GitHub Actions |

## Quick start

### Docker Compose (recommended)

```bash
git clone https://github.com/fange173/nas-tok.git && cd nas-tok
# Mount NAS folders (optional, as many as you need):
# edit docker-compose.yml volumes, e.g.
#   - /srv/nas/movies:/media/videos/movies
# First install: create a private .env; keep your existing strong key when upgrading.
test -e .env || (umask 077; set -C; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > .env)
docker compose pull
docker compose up -d
```

Or pull the image directly:

```bash
docker pull fange173/nastok:latest
```

To build locally instead of pulling: `docker compose up -d --build`.

Open `http://<NAS-IP>:8080` and sign in with the **built-in system administrator**:

| | |
|---|---|
| Username | `admin` |
| Password | `admin123` |
| Role | `sysadmin` |

> Change this password under **Change password** right after the first login. If you get locked out, set `RESET_ADMIN_PASSWORD=true` in `docker-compose.yml`, restart once, sign in, then set it back to `false`.

Upgrading: put your existing strong key in the private project `.env` (`SECRET_KEY=...`). Rotating it signs users out; it does not change media or database contents.

### Local development

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt

export MEDIA_ROOT=./media/videos
export DATABASE_URL=sqlite:///./data/nasTok.db

uvicorn app.main:app --env-file .env --reload --port 8080
```

Set `ENABLE_DOCS=true` for `/docs`.

## Configuration

Environment variables (see comments in `docker-compose.yml` and `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `SECRET_KEY` | Required | Persistent random signing key, 32+ characters. Missing, short or example values prevent startup. |
| `MEDIA_ROOT` | `/media/videos` | Media root. First-level subfolders become libraries. |
| `DATABASE_URL` | `sqlite:////app/data/nasTok.db` | SQLAlchemy URL |
| `TZ` | `Asia/Shanghai` | Timezone |
| `SCAN_CACHE_TTL` | `300` | Filesystem scan cache (seconds) |
| `MEDIA_ACCESS_CACHE_TTL` | `45` | Path ACL cache (seconds) |
| `LOG_RETENTION_DAYS` | `90` | Audit log + share-view retention |
| `LOGIN_MAX_FAILURES` | `8` | Failed logins per IP before lock |
| `LOGIN_LOCK_SECONDS` | `300` | Lock duration |
| `SHARE_VIEW_THROTTLE_SECONDS` | `60` | Share view log throttle per IP+token |
| `SHARE_AUTH_MAX_FAILURES` | `10` | Wrong share-password attempts per IP before lockout |
| `SHARE_AUTH_LOCK_SECONDS` | `300` | Share-password lockout window (seconds) |
| `TRANSCODE_CACHE_DIR` | `/app/data/transcode` | Cache directory for converted videos |
| `TRANSCODE_CACHE_MAX_GB` | `20` | Initial cache cap in GB. Saved admin settings take precedence. |
| `TRANSCODE_HWACCEL` | `auto` | `auto`: use Intel VAAPI when `/dev/dri` is mapped; `vaapi`: force; `none`: CPU only |
| `TRANSCODE_VAAPI_DEVICE` | `/dev/dri/renderD128` | VAAPI render node |
| `TRUST_PROXY_HEADERS` | `false` | Trust `X-Forwarded-For` only behind a reverse proxy |
| `COOKIE_SECURE` | `false` | Set `true` on HTTPS so the session cookie is Secure |
| `ENABLE_DOCS` | `false` | Enable `/docs` `/redoc` `/openapi.json` |
| `RESET_ADMIN_PASSWORD` | `false` | One-shot reset of built-in `admin` to `admin123` |

Session length: 24 hours, or 90 days if “Remember me” is checked. Changing the password invalidates other devices.

## Roles

| Role | Browse / favorite / tag | Share | Rename / delete | Users & libraries | DB backup / restore |
|---|:---:|:---:|:---:|:---:|:---:|
| `user` | ✅ (assigned libraries only) | ❌ | ❌ | ❌ | ❌ |
| `admin` | ✅ | ✅ | ✅ | limited | ❌ |
| `sysadmin` | ✅ | ✅ | ✅ | ✅ | ✅ |

- Built-in `admin` is always `sysadmin` and is granted every library on startup.
- New users start with **no** libraries.
- Share is **staff only** and still requires library ACL on the file path. Rename / delete also require library ACL.
- Backup and restore are **sysadmin only** (`POST /api/admin/backup`, `POST /api/admin/restore`).

## Layout

```
app/
├── main.py            # User APIs, SPA, health
├── admin.py           # /api/admin/* users, libraries, logs, backup/restore
├── share.py           # /api/share/* and /api/shares
├── auth.py            # JWT cookie, login lockout, roles
├── database.py        # Models, migrations (v3), init_db
├── video_handler.py   # Scan, ACL, Range streaming, rename/delete
├── slog.py            # One-line JSON logs
└── static/            # index.html, style.css, PWA, js/*
tests/
scripts/               # frontend smoke + icon rasterizer
docker-compose.yml · Dockerfile · .github/workflows/ci.yml
```

## API (overview)

| Method | Path | Notes |
|---|---|---|
| `POST` `GET` | `/api/auth/login` `/logout` `/change-password` `/me` | Auth |
| `GET` | `/api/videos/list` | sort, paging, favorites, tags, `q`, `library_id`, `recent` |
| `GET` | `/api/libraries` | Libraries the current user can see |
| `GET` | `/api/videos/stream/{path}` | Range / 206 / `?download=1` |
| `GET` | `/api/videos/subtitles/{path}` | Sibling `.vtt` / `.srt` |
| `POST` | `/api/videos/view` `/refresh` | View log · rescan (cooldown for non-staff) |
| `PUT` `DELETE` | `/api/videos/edit` `/delete` | Staff + ACL |
| `GET` `POST` `DELETE` | `/api/favorites` | Favorites |
| `*` | `/api/tags` `/api/videos/tags` | Tag CRUD + assign |
| `GET` `PUT` | `/api/albums/images` `/rename` | Album images / rename |
| `POST` `DELETE` | `/api/shares` | Create / revoke share |
| `GET` `POST` | `/api/share/{token}` `/auth` `/stream` | Public page, password unlock, stream |
| `POST` | `/api/admin/backup` `/restore` | Sysadmin snapshot download / restore |
| `GET` `POST` | `/api/media-trash` `/{id}/restore` `/purge` `/retention` | Staff list / restore, system administrators purge / set retention |
| `GET` `PUT` `POST` | `/api/admin/transcode` `/settings` `/control` `/cache` | Sysadmin queue, schedule and cache controls |
| `GET` | `/api/health` | `{ok, db, media}` — 503 if DB or media root is down |

## Tests

```bash
pip install -r requirements-dev.txt
pytest -q
node scripts/smoke-modules.mjs
```

## Scheduled video conversion

Open **Admin → Transcoding** as a system administrator. On-demand conversion defaults to on and background conversion defaults to off. Disabling on-demand conversion still allows direct playback and existing copies. Source files are never replaced.

1. Select libraries and a compatibility profile. An empty selection covers all enabled libraries you can access. The default profile keeps compatible 8-bit H.264 video, remuxes or converts audio where possible, and encodes other video as H.264. Choose the HEVC profile if your devices support it.
2. **Manual** scans show counts and estimated space. You can also scan a single library from its row. Enable background conversion and save, then run immediately or queue the results for a scheduled window. Immediate tasks ignore the schedule.
3. **Automatic** scans run at the start of each window and every 30 minutes inside it. Choose weekdays and time ranges in server time (Asia/Shanghai in Compose). The default is 01:00–06:00 daily. Overnight windows belong to the start day. New-only mode first records existing files, then processes additions and changes. Recently modified files wait for a later check.
4. The worker runs one background job at a time and lets it finish after the window closes. Playback takes over matching jobs and takes priority over unrelated background encoding. Interrupted files restart from the beginning. Failed conversions get up to three attempts and can be retried manually.

The initial limits are 20 GB of cache and 2 GB of reserved disk space. Background jobs wait when space is low. On-demand conversion may evict least recently used copies. Review counts and sizes before clearing stale or all cached copies. Run a manual scan to replenish evicted copies.

Use one application process and a dedicated writable private `TRANSCODE_CACHE_DIR` outside the media tree. Persist the directory, including `.nastok-tasks.json` for settings, scan history and queued work. The cache controls preserve this file. SQLite backups do not include the conversion directory.

## Playback preferences

Playback starts muted on each page load. Unmute once to keep sound on while browsing. Mobile control hiding and local resume are off by default. With resume off the player leaves saved positions untouched. With resume on, a four-second prompt lets you restart from the beginning.

## Media recycle bin

Staff can open **More → Delete** to review the files, bytes and affected public shares. Each dialog defaults to recycling. Only system administrators can choose permanent deletion and confirm a second time to skip the ZIP archive. Both actions require library access, remove associated favorites and tags, and disable affected public shares. The player advances to the next item or returns to the previous one at the end. Album deletion only removes photos, including nested photos. Videos, subtitles and other files stay in place.

The admin recycle bin shows file counts, archive sizes and remaining days for accessible items. Restore skips identical files and refuses to overwrite different content. It does not restore favorites, tags or public links. System administrators can also purge one item, empty the visible bin or change global retention.

**Archives expire after 30 days by default.** The service checks at startup and every 24 hours. Existing archives get a fresh retention period on the first upgraded startup. Choose 7, 15, 30 or 90 days, or disable expiry. Changes apply to existing archives. Review the affected totals and already expired files before confirming. Items with three days or less remaining appear in red.

Keep the entire private `media-trash/` directory beside the database (`./data/media-trash/` in Compose), including `retention.json`. Use `MEDIA_TRASH_DIR` for a different location outside the media tree. Reserve space for the full archive before recycling. SQLite backups **do not** include media or the recycle bin. Never publish this directory.

API clients first call `GET /api/videos/delete-preview?path=...`, then send its `revision` and the `path` to `DELETE /api/videos/delete`. For permanent deletion use `permanent_revision` as the revision and set both `permanent` and `confirm` to true. Missing previews return 428. Changes to files, shares or retention return 409. Check any staged files listed in a nonempty `pending` response field.

## Backup

Sysadmin only. Cookie contains a JWT — keep it private:

```bash
curl -sS -c ~/.nastok-cookies -X POST -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<password>"}' http://127.0.0.1:8080/api/auth/login
chmod 600 ~/.nastok-cookies
curl -sS -b ~/.nastok-cookies -X POST -OJ http://127.0.0.1:8080/api/admin/backup
```

Or inside the container (no `sqlite3` CLI in the image):

```bash
docker exec nas-tok python -c "import sqlite3; sqlite3.connect('/app/data/nasTok.db').backup(sqlite3.connect('/app/data/manual.db'))"
```

Restore: sysadmin UI on the Libraries panel, or `POST /api/admin/restore` with the snapshot file.

## Security notes

- Change `SECRET_KEY` and the `admin` password on every real deploy.
- Do not commit `data/*.db*` (password hashes, share tokens, audit logs).
- Do not ship a database inside the image.
- Direct HTTP: `TRUST_PROXY_HEADERS=false`, `COOKIE_SECURE=false`. HTTPS proxy: both `true`.
- Keep `ENABLE_DOCS=false` in production.
- See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
