# NasTok

[English](README.md) | [中文](README.zh-CN.md)

> NAS 轻量级短视频浏览器 —— 自托管、多用户、按库授权、可分享的私人媒体库。

NasTok 把 NAS 上散落的视频和图片目录变成类似短视频 App 的浏览体验：沉浸式信息流、收藏、标记、合集、搜索，以及一键生成公开分享链接。后端是单进程 FastAPI + SQLite，前端是零构建的原生 ES Module SPA，一个容器即可跑起来。

---

## 功能特性

- **沉浸式信息流** —— 随机 / 最新排序，稳定分页（`seed` 固定随机序列），仅收藏、仅已打标、最近观看。
- **搜索与库过滤** —— 按标题 / 路径子串搜索；按存储库筛选。
- **多种媒体模式** —— 视频、图片、混合；图片合集按需加载图列。
- **流式播放 + 下载** —— HTTP `Range` / `206` 与 `If-Range`，Safari/iOS 友好；单独下载入口。
- **格式转换** —— 浏览器解不了的视频（MKV/AVI/WMV/FLV/TS、HEVC hev1、H.264 10bit、AC3/DTS 音轨等）按当前设备能力自动选择：画面可解码时只转封装（几秒完成），否则转码为 H.264；优先 Intel 核显 VAAPI 硬件编码，失败自动改用 CPU。结果缓存复用，超出容量按最近使用淘汰。需要镜像内的 ffmpeg（已内置）。
- **收藏与标记** —— 每用户独立；默认标记「稍后再看」；`PUT` 全量替换、幂等。
- **公开分享** —— 视频 / 图片 / 合集生成 `/s/{token}`；可设过期、访问密码、打开次数上限；停用后再分享会 **换新 token**。**仅管理员**（admin / sysadmin）可创建，且仍校验库 ACL。媒体加载失败时可就地重试，合集可单独重试一张图，无需重新打开链接。
- **按库授权** —— 媒体根下一级子目录自动成为存储库；新建用户默认无库。内置 `admin` 始终拥有全部库。
- **多角色后台** —— 用户 / 存储库 / 审计日志 / 分享记录；SQLite 在线备份 **与恢复**（仅系统管理员）。
- **播放增强** —— 可选本地续播、倍速、同目录 `.vtt`/`.srt` 字幕、Media Session。
- **PWA** —— manifest + Service Worker（壳资源 stale-while-revalidate，`/api/**` 与媒体流不缓存）。iOS/Android 主屏 PNG 图标。
- **安全基线** —— CSP `script-src 'self'`、HttpOnly JWT Cookie、登录失败限流、可选 `Secure` Cookie、接口文档默认关闭。
- **轻量迁移** —— `PRAGMA user_version`（当前 **v3**），幂等可重放。

## 技术栈

| 层 | 选型 |
|---|---|
| 后端 | Python 3.11 · FastAPI 0.115 · SQLAlchemy 2.0 · SQLite（WAL） |
| 鉴权 | PyJWT（HttpOnly Cookie）· PBKDF2-SHA256（26 万次迭代） |
| 前端 | 原生 ES Module SPA（零构建）· `style.css` · PWA |
| 部署 | Docker Hub `fange173/nastok`（linux/amd64）· docker compose |
| CI | GitHub Actions |

## 快速开始

### Docker Compose（推荐）

```bash
git clone https://github.com/fange173/nas-tok.git && cd nas-tok
# 把 NAS 上的视频目录挂进来（可选多个）
# 编辑 docker-compose.yml 的 volumes，例如：
#   - /srv/nas/movies:/media/videos/movies
# 首次安装：创建私有 .env；已有文件不覆盖，升级时保留原有强密钥。
test -e .env || (umask 077; set -C; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > .env)
docker compose pull
docker compose up -d
```

或直接拉取镜像：

```bash
docker pull fange173/nastok:latest
```

若要在本地构建而不是拉取：`docker compose up -d --build`。

访问 `http://<NAS-IP>:8080`，使用 **内置系统管理员** 登录：

