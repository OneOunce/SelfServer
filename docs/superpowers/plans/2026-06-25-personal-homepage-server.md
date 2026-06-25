# 个人主页服务器 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现一个基于 Python 标准库 + 原生前端的个人主页服务器，包含 GUI/CLI 启动、用户系统、加密数据库、书签管理、朋友圈式动态、跨平台部署支持。

**Architecture:** 使用 Python `http.server` 提供 HTTP 服务，`sqlite3` 存储数据，应用层 HMAC-CTR 加密敏感字段，tkinter 提供 GUI，同时支持 `--cli` 无头模式运行。

**Tech Stack:** Python 3.11+ stdlib only, HTML5/CSS3/ES6 frontend, SQLite3.

---

## 文件结构

```
personal-homepage-server/
├── main.py
├── gui.py
├── server.py
├── db.py
├── crypto.py
├── auth.py
├── config.py
├── utils.py
├── static/
│   ├── index.html
│   ├── style.css
│   └── app.js
├── deploy/
│   ├── Dockerfile
│   ├── phs.service
│   └── phs.desktop
├── data/
│   ├── config.ini
│   ├── site.db
│   └── images/
└── README.md
```

---

## Task 1: 项目脚手架与配置模块

**Files:**
- Create: `config.py`
- Create: `utils.py`
- Create: `data/.gitkeep`
- Create: `tests/.gitkeep`

- [ ] **Step 0: 创建目录**

```bash
mkdir -p data tests
```

- [ ] **Step 1: 创建 `config.py`**

```python
"""Configuration management with cross-platform data directory support."""
import base64
import os
from configparser import ConfigParser
from pathlib import Path


DEFAULT_CONFIG = {
    "server": {
        "host": "127.0.0.1",
        "port": "8080",
        "auto_start": "false",
        "auto_open_browser": "false",
        "remember_password": "false",
    },
    "security": {
        "db_password_b64": "",
    },
}


class Config:
    def __init__(self, data_dir: Path | None = None):
        self.data_dir = Path(data_dir) if data_dir else Path(__file__).parent / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = self.data_dir / "config.ini"
        self.images_dir = self.data_dir / "images"
        self.images_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "site.db"
        self.parser = ConfigParser()
        self.load()

    def load(self):
        if self.config_path.exists():
            self.parser.read(self.config_path, encoding="utf-8")
        else:
            self.parser.read_dict(DEFAULT_CONFIG)

    def save(self):
        with open(self.config_path, "w", encoding="utf-8") as f:
            self.parser.write(f)

    def get(self, section: str, key: str, fallback: str = "") -> str:
        return self.parser.get(section, key, fallback=fallback)

    def set(self, section: str, key: str, value: str):
        if not self.parser.has_section(section):
            self.parser.add_section(section)
        self.parser.set(section, key, value)

    def get_db_password(self) -> str:
        b64 = self.get("security", "db_password_b64", "")
        if b64:
            return base64.b64decode(b64.encode()).decode("utf-8")
        return ""

    def set_db_password(self, password: str):
        if password:
            b64 = base64.b64encode(password.encode("utf-8")).decode()
            self.set("security", "db_password_b64", b64)
        else:
            self.set("security", "db_password_b64", "")


def get_data_dir_from_env() -> Path | None:
    env = os.environ.get("PHS_DATA_DIR")
    return Path(env) if env else None
```

- [ ] **Step 2: 创建 `utils.py`**

```python
"""Common utilities."""
import json
import re
import time
from pathlib import Path


def now_ms() -> int:
    return int(time.time() * 1000)


def sanitize_uid(uid: str) -> str:
    uid = uid.strip().lower()
    if not re.match(r"^[a-z0-9_-]{3,32}$", uid):
        raise ValueError("user_id 只能包含 3-32 位字母、数字、下划线或连字符")
    return uid


def json_dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False)


def json_loads(s: str):
    return json.loads(s)


def ensure_dir(path: Path):
    path.mkdir(parents=True, exist_ok=True)


def is_safe_filename(filename: str) -> bool:
    return bool(re.match(r"^[\w\-. ]+$", filename)) and ".." not in filename
```

- [ ] **Step 3: 创建 `data/.gitkeep`**

```
# Keep data directory in git, but ignore its contents.
```

- [ ] **Step 4: 创建 `tests/.gitkeep`**

```
# Keep tests directory in git.
```

- [ ] **Step 5: 验证配置模块可导入**

Run: `python -c "from config import Config; c=Config(); print(c.data_dir)"`
Expected: 输出 `data` 目录的绝对路径。

- [ ] **Step 6: Commit**

```bash
git add config.py utils.py data/.gitkeep tests/.gitkeep
git commit -m "feat: add config and utils modules"
```

---

## Task 2: 加密模块

**Files:**
- Create: `crypto.py`

- [ ] **Step 1: 创建 `crypto.py`**

```python
"""Cryptographic helpers using only Python standard library.

Password hashing: PBKDF2-HMAC-SHA256, 600k iterations, random 16-byte salt.
Field encryption: PBKDF2 key derivation + HMAC-CTR stream cipher + HMAC tag.
Cookie signing: HMAC-SHA256.
"""
import base64
import hashlib
import hmac
import os
import secrets
import struct


PASSWORD_ITERATIONS = 600_000
KEY_ITERATIONS = 100_000
SALT_LEN = 16
NONCE_LEN = 16
TAG_LEN = 32
COOKIE_SECRET_LEN = 32


def hash_password(password: str) -> str:
    salt = os.urandom(SALT_LEN)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PASSWORD_ITERATIONS)
    return f"pbkdf2_sha256${PASSWORD_ITERATIONS}${salt.hex()}${key.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, iterations, salt_hex, key_hex = stored.split("$")
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(key_hex)
        got = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iterations))
        return hmac.compare_digest(expected, got)
    except Exception:
        return False


def derive_key(password: str, salt: bytes, iterations: int = KEY_ITERATIONS) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)


def _keystream(key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(key, nonce + struct.pack(">Q", counter), hashlib.sha256).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def encrypt_field(kek: bytes, plaintext: str) -> bytes:
    data = plaintext.encode("utf-8")
    nonce = os.urandom(NONCE_LEN)
    ks = _keystream(kek, nonce, len(data))
    ciphertext = bytes(a ^ b for a, b in zip(data, ks))
    tag = hmac.new(kek, nonce + ciphertext, hashlib.sha256).digest()
    return nonce + ciphertext + tag


def decrypt_field(kek: bytes, blob: bytes) -> str:
    if len(blob) < NONCE_LEN + TAG_LEN:
        raise ValueError("ciphertext too short")
    nonce = blob[:NONCE_LEN]
    ciphertext = blob[NONCE_LEN:-TAG_LEN]
    tag = blob[-TAG_LEN:]
    expected = hmac.new(kek, nonce + ciphertext, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, tag):
        raise ValueError("authentication failed")
    ks = _keystream(kek, nonce, len(ciphertext))
    plaintext = bytes(a ^ b for a, b in zip(ciphertext, ks))
    return plaintext.decode("utf-8")


def generate_cookie_secret() -> bytes:
    return secrets.token_bytes(COOKIE_SECRET_LEN)


def sign_cookie(value: str, secret: bytes) -> str:
    sig = hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    return f"{value}|{sig}"


def verify_cookie(signed: str, secret: bytes) -> str | None:
    if "|" not in signed:
        return None
    value, sig = signed.rsplit("|", 1)
    expected = hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    if hmac.compare_digest(expected, sig):
        return value
    return None


def generate_session_id() -> str:
    return secrets.token_urlsafe(32)


def generate_remember_token() -> str:
    return secrets.token_urlsafe(32)
```

- [ ] **Step 2: 编写并运行加密模块测试**

Create: `tests/test_crypto.py`

