"""HTTP server and API request handlers."""
import cgi
import json
import mimetypes
import socket
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from auth import (
    _parse_cookies,
    clear_auth_cookies,
    get_current_user,
    login,
    logout,
    register,
    set_auth_cookies,
)
from config import Config
from crypto import derive_key, hash_password
from db import Database
from utils import json_dumps, now_ms, sanitize_uid


STATIC_DIR = Path(__file__).parent / "static"
MAX_IMAGE_SIZE = 10 * 1024 * 1024
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp"}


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


class Handler(BaseHTTPRequestHandler):
    app: AppContext = None  # set by server factory

    def log_message(self, fmt, *args):
        # Quiet logs; can be redirected later
        pass

    def _send_json(self, status: int, data: dict, extra_headers: list | None = None):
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
        self._send_json(status, {"success": False, "error": message})

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if length <= 0:
            return {}
        body = self.rfile.read(length).decode("utf-8")
        return json.loads(body)

    def _current_user(self) -> dict | None:
        return get_current_user(self.app.db, self.headers.get("Cookie"))

    def _require_user(self) -> dict | None:
        user = self._current_user()
        if user and "_new_sid" in user:
            # Renew session cookie
            self._extra_cookies = []
            set_auth_cookies(self._extra_cookies, user.pop("_new_sid"))
        return user

    def _extra_headers(self) -> list:
        return getattr(self, "_extra_cookies", [])

    def _static_file(self, rel_path: str):
        target = STATIC_DIR / rel_path.lstrip("/")
        if not target.resolve().startswith(STATIC_DIR.resolve()):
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

    def _user_image(self, rel_path: str):
        user = self._require_user()
        if not user:
            self.send_error(401)
            return
        target = self.app.config.images_dir / rel_path.lstrip("/")
        if not target.resolve().startswith(self.app.config.images_dir.resolve()):
            self.send_error(403)
            return
        # Only allow access to images under the current user's directory
        user_dir = self.app.config.images_dir / user["uid"]
        if not target.resolve().startswith(user_dir.resolve()):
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
            elif path == "/api/posts":
                self.api_get_posts(parsed.query)
            elif path.startswith("/api/users/"):
                self.api_get_user(path[len("/api/users/"):])
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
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
            elif path == "/api/posts":
                self.api_create_post()
            elif path == "/api/upload/avatar":
                self.api_upload_avatar()
            elif path == "/api/upload/image":
                self.api_upload_image()
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            if path.startswith("/api/bookmarks/"):
                bid = path[len("/api/bookmarks/"):]
                self.api_update_bookmark(bid)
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
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            if path.startswith("/api/bookmarks/"):
                bid = path[len("/api/bookmarks/"):]
                self.api_delete_bookmark(bid)
            elif path.startswith("/api/posts/"):
                pid = path[len("/api/posts/"):]
                self.api_delete_post(pid)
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
        self._send_json(200, {
            "success": True,
            "user": {
                "uid": user["uid"],
                "username": user["username"],
                "avatar": user["avatar"],
                "bio": user["bio"],
            },
        }, self._extra_headers() or None)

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
                "bio": user["bio"],
            },
        })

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
        self._send_json(200, {"success": True, "bookmarks": bookmarks}, self._extra_headers() or None)

    def api_create_bookmark(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        bid = self.app.db.create_bookmark(
            user["uid"],
            data.get("title", ""),
            data.get("url", ""),
            data.get("icon", ""),
            data.get("category", "常用"),
            data.get("sort_order", 0),
        )
        self._send_json(200, {"success": True, "id": bid}, self._extra_headers() or None)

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
        ok = self.app.db.delete_bookmark(user["uid"], bid_int)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_reorder_bookmarks(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        orders = [(int(item["id"]), int(item["sort_order"])) for item in data.get("orders", [])]
        ok = self.app.db.reorder_bookmarks(user["uid"], orders)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def api_get_posts(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        limit = int(params.get("limit", ["50"])[0])
        offset = int(params.get("offset", ["0"])[0])
        posts = self.app.db.get_posts(user["uid"], limit=limit, offset=offset)
        self._send_json(200, {"success": True, "posts": posts}, self._extra_headers() or None)

    def api_create_post(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        pid = self.app.db.create_post(user["uid"], data.get("content", ""), data.get("images", []))
        self._send_json(200, {"success": True, "id": pid}, self._extra_headers() or None)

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
        ok = self.app.db.delete_post(user["uid"], pid_int)
        self._send_json(200 if ok else 400, {"success": ok}, self._extra_headers() or None)

    def _read_uploaded_image(self):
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
        if len(data) > MAX_IMAGE_SIZE:
            self._send_error(400, "图片超过 10MB")
            return None, None
        ext = {"image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp"}.get(mime, "bin")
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
        data, ext = self._read_uploaded_image()
        if data is None:
            return
        rel_path = self._save_user_image(user, data, ext, "avatar")
        self.app.db.update_user(user["uid"], {"avatar": rel_path})
        self._send_json(200, {"success": True, "path": f"/data/images/{rel_path}"}, self._extra_headers() or None)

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


def create_server(config: Config) -> ThreadingHTTPServer:
    app = AppContext(config)
    host = config.get("server", "host", "127.0.0.1")
    port = int(config.get("server", "port", "8080"))

    class BoundHandler(Handler):
        app = app

    # Support IPv6 dual-stack when host is '::'
    if host == "::":
        server = ThreadingHTTPServer((host, port), BoundHandler, bind_and_activate=False)
        server.address_family = socket.AF_INET6
        server.server_bind()
        server.server_activate()
    else:
        server = ThreadingHTTPServer((host, port), BoundHandler)
    return server
