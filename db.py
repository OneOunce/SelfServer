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