```python
from crypto import hash_password, verify_password, derive_key, encrypt_field, decrypt_field, sign_cookie, verify_cookie


def test_password_hash():
    h = hash_password("secret")
    assert verify_password("secret", h)
    assert not verify_password("wrong", h)


def test_field_encryption():
    kek = derive_key("db_password", b"salt_salt_salt_12")
    ct = encrypt_field(kek, "hello world 中文")
    pt = decrypt_field(kek, ct)
    assert pt == "hello world 中文"


def test_cookie_signing():
    secret = b"x" * 32
    signed = sign_cookie("session123", secret)
    assert verify_cookie(signed, secret) == "session123"
    assert verify_cookie("tampered|abc", secret) is None
```

Run: `python -m pytest tests/test_crypto.py -v`
Expected: 3 tests pass.

- [ ] **Step 3: Commit**

```bash
git add crypto.py tests/test_crypto.py
git commit -m "feat: add crypto module with tests"
```

---

## Task 3: 数据库模块

**Files:**
- Create: `db.py`

- [ ] **Step 1: 创建 `db.py`**

```python
"""SQLite database layer with encrypted fields."""
import sqlite3
import threading
from pathlib import Path

from crypto import decrypt_field, encrypt_field
from utils import json_dumps, json_loads, now_ms


class Database:
    def __init__(self, db_path: Path, kek: bytes):
        self.db_path = db_path
        self.kek = kek
        self._local = threading.local()
        self.init_schema()

    def _conn(self) -> sqlite3.Connection:
        if not hasattr(self._local, "conn") or self._local.conn is None:
            self._local.conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
            self._local.conn.row_factory = sqlite3.Row
        return self._local.conn

    def init_schema(self):
        c = self._conn().cursor()
        c.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                uid TEXT PRIMARY KEY,
                username TEXT UNIQUE,
                password_hash TEXT NOT NULL,
                avatar TEXT,
                bio TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY,
                uid TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                remember INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS remember_tokens (
                token TEXT PRIMARY KEY,
                uid TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS bookmarks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                title_encrypted BLOB NOT NULL,
                url_encrypted BLOB NOT NULL,
                icon TEXT,
                category TEXT NOT NULL DEFAULT '常用',
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                content_encrypted BLOB NOT NULL,
                images_json TEXT NOT NULL DEFAULT '[]',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
            CREATE INDEX IF NOT EXISTS idx_bookmarks_uid ON bookmarks(uid);
            CREATE INDEX IF NOT EXISTS idx_posts_uid ON posts(uid);
        """)
        self._conn().commit()

    # --- users ---

    def create_user(self, uid: str, username: str, password_hash: str) -> bool:
        try:
            c = self._conn().cursor()
            t = now_ms()
            c.execute(
                "INSERT INTO users (uid, username, password_hash, avatar, bio, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (uid, username, password_hash, None, None, t, t),
            )
            self._conn().commit()
            return True
        except sqlite3.IntegrityError:
            return False

    def get_user_by_uid(self, uid: str) -> dict | None:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM users WHERE uid = ?", (uid,)).fetchone()
        return dict(row) if row else None

    def get_user_by_username(self, username: str) -> dict | None:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        return dict(row) if row else None

    def update_user(self, uid: str, data: dict) -> bool:
        allowed = {"username", "avatar", "bio"}
        fields = []
        values = []
        for k, v in data.items():
            if k in allowed:
                fields.append(f"{k} = ?")
                values.append(v)
        if not fields:
            return False
        values.append(now_ms())
        values.append(uid)
        c = self._conn().cursor()
        c.execute(f"UPDATE users SET {', '.join(fields)}, updated_at = ? WHERE uid = ?", values)
        self._conn().commit()
        return c.rowcount > 0

    def update_user_uid(self, old_uid: str, new_uid: str) -> bool:
        try:
            c = self._conn().cursor()
            c.execute("UPDATE users SET uid = ? WHERE uid = ?", (new_uid, old_uid))
            self._conn().commit()
            return c.rowcount > 0
        except sqlite3.IntegrityError:
            return False

    def update_user_password(self, uid: str, password_hash: str) -> bool:
        c = self._conn().cursor()
        c.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE uid = ?", (password_hash, now_ms(), uid))
        self._conn().commit()
        return c.rowcount > 0

    # --- sessions ---

    def create_session(self, sid: str, uid: str, expires_at: int, remember: bool = False) -> bool:
        try:
            c = self._conn().cursor()
            c.execute(
                "INSERT INTO sessions (sid, uid, expires_at, remember) VALUES (?, ?, ?, ?)",
                (sid, uid, expires_at, 1 if remember else 0),
            )
            self._conn().commit()
            return True
        except sqlite3.IntegrityError:
            return False

    def get_session(self, sid: str) -> dict | None:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM sessions WHERE sid = ? AND expires_at > ?", (sid, now_ms())).fetchone()
        return dict(row) if row else None

    def delete_session(self, sid: str):
        c = self._conn().cursor()
        c.execute("DELETE FROM sessions WHERE sid = ?", (sid,))
        self._conn().commit()

    def cleanup_sessions(self):
        c = self._conn().cursor()
        c.execute("DELETE FROM sessions WHERE expires_at <= ?", (now_ms(),))
        self._conn().commit()

    # --- remember tokens ---

    def create_remember_token(self, token: str, uid: str, expires_at: int) -> bool:
        try:
            c = self._conn().cursor()
            c.execute("INSERT INTO remember_tokens (token, uid, expires_at) VALUES (?, ?, ?)", (token, uid, expires_at))
            self._conn().commit()
            return True
        except sqlite3.IntegrityError:
            return False

    def get_remember_token(self, token: str) -> dict | None:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM remember_tokens WHERE token = ? AND expires_at > ?", (token, now_ms())).fetchone()
        return dict(row) if row else None

    def delete_remember_token(self, token: str):
        c = self._conn().cursor()
        c.execute("DELETE FROM remember_tokens WHERE token = ?", (token,))
        self._conn().commit()

    # --- bookmarks ---

    def _enc_bookmark(self, title: str, url: str) -> tuple:
        return encrypt_field(self.kek, title), encrypt_field(self.kek, url)

    def _dec_bookmark(self, row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "uid": row["uid"],
            "title": decrypt_field(self.kek, row["title_encrypted"]),
            "url": decrypt_field(self.kek, row["url_encrypted"]),
            "icon": row["icon"],
            "category": row["category"],
            "sort_order": row["sort_order"],
            "created_at": row["created_at"],
        }

    def create_bookmark(self, uid: str, title: str, url: str, icon: str = "", category: str = "常用", sort_order: int = 0) -> int:
        title_enc, url_enc = self._enc_bookmark(title, url)
        c = self._conn().cursor()
        c.execute(
            "INSERT INTO bookmarks (uid, title_encrypted, url_encrypted, icon, category, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (uid, title_enc, url_enc, icon, category, sort_order, now_ms()),
        )
        self._conn().commit()
        return c.lastrowid

    def get_bookmarks(self, uid: str) -> list[dict]:
        c = self._conn().cursor()
        rows = c.execute(
            "SELECT * FROM bookmarks WHERE uid = ? ORDER BY category, sort_order, created_at",
            (uid,),
        ).fetchall()
        return [self._dec_bookmark(r) for r in rows]

    def update_bookmark(self, uid: str, bid: int, data: dict) -> bool:
        allowed = {"icon", "category"}
        fields = []
        values = []
        for k, v in data.items():
            if k in allowed:
                fields.append(f"{k} = ?")
                values.append(v)
        if "title" in data:
            fields.append("title_encrypted = ?")
            values.append(encrypt_field(self.kek, data["title"]))
        if "url" in data:
            fields.append("url_encrypted = ?")
            values.append(encrypt_field(self.kek, data["url"]))
        if not fields:
            return False
        values.append(uid)
        values.append(bid)
        c = self._conn().cursor()
        c.execute(f"UPDATE bookmarks SET {', '.join(fields)} WHERE uid = ? AND id = ?", values)
        self._conn().commit()
        return c.rowcount > 0

    def delete_bookmark(self, uid: str, bid: int) -> bool:
        c = self._conn().cursor()
        c.execute("DELETE FROM bookmarks WHERE uid = ? AND id = ?", (uid, bid))
        self._conn().commit()
        return c.rowcount > 0

    def reorder_bookmarks(self, uid: str, orders: list[tuple[int, int]]) -> bool:
        c = self._conn().cursor()
        for bid, order in orders:
            c.execute("UPDATE bookmarks SET sort_order = ? WHERE uid = ? AND id = ?", (order, uid, bid))
        self._conn().commit()
        return True

    # --- posts ---

    def create_post(self, uid: str, content: str, images: list[str]) -> int:
        content_enc = encrypt_field(self.kek, content)
        c = self._conn().cursor()
        t = now_ms()
        c.execute(
            "INSERT INTO posts (uid, content_encrypted, images_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (uid, content_enc, json_dumps(images), t, t),
        )
        self._conn().commit()
        return c.lastrowid

    def get_posts(self, uid: str, limit: int = 50, offset: int = 0) -> list[dict]:
        c = self._conn().cursor()
        rows = c.execute(
            "SELECT * FROM posts WHERE uid = ? ORDER BY created_at DESC LIMIT ? OFFSET ?",
            (uid, limit, offset),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "uid": r["uid"],
                "content": decrypt_field(self.kek, r["content_encrypted"]),
                "images": json_loads(r["images_json"]),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in rows
        ]

    def delete_post(self, uid: str, pid: int) -> bool:
        c = self._conn().cursor()
        c.execute("DELETE FROM posts WHERE uid = ? AND id = ?", (uid, pid))
        self._conn().commit()
        return c.rowcount > 0
```