| | |
|---|---|
| 用户名 | `admin` |
| 密码 | `admin123` |
| 角色 | `sysadmin` |

> **首次登录后请立即在「修改密码」里改掉默认密码。** 若忘记密码，在 `docker-compose.yml` 设 `RESET_ADMIN_PASSWORD=true` 重启一次，登录成功后再改回 `false`。

已有部署：将原有强密钥放进项目的私有 `.env`（`SECRET_KEY=...`）。更换密钥会使现有会话失效，媒体和数据库不受影响。

### 本地开发

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt

export MEDIA_ROOT=./media/videos
export DATABASE_URL=sqlite:///./data/nasTok.db

uvicorn app.main:app --env-file .env --reload --port 8080
```

需要在线接口文档时加 `ENABLE_DOCS=true`，访问 `/docs`。

## 配置项

环境变量（见 `docker-compose.yml` 注释与 `.env.example`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SECRET_KEY` | 必填 | 至少32字符的随机签名密钥；未设置、过短或使用示例值时拒绝启动。 |
| `MEDIA_ROOT` | `/media/videos` | 媒体根目录，一级子目录自动登记为存储库 |
| `DATABASE_URL` | `sqlite:////app/data/nasTok.db` | SQLAlchemy URL |
| `TZ` | `Asia/Shanghai` | 时区 |
| `SCAN_CACHE_TTL` | `300` | 扫描缓存秒数 |
| `MEDIA_ACCESS_CACHE_TTL` | `45` | 路径 ACL 缓存秒数 |
| `LOG_RETENTION_DAYS` | `90` | 审计日志与分享访问明细保留天数 |
| `LOGIN_MAX_FAILURES` | `8` | 同 IP 连续登录失败上限 |
| `LOGIN_LOCK_SECONDS` | `300` | 锁定秒数 |
| `SHARE_VIEW_THROTTLE_SECONDS` | `60` | 分享访问同 IP+token 节流秒数 |
| `SHARE_AUTH_MAX_FAILURES` | `10` | 分享密码同 IP 连续错误次数上限(超限锁定) |
| `SHARE_AUTH_LOCK_SECONDS` | `300` | 分享密码错误锁定窗口秒数 |
| `TRANSCODE_CACHE_DIR` | `/app/data/transcode` | 格式转换缓存目录 |
| `TRANSCODE_CACHE_MAX_GB` | `20` | 缓存上限初始值（GB），后台保存的设置优先 |
| `TRANSCODE_HWACCEL` | `auto` | `auto`：有 `/dev/dri` 就用 Intel 核显硬件转码；`vaapi`：强制尝试；`none`：只用 CPU |
| `TRANSCODE_VAAPI_DEVICE` | `/dev/dri/renderD128` | VAAPI 渲染节点 |
| `TRUST_PROXY_HEADERS` | `false` | 仅在反代后设 `true`（信任 XFF） |
| `COOKIE_SECURE` | `false` | HTTPS 反代后设 `true` |
| `ENABLE_DOCS` | `false` | `true` 时开启 `/docs` `/redoc` `/openapi.json` |
| `RESET_ADMIN_PASSWORD` | `false` | `true` 时重启把内置 admin 密码重置为 `admin123`（用完改回） |

会话时长：普通 24 小时；勾选「记住登录」为 90 天。改密会使其他设备上的旧会话立即失效。

## 角色与权限

| 角色 | 浏览 / 收藏 / 标记 | 分享 | 改名 / 删除 | 用户与存储库 | 数据库备份 / 恢复 |
|---|:---:|:---:|:---:|:---:|:---:|
| `user`（普通） | ✅（仅已分配的库） | ❌ | ❌ | ❌ | ❌ |
| `admin`（管理员） | ✅ | ✅ | ✅ | 有限 | ❌ |
| `sysadmin`（系统管理员） | ✅ | ✅ | ✅ | ✅ | ✅ |

