"""HTTP server and API request handlers."""
import cgi
import datetime
import hashlib
import html
import http.client
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import ssl
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

from auth import (
    _parse_cookies,
    clear_auth_cookies,
    get_current_user,
    login,
    login_guest,
    logout,
    register,
    require_admin,
    set_auth_cookies,
)
from config import Config
from crypto import derive_key, hash_password
from db import Database, GUEST_UID
from everything_handler import (
    format_size,
    get_douyin_videos,
    get_file_info,
    get_images_in_directory,
    is_path_safe,
    list_directory,
    parse_mhtml_file,
    search_files,
)
from utils import json_dumps, now_ms, sanitize_uid
from video_module import VideoDownloaderManager
import clipboard
import favicon
import video_stream



# Make sure the standard SVG MIME type ("image/svg+xml", per RFC 6831) is
# returned for `.svg` files. Without this registration, Python's mimetypes
# returns the non-standard "image/svg", and browsers refuse to render such
# images via `<img>` / favicon APIs (CORB / Opaque Response Blocking),
# causing manually-uploaded SVG bookmark icons to display as a blank square.
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("image/svg+xml", ".svgz")


STATIC_DIR = Path(__file__).parent / "static"

# Upload limits
MAX_IMAGE_SIZE = 100 * 1024 * 1024          # 100 MB
MAX_VIDEO_SIZE = 5 * 1024 * 1024 * 1024     # 5 GB
MAX_AVATAR_SIZE = 10 * 1024 * 1024          # 10 MB (profile images)

ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/x-icon", "image/svg+xml", "image/avif"}
ALLOWED_VIDEO_TYPES = {"video/mp4", "video/webm", "video/ogg", "video/quicktime", "video/x-matroska"}
ALLOWED_FILE_TYPES = {"text/plain", "application/pdf"}

FILE_TYPE_EXTENSIONS = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/x-icon": "ico",
    "image/svg+xml": "svg",
    "image/avif": "avif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/ogg": "ogv",
    "video/quicktime": "mov",
    "video/x-matroska": "mkv",
    "text/plain": "txt",
    "application/pdf": "pdf",
}

_ALLOWED_HTML_TAGS = {
    "p", "br", "b", "strong", "i", "em", "u", "s",
    "h1", "h2", "h3", "ul", "ol", "li", "blockquote",
    "pre", "code", "hr", "div", "span", "img", "a",
    "video", "source",
}

_ALLOWED_HTML_ATTRS = {
    "div": {"class", "style"},
    "p": {"class", "style"},
    "span": {"class", "style"},
    "img": {"src", "alt", "class", "width", "height", "style"},
    "a": {"href", "class", "style"},
    "video": {"src", "class", "controls", "preload", "width", "height", "style"},
    "source": {"src", "type", "class", "style"},
}


def _is_safe_url(value: str) -> bool:
    v = value.strip().lower()
    return v.startswith(("http://", "https://", "/", "#", "mailto:")) or v == ""


def _content_disposition_header(filename: str, as_attachment: bool = True) -> str:
    """Build a Content-Disposition header value supporting non-ASCII filenames.

    Uses RFC 5987 / RFC 6266 filename* when the name cannot be encoded as
    latin-1, so browsers receive a valid header without triggering duplicate
    Content-Length errors from header-encoding exceptions.
    """
    disp = "attachment" if as_attachment else "inline"
    try:
        filename.encode("latin-1")
        return f'{disp}; filename="{filename}"'
    except UnicodeEncodeError:
        encoded = urllib.parse.quote(filename, safe="")
        return f"{disp}; filename*=UTF-8''{encoded}"


def _normalize_image_path(path: str) -> str:
    """Return a relative path under images_dir for comparison."""
    if not path:
        return ""
    p = path.strip().lstrip("/")
    if p.startswith("data/images/"):
        p = p[len("data/images/"):]
    return p.lstrip("/")


def _collect_referenced_files(db: Database, uid: str) -> set:
    """Collect all file paths under images_dir that are still referenced."""
    referenced: Set[str] = set()

    user_row = db.get_user_by_uid(uid)
    if user_row:
        if user_row.get("avatar"):
            referenced.add(_normalize_image_path(user_row["avatar"]))
        if user_row.get("cover"):
            referenced.add(_normalize_image_path(user_row["cover"]))

    bookmark_urls: Set[str] = set()
    for bookmark in db.get_bookmarks(uid):
        if bookmark.get("icon"):
            referenced.add(_normalize_image_path(bookmark["icon"]))
        if bookmark.get("url"):
            bookmark_urls.add(bookmark["url"])

    # 保护通过 /api/favicon 缓存的书签图标，避免被 cleanup_unused_files 误删
    if bookmark_urls:
        try:
            favicon_dir = config.images_dir / uid / "favicons"
            if favicon_dir.exists():
                for f in favicon_dir.iterdir():
                    if not f.is_file():
                        continue
                    name = f.name
                    dot = name.rfind(".")
                    key = name[:dot] if dot > 0 else name
                    for url in bookmark_urls:
                        if hashlib.sha256(url.encode("utf-8")).hexdigest()[:16] == key:
                            referenced.add(_normalize_image_path(str(f.relative_to(config.images_dir))))
                            break
        except Exception:
            pass

    posts = db.get_posts(uid, limit=100000, offset=0)
    for post in posts:
        for img in post.get("images", []):
            if img:
                referenced.add(_normalize_image_path(img))
        for att in post.get("attachments", []):
            if isinstance(att, dict) and att.get("path"):
                referenced.add(_normalize_image_path(att["path"]))
            elif isinstance(att, str) and att:
                referenced.add(_normalize_image_path(att))
        content = post.get("content", "")
        for src in re.findall(r'<(?:img|video|source)\s+[^>]*src=["\']([^"\']+)["\']', content, re.IGNORECASE):
            referenced.add(_normalize_image_path(src))
        for href in re.findall(r'<a\s+[^>]*href=["\']([^"\']+)["\']', content, re.IGNORECASE):
            referenced.add(_normalize_image_path(href))

    return referenced


def cleanup_unused_files(config: Config, db: Database, uid: str, deleted_post: Optional[dict] = None) -> Tuple[int, int]:
    """Delete files under images_dir/{uid} that are no longer referenced.

    deleted_post is ignored for reference collection; the deleted post's files
    are naturally unreferenced after the DB record is removed.
    """
    images_dir = config.images_dir.resolve()
    user_dir = (images_dir / uid).resolve()
    if not str(user_dir).startswith(str(images_dir)):
        return 0, 0
    referenced = _collect_referenced_files(db, uid)

    deleted = 0
    freed = 0
    for path in user_dir.rglob("*"):
        if not path.is_file():
            continue
        try:
            resolved = path.resolve()
            if not str(resolved).startswith(str(user_dir)):
                continue
        except Exception:
            continue
        rel = path.relative_to(images_dir).as_posix()
        if rel in referenced:
            continue
        if rel in ("config.ini", "site.db"):
            continue
        try:
            size = path.stat().st_size
            path.unlink()
            deleted += 1
            freed += size
        except Exception:
            pass
    return deleted, freed


class _HtmlSanitizer(HTMLParser):
    def __init__(self):
        super().__init__()
        self._result: List[str] = []

    def handle_starttag(self, tag, attrs):
        if tag not in _ALLOWED_HTML_TAGS:
            return
        allowed = _ALLOWED_HTML_ATTRS.get(tag, set())
        parts = [f"<{tag}"]
        for name, value in attrs:
            if name not in allowed:
                continue
            if value is None:
                parts.append(f" {name}")
            else:
                if tag in ("img", "a") and name in ("src", "href") and not _is_safe_url(value):
                    continue
                parts.append(f' {name}="{html.escape(value, quote=True)}"')
        parts.append(">")
        self._result.append("".join(parts))

    def handle_endtag(self, tag):
        if tag not in _ALLOWED_HTML_TAGS:
            return
        self._result.append(f"</{tag}>")

    def handle_data(self, data):
        self._result.append(html.escape(data, quote=True))

    def get_clean_html(self) -> str:
        return "".join(self._result)


def _sanitize_html(value: str) -> str:
    parser = _HtmlSanitizer()
    parser.feed(value)
    return parser.get_clean_html()


def make_db(config: Config) -> Database:
    pw = config.get_db_password()
    if not pw:
        raise RuntimeError("database password not set")
    kek = derive_key(pw, b"PersonalHomepageServer_v1", iterations=100000)
    return Database(config.db_path, kek)


class AppContext:
    def __init__(self, config: Config):
        self.config = config
        self.db = make_db(config)
        self.favicon_dir = config.data_dir / "favicons"
        self.favicon_dir.mkdir(parents=True, exist_ok=True)
        self.started_at = datetime.datetime.now()
        self.video = VideoDownloaderManager(self)
        # 抖音模式播放卡顿 mp4 时，按需在这里生成 faststart 缓存副本（原文件不动）
        video_stream.configure_cache_dir(
            str(config.data_dir / video_stream.STREAM_CACHE_DIRNAME)
        )