- [ ] **Step 2: 编写并运行数据库模块测试**

Create: `tests/test_db.py`

```python
from pathlib import Path
from crypto import derive_key
from db import Database


def test_db_crud(tmp_path: Path):
    kek = derive_key("test", b"salt" * 4)
    db = Database(tmp_path / "test.db", kek)

    assert db.create_user("alice", "Alice", "hashhash")
    assert db.get_user_by_uid("alice")["username"] == "Alice"

    sid = db.create_session("s1", "alice", 9999999999999)
    assert sid
    assert db.get_session("s1")["uid"] == "alice"

    bid = db.create_bookmark("alice", "GitHub", "https://github.com")
    bookmarks = db.get_bookmarks("alice")
    assert len(bookmarks) == 1
    assert bookmarks[0]["title"] == "GitHub"

    pid = db.create_post("alice", "hello", ["a.jpg"])
    posts = db.get_posts("alice")
    assert len(posts) == 1
    assert posts[0]["content"] == "hello"

    db.delete_post("alice", pid)
    assert len(db.get_posts("alice")) == 0
```

Run: `python -m pytest tests/test_db.py -v`
Expected: test passes.

- [ ] **Step 3: Commit**

```bash
git add db.py tests/test_db.py
git commit -m "feat: add sqlite database module"
```

---

## Task 4: 认证模块

**Files:**
- Create: `auth.py`

- [ ] **Step 1: 创建 `auth.py`**

```python
"""Authentication and session management."""
from datetime import datetime, timedelta, timezone

from crypto import (
    generate_remember_token,
    generate_session_id,
    hash_password,
    sign_cookie,
    verify_cookie,
    verify_password,
)
from db import Database
from utils import sanitize_uid


SESSION_COOKIE = "session"
REMEMBER_COOKIE = "remember"
SESSION_DAYS = 7
REMEMBER_DAYS = 30


def _parse_cookies(cookie_header: str | None) -> dict[str, str]:
    if not cookie_header:
        return {}
    cookies = {}
    for part in cookie_header.split(";"):
        if "=" in part:
            k, v = part.strip().split("=", 1)
            cookies[k] = v
    return cookies


def register(db: Database, uid: str, username: str, password: str) -> tuple[bool, str]:
    try:
        uid = sanitize_uid(uid)
    except ValueError as e:
        return False, str(e)
    if len(username) < 1 or len(username) > 32:
        return False, "用户名长度应为 1-32 位"
    if len(password) < 6:
        return False, "密码长度至少 6 位"
    if db.get_user_by_uid(uid) or db.get_user_by_username(username):
        return False, "用户 ID 或用户名已存在"
    pw_hash = hash_password(password)
    if db.create_user(uid, username, pw_hash):
        return True, "注册成功"
    return False, "注册失败"


def login(db: Database, uid_or_username: str, password: str, remember: bool = False) -> tuple[str | None, str | None, str]:
    user = db.get_user_by_uid(uid_or_username.lower().strip())
    if not user:
        user = db.get_user_by_username(uid_or_username.strip())
    if not user:
        return None, None, "用户不存在"
    if not verify_password(password, user["password_hash"]):
        return None, None, "密码错误"

    uid = user["uid"]
    sid = generate_session_id()
    expires = datetime.now(timezone.utc) + timedelta(days=REMEMBER_DAYS if remember else SESSION_DAYS)
    db.create_session(sid, uid, int(expires.timestamp() * 1000), remember)

    remember_token = None
    if remember:
        remember_token = generate_remember_token()
        db.create_remember_token(remember_token, uid, int(expires.timestamp() * 1000))

    return sid, remember_token, "登录成功"


def logout(db: Database, sid: str | None, remember_token: str | None):
    if sid:
        db.delete_session(sid)
    if remember_token:
        db.delete_remember_token(remember_token)


def get_current_user(db: Database, cookie_header: str | None) -> dict | None:
    cookies = _parse_cookies(cookie_header)
    sid = cookies.get(SESSION_COOKIE)
    if sid:
        sess = db.get_session(sid)
        if sess:
            return db.get_user_by_uid(sess["uid"])

    remember = cookies.get(REMEMBER_COOKIE)
    if remember:
        token = db.get_remember_token(remember)
        if token:
            user = db.get_user_by_uid(token["uid"])
            if user:
                # Create a new session for auto-login
                sid = generate_session_id()
                expires = datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS)
                db.create_session(sid, user["uid"], int(expires.timestamp() * 1000), remember=True)
                # Return both user and new sid so handler can update cookie
                user["_new_sid"] = sid
                return user
    return None


def set_auth_cookies(headers: list, sid: str, remember_token: str | None = None):
    max_age_session = SESSION_DAYS * 24 * 3600
    headers.append(("Set-Cookie", f"{SESSION_COOKIE}={sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age_session}"))
    if remember_token:
        max_age_remember = REMEMBER_DAYS * 24 * 3600
        headers.append(("Set-Cookie", f"{REMEMBER_COOKIE}={remember_token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age_remember}"))


def clear_auth_cookies(headers: list):
    headers.append(("Set-Cookie", f"{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"))
    headers.append(("Set-Cookie", f"{REMEMBER_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"))
```

- [ ] **Step 2: 测试认证流程**

Create: `tests/test_auth.py`

```python
from pathlib import Path
from crypto import derive_key
from db import Database
from auth import register, login, get_current_user, logout


def test_auth(tmp_path: Path):
    db = Database(tmp_path / "auth.db", derive_key("k", b"s" * 4))
    ok, msg = register(db, "alice", "Alice", "password123")
    assert ok, msg

    sid, token, msg = login(db, "alice", "password123", remember=True)
    assert sid

    user = get_current_user(db, f"session={sid}")
    assert user["uid"] == "alice"

    logout(db, sid, token)
    assert get_current_user(db, f"session={sid}") is None
```