- 内置 `admin` 固定为 `sysadmin`，启动时自动拥有全部存储库。
- 新建用户默认无任何存储库。
- 分享 **仅管理员**，且仍校验库 ACL。改名 / 删除同样校验库 ACL。
- 备份与恢复 **仅 sysadmin**（`POST /api/admin/backup`、`POST /api/admin/restore`）。

## 项目结构

```
app/
├── main.py            # 用户向 API、SPA、健康检查
├── admin.py           # /api/admin/* 用户、库、日志、备份/恢复
├── share.py           # /api/share/* 与 /api/shares
├── auth.py            # JWT Cookie、登录限流、角色
├── database.py        # 模型、迁移（v3）、init_db
├── video_handler.py   # 扫描、ACL、Range 流、改名/删除
├── slog.py            # 一行 JSON 日志
└── static/            # index.html、style.css、PWA、js/*
tests/
scripts/               # 前端冒烟、图标栅格化
docker-compose.yml · Dockerfile · .github/workflows/ci.yml
```

## API 概览

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` `GET` | `/api/auth/login` `/logout` `/change-password` `/me` | 鉴权 |
| `GET` | `/api/videos/list` | 排序、分页、收藏、标记、搜索、库、最近观看 |
| `GET` | `/api/libraries` | 当前用户可见存储库 |
| `GET` | `/api/videos/stream/{path}` | Range / 206 / `?download=1` |
| `GET` | `/api/videos/subtitles/{path}` | 同目录 `.vtt` / `.srt` |
| `POST` | `/api/videos/view` `/refresh` | 观看记录 · 手动刷新（非 staff 有冷却） |
| `PUT` `DELETE` | `/api/videos/edit` `/delete` | staff + ACL |
| `GET` `POST` `DELETE` | `/api/favorites` | 收藏 |
| `*` | `/api/tags` `/api/videos/tags` | 标记 CRUD + 打标 |
| `GET` `PUT` | `/api/albums/images` `/rename` | 合集图片 / 重命名 |
| `POST` `DELETE` | `/api/shares` | 创建 / 取消分享 |
| `GET` `POST` | `/api/share/{token}` `/auth` `/stream` | 公开页、密码解锁、拉流 |
| `POST` | `/api/admin/backup` `/restore` | 系统管理员快照下载 / 恢复 |
| `GET` `POST` | `/api/media-trash` `/{id}/restore` `/purge` `/retention` | 管理员查看和恢复，系统管理员可清理和设置期限 |
| `GET` `PUT` `POST` | `/api/admin/transcode` `/settings` `/control` `/cache` | 系统管理员查看任务、保存计划、控制队列及清理缓存 |
| `GET` | `/api/health` | `{ok, db, media}`，库或媒体根异常时 503 |

## 测试

```bash
pip install -r requirements-dev.txt
pytest -q
node scripts/smoke-modules.mjs
```

## 后台预转码

系统管理员打开「管理后台 → 转码管理」。播放时自动转换默认开启，后台预转码默认关闭。关闭按需转换仍可播放兼容原片和已有副本。所有转换都保留原片。

1. 选择扫描范围和兼容策略。未勾选存储库时检查全部已授权且启用的库。通用兼容优先直放H.264 8bit，必要时只转封装或转换音轨，其他编码生成H.264副本。主要设备支持HEVC时可选择保留HEVC。
2. **手动**点击「立即扫描」，也可在「存储库」中对单个库点击「扫描转码」。检查数量和空间预估，开启后台预转码并保存后，点击「立即转码」或「加入计划」。立即执行不受时段限制。
3. **自动**选择计划内扫描。默认每天01:00至06:00，可按星期添加多个时段，跨夜按开始日计算。使用服务器本地时间，Compose默认为上海时区。计划开始及窗口内每30分钟检查一次。勾选仅新增会先登记存量，此后只处理新增和变更文件。最近一分钟内仍在写入的文件留到下次检查。
4. 后台逐个执行。窗口结束允许当前文件完成。点播可接管相同任务，其他完整转码点播优先。暂停、重启或让位后，未完成文件重新转换，不保留半成品。转换失败最多自动尝试3次，也可在任务列表手动重试。

默认缓存上限20GB，磁盘预留2GB。后台空间不足时等待，不循环淘汰重转。点播仍按最近使用淘汰缓存。清理前核对数量和容量，清空不会删除原片、队列或设置。清理后可手动全量扫描补齐副本。

仅运行一个应用进程。挂载独立、私有且可写的 `TRANSCODE_CACHE_DIR`，放在媒体库之外。设置、增量索引与任务记录保存在其中的 `.nastok-tasks.json`，不要手动清空整个目录。SQLite备份不包含转换目录。

## 播放偏好

播放页每次打开默认静音，手动开声后切换视频保持音量。「我的」中可开启自动隐藏控件和续播，默认都关闭。关闭续播不读写本机历史进度，开启后自动续播，可在4秒内点击「从头播放」。

## 媒体回收站

管理员选择「更多 → 删除」，先核对文件、容量和受影响的公开分享。每次默认移入回收站。仅系统管理员可改选「彻底删除」并再次确认，跳过ZIP归档，无法撤销。两种方式都要求存储库权限，都会移除相关喜欢、标记并停用相关分享。删除后继续播放下一条，末尾回到上一条。删除合集只处理图片（含子目录），保留视频、字幕和其他文件。

在「管理后台 → 媒体回收站」查看授权范围内的文件数量、归档大小和剩余天数。恢复到原位置时跳过内容相同的文件，遇到不同内容拒绝覆盖。恢复不会重建喜欢、标记或分享。系统管理员还可以彻底删除单项、清空可见项或调整全站期限。

**默认30天后自动彻底删除**。服务启动时和之后每24小时检查一次。升级前已有的归档从新版首次启动起算。可选7、15、30、90天或永不清理。调整期限会影响已有归档，确认前显示影响范围和下次检查将清除的已到期文件。剩余3天及以内标红。

回收区默认是数据库旁的 `media-trash/`（Compose下为 `./data/media-trash/`），必须在媒体库之外，可用 `MEDIA_TRASH_DIR` 指定其他私有目录。保留整个目录，包括期限配置 `retention.json`。归档在原片移除之前完成，需预留空间。SQLite备份**不包含**原片或回收区。不要公开此目录。

API先调用 `GET /api/videos/delete-preview?path=...`，再携带 `revision` 和 `path` 调用 `DELETE /api/videos/delete`。直接删除须使用预览中的 `permanent_revision` 作为 `revision`，并将 `permanent` 和 `confirm` 均设为true。未预览返回428，文件、分享或期限变化返回409。若响应中 `pending` 非空，请核对未清除的暂存文件。

## 备份

仅系统管理员。Cookie 含 JWT，放私有目录并收紧权限：

```bash
curl -sS -c ~/.nastok-cookies -X POST -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<密码>"}' http://127.0.0.1:8080/api/auth/login
chmod 600 ~/.nastok-cookies
curl -sS -b ~/.nastok-cookies -X POST -OJ http://127.0.0.1:8080/api/admin/backup
```

或容器内用 Python 标准库（镜像无 `sqlite3` CLI）：

```bash
docker exec nas-tok python -c "import sqlite3; sqlite3.connect('/app/data/nasTok.db').backup(sqlite3.connect('/app/data/manual.db'))"
```

恢复：后台「存储库」面板，或 `POST /api/admin/restore` 上传快照文件。

## 安全说明

- 每次真实部署都要改 `SECRET_KEY` 和 `admin` 密码。
- 不要提交 `data/*.db*`（含密码哈希、分享 token、审计日志）。
- 不要把数据库打进镜像。
- 直连 HTTP：`TRUST_PROXY_HEADERS=false`、`COOKIE_SECURE=false`；HTTPS 反代后两者都设 `true`。
- 生产保持 `ENABLE_DOCS=false`。
- 详见 [SECURITY.md](SECURITY.md)。

## 许可证

[MIT](LICENSE)