class Handler(BaseHTTPRequestHandler):
    app: AppContext = None  # set by server factory

    def log_message(self, fmt, *args):
        # Quiet logs; can be redirected later
        pass

    # 启用 HTTPS 后，同一个端口既收 TLS 也收明文：明文连接（浏览器地址栏直接输入
    # "192.168.1.5:7777" 走的就是 http）不提供任何内容，只回 301 跳到同地址的 https，
    # 也就是其他网站那种「自动升级到 https」的效果。
    def handle_one_request(self):
        if getattr(self.connection, "_selfserver_plain_request", False):
            # 手动走一遍标准流程（parse_request 依赖 raw_requestline，必须先自己读）
            try:
                self.raw_requestline = self.rfile.readline(65537)
                if len(self.raw_requestline) > 65536:
                    self.requestline = ""
                    self.request_version = ""
                    self.command = ""
                    self.send_error(414)
                    return
                if not self.raw_requestline:
                    self.close_connection = True
                    return
                if self.parse_request():
                    self._redirect_plain_to_https()
            except Exception:
                pass
            self.close_connection = True
            return
        super().handle_one_request()

    def _redirect_plain_to_https(self):
        host = (self.headers.get("Host") or "").strip()
        if not host:
            addr = self.server.server_address
            host = f"{addr[0]}:{addr[1]}"
        location = f"https://{host}{self.path or '/'}"
        body = b"Redirecting to HTTPS"
        self.send_response(301)
        self.send_header("Location", location)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status: int, data: dict, extra_headers: Optional[List] = None):
        body = json_dumps(data).encode("utf-8")
        headers = [("Content-Type", "application/json; charset=utf-8"), ("Content-Length", str(len(body)))]
        if extra_headers:
            headers.extend(extra_headers)
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_error(self, status: int, message: str):
        # Clear any partially-built headers before sending the error response;
        # otherwise duplicate Content-Length headers can appear when an earlier
        # handler failed mid-header-writing.
        if hasattr(self, "_headers_buffer"):
            self._headers_buffer.clear()
        self._send_json(status, {"success": False, "error": message})

    # BaseHTTPRequestHandler assembles the status line as
    # "<protocol> <code> <message>" and encodes it with latin-1, so any Chinese
    # message raises UnicodeEncodeError and kills the connection without a
    # response. Callers all over this project pass Chinese text (e.g.
    # send_error(403, "禁止访问")), which surfaces in the browser as a mystery
    # "failed to load". Keep the status line latin-1 safe and move the original
    # text into the body, which is written as UTF-8.
    _HTTP_REASONS = {
        400: "Bad Request",
        401: "Unauthorized",
        403: "Forbidden",
        404: "Not Found",
        405: "Method Not Allowed",
        409: "Conflict",
        413: "Payload Too Large",
        416: "Range Not Satisfiable",
        500: "Internal Server Error",
    }

    @staticmethod
    def _is_latin1_safe(text: str) -> bool:
        try:
            text.encode("latin-1")
            return True
        except UnicodeEncodeError:
            return False

    def send_error(self, code, message=None, explain=None):
        if message is not None and not self._is_latin1_safe(message):
            if explain is None:
                explain = message
            message = self._HTTP_REASONS.get(code, "Error")
        super().send_error(code, message, explain)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if length <= 0:
            return {}
        body = self.rfile.read(length).decode("utf-8")
        return json.loads(body)

    def _current_user(self) -> Optional[dict]:
        user = get_current_user(self.app.db, self.headers.get("Cookie"))
        if user and user.get("uid") == GUEST_UID:
            user["is_guest"] = True
        return user

    def _require_user(self) -> Optional[dict]:
        user = self._current_user()
        if user and "_new_sid" in user:
            # Renew session cookie
            self._extra_cookies = []
            set_auth_cookies(self._extra_cookies, user.pop("_new_sid"))
        return user

    def _extra_headers(self) -> list:
        return getattr(self, "_extra_cookies", [])

    def _file_etag(self, st) -> str:
        return f'"{st.st_mtime}-{st.st_size}"'

    def _send_304(self, etag: str, last_modified: str):
        self.send_response(304)
        self.send_header("Cache-Control", "public, must-revalidate, max-age=0")
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", last_modified)
        self.end_headers()

    def _static_file(self, rel_path: str):
        target = STATIC_DIR / rel_path.lstrip("/")
        if not str(target.resolve()).startswith(str(STATIC_DIR.resolve())):
            self.send_error(403)
            return
        if not target.exists() or target.is_dir():
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(str(target))
        mime = mime or "application/octet-stream"
        try:
            st = target.stat()
        except OSError:
            self.send_error(404)
            return

        etag = self._file_etag(st)
        last_modified = self.date_time_string(st.st_mtime)
        if_none_match = self.headers.get("If-None-Match")
        if if_none_match and if_none_match == etag:
            self._send_304(etag, last_modified)
            return

        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, must-revalidate, max-age=0")
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", last_modified)
        self.end_headers()
        self.wfile.write(data)

    def _user_image(self, rel_path: str):
        user = self._require_user()
        if not user:
            self.send_error(401)
            return
        target = self.app.config.images_dir / rel_path.lstrip("/")
        if not str(target.resolve()).startswith(str(self.app.config.images_dir.resolve())):
            self.send_error(403)
            return
        # Admins can view any user's images; regular users only their own.
        if not user.get("is_admin"):
            user_dir = self.app.config.images_dir / user["uid"]
            if not str(target.resolve()).startswith(str(user_dir.resolve())):
                self.send_error(403)
                return
        if not target.exists() or target.is_dir():
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(str(target))
        mime = mime or "application/octet-stream"
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            if path == "/" or path == "/index.html":
                self._static_file("index.html")
            elif path.startswith("/static/"):
                self._static_file(path[len("/static/"):])
            elif path.startswith("/data/images/"):
                self._user_image(path[len("/data/images/"):])
            elif path == "/api/me":
                self.api_me()
            elif path == "/api/bookmarks":
                self.api_get_bookmarks()
            elif path == "/api/bookmark_folders":
                self.api_get_bookmark_folders()
            elif path == "/api/search_engines":
                self.api_get_search_engines()
            elif path == "/api/post_columns":
                self.api_get_post_columns()
            elif path == "/api/posts":
                self.api_get_posts(parsed.query)
            elif path.startswith("/api/posts/"):
                self.api_get_post(path[len("/api/posts/"):])
            elif path == "/api/download":
                self.api_download(parsed.query)
            elif path == "/api/favicon":
                self.api_favicon(parsed.query)
            elif path == "/api/anonymous_status":
                self.api_anonymous_status()
            elif path.startswith("/browse/"):
                self.handle_browse(path, parsed.query)
            elif path.startswith("/api/users/"):
                self.api_get_user(path[len("/api/users/"):])
            elif path.startswith("/everything/"):
                self.handle_everything(path, parsed.query)
            elif path.startswith("/video/embed"):
                self.handle_video_embed(path, parsed.query)
            elif path.startswith("/video/api/"):
                self.handle_video_api(path, parsed.query)
            elif path == "/video" or path == "/video/":
                # 视频下载现在是主页里的一个模块，旧地址只做兼容跳转
                self.send_response(302)
                self.send_header("Location", "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
            elif path.startswith("/admin/"):
                self.handle_admin(path, parsed.query)
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            if path == "/api/anonymous_login":
                self.api_anonymous_login()
                return
            # 退出登录也允许游客调用：游客必须能够退出匿名会话
            if path == "/api/logout":
                self.api_logout()
                return
            # 游客会话只能浏览，禁止任何写操作
            _u = self._current_user()
            if _u and _u.get("is_guest"):
                self._send_error(403, "游客无权执行该操作")
                return
            if path == "/api/register":
                self.api_register()
            elif path == "/api/login":
                self.api_login()
            elif path == "/api/logout":
                self.api_logout()
            elif path == "/api/bookmarks":
                self.api_create_bookmark()
            elif path == "/api/bookmarks/reorder":
                self.api_reorder_bookmarks()
            elif path == "/api/bookmark_items/reorder":
                self.api_reorder_bookmark_items()
            elif path == "/api/bookmarks/import":
                self.api_import_bookmarks()
            elif path == "/api/bookmarks/import_html":
                self.api_import_bookmarks_html()
            elif path == "/api/bookmark_folders":
                self.api_create_bookmark_folder()
            elif path == "/api/bookmark_folders/reorder":
                self.api_reorder_bookmark_folders()
            elif path == "/api/search_engines":
                self.api_create_search_engine()
            elif path == "/api/post_columns":
                self.api_create_post_column()
            elif path == "/api/post_columns/reorder":
                self.api_reorder_post_columns()
            elif path == "/api/posts":
                self.api_create_post()
            elif path == "/api/upload/avatar":
                self.api_upload_avatar()
            elif path == "/api/upload/cover":
                self.api_upload_cover()
            elif path == "/api/upload/image":
                self.api_upload_image()
            elif path == "/api/upload/file":
                self.api_upload_file()
            elif path == "/api/clipboard":
                self.api_set_clipboard()
            elif path == "/api/clear_cache":
                self.api_clear_cache()
            elif path == "/api/backup":
                self.api_backup_user_data()
            elif path == "/everything/api/upload":
                self.api_everything_upload()
            elif path.startswith("/video/embed"):
                self.handle_video_embed(path, parsed.query)
            elif path == "/video/api/start":
                self.api_video_start()
            elif path == "/video/api/stop":
                self.api_video_stop()
            elif path == "/video/api/directory":
                self.api_video_directory()
            elif path == "/video/api/relay":
                self.api_video_relay()
            elif path.startswith("/admin/api/users/"):
                rest = path[len("/admin/api/users/"):]
                if "/" in rest:
                    uid, action = rest.split("/", 1)
                    if action == "mounts":
                        self.api_admin_user_mounts(uid)
                    elif action == "bookmarks":
                        self.api_admin_user_bookmarks(uid)
                    elif action == "posts":
                        self.api_admin_user_posts(uid)
                    else:
                        self.send_error(404)
                else:
                    self.send_error(404)
            elif path == "/admin/api/backup":
                self.api_admin_backup_db()
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            _u = self._current_user()
            if _u and _u.get("is_guest"):
                self._send_error(403, "游客无权执行该操作")
                return
            if path.startswith("/api/bookmarks/"):
                bid = path[len("/api/bookmarks/"):]
                self.api_update_bookmark(bid)
            elif path.startswith("/api/bookmark_folders/"):
                fid = path[len("/api/bookmark_folders/"):]
                self.api_update_bookmark_folder(fid)
            elif path.startswith("/api/search_engines/"):
                sid = path[len("/api/search_engines/"):]
                self.api_update_search_engine(sid)
            elif path.startswith("/api/post_columns/"):
                cid = path[len("/api/post_columns/"):]
                self.api_update_post_column(cid)
            elif path.startswith("/api/posts/"):
                rest = path[len("/api/posts/"):]
                if "/" in rest:
                    pid, action = rest.split("/", 1)
                    if action == "order":
                        self.api_update_post_order(pid)
                    elif action == "pin":
                        self.api_update_post_pin(pid)
                    else:
                        self.send_error(404)
                else:
                    self.api_update_post(rest)
            elif path.startswith("/api/users/"):
                rest = path[len("/api/users/"):]
                if "/" in rest:
                    uid, action = rest.split("/", 1)
                    if action == "password":
                        self.api_update_password(uid)
                    else:
                        self.send_error(404)
                else:
                    self.api_update_user(rest)
            elif path.startswith("/admin/api/users/"):
                rest = path[len("/admin/api/users/"):]
                if "/" in rest:
                    uid, action = rest.split("/", 1)
                    if action == "mounts":
                        self.api_admin_user_mounts(uid)
                    else:
                        self.send_error(404)
                else:
                    self.send_error(404)
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            _u = self._current_user()
            if _u and _u.get("is_guest"):
                self._send_error(403, "游客无权执行该操作")
                return
            if path.startswith("/api/bookmarks/"):
                bid = path[len("/api/bookmarks/"):]
                self.api_delete_bookmark(bid)
            elif path.startswith("/api/bookmark_folders/"):
                fid = path[len("/api/bookmark_folders/"):]
                self.api_delete_bookmark_folder(fid)
            elif path.startswith("/api/search_engines/"):
                sid = path[len("/api/search_engines/"):]
                self.api_delete_search_engine(sid)
            elif path.startswith("/api/post_columns/"):
                cid = path[len("/api/post_columns/"):]
                self.api_delete_post_column(cid)
            elif path.startswith("/api/posts/"):
                pid = path[len("/api/posts/"):]
                self.api_delete_post(pid)
            elif path.startswith("/admin/api/users/"):
                rest = path[len("/admin/api/users/"):]
                if "/" in rest:
                    uid, action = rest.split("/", 1)
                    if "/" in action:
                        resource, rid = action.split("/", 1)
                        if resource == "bookmarks":
                            self.api_admin_delete_user_bookmark(uid, rid)
                        elif resource == "posts":
                            self.api_admin_delete_user_post(uid, rid)
                        else:
                            self.send_error(404)
                    else:
                        self.send_error(404)
                else:
                    self.api_admin_delete_user(rest)
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    # --- API implementations ---

    def api_register(self):
        data = self._read_json()
        ok, msg = register(self.app.db, data.get("uid", ""), data.get("username", ""), data.get("password", ""))
        self._send_json(200 if ok else 400, {"success": ok, "message": msg}, self._extra_headers() or None)

    def api_login(self):
        data = self._read_json()
        remember = bool(data.get("remember"))
        sid, token, msg = login(self.app.db, data.get("uid", ""), data.get("password", ""), remember)
        if sid:
            headers = []
            set_auth_cookies(headers, sid, token)
            self._send_json(200, {"success": True, "message": msg}, headers)
        else:
            self._send_json(401, {"success": False, "message": msg})

    def api_logout(self):
        cookies = self.headers.get("Cookie", "")
        c = _parse_cookies(cookies)
        logout(self.app.db, c.get("session"), c.get("remember"))
        headers = []
        clear_auth_cookies(headers)
        self._send_json(200, {"success": True, "message": "已退出"}, headers)

    def api_me(self):
        user = self._require_user()
        if not user:
            self._send_json(401, {"success": False, "error": "未登录"})
            return
        is_admin = bool(user.get("is_admin"))
        is_guest = bool(user.get("is_guest"))
        if is_admin:
            mount_points = self.app.config.get_mount_points()
        elif is_guest:
            mount_points = self.app.config.get_anonymous_mount_points()
        else:
            user_mounts = self.app.db.get_user_mount_points(user["uid"])
            global_pool = self.app.config.get_mount_points()
            mount_points = {
                name: path for name, path in user_mounts.items()
                if name in global_pool and global_pool[name] == path
            }
        self._send_json(200, {
            "success": True,
            "user": {
                "uid": user["uid"],
                "username": user["username"],
                "avatar": user["avatar"],
                "cover": user["cover"],
                "bio": user["bio"],
                "is_admin": is_admin,
                "is_guest": is_guest,
                "mount_points": mount_points,
            },
        }, self._extra_headers() or None)

    def api_anonymous_login(self):
        if not self.app.config.get_anonymous_enabled():
            self._send_error(403, "匿名访问未开启")
            return
        sid = login_guest(self.app.db)
        headers = []
        set_auth_cookies(headers, sid)
        self._send_json(200, {
            "success": True,
            "message": "已以游客身份进入",
            "label": self.app.config.get_anonymous_label(),
        }, headers)

    def api_anonymous_status(self):
        self._send_json(200, {
            "success": True,
            "enabled": self.app.config.get_anonymous_enabled(),
            "label": self.app.config.get_anonymous_label(),
        })

    def handle_browse(self, path: str, query: str):
        """游客资源浏览主页：复用 everything 静态资源，仅对游客（及已登录用户）开放。"""
        user = self._require_user()
        if not user:
            self.send_error(401, "未登录")
            return
        rel = path[len("/browse/"):]
        if not rel or rel.endswith("/"):
            rel = "guest.html"
        base = (STATIC_DIR / "everything").resolve()
        target = (base / rel).resolve()
        if not str(target).startswith(str(base)):
            self.send_error(403)
            return
        if not target.exists() or target.is_dir():
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(str(target))
        mime = mime or "application/octet-stream"
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.end_headers()
        self.wfile.write(data)

    def api_get_user(self, uid: str):
        user = self.app.db.get_user_by_uid(uid)
        if not user:
            self._send_error(404, "用户不存在")
            return
        self._send_json(200, {
            "success": True,
            "user": {
                "uid": user["uid"],
                "username": user["username"],
                "avatar": user["avatar"],
                "cover": user["cover"],
                "bio": user["bio"],
            },
        })

    def api_download(self, query: str):
        user = self._require_user()
        if not user:
            self.send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        rel_path = params.get("path", [""])[0]
        if not rel_path:
            self.send_error(400, "缺少 path")
            return
        data_dir = self.app.config.data_dir.resolve()
        target = (data_dir / rel_path.lstrip("/")).resolve()
        if not str(target).startswith(str(data_dir)):
            self.send_error(403, "禁止访问")
            return
        if not target.exists():
            self.send_error(404, "文件不存在")
            return
        if not target.is_file():
            self.send_error(403, "禁止访问")
            return
        mime, _ = mimetypes.guess_type(str(target))
        mime = mime or "application/octet-stream"
        data = target.read_bytes()
        filename = target.name
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Disposition", _content_disposition_header(filename))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.end_headers()
        self.wfile.write(data)

    def _send_file(self, file_path: Path, content_type: Optional[str] = None, cache_seconds: int = 0):
        if not file_path.exists():
            self.send_error(404)
            return
        data = file_path.read_bytes()
        if content_type is None:
            content_type = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if cache_seconds > 0:
            self.send_header("Cache-Control", f"public, max-age={cache_seconds}")
        else:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.end_headers()
        self.wfile.write(data)

    def _download_url(self, url: str, timeout: int = 8, max_size: int = 1024 * 1024) -> Optional[bytes]:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status != 200:
                    return None
                data = resp.read(max_size + 1)
                if len(data) > max_size:
                    return None
                return data
        except Exception:
            return None

    def _is_valid_image(self, data: bytes) -> bool:
        if not data:
            return False
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            return True
        if data.startswith(b"\xff\xd8\xff"):
            return True
        if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
            return True
        if data.startswith(b"RIFF") and len(data) >= 12 and data[8:12] == b"WEBP":
            return True
        if data.startswith(b"\x00\x00\x01\x00") or data.startswith(b"\x00\x00\x02\x00"):
            return True
        text = data.lstrip()[:256].lower()
        if text.startswith(b"<?xml") or text.startswith(b"<svg") or text.startswith(b"<!doctype svg"):
            return True
        return False

    def _image_mime_from_bytes(self, data: bytes) -> Optional[str]:
        if not data:
            return None
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            return "image/png"
        if data.startswith(b"\xff\xd8\xff"):
            return "image/jpeg"
        if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
            return "image/gif"
        if data.startswith(b"RIFF") and len(data) >= 12 and data[8:12] == b"WEBP":
            return "image/webp"
        if data.startswith(b"\x00\x00\x01\x00") or data.startswith(b"\x00\x00\x02\x00"):
            return "image/x-icon"
        text = data.lstrip()[:256].lower()
        if text.startswith(b"<?xml") or text.startswith(b"<svg") or text.startswith(b"<!doctype svg"):
            return "image/svg+xml"
        return None

    def _cache_favicon(self, url: str, user: dict, force: bool = False) -> Optional[Path]:
        # 抓取逻辑在 favicon 模块里：短超时 + 并发尝试 + 总预算 + 失败冷却。
        # 这里只做「本用户缓存目录」定位，便于同步调用方沿用原有签名。
        return favicon.cache_favicon(url, self.app.config.images_dir, user["uid"], force=force)

    def api_favicon(self, query: str):
        params = urllib.parse.parse_qs(query)
        url = params.get("url", [""])[0].strip()
        if not url:
            self.send_error(400)
            return

        user = self._require_user()
        if not user:
            self.send_error(401, "未登录")
            return

        cache_key = hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]
        user_favicon_dir = self.app.config.images_dir / user["uid"] / "favicons"

        # Priority 1: user's own favicon cache
        cached = list(user_favicon_dir.glob(f"{cache_key}.*"))
        if cached:
            data = cached[0].read_bytes()
            if self._is_valid_image(data):
                mime = self._image_mime_from_bytes(data)
                self._send_file(cached[0], content_type=mime, cache_seconds=0)
                return
            # Invalid/stale cache, delete and re-fetch
            try:
                cached[0].unlink()
            except Exception:
                pass

        # Priority 2: legacy global cache (copy to user folder, then serve from user folder)
        cached = list(self.app.favicon_dir.glob(f"{cache_key}.*"))
        if cached:
            data = cached[0].read_bytes()
            if self._is_valid_image(data):
                mime = self._image_mime_from_bytes(data)
                ext = FILE_TYPE_EXTENSIONS.get(mime, cached[0].suffix.lstrip(".") or "ico")
                user_favicon_dir.mkdir(parents=True, exist_ok=True)
                user_cache_path = user_favicon_dir / f"{cache_key}.{ext}"
                try:
                    user_cache_path.write_bytes(data)
                except Exception:
                    user_cache_path = cached[0]
                self._send_file(user_cache_path, content_type=mime, cache_seconds=0)
                return
            try:
                cached[0].unlink()
            except Exception:
                pass

        # Priority 3: not cached yet.
        # Default: fetch in the background and fail fast, so rendering a list of
        # dozens of bookmarks does not hold every request for several seconds.
        # wait=1 is for the explicit "refresh icon" action, where the user is
        # deliberately asking for the fetch to happen now.
        if params.get("wait", ["0"])[0] in ("1", "true", "yes"):
            cache_path = self._cache_favicon(url, user, force=True)
            if cache_path is not None:
                mime = self._image_mime_from_bytes(cache_path.read_bytes())
                self._send_file(cache_path, content_type=mime, cache_seconds=0)
                return
            self.send_error(404)
            return

        # Do not claim() here: cache_favicon() claims internally, and claiming
        # twice would make the second call see its own in-flight marker and bail
        # out, so the fetch would never actually run. Threads may pile up, but
        # the internal claim collapses them to a single real fetch per URL.
        if not favicon.is_cooling_down(url):
            threading.Thread(
                target=self._favicon_backfill,
                args=(user["uid"], url, 0),
                daemon=True,
            ).start()
        self.send_error(404)

    def api_update_user(self, uid: str):
        user = self._require_user()
        if not user or user["uid"] != uid:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        update = {}
        if "username" in data:
            update["username"] = data["username"]
        if "bio" in data:
            update["bio"] = data["bio"]
        ok = self.app.db.update_user(uid, update)
        if "new_uid" in data and data["new_uid"] != uid:
            try:
                new_uid = sanitize_uid(data["new_uid"])
            except ValueError as e:
                self._send_error(400, str(e))
                return
            if not self.app.db.update_user_uid(uid, new_uid):
                self._send_error(400, "用户 ID 已被占用")
                return
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_update_password(self, uid: str):
        user = self._require_user()
        if not user or user["uid"] != uid:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        from crypto import verify_password as vp
        if not vp(data.get("old_password", ""), user["password_hash"]):
            self._send_error(403, "旧密码错误")
            return
        if len(data.get("new_password", "")) < 6:
            self._send_error(400, "新密码至少 6 位")
            return
        self.app.db.update_user_password(user["uid"], hash_password(data["new_password"]))
        self._send_json(200, {"success": True, "message": "密码已修改，请重新登录"}, self._extra_headers() or None)

    def api_get_bookmarks(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        bookmarks = self.app.db.get_bookmarks(user["uid"])
        folders = self.app.db.get_folders(user["uid"])
        self._send_json(200, {"success": True, "bookmarks": bookmarks, "folders": folders}, self._extra_headers() or None)

    def api_create_bookmark(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()

        url = self._normalize_url(data.get("url", ""))
        if not url:
            self._send_error(400, "网址不能为空")
            return

        folder_id = data.get("folder_id")
        if folder_id is None or folder_id == "":
            folder_id = self.app.db.get_or_create_main_folder(user["uid"])["id"]
        else:
            try:
                folder_id = int(folder_id)
            except (ValueError, TypeError):
                folder_id = self.app.db.get_or_create_main_folder(user["uid"])["id"]

        title = (data.get("title") or "").strip()
        if not title:
            try:
                html = self._download_url(url, timeout=5, max_size=1024 * 1024)
                title = self._extract_title(html, urllib.parse.urlparse(url).netloc or url)
            except Exception:
                title = urllib.parse.urlparse(url).netloc or url

        # 站点图标改为后台补齐：抓取最坏要好几秒，绝不能压在「添加书签」这个请求上。
        # 未指定图标、或给的是外链/接口地址时，建完书签立刻返回，抓到后再回填。
        icon = data.get("icon", "")
        need_icon = not icon or icon.startswith(("http://", "https://", "/api/favicon"))
        icon = "" if need_icon else icon

        bid = self.app.db.create_bookmark(
            user["uid"],
            title,
            url,
            icon,
            folder_id,
            data.get("sort_order", 0),
        )
        self._send_json(200, {"success": True, "id": bid}, self._extra_headers() or None)

        if need_icon:
            threading.Thread(
                target=self._favicon_backfill,
                args=(user["uid"], url, bid),
                daemon=True,
            ).start()

    def _favicon_backfill(self, uid: str, url: str, bid: int) -> None:
        """
        后台抓图标。

        bid > 0：新建书签时调用，抓到后把 icon 回填到该条记录。
        bid == 0：由 /api/favicon 触发的补抓，此时不回填记录——缓存文件已经写进
        用户目录，下次请求 /api/favicon 就能命中，前端重试即可拿到图标。
        """
        try:
            cache_path = favicon.cache_favicon(url, self.app.config.images_dir, uid)
            if cache_path is None or not bid:
                return
            rel = cache_path.relative_to(self.app.config.images_dir)
            self.app.db.update_bookmark(uid, bid, {"icon": f"/data/images/{rel.as_posix()}"})
        except Exception:
            pass

    def api_update_bookmark(self, bid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        try:
            bid_int = int(bid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        ok = self.app.db.update_bookmark(user["uid"], bid_int, data)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_delete_bookmark(self, bid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            bid_int = int(bid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        # 删除前取回该书签的图标；删除后若无其他书签引用则回收 favicon 缓存，避免孤儿图标堆积
        icon = None
        for b in self.app.db.get_bookmarks(user["uid"]):
            if b.get("id") == bid_int:
                icon = b.get("icon")
                break
        ok = self.app.db.delete_bookmark(user["uid"], bid_int)
        if ok and icon:
            self._maybe_remove_favicon(user, icon)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def _maybe_remove_favicon(self, user: dict, icon):
        # 仅当图标位于用户 favicons 目录、且无其他书签仍引用该路径时才删除，防止误删共享图标
        if not icon or not icon.startswith("/data/images/"):
            return
        try:
            rel = icon[len("/data/images/"):].lstrip("/")
            target = (self.app.config.images_dir / rel).resolve()
            favicon_dir = (self.app.config.images_dir / user["uid"] / "favicons").resolve()
            if not str(target).startswith(str(favicon_dir)):
                return
            for b in self.app.db.get_bookmarks(user["uid"]):
                if b.get("icon") == icon:
                    return
            try:
                target.unlink()
            except Exception:
                pass
        except Exception:
            pass

    def api_reorder_bookmarks(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        orders = [(int(item["id"]), int(item["sort_order"])) for item in data.get("orders", [])]
        ok = self.app.db.reorder_bookmarks(user["uid"], orders)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_reorder_bookmark_items(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        items = []
        for item in data.get("items", []):
            items.append({
                "id": int(item["id"]),
                "type": str(item["type"]),
                "parent_id": int(item["parent_id"]) if item.get("parent_id") is not None else None,
                "sort_order": int(item["sort_order"]),
            })
        ok = self.app.db.reorder_bookmark_items(user["uid"], items)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_import_bookmarks(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        urls = data.get("urls", [])
        if not isinstance(urls, list):
            self._send_error(400, "urls 必须是数组")
            return

        folder_id = None
        if "folder_id" in data and data["folder_id"] is not None:
            try:
                folder_id = int(data["folder_id"])
            except (ValueError, TypeError):
                self._send_error(400, "folder_id 无效")
                return
            user_folders = self.app.db.get_folders(user["uid"])
            if not any(f["id"] == folder_id for f in user_folders):
                self._send_error(400, "文件夹不存在")
                return

        seen = set()
        unique_urls = []
        for raw in urls:
            if not isinstance(raw, str):
                continue
            url = raw.strip()
            if not url:
                continue
            if url in seen:
                continue
            seen.add(url)
            unique_urls.append(url)

        if not unique_urls:
            self._send_json(200, {"success": True, "created": []}, self._extra_headers() or None)
            return

        if folder_id is None:
            main = self.app.db.get_main_folder(user["uid"])
            folder_id = main["id"] if main else None

        created = []
        failed = []
        with ThreadPoolExecutor(max_workers=5) as executor:
            future_to_url = {
                executor.submit(self._import_one_bookmark, raw_url, user, folder_id): raw_url
                for raw_url in unique_urls
            }
            for future in as_completed(future_to_url):
                raw_url = future_to_url[future]
                try:
                    item = future.result()
                    if item:
                        created.append(item)
                    else:
                        failed.append({"url": raw_url, "reason": "无法获取页面或图标"})
                except Exception as e:
                    failed.append({"url": raw_url, "reason": str(e)})

        self._send_json(200, {"success": True, "created": created, "failed": failed}, self._extra_headers() or None)

    def api_import_bookmarks_html(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        html = data.get("html", "")
        if not isinstance(html, str):
            self._send_error(400, "html 必须是字符串")
            return

        main = self.app.db.get_main_folder(user["uid"])
        folder_id = main["id"] if main else None

        class _BookmarkHtmlParser(HTMLParser):
            def __init__(self):
                super().__init__()
                self.links: List[Tuple[str, str]] = []
                self._href: Optional[str] = None
                self._text: List[str] = []

            def handle_starttag(self, tag, attrs):
                if tag.lower() == "a":
                    attrs_dict = dict(attrs)
                    href = attrs_dict.get("href", "").strip()
                    if href:
                        self._href = href
                        self._text = []

            def handle_endtag(self, tag):
                if tag.lower() == "a" and self._href is not None:
                    title = "".join(self._text).strip()
                    self.links.append((self._href, title))
                    self._href = None
                    self._text = []

            def handle_data(self, data):
                if self._href is not None:
                    self._text.append(data)

        parser = _BookmarkHtmlParser()
        try:
            parser.feed(html)
        except Exception as e:
            self._send_error(400, f"HTML 解析失败: {e}")
            return

        if not parser.links:
            self._send_json(200, {"success": True, "created": [], "failed": []}, self._extra_headers() or None)
            return

        seen = set()
        created = []
        failed = []
        for href, title in parser.links:
            url = self._normalize_url(href)
            if not url:
                failed.append({"url": href, "reason": "URL 无效"})
                continue
            if url in seen:
                continue
            seen.add(url)
            item = self._import_one_bookmark(url, user, folder_id)
            if item:
                # _import_one_bookmark may have fetched its own title; override if HTML provided one.
                if title:
                    self.app.db.update_bookmark(user["uid"], item["id"], {"title": title})
                    item["title"] = title
                created.append(item)
            else:
                failed.append({"url": url, "reason": "无法获取页面或图标"})

        self._send_json(200, {"success": True, "created": created, "failed": failed}, self._extra_headers() or None)

    def _normalize_url(self, url: str) -> Optional[str]:
        url = url.strip()
        if not url:
            return None
        if " " in url or "\t" in url:
            return None
        if not re.match(r"^[a-zA-Z][-a-zA-Z0-9+.]*://", url):
            url = "https://" + url
        parsed = urllib.parse.urlparse(url)
        if not parsed.scheme or not parsed.netloc:
            return None
        return url

    def _extract_title(self, html_bytes: Optional[bytes], fallback: str) -> str:
        if not html_bytes:
            return fallback

        # Detect charset declared in HTML meta tag.
        head = html_bytes[:4096]
        meta_match = re.search(
            rb"<meta[^>]*charset=[\"']?([^\"'>\s]+)", head, re.IGNORECASE
        )
        encodings = []
        if meta_match:
            declared = meta_match.group(1).decode("ascii", errors="ignore").strip().lower()
            if declared:
                encodings.append(declared)
        encodings.extend(["utf-8", "gbk", "gb2312", "gb18030"])

        text = None
        for enc in encodings:
            try:
                text = html_bytes.decode(enc, errors="strict")
                break
            except (UnicodeDecodeError, LookupError):
                continue
        if text is None:
            text = html_bytes.decode("utf-8", errors="ignore")

        match = re.search(r"<title[^>]*>(.*?)</title>", text, re.IGNORECASE | re.DOTALL)
        if match:
            title = re.sub(r"\s+", " ", match.group(1)).strip()
            if title:
                return title
        return fallback

    def _import_one_bookmark(self, raw_url: str, user: dict, folder_id: Optional[int]) -> Optional[dict]:
        url = self._normalize_url(raw_url)
        if not url:
            return None

        parsed = urllib.parse.urlparse(url)
        fallback_title = parsed.netloc or url

        html = self._download_url(url, timeout=5, max_size=1024 * 1024)
        title = self._extract_title(html, fallback_title)

        cache_path = self._cache_favicon(url, user)
        icon = ""
        if cache_path:
            try:
                rel = cache_path.relative_to(self.app.config.images_dir)
                icon = f"/data/images/{rel.as_posix()}"
            except Exception:
                icon = ""

        bid = self.app.db.create_bookmark(
            user["uid"],
            title,
            url,
            icon,
            folder_id,
            0,
        )
        return {"id": bid, "title": title, "url": url, "icon": icon}

    def api_get_bookmark_folders(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        folders = self.app.db.get_folders(user["uid"])
        self._send_json(200, {"success": True, "folders": folders}, self._extra_headers() or None)

    def api_create_bookmark_folder(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        parent_id = data.get("parent_id")
        if parent_id is None:
            main = self.app.db.get_main_folder(user["uid"])
            if main:
                parent_id = main["id"]
        fid = self.app.db.create_folder(
            user["uid"],
            data.get("name", "新建文件夹"),
            parent_id,
            1 if data.get("expanded", True) else 0,
            data.get("sort_order", 0),
        )
        self._send_json(200, {"success": True, "id": fid}, self._extra_headers() or None)

    def api_update_bookmark_folder(self, fid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            fid_int = int(fid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        data = self._read_json()
        if "expanded" in data:
            data["expanded"] = 1 if data["expanded"] else 0
        ok = self.app.db.update_folder(user["uid"], fid_int, data)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_delete_bookmark_folder(self, fid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            fid_int = int(fid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        ok = self.app.db.delete_folder(user["uid"], fid_int)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_get_search_engines(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        self.app.db.ensure_default_search_engines(user["uid"])
        engines = self.app.db.get_search_engines(user["uid"])
        self._send_json(200, {"success": True, "engines": engines}, self._extra_headers() or None)

    def api_create_search_engine(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        name = (data.get("name") or "").strip()
        url_template = (data.get("url_template") or "").strip()
        if not name:
            self._send_error(400, "名称不能为空")
            return
        if not url_template:
            self._send_error(400, "搜索 URL 不能为空")
            return
        if "%s" not in url_template:
            self._send_error(400, "搜索 URL 必须包含 %s")
            return
        has_any = self.app.db.get_search_engines(user["uid"])
        is_default = data.get("is_default", not has_any)
        sid = self.app.db.create_search_engine(
            user["uid"],
            name,
            (data.get("keyword") or "").strip(),
            url_template,
            data.get("sort_order", 0),
            is_default,
        )
        self._send_json(200, {"success": True, "id": sid}, self._extra_headers() or None)

    def api_update_search_engine(self, sid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            sid_int = int(sid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        data = self._read_json()
        update = {}
        if "name" in data:
            name = str(data["name"]).strip()
            if not name:
                self._send_error(400, "名称不能为空")
                return
            update["name"] = name
        if "keyword" in data:
            update["keyword"] = str(data["keyword"]).strip()
        if "url_template" in data:
            url_template = str(data["url_template"]).strip()
            if not url_template:
                self._send_error(400, "搜索 URL 不能为空")
                return
            if "%s" not in url_template:
                self._send_error(400, "搜索 URL 必须包含 %s")
                return
            update["url_template"] = url_template
        if "sort_order" in data:
            update["sort_order"] = int(data["sort_order"])
        if "is_default" in data:
            update["is_default"] = 1 if data["is_default"] else 0
        if not update:
            self._send_error(400, "没有要更新的内容")
            return
        ok = self.app.db.update_search_engine(user["uid"], sid_int, update)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_delete_search_engine(self, sid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            sid_int = int(sid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        ok = self.app.db.delete_search_engine(user["uid"], sid_int)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_reorder_bookmark_folders(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        orders = [(int(item["id"]), int(item["sort_order"])) for item in data.get("orders", [])]
        ok = self.app.db.reorder_folders(user["uid"], orders)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def _get_post_owner(self, pid: int) -> Optional[str]:
        c = self.app.db._conn().cursor()
        row = c.execute("SELECT uid FROM posts WHERE id = ?", (pid,)).fetchone()
        return row["uid"] if row else None

    def _find_post_column(self, uid: str, cid: int) -> Optional[dict]:
        for col in self.app.db.get_post_columns(uid):
            if col["id"] == cid:
                return col
        return None

    def _parse_post_column_id(self, data: dict, uid: str) -> Optional[int]:
        raw = data.get("column_id")
        if raw is None:
            return None
        try:
            cid = int(raw)
        except (ValueError, TypeError):
            return None
        if self._find_post_column(uid, cid) is None:
            return None
        return cid

    def api_get_posts(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        column_id_raw = params.get("column_id", [""])[0]
        column_id = None
        if column_id_raw:
            try:
                column_id = int(column_id_raw)
                if self._find_post_column(user["uid"], column_id) is None:
                    self._send_error(400, "专栏不存在")
                    return
            except ValueError:
                self._send_error(400, "column_id 无效")
                return
        try:
            page = max(1, int(params.get("page", ["1"])[0]))
            per_page = max(1, min(100, int(params.get("per_page", ["10"])[0])))
        except ValueError:
            self._send_error(400, "分页参数无效")
            return
        offset = (page - 1) * per_page
        posts = self.app.db.get_posts(user["uid"], column_id=column_id, limit=per_page, offset=offset)
        total = self.app.db.count_posts(user["uid"], column_id=column_id)
        has_more = offset + len(posts) < total
        columns = self.app.db.get_post_columns(user["uid"])
        self._send_json(
            200,
            {"success": True, "posts": posts, "columns": columns, "has_more": has_more, "total": total},
            self._extra_headers() or None,
        )

    def api_get_post_columns(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        columns = self.app.db.get_post_columns(user["uid"])
        self._send_json(200, {"success": True, "columns": columns}, self._extra_headers() or None)

    def api_create_post_column(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        name = data.get("name", "").strip()
        if not name:
            self._send_error(400, "专栏名称不能为空")
            return
        cid = self.app.db.create_post_column(user["uid"], name, 0, 0)
        self._send_json(200, {"success": True, "id": cid}, self._extra_headers() or None)

    def api_reorder_post_columns(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        column_ids = data.get("column_ids", [])
        if not isinstance(column_ids, list):
            self._send_error(400, "column_ids 必须是数组")
            return
        try:
            column_ids = [int(cid) for cid in column_ids]
        except (ValueError, TypeError):
            self._send_error(400, "column_ids 元素必须是整数")
            return
        ok = self.app.db.reorder_post_columns(user["uid"], column_ids)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_update_post_column(self, cid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            cid_int = int(cid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        if self._find_post_column(user["uid"], cid_int) is None:
            self._send_error(404, "专栏不存在")
            return
        data = self._read_json()
        name = data.get("name")
        sort_order = data.get("sort_order")
        if name is None and sort_order is None:
            self._send_error(400, "缺少 name 或 sort_order")
            return
        try:
            sort_order_int = int(sort_order) if sort_order is not None else None
        except (ValueError, TypeError):
            self._send_error(400, "sort_order 无效")
            return
        ok = self.app.db.update_post_column(
            cid_int,
            name.strip() if name is not None else None,
            sort_order_int,
        )
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_delete_post_column(self, cid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            cid_int = int(cid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        column = self._find_post_column(user["uid"], cid_int)
        if column is None:
            self._send_error(404, "专栏不存在")
            return
        if column.get("is_default"):
            self._send_error(400, "不能删除默认专栏")
            return
        default = self.app.db.get_default_post_column(user["uid"])
        if default is None:
            self._send_error(500, "默认专栏不存在")
            return
        self.app.db.move_posts_to_column(user["uid"], cid_int, default["id"])
        ok = self.app.db.delete_post_column(cid_int, default["id"])
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_create_post(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        column_id = self._parse_post_column_id(data, user["uid"])
        if data.get("column_id") is not None and column_id is None:
            self._send_error(400, "专栏不存在")
            return
        content = _sanitize_html(data.get("content", ""))
        created_at = data.get("created_at")
        updated_at = data.get("updated_at")
        pid = self.app.db.create_post(
            user["uid"],
            content,
            data.get("images", []),
            data.get("attachments", []),
            column_id,
            created_at,
            updated_at,
        )
        self._send_json(200, {"success": True, "id": pid}, self._extra_headers() or None)

    def api_update_post(self, pid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            pid_int = int(pid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        owner = self._get_post_owner(pid_int)
        if owner is None:
            self._send_error(404, "文章不存在")
            return
        if owner != user["uid"]:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        column_id = self._parse_post_column_id(data, user["uid"])
        if data.get("column_id") is not None and column_id is None:
            self._send_error(400, "专栏不存在")
            return
        content = _sanitize_html(data.get("content", ""))
        created_at = data.get("created_at")
        updated_at = data.get("updated_at")
        ok = self.app.db.update_post(
            user["uid"],
            pid_int,
            content,
            data.get("images", []),
            data.get("attachments", []),
            column_id,
            created_at,
            updated_at,
        )
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_get_post(self, pid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            pid_int = int(pid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        post = self.app.db.get_post(user["uid"], pid_int)
        if post is None:
            self._send_error(404, "文章不存在")
            return
        self._send_json(200, {"success": True, "post": post}, self._extra_headers() or None)

    def api_update_post_order(self, pid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            pid_int = int(pid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        owner = self._get_post_owner(pid_int)
        if owner is None:
            self._send_error(404, "文章不存在")
            return
        if owner != user["uid"]:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        target_id = data.get("target_id")
        position = data.get("position")
        if target_id is None or position not in ("before", "after"):
            self._send_error(400, "缺少 target_id 或 position")
            return
        try:
            target_id_int = int(target_id)
        except (ValueError, TypeError):
            self._send_error(400, "target_id 无效")
            return
        ok = self.app.db.reorder_post_relative(pid_int, target_id_int, position)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_update_post_pin(self, pid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            pid_int = int(pid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        owner = self._get_post_owner(pid_int)
        if owner is None:
            self._send_error(404, "文章不存在")
            return
        if owner != user["uid"]:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        pin_status = data.get("pin_status", "none")
        if pin_status not in {"none", "top", "bottom"}:
            self._send_error(400, "pin_status 无效")
            return
        ok = self.app.db.update_post_pin_status(pid_int, pin_status)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_delete_post(self, pid: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            pid_int = int(pid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        deleted_post = self.app.db.get_post(user["uid"], pid_int)
        ok = self.app.db.delete_post(user["uid"], pid_int)
        cleanup_info = None
        if ok and deleted_post:
            try:
                deleted, freed = cleanup_unused_files(self.app.config, self.app.db, user["uid"], deleted_post)
                cleanup_info = {"deleted": deleted, "freed_bytes": freed}
            except Exception:
                pass
        self._send_json(200 if ok else 400, {"success": ok, "cleanup": cleanup_info}, self._extra_headers() or None)

    def _read_uploaded_image(self, max_size: int = MAX_IMAGE_SIZE):
        content_type = self.headers.get("Content-Type", "")
        if not content_type.startswith("multipart/form-data"):
            self._send_error(400, "需要 multipart/form-data")
            return None, None
        form = cgi.FieldStorage(fp=self.rfile, headers=self.headers, environ={"REQUEST_METHOD": "POST"})
        if "file" not in form or not form["file"].file:
            self._send_error(400, "缺少文件")
            return None, None
        field = form["file"]
        mime = field.type
        if mime not in ALLOWED_IMAGE_TYPES:
            self._send_error(400, "不支持的图片格式")
            return None, None
        data = field.file.read()
        if len(data) > max_size:
            self._send_error(400, "图片超过限制")
            return None, None
        ext = FILE_TYPE_EXTENSIONS.get(mime, "bin")
        return data, ext

    def _save_user_image(self, user: dict, data: bytes, ext: str, prefix: str) -> str:
        filename = f"{prefix}_{now_ms()}.{ext}"
        user_dir = self.app.config.images_dir / user["uid"]
        user_dir.mkdir(parents=True, exist_ok=True)
        dest = user_dir / filename
        with open(dest, "wb") as f:
            f.write(data)
        return f"{user['uid']}/{filename}"

    def api_upload_avatar(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data, ext = self._read_uploaded_image(MAX_AVATAR_SIZE)
        if data is None:
            return
        rel_path = self._save_user_image(user, data, ext, "avatar")
        avatar_url = f"/data/images/{rel_path}"
        self.app.db.update_user(user["uid"], {"avatar": avatar_url})
        self._send_json(200, {"success": True, "path": avatar_url}, self._extra_headers() or None)

    def api_upload_cover(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data, ext = self._read_uploaded_image(MAX_AVATAR_SIZE)
        if data is None:
            return
        rel_path = self._save_user_image(user, data, ext, "cover")
        cover_url = f"/data/images/{rel_path}"
        self.app.db.update_user(user["uid"], {"cover": cover_url})
        self._send_json(200, {"success": True, "path": cover_url}, self._extra_headers() or None)

    def api_upload_image(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data, ext = self._read_uploaded_image()
        if data is None:
            return
        rel_path = self._save_user_image(user, data, ext, "img")
        self._send_json(200, {"success": True, "path": f"/data/images/{rel_path}"}, self._extra_headers() or None)

    def api_upload_file(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return

        mime = self.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()
        filename = urllib.parse.unquote(self.headers.get("X-File-Name", "file"))

        if mime in ALLOWED_IMAGE_TYPES:
            category = "image"
            max_size = MAX_IMAGE_SIZE
        elif mime in ALLOWED_VIDEO_TYPES:
            category = "video"
            max_size = MAX_VIDEO_SIZE
        elif mime in ALLOWED_FILE_TYPES:
            category = "file"
            max_size = None
        else:
            self._send_error(400, "不支持的文件格式")
            return

        try:
            total_length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            self._send_error(400, "Content-Length 无效")
            return
        if total_length <= 0:
            self._send_error(400, "缺少 Content-Length")
            return
        if max_size and total_length > max_size:
            self._send_error(400, f"{category}超过限制")
            return

        ext = FILE_TYPE_EXTENSIONS.get(mime, "bin")
        safe_name = f"{category}_{now_ms()}.{ext}"
        user_dir = self.app.config.images_dir / user["uid"]
        user_dir.mkdir(parents=True, exist_ok=True)
        dest = user_dir / safe_name

        try:
            remaining = total_length
            with open(dest, "wb") as f:
                while remaining > 0:
                    chunk_size = min(remaining, 65536)
                    chunk = self.rfile.read(chunk_size)
                    if not chunk:
                        break
                    f.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                dest.unlink(missing_ok=True)
                self._send_error(400, "上传数据不完整")
                return
        except Exception as e:
            dest.unlink(missing_ok=True)
            self._send_error(500, f"保存文件失败: {e}")
            return

        path = f"/data/images/{user['uid']}/{safe_name}"
        self._send_json(
            200,
            {
                "success": True,
                "type": category,
                "path": path,
                "name": filename,
                "size": total_length,
            },
            self._extra_headers() or None,
        )

    def api_set_clipboard(self):
        """把浏览器（用户当前设备）读到的剪贴板文本写进服务端机器的剪贴板。"""
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        text = data.get("text")
        if not isinstance(text, str) or not text:
            self._send_error(400, "剪贴板内容为空")
            return
        size = len(text.encode("utf-8"))
        if size > clipboard.MAX_TEXT_BYTES:
            self._send_error(413, f"内容过大（{size} 字节），上限 {clipboard.MAX_TEXT_BYTES} 字节")
            return
        ok, message = clipboard.set_clipboard_text(text)
        if not ok:
            self._send_error(500, message)
            return
        self._send_json(200, {
            "success": True,
            "chars": len(text),
            "bytes": size,
            "message": "已写入服务器剪贴板",
        }, self._extra_headers() or None)

    def api_clear_cache(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return

        images_dir = self.app.config.images_dir.resolve()
        # 复用统一的引用收集（含书签 favicon 按 URL 哈希的保护），避免手动清缓存误删正在使用的图标
        referenced = _collect_referenced_files(self.app.db, user["uid"])

        deleted = 0
        freed = 0
        for path in images_dir.rglob("*"):
            if not path.is_file():
                continue
            try:
                resolved = path.resolve()
                if not str(resolved).startswith(str(images_dir)):
                    continue
            except Exception:
                continue
            rel = path.relative_to(images_dir).as_posix()
            if rel in referenced:
                continue
            if rel in ("config.ini", "site.db"):
                continue
            try:
                size = path.stat().st_size
                path.unlink()
                deleted += 1
                freed += size
            except Exception:
                pass

        self._send_json(200, {"success": True, "deleted": deleted, "freed_bytes": freed}, self._extra_headers() or None)

    def api_backup_user_data(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        try:
            result = self.app.db.backup_user_data(self.app.config, user["uid"])
            self._send_json(200, {"success": True, "filename": result["filename"], "path": result["path"]}, self._extra_headers() or None)
        except ValueError as e:
            self._send_error(400, str(e))
        except Exception as e:
            self._send_error(500, f"备份失败: {e}")

    # --- EverythingServer integration ---

    def _get_mount_points_for_user(self, user: dict) -> Dict[str, str]:
        if user.get("is_admin"):
            return self.app.config.get_mount_points()
        if user.get("is_guest"):
            return self.app.config.get_anonymous_mount_points()
        # 用户绑定只允许来自全局池；全局里已删除的条目视为失效，不再下发，
        # 避免「GUI 已删除、主页仍显示」的历史残留。失效条目可在管理后台解绑。
        pool = self.app.config.get_mount_points()
        mounts = self.app.db.get_user_mount_points(user["uid"])
        return {n: p for n, p in mounts.items() if pool.get(n) == p}

    def _all_known_mount_paths(self) -> list:
        """全局 + 匿名 + 所有用户已分配的挂载点路径。

        下载模块的白名单只允许这些路径，用于把已从挂载点里删掉的目录清理掉，
        否则删掉的目录仍能通过模块的白名单校验继续被写入。
        """
        paths = list(self.app.config.get_mount_points().values())
        paths += list(self.app.config.get_anonymous_mount_points().values())
        try:
            paths += self.app.db.get_all_user_mount_points()
        except Exception:
            pass
        return [p for p in paths if p]


    def _send_file_stream(self, file_path: Path, content_type: Optional[str] = None, as_attachment: bool = False, filename: Optional[str] = None):
        if not file_path.exists() or not file_path.is_file():
            self.send_error(404)
            return
        if content_type is None:
            content_type = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
        stat = file_path.stat()
        total_size = stat.st_size
        etag = self._file_etag(stat)
        last_modified = self.date_time_string(stat.st_mtime)
        range_header = self.headers.get("Range", "")

        # 只有内联播放的视频/音频才走「长连接 + 可缓存」这套策略。
        is_streamable = content_type.startswith(("video/", "audio/")) and not as_attachment
        if is_streamable:
            # 原先这里是 no-store：浏览器既不落盘也不复用，<video> 每换一个视频
            # （或回看刚看过的）都必须从头重新拉字节，表现就是长时间「加载中」。
            cache_control = "private, max-age=3600"
        else:
            cache_control = "no-store, no-cache, must-revalidate"

        # 条件请求：整段请求命中缓存直接 304，省掉视频头部字节的重传。
        if is_streamable and not range_header:
            if_none_match = self.headers.get("If-None-Match", "")
            if if_none_match:
                tags = [t.strip() for t in if_none_match.split(",")]
                if etag in tags or "*" in tags:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.send_header("Last-Modified", last_modified)
                    self.send_header("Cache-Control", cache_control)
                    self.end_headers()
                    return

        start = 0
        end = total_size - 1 if total_size > 0 else 0
        status = 200

        if range_header.startswith("bytes=") and total_size > 0:
            # If-Range 不匹配说明文件已变动，此时必须忽略 Range 返回完整内容，
            # 否则浏览器会把新旧片段拼成损坏的媒体流（表现为解码失败/卡住）。
            if_range = self.headers.get("If-Range", "").strip()
            stale = bool(if_range) and if_range not in (etag, last_modified)
            if not stale:
                try:
                    range_spec = range_header[len("bytes="):].split(",")[0].strip()
                    if "-" in range_spec:
                        start_str, end_str = range_spec.split("-", 1)
                        if start_str == "":
                            # suffix range: last N bytes
                            suffix = int(end_str) if end_str else 0
                            start = max(0, total_size - suffix)
                            end = total_size - 1
                        else:
                            start = int(start_str)
                            end = int(end_str) if end_str else total_size - 1
                        if start < 0 or start >= total_size or start > end:
                            self.send_error(416, "Range Not Satisfiable")
                            return
                        end = min(end, total_size - 1)
                        status = 206
                except Exception:
                    # Ignore malformed range header and fall back to full content.
                    pass

        try:
            if is_streamable:
                # 升级到 HTTP/1.1 并保持连接：<video> 会对同一文件并发发起多个
                # Range 分片请求，HTTP/1.0 下每个分片都得重建 TCP 连接，而浏览器
                # 对同一域的并发连接数有限，分片排队就表现成迟迟不出画面。
                self.protocol_version = "HTTP/1.1"
                self.close_connection = False
                # 长连接必须有空闲超时，否则浏览器闲置的连接会一直占住
                # ThreadingHTTPServer 的工作线程。超时后 BaseHTTPRequestHandler
                # 会自行结束该连接。
                try:
                    self.connection.settimeout(120)
                except OSError:
                    pass
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("ETag", etag)
            self.send_header("Last-Modified", last_modified)
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{total_size}")
            if as_attachment:
                self.send_header("Content-Disposition", _content_disposition_header(filename or file_path.name))
            self.send_header("Cache-Control", cache_control)
            if is_streamable:
                self.send_header("Connection", "keep-alive")
            self.end_headers()
        except Exception as e:
            # If header writing fails (e.g. encoding issue) do not leave a half-
            # built response; send a clean error instead of duplicating headers.
            self._send_error(500, f"准备响应失败: {e}")
            return
        try:
            # 大块读取减少 write() 次数，降低长时间播放时的系统调用开销。
            chunk_size = 1048576 if is_streamable else 65536
            with open(file_path, "rb") as f:
                if start:
                    f.seek(start)
                remaining = end - start + 1
                while remaining > 0:
                    chunk = f.read(min(chunk_size, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            # 客户端主动断开（切视频/seek）属正常情况，但要结束该长连接。
            self.close_connection = True


    def _serve_static_subdir(self, rel_path: str):
        target = STATIC_DIR / rel_path
        if not str(target.resolve()).startswith(str(STATIC_DIR.resolve())):
            self.send_error(403)
            return
        if not target.exists() or target.is_dir():
            self.send_error(404)
            return
        mime, _ = mimetypes.guess_type(str(target))
        mime = mime or "application/octet-stream"
        try:
            st = target.stat()
        except OSError:
            self.send_error(404)
            return

        etag = self._file_etag(st)
        last_modified = self.date_time_string(st.st_mtime)
        if_none_match = self.headers.get("If-None-Match")
        if if_none_match and if_none_match == etag:
            self._send_304(etag, last_modified)
            return

        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, must-revalidate, max-age=0")
        self.send_header("ETag", etag)
        self.send_header("Last-Modified", last_modified)
        self.end_headers()
        self.wfile.write(data)

    def handle_everything(self, path: str, query: str):
        user = self._require_user()
        if not user:
            self.send_error(401, "未登录")
            return

        if path == "/everything/" or path == "/everything/index.html":
            self._serve_static_subdir("everything/index.html")
            return

        if path.endswith((".html", ".js", ".css", ".ico", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp")):
            rel = path[1:]
            if "/" not in rel or rel.startswith("everything/") or rel.startswith("admin/"):
                self._serve_static_subdir(rel)
            else:
                self.send_error(404)
            return

        if path == "/everything/api/list":
            self.api_everything_list(query)
        elif path == "/everything/api/search":
            self.api_everything_search(query)
        elif path == "/everything/api/images":
            self.api_everything_images(query)
        elif path == "/everything/api/videos":
            self.api_everything_videos(query)
        elif path == "/everything/api/mhtml":
            self.api_everything_mhtml(query)
        elif path == "/everything/api/download":
            self.api_everything_download(query)
        elif path == "/everything/api/view":
            self.api_everything_view(query)
        elif path == "/everything/api/stream_prepare":
            self.api_everything_stream_prepare(query)
        elif path == "/everything/api/stream_view":
            self.api_everything_stream_view(query)
        else:
            self.send_error(404)

    def api_everything_list(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        mount = params.get("mount", [""])[0]
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        target = mount if mount else path
        result = list_directory(target, mount_points)
        if result.get("success"):
            self._send_json(200, result, self._extra_headers() or None)
        else:
            self._send_json(403 if result.get("error") == "路径超出挂载点范围" else 400, result, self._extra_headers() or None)

    def api_everything_search(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        q = params.get("q", [""])[0].strip()
        mount_points = self._get_mount_points_for_user(user)
        results = search_files(q, mount_points)
        self._send_json(200, {"success": True, "results": results, "total": len(results), "query": q}, self._extra_headers() or None)

    def api_everything_images(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        result = get_images_in_directory(path, mount_points)
        if result.get("success"):
            self._send_json(200, result, self._extra_headers() or None)
        else:
            self._send_json(400, result, self._extra_headers() or None)

    def api_everything_videos(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        result = get_douyin_videos(path, mount_points)
        if result.get("success"):
            self._send_json(200, result, self._extra_headers() or None)
        else:
            self._send_json(400, result, self._extra_headers() or None)

    def api_everything_mhtml(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        if not is_path_safe(path, mount_points):
            self._send_error(403, "路径超出挂载点范围")
            return
        if not os.path.isfile(path):
            self._send_error(404, "文件不存在")
            return
        if os.path.splitext(path)[1].lower() not in (".mht", ".mhtml"):
            self._send_error(400, "不支持的文件类型")
            return
        try:
            html_content = parse_mhtml_file(path)
            self._send_json(200, {"success": True, "html": html_content, "name": os.path.basename(path)}, self._extra_headers() or None)
        except Exception as e:
            self._send_error(500, f"解析失败: {e}")

    def api_everything_download(self, query: str):
        user = self._require_user()
        if not user:
            self.send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        info = get_file_info(path, mount_points)
        if not info:
            self.send_error(403, "禁止访问")
            return
        mime, file_path, _size = info
        self._send_file_stream(Path(file_path), content_type=mime, as_attachment=True)

    def api_everything_view(self, query: str):
        user = self._require_user()
        if not user:
            self.send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        info = get_file_info(path, mount_points)
        if not info:
            self.send_error(403, "禁止访问")
            return
        mime, file_path, _size = info
        self._send_file_stream(Path(file_path), content_type=mime, as_attachment=False)

    def _resolve_stream_target(self, query: str):
        """解析 stream 接口的 path 参数并做挂载点校验。

        返回 (mime, 原文件路径) 或 None。校验对象始终是**原视频**，
        客户端无法直接指定缓存文件，避免绕过挂载点越权读取。
        """
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return None
        params = urllib.parse.parse_qs(query)
        path = params.get("path", [""])[0]
        mount_points = self._get_mount_points_for_user(user)
        info = get_file_info(path, mount_points)
        if not info:
            self._send_error(403, "禁止访问")
            return None
        mime, file_path, _size = info
        return mime, file_path

    def api_everything_stream_prepare(self, query: str):
        """按需生成 faststart 缓存副本并回报进度，原视频不会被修改。

        前端轮询此接口：state 为 ready / not_needed 时改播 stream_view，
        为 unavailable / error 时直接回退播放原文件。
        """
        resolved = self._resolve_stream_target(query)
        if resolved is None:
            return
        _mime, file_path = resolved
        try:
            status = video_stream.prepare_stream(file_path)
        except Exception as e:
            status = {"state": video_stream.STATE_ERROR, "progress": 0, "error": str(e)}
        status["success"] = True
        self._send_json(200, status, self._extra_headers() or None)

    def api_everything_stream_view(self, query: str):
        """播放 faststart 缓存副本；尚未就绪时回退播放原文件。"""
        resolved = self._resolve_stream_target(query)
        if resolved is None:
            return
        mime, file_path = resolved
        cached = None
        try:
            cached = video_stream.cached_copy(file_path)
        except Exception:
            cached = None
        if cached:
            self._send_file_stream(Path(cached), content_type=mime, as_attachment=False)
        else:
            # 副本还没生成好，直接播原文件，避免卡在黑屏。
            self._send_file_stream(Path(file_path), content_type=mime, as_attachment=False)

    def api_everything_upload(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        content_type = self.headers.get("Content-Type", "")
        if not content_type.startswith("multipart/form-data"):
            self._send_error(400, "需要 multipart/form-data")
            return
        form = cgi.FieldStorage(fp=self.rfile, headers=self.headers, environ={"REQUEST_METHOD": "POST"})
        uploaded = []
        if "file" in form and form["file"].file:
            fields = form["file"] if isinstance(form["file"], list) else [form["file"]]
            for field in fields:
                if not field.filename:
                    continue
                filename = os.path.basename(field.filename)
                relative_path = ""
                if "relative_path" in form and form["relative_path"].value:
                    raw_rel = form["relative_path"].value.strip().replace("\\", "/").lstrip("/")
                    norm = os.path.normpath(raw_rel)
                    if norm.startswith("..") or os.path.isabs(norm):
                        relative_path = os.path.basename(raw_rel)
                    else:
                        relative_path = raw_rel
                if relative_path:
                    dest = self.app.config.upload_dir / relative_path
                else:
                    dest = self.app.config.upload_dir / filename
                if dest.exists():
                    # 目标已存在，按时间戳建子目录再存（保留原相对结构）
                    sub_dir = self.app.config.upload_dir / datetime.datetime.now().strftime("%Y%m%d%H%M%S")
                    sub_dir.mkdir(parents=True, exist_ok=True)
                    dest = sub_dir / dest.relative_to(self.app.config.upload_dir)
                dest.parent.mkdir(parents=True, exist_ok=True)
                with open(dest, "wb") as f:
                    while True:
                        chunk = field.file.read(65536)
                        if not chunk:
                            break
                        f.write(chunk)
                # 若客户端传来原修改时间，则回写文件的 mtime
                if "last_modified_ms" in form and form["last_modified_ms"].value:
                    try:
                        mtime = int(form["last_modified_ms"].value) / 1000
                        atime = dest.stat().st_atime
                        os.utime(dest, (atime, mtime))
                    except Exception:
                        pass
                uploaded.append({"name": dest.name, "path": str(dest)})
        self._send_json(200, {"success": True, "uploaded": uploaded}, self._extra_headers() or None)

    # --- 视频下载模块（可拆卸，缺失时全部降级） ---

    def _video_user(self) -> Optional[dict]:
        """视频下载模块的所有接口都要求真实登录用户，游客与未登录一律拒绝。"""
        user = self._require_user()
        if not user or user.get("is_guest"):
            return None
        return user

    # --- 内嵌视频下载器的反向代理 ---
    # 下载器是独立的明文 http 服务，https 主页里直接 iframe 会被浏览器按混合内容拦掉
    # （内嵌区域空白/报错）。这里把 /video/embed/... 转发到 127.0.0.1:<下载器端口>/...，
    # 让 iframe 与主页同源：既避开混合内容限制，也复用主页那张证书，不必给下载器单独配 TLS。
    VIDEO_EMBED_PREFIX = "/video/embed"

    def _video_embed_port(self) -> Optional[int]:
        """取当前下载器端口。宿主启动的实例直接用缓存，外部实例才探测（结果缓存 5 秒）。"""
        video = getattr(self.app, "video", None)
        if video is None:
            return None
        port = getattr(video, "_owned_port", None)
        if port:
            return int(port)
        cached = getattr(self.app, "_video_embed_port_cache", None)
        now = time.time()
        if cached and now - cached[0] < 5:
            return cached[1]
        found = video.find_running_port()
        port = int(found[0]) if found else None
        self.app._video_embed_port_cache = (now, port)
        return port

    def handle_video_embed(self, path: str, query: str):
        """把 /video/embed/... 同源转发给本机的视频下载器进程。"""
        port = self._video_embed_port()
        if not port:
            self._send_error(503, "视频下载服务未运行，请先在主页「下载视频」里启动它")
            return
        target = path[len(self.VIDEO_EMBED_PREFIX):] or "/"
        if not target.startswith("/"):
            target = "/" + target
        if query:
            target += "?" + query

        length = int(self.headers.get("Content-Length", 0) or 0)
        body = self.rfile.read(length) if length > 0 else None
        headers = {}
        for name in ("Content-Type", "Accept", "X-Video-Downloader-Token"):
            value = self.headers.get(name)
            if value:
                headers[name] = value
        if body is not None:
            headers["Content-Length"] = str(len(body))

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            conn.request(self.command, target, body=body, headers=headers)
            response = conn.getresponse()
            status = response.status
            response_headers = response.getheaders()
            data = response.read()
        except Exception as e:
            self._send_error(502, f"无法连接视频下载服务：{e}")
            return
        finally:
            conn.close()

        self.send_response(status)
        for name, value in response_headers:
            # 长度与连接由本层重算，避免与 keep-alive / 分块编码冲突
            if name.lower() in ("content-length", "transfer-encoding", "connection"):
                continue
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def handle_video_api(self, path: str, query: str):
        """视频下载模块的接口。界面本身是主页里的组件，这里只提供数据。"""
        user = self._video_user()
        if not user:
            self._send_error(401, "未登录")
            return
        if path == "/video/api/status":
            # 状态查询只读：config.json 由所有用户与运行中实例共享，
            # 在轮询里写盘会让多用户互相覆盖并产生每秒级磁盘写入。
            state = self.app.video.status(self._get_mount_points_for_user(user))
            state["success"] = True
            # 状态随挂载点配置实时变化，禁止缓存，避免删掉挂载点后仍显示旧值
            self._send_json(200, state, (self._extra_headers() or []) + [("Cache-Control", "no-store")])
        else:
            self.send_error(404)

    def api_video_start(self):
        user = self._video_user()
        if not user:
            self._send_error(401, "未登录")
            return
        result = self.app.video.start(self._get_mount_points_for_user(user), self._all_known_mount_paths())
        self._send_json(200 if result.get("ok") else 500, {"success": bool(result.get("ok")), **result},
                        self._extra_headers() or None)

    def api_video_stop(self):
        if not self._video_user():
            self._send_error(401, "未登录")
            return
        result = self.app.video.stop()
        self._send_json(200 if result.get("ok") else 409, {"success": bool(result.get("ok")), **result},
                        self._extra_headers() or None)

    def api_video_relay(self):
        """把下载完成的文件从模块临时目录搬到目标目录。

        本机有一条按路径划界的策略：位于 SelfServer 项目目录内的可执行文件
        不能写用户数据目录（Downloads 等），而同一份二进制换个位置就能写。
        因此模块先把文件落在项目盘内的临时目录，再由宿主（宿主身份的进程不受
        该限制）代为搬运。严格校验两侧路径，避免被当成任意文件读写接口。
        """
        # 令牌先行。模块是独立进程，调用本接口时不会携带宿主会话 Cookie，
        # 早前先查会话 → 搬运必然 401「未登录」，表现为「视频已完整下载却搬不进目录」，
        # 而文件被留在模块临时目录里。调用方身份改由令牌保证：它在宿主启动时随机生成、
        # 只通过环境变量注入模块进程，路径边界照旧逐项校验。
        token = self.headers.get("X-Relay-Token") or ""
        if not token or not secrets.compare_digest(token, self.app.video.relay_token):
            self._send_error(403, "搬运令牌无效")
            return
        user = self._video_user()
        # 浏览器直连（带会话）按该用户的挂载点判定；模块搬运（无会话）退化为
        # 「目标必须落在任一已配置挂载点内」，避免普通用户独有的挂载点被误拒。
        if user:
            mounts = self._get_mount_points_for_user(user)
        else:
            mounts = {p: p for p in self._all_known_mount_paths()}
        data = self._read_json()
        source = str(data.get("source") or "").strip()
        target = str(data.get("target") or "").strip()
        if not source or not target:
            self._send_error(400, "source 与 target 必填")
            return
        # 源：必须是模块临时目录下的文件
        temp_root = (self.app.video.module_dir / "bin" / ".tmp").resolve()
        uploads_root = None
        try:
            uploads_root = (self.app.video.project_dir / "upload").resolve()
        except OSError:
            uploads_root = None
        try:
            src = Path(source).resolve()
        except OSError:
            self._send_error(400, "source 非法")
            return
        if not src.is_file() or not (self._is_under(src, temp_root) or (uploads_root and self._is_under(src, uploads_root))):
            self._send_error(403, "source 不在允许搬运的目录内")
            return
        # 目标：必须在可见挂载点内（无会话时按全部已知挂载点，见上）
        if not is_path_safe(target, mounts):
            self._send_error(403, "该目录不在你可见的挂载点范围内")
            return
        dst = Path(target)
        try:
            dst.parent.mkdir(parents=True, exist_ok=True)
            if dst.exists():
                dst.unlink()
            shutil.move(str(src), str(dst))
        except OSError as e:
            self._send_error(500, "搬运失败：%s" % e)
            return
        self._send_json(200, {"success": True, "path": str(dst)})

    @staticmethod
    def _is_under(path: Path, root: Path) -> bool:
        try:
            path.relative_to(root)
            return True
        except ValueError:
            return False

    def api_video_directory(self):
        user = self._video_user()
        if not user:
            self._send_error(401, "未登录")
            return
        mount_points = self._get_mount_points_for_user(user)
        data = self._read_json()
        path = str(data.get("path") or "").strip()
        if path and not is_path_safe(path, mount_points):
            self._send_error(403, "该目录不在你可见的挂载点范围内")
            return
        result = self.app.video.set_download_dir(path, mount_points, self._all_known_mount_paths())
        self._send_json(200 if result.get("ok") else 400, {"success": bool(result.get("ok")), **result},
                        self._extra_headers() or None)

    def handle_admin(self, path: str, query: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return

        if path == "/admin/" or path == "/admin/index.html":
            self._serve_static_subdir("admin/index.html")
            return

        if path.endswith((".html", ".js", ".css", ".ico", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp")):
            rel = path[1:]
            if rel.startswith("admin/"):
                self._serve_static_subdir(rel)
            else:
                self.send_error(404)
            return

        if path == "/admin/api/users":
            self.api_admin_users()
        elif path.startswith("/admin/api/users/"):
            rest = path[len("/admin/api/users/"):]
            if "/" in rest:
                uid, action = rest.split("/", 1)
                if action == "mounts":
                    self.api_admin_user_mounts(uid)
                elif action == "password":
                    self.api_admin_reset_password(uid)
                elif action == "bookmarks":
                    self.api_admin_user_bookmarks(uid)
                elif action == "posts":
                    self.api_admin_user_posts(uid)
                else:
                    self.send_error(404)
            else:
                self.api_admin_user_detail(rest)
        elif path == "/admin/api/stats":
            self.api_admin_stats()
        elif path == "/admin/api/backup":
            self.api_admin_backup_db()
        elif path == "/admin/api/backups":
            self.api_admin_backups()
        else:
            self.send_error(404)

    def api_admin_users(self):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        users = self.app.db.get_all_users()
        result = []
        for u in users:
            result.append({
                "uid": u["uid"],
                "username": u["username"],
                "avatar": u.get("avatar"),
                "cover": u.get("cover"),
                "bio": u.get("bio"),
                "is_admin": bool(u.get("is_admin")),
                "created_at": u["created_at"],
                "updated_at": u["updated_at"],
                "bookmarks_count": self.app.db.get_bookmarks_count(u["uid"]),
                "posts_count": self.app.db.get_posts_count(u["uid"]),
            })
        self._send_json(200, {"success": True, "users": result})

    def api_admin_user_detail(self, uid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        user = self.app.db.get_user_by_uid(uid)
        if not user:
            self._send_error(404, "用户不存在")
            return
        self._send_json(200, {
            "success": True,
            "user": {
                "uid": user["uid"],
                "username": user["username"],
                "avatar": user.get("avatar"),
                "cover": user.get("cover"),
                "bio": user.get("bio"),
                "is_admin": bool(user.get("is_admin")),
                "created_at": user["created_at"],
                "updated_at": user["updated_at"],
            },
            "mount_points": self.app.db.get_user_mount_points(uid),
            "global_mount_points": self.app.config.get_mount_points(),
        })

    def api_admin_user_mounts(self, uid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        user = self.app.db.get_user_by_uid(uid)
        if not user:
            self._send_error(404, "用户不存在")
            return
        data = self._read_json()
        mounts = data.get("mounts", {})
        if not isinstance(mounts, dict):
            self._send_error(400, "mounts 必须是对象")
            return
        global_pool = self.app.config.get_mount_points()
        # 只接受仍在全局池里的条目：前端提交的失效条目会被这里丢弃，等于解绑
        filtered = {}
        for name, path in mounts.items():
            if name in global_pool and global_pool[name] == path:
                filtered[name] = path
        dropped = len([n for n in mounts if n not in filtered])
        self.app.db.set_user_mount_points(uid, filtered)
        self._send_json(200, {"success": True, "dropped_stale": dropped})

    def api_admin_delete_user(self, uid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        if uid == "719":
            self._send_error(403, "不能删除内置管理员")
            return
        try:
            cleanup_unused_files(self.app.config, self.app.db, uid)
        except Exception:
            pass
        ok = self.app.db.delete_user_cascade(uid)
        self._send_json(200 if ok else 400, {"success": ok})

    def api_admin_reset_password(self, uid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        new_password = data.get("password", "")
        if len(new_password) < 6:
            self._send_error(400, "密码至少 6 位")
            return
        self.app.db.update_user_password(uid, hash_password(new_password))
        self._send_json(200, {"success": True})

    def api_admin_user_bookmarks(self, uid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        bookmarks = self.app.db.get_bookmarks(uid)
        folders = self.app.db.get_folders(uid)
        self._send_json(200, {"success": True, "bookmarks": bookmarks, "folders": folders})

    def api_admin_user_posts(self, uid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        posts = self.app.db.get_posts(uid, limit=1000, offset=0)
        self._send_json(200, {"success": True, "posts": posts})

    def api_admin_stats(self):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        users = self.app.db.get_all_users()
        total_posts = sum(self.app.db.get_posts_count(u["uid"]) for u in users)
        total_bookmarks = sum(self.app.db.get_bookmarks_count(u["uid"]) for u in users)
        uptime = (datetime.datetime.now() - self.app.started_at).total_seconds()
        global_mount_points = self.app.config.get_mount_points()
        table_counts = {}
        for table in ["users", "posts", "bookmarks", "bookmark_folders", "post_columns", "sessions"]:
            try:
                c = self.app.db._conn().cursor()
                row = c.execute(f"SELECT COUNT(*) AS cnt FROM {table}").fetchone()
                table_counts[table] = row["cnt"] if row else 0
            except Exception:
                table_counts[table] = 0
        self._send_json(200, {
            "success": True,
            "stats": {
                "user_count": len(users),
                "post_count": total_posts,
                "bookmark_count": total_bookmarks,
                "db_size_bytes": self.app.db.get_db_size_bytes(),
                "uptime_seconds": int(uptime),
                "global_mount_points": global_mount_points,
                "global_mount_count": len(global_mount_points),
                "table_counts": table_counts,
            },
        })

    def api_admin_backup_db(self):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        try:
            backups_dir = self.app.config.data_dir / "backups"
            backups_dir.mkdir(parents=True, exist_ok=True)
            timestamp = datetime.datetime.now().strftime("%Y%m%d%H%M%S")
            dest = backups_dir / f"site-backup-{timestamp}.db"
            shutil.copy2(str(self.app.config.db_path), str(dest))
            self._send_json(200, {"success": True, "filename": dest.name, "path": str(dest)})
        except Exception as e:
            self._send_error(500, f"备份失败: {e}")

    def api_admin_backups(self):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        try:
            backups_dir = self.app.config.data_dir / "backups"
            backups = []
            if backups_dir.exists():
                for path in sorted(backups_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
                    if not path.is_file():
                        continue
                    stat = path.stat()
                    backups.append({
                        "name": path.name,
                        "size": stat.st_size,
                        "size_formatted": format_size(stat.st_size),
                        "created_at": int(stat.st_mtime),
                    })
            self._send_json(200, {"success": True, "backups": backups})
        except Exception as e:
            self._send_error(500, f"获取备份列表失败: {e}")

    def api_admin_delete_user_bookmark(self, uid: str, bid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        try:
            bid_int = int(bid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        ok = self.app.db.delete_bookmark(uid, bid_int)
        self._send_json(200 if ok else 400, {"success": ok})

    def api_admin_delete_user_post(self, uid: str, pid: str):
        admin = require_admin(self.app.db, self.headers.get("Cookie"))
        if not admin:
            self._send_error(403, "无权限")
            return
        try:
            pid_int = int(pid)
        except ValueError:
            self._send_error(400, "ID 无效")
            return
        deleted_post = self.app.db.get_post(uid, pid_int)
        ok = self.app.db.delete_post(uid, pid_int)
        cleanup_info = None
        if ok and deleted_post:
            try:
                deleted, freed = cleanup_unused_files(self.app.config, self.app.db, uid, deleted_post)
                cleanup_info = {"deleted": deleted, "freed_bytes": freed}
            except Exception:
                pass
        self._send_json(200 if ok else 400, {"success": ok, "cleanup": cleanup_info})


class _PlainRequest:
    """明文连接的代理对象。

    socket 对象本身不允许挂属性（Python 3.14 起没有 __dict__），用它携带
    「这个连接走的是明文 HTTP」的标记；其余访问一律转发给真实 socket，
    socketserver 与 Handler 可以照常 makefile/recv/sendall/close。
    """

    __slots__ = ("_sock", "_selfserver_plain_request")

    def __init__(self, sock):
        self._sock = sock
        self._selfserver_plain_request = True

    def __getattr__(self, name):
        return getattr(self._sock, name)

    def __repr__(self):
        return f"<_PlainRequest {self._sock!r}>"


class _BoundServer(ThreadingHTTPServer):
    """监听用的 server 基类。

    - 在 Windows 上禁止重复绑定同一端口：Windows 的 SO_REUSEADDR 语义是「允许其它
      进程抢占同一端口地址」，两个实例会静默地同时监听，连接被先绑定的那个接走——
      旧实例若是 HTTP、新实例已启用 HTTPS，用户只会看到 ERR_SSL_PROTOCOL_ERROR，
      极难排查。Linux 上 SO_REUSEADDR 只影响 TIME_WAIT 期间的快速重绑，保留默认即可。
    - 启用 HTTPS 时按连接判断协议：TLS 握手（首字节 0x16）走 TLS，其余当明文 HTTP，
      由 Handler 回 301 跳到 https，从而支持「同端口自动升级到 https」。
    """

    allow_reuse_address = os.name != "nt"
    tls_context: Optional[ssl.SSLContext] = None
    tls_probe_timeout = 5.0

    def get_request(self):
        sock, addr = super().get_request()
        if self.tls_context is None:
            return sock, addr
        # 一次 peek 分辨协议：TLS 记录首字节固定是 0x16（handshake），
        # 明文 HTTP 的首字节是方法名（G/P/H…）。peek 不消费数据。
        try:
            sock.settimeout(self.tls_probe_timeout)
            first = sock.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError):
            first = b""
        finally:
            try:
                sock.settimeout(None)
            except OSError:
                pass
        if first[:1] == b"\x16":
            return self.tls_context.wrap_socket(sock, server_side=True), addr
        return _PlainRequest(sock), addr


def create_server(config: Config) -> ThreadingHTTPServer:
    app = AppContext(config)
    host = config.get("server", "host", "127.0.0.1")
    port = int(config.get("server", "port", "8080"))

    class BoundHandler(Handler):
        pass

    BoundHandler.app = app

    # Determine address family based on host.
    is_ipv6 = ":" in host
    is_dual_stack = host in ("::", "0.0.0.0")

    if is_ipv6 or is_dual_stack:
        bind_host = "::" if is_dual_stack else host

        class IPv6Server(_BoundServer):
            address_family = socket.AF_INET6

        server = IPv6Server((bind_host, port), BoundHandler, bind_and_activate=False)
        if is_dual_stack:
            try:
                # Dual-stack: allow IPv4 connections on IPv6 socket.
                server.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            except (OSError, AttributeError):
                pass
        server.server_bind()
        server.server_activate()
    else:
        server = _BoundServer((host, port), BoundHandler)

    _enable_https(server, config)
    return server


def _log(message: str):
    """安全输出。

    服务常由 pythonw 启动（GUI 子系统、没有控制台），此时 stdout 可能不可写，
    直接 print 会抛异常。日志失败绝不能影响服务本身。
    """
    try:
        print(message)
    except Exception:
        pass


def _enable_https(server: ThreadingHTTPServer, config: Config):
    """按配置启用 TLS。

    这里**不**整体包装监听 socket：改由 _BoundServer.get_request() 逐连接判断协议，
    TLS 请求加密处理、明文 HTTP 请求交给 Handler 回 301 跳转到同地址的 https
    （也就是浏览器里那种「自动升级到 https」的效果）。证书缺失或加载失败时只打印
    警告并继续用 HTTP，避免配置写错后服务完全起不来。
    """
    if not config.get_https_enabled():
        return
    cert_path, key_path = config.get_https_paths()
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(cert_path), str(key_path))
    except Exception as e:
        _log(f"[https] 启用失败，已回退到 HTTP：{e}")
        return
    server.tls_context = context
    _log(f"[https] 已启用 TLS（同地址的 http 请求会 301 跳转）：cert={cert_path} key={key_path}")