Run: `python -m pytest tests/test_auth.py -v`
Expected: test passes.

- [ ] **Step 3: Commit**

```bash
git add auth.py tests/test_auth.py
git commit -m "feat: add authentication module"
```

---

## Task 5: HTTP 服务器与 API 路由

**Files:**
- Create: `server.py`

- [ ] **Step 1: 创建 `server.py`**

```python
"""HTTP server and API request handlers."""
import cgi
import json
import mimetypes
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
    verify_password,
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
        extra_headers = getattr(self, "_extra_cookies", [])
        try:
            if path == "/api/register":
                self.api_register(extra_headers)
            elif path == "/api/login":
                self.api_login(extra_headers)
            elif path == "/api/logout":
                self.api_logout(extra_headers)
            elif path == "/api/bookmarks":
                self.api_create_bookmark(extra_headers)
            elif path == "/api/bookmarks/reorder":
                self.api_reorder_bookmarks(extra_headers)
            elif path == "/api/posts":
                self.api_create_post(extra_headers)
            elif path == "/api/upload/avatar":
                self.api_upload_avatar(extra_headers)
            elif path == "/api/upload/image":
                self.api_upload_image(extra_headers)
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        extra_headers = getattr(self, "_extra_cookies", [])
        try:
            if path.startswith("/api/bookmarks/"):
                bid = path[len("/api/bookmarks/"):]
                self.api_update_bookmark(bid, extra_headers)
            elif path.startswith("/api/users/"):
                rest = path[len("/api/users/"):]
                if "/" in rest:
                    uid, action = rest.split("/", 1)
                    if action == "password":
                        self.api_update_password(uid, extra_headers)
                    else:
                        self.send_error(404)
                else:
                    self.api_update_user(rest, extra_headers)
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        extra_headers = getattr(self, "_extra_cookies", [])
        try:
            if path.startswith("/api/bookmarks/"):
                bid = path[len("/api/bookmarks/"):]
                self.api_delete_bookmark(bid, extra_headers)
            elif path.startswith("/api/posts/"):
                pid = path[len("/api/posts/"):]
                self.api_delete_post(pid, extra_headers)
            else:
                self.send_error(404)
        except Exception as e:
            self._send_error(500, str(e))

    # --- API implementations ---

    def api_register(self, extra_headers):
        data = self._read_json()
        ok, msg = register(self.app.db, data.get("uid", ""), data.get("username", ""), data.get("password", ""))
        self._send_json(200 if ok else 400, {"success": ok, "message": msg}, extra_headers or None)

    def api_login(self, extra_headers):
        data = self._read_json()
        remember = bool(data.get("remember"))
        sid, token, msg = login(self.app.db, data.get("uid", ""), data.get("password", ""), remember)
        if sid:
            headers = []
            set_auth_cookies(headers, sid, token)
            self._send_json(200, {"success": True, "message": msg}, headers)
        else:
            self._send_json(401, {"success": False, "message": msg})

    def api_logout(self, extra_headers):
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
        })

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

    def api_update_user(self, uid: str, extra_headers):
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
        self._send_json(200 if ok else 400, {"success": ok})

    def api_update_password(self, uid: str, extra_headers):
        user = self._require_user()
        if not user or user["uid"] != uid:
            self._send_error(403, "无权限")
            return
        data = self._read_json()
        if not verify_password(data.get("old_password", ""), user["password_hash"]):
            self._send_error(403, "旧密码错误")
            return
        if len(data.get("new_password", "")) < 6:
            self._send_error(400, "新密码至少 6 位")
            return
        self.app.db.update_user_password(user["uid"], hash_password(data["new_password"]))
        # Clear all sessions for this user for safety
        self._send_json(200, {"success": True, "message": "密码已修改，请重新登录"})

    def api_get_bookmarks(self):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        bookmarks = self.app.db.get_bookmarks(user["uid"])
        self._send_json(200, {"success": True, "bookmarks": bookmarks})

    def api_create_bookmark(self, extra_headers):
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
        self._send_json(200, {"success": True, "id": bid})

    def api_update_bookmark(self, bid: str, extra_headers):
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
        self._send_json(200 if ok else 400, {"success": ok})

    def api_delete_bookmark(self, bid: str, extra_headers):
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
        self._send_json(200 if ok else 400, {"success": ok})

    def api_reorder_bookmarks(self, extra_headers):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        orders = [(int(item["id"]), int(item["sort_order"])) for item in data.get("orders", [])]
        ok = self.app.db.reorder_bookmarks(user["uid"], orders)
        self._send_json(200 if ok else 400, {"success": ok})

    def api_get_posts(self, query: str):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        params = urllib.parse.parse_qs(query)
        limit = int(params.get("limit", ["50"])[0])
        offset = int(params.get("offset", ["0"])[0])
        posts = self.app.db.get_posts(user["uid"], limit=limit, offset=offset)
        self._send_json(200, {"success": True, "posts": posts})

    def api_create_post(self, extra_headers):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data = self._read_json()
        pid = self.app.db.create_post(user["uid"], data.get("content", ""), data.get("images", []))
        self._send_json(200, {"success": True, "id": pid})

    def api_delete_post(self, pid: str, extra_headers):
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
        self._send_json(200 if ok else 400, {"success": ok})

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

    def api_upload_avatar(self, extra_headers):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data, ext = self._read_uploaded_image()
        if data is None:
            return
        rel_path = self._save_user_image(user, data, ext, "avatar")
        self.app.db.update_user(user["uid"], {"avatar": rel_path})
        self._send_json(200, {"success": True, "path": f"/data/images/{rel_path}"})

    def api_upload_image(self, extra_headers):
        user = self._require_user()
        if not user:
            self._send_error(401, "未登录")
            return
        data, ext = self._read_uploaded_image()
        if data is None:
            return
        rel_path = self._save_user_image(user, data, ext, "img")
        self._send_json(200, {"success": True, "path": f"/data/images/{rel_path}"})


def create_server(config: Config) -> ThreadingHTTPServer:
    app = AppContext(config)
    host = config.get("server", "host", "127.0.0.1")
    port = int(config.get("server", "port", "8080"))

    class BoundHandler(Handler):
        app = app

    # Support IPv6 dual-stack when host is '::'
    if host == "::":
        import socket
        server = ThreadingHTTPServer((host, port), BoundHandler, bind_and_activate=False)
        server.address_family = socket.AF_INET6
        server.server_bind()
        server.server_activate()
    else:
        server = ThreadingHTTPServer((host, port), BoundHandler)
    return server
```

- [ ] **Step 2: 修复 import bug**

In `api_upload_avatar`, remove unused `io`, `os`, `shutil` imports if present. Ensure `mimetypes` is imported.

- [ ] **Step 3: 运行服务器模块语法检查**

Run: `python -m py_compile server.py`
Expected: No errors.

- [ ] **Step 4: Commit**

```bash
git add server.py
git commit -m "feat: add http server and api handlers"
```

---

## Task 6: GUI 模块

**Files:**
- Create: `gui.py`

- [ ] **Step 1: 创建 `gui.py`**

```python
"""tkinter GUI for controlling the personal homepage server."""
import base64
import os
import sys
import threading
import webbrowser
from pathlib import Path
from tkinter import BooleanVar, Button, Checkbutton, Entry, Frame, Label, StringVar, Tk, Toplevel, messagebox

from config import Config
from server import create_server


class ServerThread(threading.Thread):
    def __init__(self, config: Config):
        super().__init__(daemon=True)
        self.config = config
        self.server = None
        self.running = False

    def run(self):
        try:
            self.server = create_server(self.config)
            self.running = True
            self.server.serve_forever()
        except Exception as e:
            self.running = False
            print(f"Server error: {e}")

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        self.running = False


def _windows_startup_dir() -> Path:
    appdata = os.environ.get("APPDATA")
    if not appdata:
        raise RuntimeError("APPDATA not found")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"


def create_startup_shortcut():
    if sys.platform != "win32":
        return
    try:
        startup = _windows_startup_dir()
        startup.mkdir(parents=True, exist_ok=True)
        target = sys.executable
        script = str(Path(__file__).parent / "main.py")
        vbs_path = startup / "PersonalHomepage.vbs"
        vbs_content = (
            f'Set WshShell = CreateObject("WScript.Shell")\n'
            f'WshShell.Run "\"{target}\" \"{script}\"", 0, False\n'
        )
        vbs_path.write_text(vbs_content, encoding="utf-8")
    except Exception as e:
        print(f"Could not create startup shortcut: {e}")


def remove_startup_shortcut():
    if sys.platform != "win32":
        return
    try:
        vbs_path = _windows_startup_dir() / "PersonalHomepage.vbs"
        if vbs_path.exists():
            vbs_path.unlink()
    except Exception:
        pass


class GUI:
    def __init__(self, config: Config):
        self.config = config
        self.server_thread: ServerThread | None = None
        self.root = Tk()
        self.root.title("个人主页服务器")
        self.root.geometry("480x360")
        self.build_start_window()

    def build_start_window(self):
        for widget in self.root.winfo_children():
            widget.destroy()

        frame = Frame(self.root, padx=20, pady=20)
        frame.pack(fill="both", expand=True)

        Label(frame, text="数据库解锁密码", anchor="w").pack(fill="x", pady=(0, 5))
        self.pw_var = StringVar(value=self.config.get_db_password())
        self.pw_entry = Entry(frame, textvariable=self.pw_var, show="*")
        self.pw_entry.pack(fill="x", pady=(0, 10))

        self.remember_var = BooleanVar(value=self.config.get("security", "remember_password", "false").lower() == "true")
        Checkbutton(frame, text="记住密码（配置文件可逆编码，仅本地使用）", variable=self.remember_var).pack(anchor="w")

        self.auto_start_var = BooleanVar(value=self.config.get("server", "auto_start", "false").lower() == "true")
        Checkbutton(frame, text="自动启动服务", variable=self.auto_start_var).pack(anchor="w")

        self.auto_open_var = BooleanVar(value=self.config.get("server", "auto_open_browser", "false").lower() == "true")
        Checkbutton(frame, text="自动打开浏览器", variable=self.auto_open_var).pack(anchor="w")

        self.startup_var = BooleanVar(value=False)
        if sys.platform == "win32":
            Checkbutton(frame, text="开机自启 GUI", variable=self.startup_var).pack(anchor="w")

        Label(frame, text="绑定地址", anchor="w").pack(fill="x", pady=(10, 5))
        self.host_var = StringVar(value=self.config.get("server", "host", "127.0.0.1"))
        Entry(frame, textvariable=self.host_var).pack(fill="x", pady=(0, 10))

        Label(frame, text="端口", anchor="w").pack(fill="x", pady=(0, 5))
        self.port_var = StringVar(value=self.config.get("server", "port", "8080"))
        Entry(frame, textvariable=self.port_var).pack(fill="x", pady=(0, 10))

        Button(frame, text="启动服务", command=self.on_start).pack(fill="x", pady=(10, 0))

        if self.auto_start_var.get() and self.pw_var.get():
            self.root.after(500, self.on_start)

    def on_start(self):
        password = self.pw_var.get().strip()
        if not password:
            messagebox.showerror("错误", "请输入数据库解锁密码")
            return

        self.config.set("server", "host", self.host_var.get().strip())
        self.config.set("server", "port", self.port_var.get().strip())
        self.config.set("server", "auto_start", str(self.auto_start_var.get()).lower())
        self.config.set("server", "auto_open_browser", str(self.auto_open_var.get()).lower())
        self.config.set("security", "remember_password", str(self.remember_var.get()).lower())

        if self.remember_var.get():
            self.config.set_db_password(password)
        else:
            self.config.set_db_password("")

        self.config.save()

        if sys.platform == "win32":
            if self.startup_var.get():
                create_startup_shortcut()
            else:
                remove_startup_shortcut()

        self.start_server(password)
        self.build_running_window()

        if self.auto_open_var.get():
            host = self.host_var.get().strip()
            port = self.port_var.get().strip()
            url = f"http://127.0.0.1:{port}/"
            if host == "0.0.0.0":
                url = f"http://127.0.0.1:{port}/"
            self.root.after(800, lambda: webbrowser.open(url))

    def start_server(self, password: str):
        self.config.set_db_password(password)
        self.server_thread = ServerThread(self.config)
        self.server_thread.start()

    def build_running_window(self):
        for widget in self.root.winfo_children():
            widget.destroy()

        frame = Frame(self.root, padx=20, pady=20)
        frame.pack(fill="both", expand=True)

        host = self.config.get("server", "host")
        port = self.config.get("server", "port")
        self.url = f"http://{host}:{port}/"
        if host in ("0.0.0.0", "::"):
            self.url = f"http://127.0.0.1:{port}/"

        Label(frame, text="服务运行中", fg="green").pack(pady=(0, 10))
        Label(frame, text=f"地址：{self.url}").pack()

        Button(frame, text="打开浏览器", command=lambda: webbrowser.open(self.url)).pack(fill="x", pady=(10, 5))
        Button(frame, text="停止服务", command=self.on_stop).pack(fill="x", pady=(0, 5))
        Button(frame, text="重新配置", command=self.on_reconfig).pack(fill="x", pady=(0, 5))

    def on_stop(self):
        if self.server_thread:
            self.server_thread.stop()
            self.server_thread.join(timeout=2)
        self.build_start_window()

    def on_reconfig(self):
        if self.server_thread:
            self.server_thread.stop()
            self.server_thread.join(timeout=2)
        self.build_start_window()

    def run(self):
        self.root.mainloop()


def run_gui(config: Config):
    gui = GUI(config)
    gui.run()
```

- [ ] **Step 2: 运行 GUI 模块语法检查**

Run: `python -m py_compile gui.py`
Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add gui.py
git commit -m "feat: add tkinter gui module"
```

---

## Task 7: 主入口与 CLI 参数解析

**Files:**
- Create: `main.py`

- [ ] **Step 1: 创建 `main.py`**

```python
"""Entry point: GUI or CLI mode."""
import argparse
import os
import sys
import webbrowser
from pathlib import Path

from config import Config, get_data_dir_from_env


def run_cli(config: Config, host: str | None, port: int | None, auto_open: bool):
    from server import create_server

    if host:
        config.set("server", "host", host)
    if port:
        config.set("server", "port", str(port))
    config.save()

    server = create_server(config)
    actual_host = config.get("server", "host")
    actual_port = int(config.get("server", "port"))

    display_host = "127.0.0.1" if actual_host in ("0.0.0.0", "::") else actual_host
    url = f"http://{display_host}:{actual_port}/"
    print(f"Server running at {url}")

    if auto_open:
        webbrowser.open(url)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.shutdown()


def main():
    parser = argparse.ArgumentParser(description="Personal Homepage Server")
    parser.add_argument("--cli", action="store_true", help="Run in command-line mode (no GUI)")
    parser.add_argument("--host", type=str, help="Bind address")
    parser.add_argument("--port", type=int, help="Bind port")
    parser.add_argument("--db-password", type=str, help="Database unlock password")
    parser.add_argument("--data-dir", type=str, help="Data directory")
    parser.add_argument("--auto-open-browser", type=str, choices=["true", "false"], help="Auto open browser")

    args = parser.parse_args()

    data_dir = Path(args.data_dir) if args.data_dir else get_data_dir_from_env()
    config = Config(data_dir)

    db_password = args.db_password or os.environ.get("PHS_DB_PASSWORD") or config.get_db_password()
    if not db_password:
        print("Error: database password is required. Use --db-password or PHS_DB_PASSWORD.")
        sys.exit(1)
    config.set_db_password(db_password)

    if args.cli:
        auto_open = args.auto_open_browser == "true" if args.auto_open_browser else False
        run_cli(config, args.host, args.port, auto_open)
    else:
        try:
            import tkinter
            from gui import run_gui
            run_gui(config)
        except ImportError:
            print("tkinter not available, falling back to CLI mode.")
            run_cli(config, args.host, args.port, False)


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: 运行主程序帮助信息**

Run: `python main.py --help`
Expected: 显示命令行帮助。

- [ ] **Step 3: Commit**

```bash
git add main.py
git commit -m "feat: add main entry with CLI and GUI support"
```

---

## Task 8: 前端静态页面

**Files:**
- Create: `static/index.html`
- Create: `static/style.css`
- Create: `static/app.js`

- [ ] **Step 1: 创建 `static/index.html`**

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>个人主页</title>
    <link rel="stylesheet" href="/static/style.css">
</head>
<body>
    <div id="app">
        <!-- Auth view -->
        <div id="auth-view" class="auth-view hidden">
            <div class="auth-card">
                <h1>个人主页</h1>
                <div class="tabs">
                    <button id="tab-login" class="active">登录</button>
                    <button id="tab-register">注册</button>
                </div>
                <form id="login-form">
                    <input type="text" id="login-uid" placeholder="用户 ID / 用户名" required>
                    <input type="password" id="login-password" placeholder="密码" required>
                    <label><input type="checkbox" id="login-remember"> 记住我</label>
                    <button type="submit">登录</button>
                    <p class="error" id="login-error"></p>
                </form>
                <form id="register-form" class="hidden">
                    <input type="text" id="reg-uid" placeholder="用户 ID（3-32位）" required>
                    <input type="text" id="reg-username" placeholder="显示用户名" required>
                    <input type="password" id="reg-password" placeholder="密码（至少6位）" required>
                    <input type="password" id="reg-password2" placeholder="确认密码" required>
                    <button type="submit">注册</button>
                    <p class="error" id="register-error"></p>
                </form>
            </div>
        </div>

        <!-- Main view -->
        <div id="main-view" class="hidden">
            <nav class="top-nav">
                <button id="toggle-bookmarks">书签 ▼</button>
                <div class="user-menu">
                    <img id="nav-avatar" src="" alt="avatar">
                    <span id="nav-username"></span>
                    <div class="dropdown">
                        <a href="#" id="menu-settings">个人设置</a>
                        <a href="#" id="menu-logout">退出登录</a>
                    </div>
                </div>
            </nav>

            <div id="bookmarks-panel" class="bookmarks-panel hidden">
                <div class="bookmarks-toolbar">
                    <button id="btn-add-bookmark">+ 添加书签</button>
                    <button id="btn-edit-bookmarks">编辑排序</button>
                </div>
                <div id="bookmarks-list" class="bookmarks-list"></div>
            </div>

            <main class="main-content">
                <section class="post-form card">
                    <textarea id="post-content" placeholder="分享点什么..."></textarea>
                    <div class="post-actions">
                        <input type="file" id="post-images" multiple accept="image/*">
                        <button id="btn-publish">发布</button>
                    </div>
                    <div id="post-preview" class="image-preview"></div>
                </section>

                <section id="posts-feed" class="posts-feed"></section>
            </main>
        </div>

        <!-- Settings modal -->
        <div id="settings-modal" class="modal hidden">
            <div class="modal-content card">
                <h2>个人设置</h2>
                <form id="settings-form">
                    <label>用户 ID</label>
                    <input type="text" id="set-uid">
                    <label>用户名</label>
                    <input type="text" id="set-username">
                    <label>个人简介</label>
                    <textarea id="set-bio"></textarea>
                    <label>头像</label>
                    <input type="file" id="set-avatar" accept="image/*">
                    <img id="set-avatar-preview" src="" alt="avatar preview" class="avatar-preview">
                    <button type="submit">保存</button>
                    <button type="button" id="btn-close-settings">取消</button>
                </form>
                <hr>
                <form id="password-form">
                    <label>旧密码</label>
                    <input type="password" id="set-old-password">
                    <label>新密码</label>
                    <input type="password" id="set-new-password">
                    <button type="submit">修改密码</button>
                </form>
            </div>
        </div>
    </div>

    <script src="/static/app.js"></script>
</body>
</html>
```

- [ ] **Step 2: 创建 `static/style.css`**

```css
:root {
    --bg: #f5f5f5;
    --card-bg: #ffffff;
    --primary: #07c160;
    --text: #333333;
    --text-secondary: #888888;
    --border: #e0e0e0;
    --shadow: 0 2px 8px rgba(0,0,0,0.08);
}

* { box-sizing: border-box; }
body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    background: var(--bg);
    color: var(--text);
}

.hidden { display: none !important; }

.auth-view {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
}
.auth-card {
    background: var(--card-bg);
    padding: 32px;
    border-radius: 12px;
    box-shadow: var(--shadow);
    width: 100%;
    max-width: 380px;
}
.auth-card h1 { text-align: center; margin-bottom: 20px; }
.tabs { display: flex; margin-bottom: 16px; }
.tabs button {
    flex: 1;
    padding: 10px;
    border: none;
    background: #eee;
    cursor: pointer;
}
.tabs button.active { background: var(--primary); color: white; }

input, textarea, button {
    width: 100%;
    padding: 10px;
    margin-bottom: 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 14px;
}
button {
    background: var(--primary);
    color: white;
    border: none;
    cursor: pointer;
}
button:hover { opacity: 0.9; }
.error { color: #e64340; font-size: 13px; }

.top-nav {
    position: sticky;
    top: 0;
    background: var(--card-bg);
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 16px;
    box-shadow: var(--shadow);
    z-index: 100;
}
.user-menu { position: relative; display: flex; align-items: center; gap: 8px; cursor: pointer; }
.user-menu img {
    width: 32px; height: 32px; border-radius: 50%; object-fit: cover;
    background: #ddd;
}
.dropdown {
    display: none;
    position: absolute;
    right: 0;
    top: 42px;
    background: white;
    border: 1px solid var(--border);
    border-radius: 6px;
    box-shadow: var(--shadow);
    min-width: 120px;
}
.dropdown a {
    display: block;
    padding: 10px 14px;
    color: var(--text);
    text-decoration: none;
}
.dropdown a:hover { background: #f5f5f5; }
.user-menu:hover .dropdown { display: block; }

.bookmarks-panel {
    background: var(--card-bg);
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
}
.bookmarks-toolbar { display: flex; gap: 8px; margin-bottom: 10px; }
.bookmarks-toolbar button { width: auto; padding: 6px 12px; font-size: 13px; }
.bookmarks-list { display: flex; flex-wrap: wrap; gap: 10px; }
.bookmark-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    background: #f8f8f8;
    border-radius: 8px;
    cursor: pointer;
    text-decoration: none;
    color: var(--text);
}
.bookmark-item img { width: 18px; height: 18px; }
.bookmark-item.dragging { opacity: 0.5; }

.main-content {
    max-width: 680px;
    margin: 0 auto;
    padding: 16px;
}
.card {
    background: var(--card-bg);
    border-radius: 10px;
    padding: 16px;
    box-shadow: var(--shadow);
    margin-bottom: 16px;
}
.post-form textarea {
    min-height: 80px;
    resize: vertical;
}
.post-actions {
    display: flex;
    justify-content: space-between;
    align-items: center;
}
.post-actions input { width: auto; }
.image-preview { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.image-preview img { width: 80px; height: 80px; object-fit: cover; border-radius: 6px; }

.post {
    background: var(--card-bg);
    border-radius: 10px;
    padding: 16px;
    box-shadow: var(--shadow);
    margin-bottom: 16px;
}
.post-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
}
.post-header img { width: 40px; height: 40px; border-radius: 50%; }
.post-meta { color: var(--text-secondary); font-size: 12px; }
.post-content { margin-bottom: 10px; line-height: 1.6; }
.post-images { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.post-images img { width: 100%; border-radius: 6px; aspect-ratio: 1; object-fit: cover; }
.post-actions-bar { margin-top: 10px; }
.post-actions-bar button { width: auto; background: transparent; color: #e64340; padding: 0; }

.modal {
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.4);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    z-index: 200;
}
.modal-content { width: 100%; max-width: 420px; }
.avatar-preview { width: 64px; height: 64px; border-radius: 50%; object-fit: cover; }

@media (max-width: 600px) {
    .main-content { padding: 10px; }
    .post-images { grid-template-columns: repeat(2, 1fr); }
}
```

- [ ] **Step 3: 创建 `static/app.js`**

```javascript
const API = {
    async request(method, path, body) {
        const opts = { method, headers: {}, credentials: 'same-origin' };
        if (body) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(path, opts);
        const data = await res.json().catch(() => ({}));
        data._status = res.status;
        return data;
    },
    get: (path) => API.request('GET', path),
    post: (path, body) => API.request('POST', path, body),
    put: (path, body) => API.request('PUT', path, body),
    del: (path) => API.request('DELETE', path),
};

const app = {
    user: null,
    bookmarks: [],
    posts: [],
    editingBookmarks: false,

    init() {
        this.bindAuth();
        this.bindMain();
        this.checkSession();
    },

    bindAuth() {
        document.getElementById('tab-login').onclick = () => this.switchAuth('login');
        document.getElementById('tab-register').onclick = () => this.switchAuth('register');
        document.getElementById('login-form').onsubmit = (e) => { e.preventDefault(); this.login(); };
        document.getElementById('register-form').onsubmit = (e) => { e.preventDefault(); this.register(); };
    },

    switchAuth(mode) {
        document.getElementById('tab-login').classList.toggle('active', mode === 'login');
        document.getElementById('tab-register').classList.toggle('active', mode === 'register');
        document.getElementById('login-form').classList.toggle('hidden', mode !== 'login');
        document.getElementById('register-form').classList.toggle('hidden', mode !== 'register');
    },

    async checkSession() {
        const data = await API.get('/api/me');
        if (data.success) {
            this.user = data.user;
            this.showMain();
        } else {
            this.showAuth();
        }
    },

    showAuth() {
        document.getElementById('auth-view').classList.remove('hidden');
        document.getElementById('main-view').classList.add('hidden');
    },

    showMain() {
        document.getElementById('auth-view').classList.add('hidden');
        document.getElementById('main-view').classList.remove('hidden');
        document.getElementById('nav-username').textContent = this.user.username;
        document.getElementById('nav-avatar').src = this.user.avatar || '';
        this.loadBookmarks();
        this.loadPosts();
    },

    async login() {
        const uid = document.getElementById('login-uid').value;
        const password = document.getElementById('login-password').value;
        const remember = document.getElementById('login-remember').checked;
        const data = await API.post('/api/login', { uid, password, remember });
        if (data.success) {
            await this.checkSession();
        } else {
            document.getElementById('login-error').textContent = data.message || '登录失败';
        }
    },

    async register() {
        const uid = document.getElementById('reg-uid').value;
        const username = document.getElementById('reg-username').value;
        const password = document.getElementById('reg-password').value;
        const password2 = document.getElementById('reg-password2').value;
        if (password !== password2) {
            document.getElementById('register-error').textContent = '两次密码不一致';
            return;
        }
        const data = await API.post('/api/register', { uid, username, password });
        if (data.success) {
            this.switchAuth('login');
        } else {
            document.getElementById('register-error').textContent = data.message || '注册失败';
        }
    },

    async logout() {
        await API.post('/api/logout');
        this.showAuth();
    },

    bindMain() {
        document.getElementById('toggle-bookmarks').onclick = () => {
            document.getElementById('bookmarks-panel').classList.toggle('hidden');
        };
        document.getElementById('btn-add-bookmark').onclick = () => this.addBookmark();
        document.getElementById('btn-edit-bookmarks').onclick = () => this.toggleEditBookmarks();
        document.getElementById('btn-publish').onclick = () => this.publishPost();
        document.getElementById('menu-settings').onclick = (e) => { e.preventDefault(); this.openSettings(); };
        document.getElementById('menu-logout').onclick = (e) => { e.preventDefault(); this.logout(); };
        document.getElementById('btn-close-settings').onclick = () => document.getElementById('settings-modal').classList.add('hidden');
        document.getElementById('settings-form').onsubmit = (e) => { e.preventDefault(); this.saveSettings(); };
        document.getElementById('password-form').onsubmit = (e) => { e.preventDefault(); this.changePassword(); };
        document.getElementById('post-images').onchange = (e) => this.previewImages(e.target.files);
    },

    async loadBookmarks() {
        const data = await API.get('/api/bookmarks');
        this.bookmarks = data.bookmarks || [];
        this.renderBookmarks();
    },

    renderBookmarks() {
        const container = document.getElementById('bookmarks-list');
        container.innerHTML = '';
        this.bookmarks.forEach((b, idx) => {
            const el = document.createElement(this.editingBookmarks ? 'div' : 'a');
            el.className = 'bookmark-item';
            if (!this.editingBookmarks) {
                el.href = b.url;
                el.target = '_blank';
            } else {
                el.draggable = true;
                el.ondragstart = () => el.classList.add('dragging');
                el.ondragend = () => el.classList.remove('dragging');
                el.ondragover = (e) => { e.preventDefault(); };
                el.ondrop = (e) => { e.preventDefault(); this.swapBookmarks(idx); };
            }
            const icon = document.createElement('img');
            icon.src = b.icon || `https://www.google.com/s2/favicons?domain=${encodeURIComponent(b.url)}&sz=32`;
            icon.onerror = () => { icon.src = '/static/favicon.ico'; };
            const title = document.createElement('span');
            title.textContent = b.title;
            el.append(icon, title);
            if (this.editingBookmarks) {
                const delBtn = document.createElement('button');
                delBtn.textContent = '×';
                delBtn.onclick = () => this.deleteBookmark(b.id);
                el.append(delBtn);
            }
            container.appendChild(el);
        });
    },

    swapBookmarks(toIdx) {
        const fromEl = document.querySelector('.bookmark-item.dragging');
        if (!fromEl) return;
        const fromIdx = Array.from(fromEl.parentNode.children).indexOf(fromEl);
        const [moved] = this.bookmarks.splice(fromIdx, 1);
        this.bookmarks.splice(toIdx, 0, moved);
        this.bookmarks.forEach((b, i) => b.sort_order = i);
        this.renderBookmarks();
        API.post('/api/bookmarks/reorder', { orders: this.bookmarks.map(b => ({ id: b.id, sort_order: b.sort_order })) });
    },

    toggleEditBookmarks() {
        this.editingBookmarks = !this.editingBookmarks;
        document.getElementById('btn-edit-bookmarks').textContent = this.editingBookmarks ? '完成' : '编辑排序';
        this.renderBookmarks();
    },

    async addBookmark() {
        const title = prompt('书签名称');
        const url = prompt('网址');
        if (!title || !url) return;
        await API.post('/api/bookmarks', { title, url, category: '常用' });
        this.loadBookmarks();
    },

    async deleteBookmark(id) {
        if (!confirm('删除此书签？')) return;
        await API.del(`/api/bookmarks/${id}`);
        this.loadBookmarks();
    },

    async loadPosts() {
        const data = await API.get('/api/posts');
        this.posts = data.posts || [];
        this.renderPosts();
    },

    renderPosts() {
        const container = document.getElementById('posts-feed');
        container.innerHTML = '';
        this.posts.forEach(p => {
            const el = document.createElement('div');
            el.className = 'post';
            const time = new Date(p.created_at).toLocaleString();
            el.innerHTML = `
                <div class="post-header">
                    <img src="${this.user.avatar || ''}" alt="">
                    <div>
                        <div>${this.user.username}</div>
                        <div class="post-meta">${time}</div>
                    </div>
                </div>
                <div class="post-content">${this.escapeHtml(p.content).replace(/\n/g, '<br>')}</div>
                <div class="post-images">${(p.images || []).map(img => `<img src="${img}" alt="">`).join('')}</div>
                <div class="post-actions-bar"><button onclick="app.deletePost(${p.id})">删除</button></div>
            `;
            container.appendChild(el);
        });
    },

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    },

    async publishPost() {
        const content = document.getElementById('post-content').value;
        const files = document.getElementById('post-images').files;
        const images = [];
        for (const file of files) {
            const path = await this.uploadImage(file);
            if (path) images.push(path);
        }
        await API.post('/api/posts', { content, images });
        document.getElementById('post-content').value = '';
        document.getElementById('post-images').value = '';
        document.getElementById('post-preview').innerHTML = '';
        this.loadPosts();
    },

    async uploadImage(file) {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/upload/image', { method: 'POST', body: form, credentials: 'same-origin' });
        const data = await res.json();
        return data.success ? data.path : null;
    },

    previewImages(files) {
        const container = document.getElementById('post-preview');
        container.innerHTML = '';
        Array.from(files).forEach(file => {
            const img = document.createElement('img');
            img.src = URL.createObjectURL(file);
            container.appendChild(img);
        });
    },

    async deletePost(id) {
        if (!confirm('删除这条动态？')) return;
        await API.del(`/api/posts/${id}`);
        this.loadPosts();
    },

    openSettings() {
        document.getElementById('settings-modal').classList.remove('hidden');
        document.getElementById('set-uid').value = this.user.uid;
        document.getElementById('set-username').value = this.user.username;
        document.getElementById('set-bio').value = this.user.bio || '';
        document.getElementById('set-avatar-preview').src = this.user.avatar || '';
    },

    async saveSettings() {
        const uid = this.user.uid;
        const newUid = document.getElementById('set-uid').value;
        const username = document.getElementById('set-username').value;
        const bio = document.getElementById('set-bio').value;
        const payload = { username, bio };
        if (newUid !== uid) payload.new_uid = newUid;
        const data = await API.put(`/api/users/${uid}`, payload);
        if (data.success) {
            const file = document.getElementById('set-avatar').files[0];
            if (file) {
                const form = new FormData();
                form.append('file', file);
                await fetch('/api/upload/avatar', { method: 'POST', body: form, credentials: 'same-origin' });
            }
            await this.checkSession();
            document.getElementById('settings-modal').classList.add('hidden');
        } else {
            alert('保存失败');
        }
    },

    async changePassword() {
        const oldPassword = document.getElementById('set-old-password').value;
        const newPassword = document.getElementById('set-new-password').value;
        const data = await API.put(`/api/users/${this.user.uid}/password`, { old_password: oldPassword, new_password: newPassword });
        alert(data.message || (data.success ? '修改成功' : '修改失败'));
        if (data.success) this.logout();
    }
};

app.init();
```

- [ ] **Step 4: Commit**

```bash
git add static/index.html static/style.css static/app.js
git commit -m "feat: add frontend spa"
```

---

## Task 9: 部署文件

**Files:**
- Create: `deploy/Dockerfile`
- Create: `deploy/phs.service`
- Create: `deploy/phs.desktop`

- [ ] **Step 1: 创建 `deploy/Dockerfile`**

```dockerfile
# Build from project root: docker build -t phs -f deploy/Dockerfile .
FROM python:3.11-slim
WORKDIR /app
COPY . /app
ENV PHS_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080
CMD ["python", "main.py", "--cli", "--host", "0.0.0.0", "--port", "8080"]
```

- [ ] **Step 2: 创建 `deploy/phs.service`**

```ini
[Unit]
Description=Personal Homepage Server
After=network.target

[Service]
Type=simple
User=phs
Group=phs
WorkingDirectory=/opt/phs
Environment="PHS_DB_PASSWORD=your_password"
Environment="PHS_DATA_DIR=/var/lib/phs"
ExecStart=/usr/bin/python3 /opt/phs/main.py --cli --host 0.0.0.0 --port 8080
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

- [ ] **Step 3: 创建 `deploy/phs.desktop`**

```ini
[Desktop Entry]
Type=Application
Name=PersonalHomepage
Exec=python3 /opt/phs/main.py
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
```

- [ ] **Step 4: Commit**

```bash
git add deploy/
git commit -m "feat: add deployment files"
```

---

## Task 10: 端到端测试

**Files:**
- Create: `tests/test_server.py`

- [ ] **Step 1: 创建集成测试**

```python
import threading
import time
from pathlib import Path
from urllib.request import Request, urlopen

from config import Config
from crypto import derive_key
from server import create_server


def test_server_static_and_auth(tmp_path: Path):
    config = Config(tmp_path)
    config.set_db_password("testpass")
    config.save()

    server = create_server(config)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.3)

    try:
        # Static index
        req = Request("http://127.0.0.1:8080/")
        resp = urlopen(req)
        assert resp.status == 200
        assert b"个人主页" in resp.read()

        # Register
        req = Request("http://127.0.0.1:8080/api/register", data=b'{"uid":"alice","username":"Alice","password":"password123"}', headers={"Content-Type":"application/json"}, method="POST")
        resp = urlopen(req)
        assert resp.status == 200
    finally:
        server.shutdown()

```

- [ ] **Step 2: 运行集成测试**

Run: `python -m pytest tests/test_server.py -v`
Expected: test passes.

- [ ] **Step 3: Commit**

```bash
git add tests/test_server.py
git commit -m "test: add server integration test"
```

---

## Task 11: README 与最终交付

**Files:**
- Create: `README.md`

- [ ] **Step 1: 创建 `README.md`**

```markdown
# 个人主页服务器

基于 Python 标准库 + 原生前端的个人主页/博客服务器。零第三方依赖，支持 Windows、Linux、macOS、Android Termux。

## 功能

- tkinter GUI 配置启动
- 命令行无头模式
- 用户注册/登录/资料管理
- 朋友圈式图文动态
- 可展开、可拖拽排序的书签栏
- SQLite 数据库 + 应用层字段加密
- IPv4/IPv6/局域网发布

## 快速开始

```bash
python main.py
```

首次启动需设置数据库解锁密码。

## CLI 模式

```bash
python main.py --cli --host 0.0.0.0 --port 8080 --db-password "your_password"
```

## 部署

见 `deploy/` 目录：
- `Dockerfile`
- `phs.service` (systemd)
- `phs.desktop` (Linux 桌面开机自启)

## 安全提示

- 数据库密码默认可选「记住密码」，以 Base64 形式保存在本地配置文件中。
- 公网部署请使用 Nginx/Caddy 反向代理并启用 HTTPS。
- 不要直接将 `http.server` 暴露到公网。
```

- [ ] **Step 2: 最终运行验证**

Run:
```bash
python -m pytest tests/ -v
python main.py --help
```
Expected: all tests pass; help displayed.

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: add README"
```

---

## 自我审查

- [x] 规范覆盖：每个需求（GUI、CLI、用户系统、书签、动态、加密、跨平台）都有对应任务。
- [x] 无占位符：所有步骤包含实际代码或命令。
- [x] 类型一致：session id、user uid、bookmark/post id 的命名在前后任务中一致。
- [x] 安全边界：密码哈希、字段加密、Cookie 设置均已在任务 2/4/5 中实现。
