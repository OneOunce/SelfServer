"""SQLite database layer with encrypted fields."""
import sqlite3
import threading
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from crypto import decrypt_field, encrypt_field
from utils import json_dumps, json_loads, now_ms, now_s

GUEST_UID = "__guest__"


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
                cover TEXT,
                bio TEXT,
                is_admin INTEGER NOT NULL DEFAULT 0,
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

            CREATE TABLE IF NOT EXISTS bookmark_folders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                name TEXT NOT NULL,
                parent_id INTEGER DEFAULT NULL,
                is_main INTEGER NOT NULL DEFAULT 0,
                expanded INTEGER NOT NULL DEFAULT 1,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE,
                FOREIGN KEY (parent_id) REFERENCES bookmark_folders(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS bookmarks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                title_encrypted BLOB NOT NULL,
                url_encrypted BLOB NOT NULL,
                icon TEXT,
                category TEXT NOT NULL DEFAULT '常用',
                folder_id INTEGER DEFAULT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE,
                FOREIGN KEY (folder_id) REFERENCES bookmark_folders(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                content_encrypted BLOB NOT NULL,
                images_json TEXT NOT NULL DEFAULT '[]',
                attachments_json TEXT NOT NULL DEFAULT '[]',
                sort_order INTEGER NOT NULL DEFAULT 0,
                pin_status TEXT NOT NULL DEFAULT 'none',
                column_id INTEGER DEFAULT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE,
                FOREIGN KEY (column_id) REFERENCES post_columns(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS post_columns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                name TEXT NOT NULL,
                is_default INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS bookmark_display_order (
                uid TEXT NOT NULL,
                parent_id INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                item_type TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (uid, parent_id, item_id, item_type),
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS user_mount_points (
                uid TEXT NOT NULL,
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                PRIMARY KEY (uid, name),
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS search_engines (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                name TEXT NOT NULL,
                keyword TEXT,
                url_template TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                is_default INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
            CREATE INDEX IF NOT EXISTS idx_search_engines_uid ON search_engines(uid);
            CREATE INDEX IF NOT EXISTS idx_bookmark_folders_uid ON bookmark_folders(uid);
            CREATE INDEX IF NOT EXISTS idx_bookmarks_uid ON bookmarks(uid);
            CREATE INDEX IF NOT EXISTS idx_posts_uid ON posts(uid);
            CREATE INDEX IF NOT EXISTS idx_posts_column_id ON posts(column_id);
            CREATE INDEX IF NOT EXISTS idx_post_columns_uid ON post_columns(uid);
            CREATE INDEX IF NOT EXISTS idx_user_mount_points_uid ON user_mount_points(uid);
        """)
        self._conn().commit()
        self._migrate_posts_timestamp_columns()
        self._migrate_schema()
        self._migrate_timestamps_to_seconds()
        self.ensure_default_admin()
        self.ensure_guest_user()

    def ensure_default_admin(self):
        """强制存在默认管理员 uid=719 username=admin，默认密码 000000。"""
        from crypto import hash_password, verify_password

        DEFAULT_ADMIN_UID = "719"
        DEFAULT_ADMIN_NAME = "admin"
        DEFAULT_ADMIN_PASSWORD = "000000"
        # 旧默认密码，用于在已有数据库中检测“仍在使用出厂默认”的管理员并升级
        LEGACY_DEFAULT_ADMIN_PASSWORD = "129107"

        c = self._conn().cursor()
        t = now_s()
        row = c.execute("SELECT * FROM users WHERE uid = ?", (DEFAULT_ADMIN_UID,)).fetchone()
        pw_hash = hash_password(DEFAULT_ADMIN_PASSWORD)
        if row is None:
            c.execute(
                "INSERT INTO users (uid, username, password_hash, avatar, cover, bio, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (DEFAULT_ADMIN_UID, DEFAULT_ADMIN_NAME, pw_hash, None, None, None, 1, t, t),
            )
        else:
            fixes = []
            values = []
            if row["is_admin"] != 1:
                fixes.append("is_admin = ?")
                values.append(1)
            if row["username"] != DEFAULT_ADMIN_NAME:
                fixes.append("username = ?")
                values.append(DEFAULT_ADMIN_NAME)
            # 默认值迁移：若管理员仍使用旧出厂默认密码，则升级到新默认密码 000000
            if verify_password(LEGACY_DEFAULT_ADMIN_PASSWORD, row["password_hash"]):
                fixes.append("password_hash = ?")
                values.append(pw_hash)
            if fixes:
                values.append(DEFAULT_ADMIN_UID)
                c.execute(f"UPDATE users SET {', '.join(fixes)} WHERE uid = ?", tuple(values))
        self._conn().commit()

    def ensure_guest_user(self):
        """确保保留的游客账号存在（is_admin=0，随机未知密码）。匿名登录复用该账号。"""
        from crypto import hash_password
        import secrets

        if self.get_user_by_uid(GUEST_UID) is not None:
            return
        t = now_s()
        pw_hash = hash_password(secrets.token_hex(16))
        c = self._conn().cursor()
        c.execute(
            "INSERT INTO users (uid, username, password_hash, avatar, cover, bio, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (GUEST_UID, "游客", pw_hash, None, None, None, 0, t, t),
        )
        self._conn().commit()

    def is_admin(self, uid: str) -> bool:
        return uid == "719"

    def get_admin_user(self) -> Optional[dict]:
        return self.get_user_by_uid("719")

    def _migrate_timestamps_to_seconds(self):
        """将已存在的毫秒级 created_at/updated_at 时间戳迁移为秒级。"""
        c = self._conn().cursor()
        threshold = 1_000_000_000_000
        for table, columns in [
            ("users", ["created_at", "updated_at"]),
            ("bookmarks", ["created_at"]),
            ("bookmark_folders", ["created_at"]),
            ("post_columns", ["created_at"]),
            ("posts", ["created_at", "updated_at"]),
        ]:
            for col in columns:
                try:
                    c.execute(f"UPDATE {table} SET {col} = {col} / 1000 WHERE {col} > ?", (threshold,))
                    self._conn().commit()
                except Exception:
                    pass

    def _migrate_posts_timestamp_columns(self):
        """为已存在的 posts 表添加 created_at/updated_at 字段"""
        c = self._conn().cursor()
        try:
            c.execute("SELECT created_at FROM posts LIMIT 1")
        except Exception:
            c.execute("ALTER TABLE posts ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0")
            self._conn().commit()
        try:
            c.execute("SELECT updated_at FROM posts LIMIT 1")
        except Exception:
            c.execute("ALTER TABLE posts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0")
            self._conn().commit()

    def _migrate_schema(self):
        c = self._conn().cursor()
        cols = {row["name"] for row in c.execute("PRAGMA table_info(users)")}
        if "cover" not in cols:
            c.execute("ALTER TABLE users ADD COLUMN cover TEXT")
            self._conn().commit()
        if "is_admin" not in cols:
            c.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
            self._conn().commit()
        c.execute("""
            CREATE TABLE IF NOT EXISTS post_columns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                uid TEXT NOT NULL,
                name TEXT NOT NULL,
                is_default INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            )
        """)
        self._conn().commit()
        c.execute("CREATE INDEX IF NOT EXISTS idx_post_columns_uid ON post_columns(uid)")
        self._conn().commit()

        c.execute("""
            CREATE TABLE IF NOT EXISTS user_mount_points (
                uid TEXT NOT NULL,
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                PRIMARY KEY (uid, name),
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            )
        """)
        self._conn().commit()
        c.execute("CREATE INDEX IF NOT EXISTS idx_user_mount_points_uid ON user_mount_points(uid)")
        self._conn().commit()

        cols = {row["name"] for row in c.execute("PRAGMA table_info(posts)")}
        added_sort_order = False
        if "sort_order" not in cols:
            c.execute("ALTER TABLE posts ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
            self._conn().commit()
            added_sort_order = True
        if "pin_status" not in cols:
            c.execute("ALTER TABLE posts ADD COLUMN pin_status TEXT NOT NULL DEFAULT 'none'")
            self._conn().commit()
        if "column_id" not in cols:
            c.execute("ALTER TABLE posts ADD COLUMN column_id INTEGER DEFAULT NULL")
            self._conn().commit()
        c.execute("CREATE INDEX IF NOT EXISTS idx_posts_column_id ON posts(column_id)")
        self._conn().commit()
        if "attachments_json" not in cols:
            c.execute("ALTER TABLE posts ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'")
            self._conn().commit()

        # Ensure every user has a default post column and existing posts belong to it
        c.execute("SELECT uid FROM users")
        user_rows = c.fetchall()
        for (uid,) in user_rows:
            default = self.get_default_post_column(uid)
            if default is None:
                default_id = self.create_post_column(uid, "默认", 1, 0)
            else:
                default_id = default["id"]
            c.execute("UPDATE posts SET column_id = ? WHERE uid = ? AND column_id IS NULL", (default_id, uid))
            self._conn().commit()
            if added_sort_order:
                rows = c.execute(
                    "SELECT id FROM posts WHERE uid = ? ORDER BY created_at ASC", (uid,)
                ).fetchall()
                for i, row in enumerate(rows):
                    c.execute("UPDATE posts SET sort_order = ? WHERE id = ?", (i, row["id"]))
                self._conn().commit()

        # Migrate categories to folders
        cols = {row["name"] for row in c.execute("PRAGMA table_info(bookmarks)")}
        if "folder_id" not in cols:
            c.execute("ALTER TABLE bookmarks ADD COLUMN folder_id INTEGER DEFAULT NULL")
            self._conn().commit()
            c.execute("CREATE INDEX IF NOT EXISTS idx_bookmarks_folder_id ON bookmarks(folder_id)")
            self._conn().commit()
        cols = {row["name"] for row in c.execute("PRAGMA table_info(bookmark_folders)")}
        if "is_main" not in cols:
            c.execute("ALTER TABLE bookmark_folders ADD COLUMN is_main INTEGER NOT NULL DEFAULT 0")
            self._conn().commit()

        # Ensure every user has a main folder and existing top-level folders belong to it
        c.execute("SELECT DISTINCT uid FROM bookmark_folders")
        for (uid,) in c.fetchall():
            c.execute("SELECT id FROM bookmark_folders WHERE uid = ? AND is_main = 1 LIMIT 1", (uid,))
            row = c.fetchone()
            if row:
                main_id = row["id"]
            else:
                c.execute(
                    "INSERT INTO bookmark_folders (uid, name, parent_id, is_main, expanded, sort_order, created_at) VALUES (?, ?, NULL, 1, 1, 0, ?)",
                    (uid, "", now_s()),
                )
                main_id = c.lastrowid
            c.execute(
                "UPDATE bookmark_folders SET parent_id = ? WHERE uid = ? AND id != ? AND parent_id IS NULL",
                (main_id, uid, main_id),
            )
            c.execute(
                "UPDATE bookmarks SET folder_id = ? WHERE uid = ? AND folder_id IS NULL",
                (main_id, uid),
            )
            self._conn().commit()

        c.execute(
            "SELECT DISTINCT uid, category FROM bookmarks WHERE category IS NOT NULL AND category != '' AND folder_id IS NULL"
        )
        for uid, category in c.fetchall():
            c.execute("SELECT id FROM bookmark_folders WHERE uid = ? AND is_main = 1 LIMIT 1", (uid,))
            row = c.fetchone()
            main_id = row["id"] if row else None
            c.execute(
                "INSERT INTO bookmark_folders (uid, name, parent_id, is_main, expanded, sort_order, created_at) VALUES (?, ?, ?, 0, 1, 0, ?)",
                (uid, category, main_id, now_s()),
            )
            folder_id = c.lastrowid
            c.execute(
                "UPDATE bookmarks SET folder_id = ? WHERE uid = ? AND category = ? AND folder_id IS NULL",
                (folder_id, uid, category),
            )
            self._conn().commit()

        # Migrate to unified bookmark/folder display order
        c.execute("""
            CREATE TABLE IF NOT EXISTS bookmark_display_order (
                uid TEXT NOT NULL,
                parent_id INTEGER NOT NULL,
                item_id INTEGER NOT NULL,
                item_type TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (uid, parent_id, item_id, item_type),
                FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
            )
        """)
        self._conn().commit()
        count = c.execute("SELECT COUNT(*) AS cnt FROM bookmark_display_order").fetchone()["cnt"]
        if count == 0:
            c.execute("SELECT uid FROM users")
            for (uid,) in c.fetchall():
                c.execute("""
                    SELECT DISTINCT parent_id FROM (
                        SELECT parent_id FROM bookmark_folders WHERE uid = ?
                        UNION
                        SELECT folder_id AS parent_id FROM bookmarks WHERE uid = ?
                    )
                """, (uid, uid))
                for (parent_id,) in c.fetchall():
                    if parent_id is None:
                        continue
                    folders = c.execute(
                        "SELECT id, sort_order, created_at FROM bookmark_folders WHERE uid = ? AND parent_id = ?",
                        (uid, parent_id),
                    ).fetchall()
                    bookmarks = c.execute(
                        "SELECT id, sort_order, created_at FROM bookmarks WHERE uid = ? AND folder_id = ?",
                        (uid, parent_id),
                    ).fetchall()
                    items = [("folder", r["id"], r["sort_order"], r["created_at"]) for r in folders]
                    items += [("bookmark", r["id"], r["sort_order"], r["created_at"]) for r in bookmarks]
                    items.sort(key=lambda x: (x[2], x[3]))
                    for order, (item_type, item_id, _, _) in enumerate(items):
                        c.execute(
                            "INSERT INTO bookmark_display_order (uid, parent_id, item_id, item_type, sort_order) VALUES (?, ?, ?, ?, ?)",
                            (uid, parent_id, item_id, item_type, order),
                        )
                    self._conn().commit()

    # --- users ---

    def create_user(self, uid: str, username: str, password_hash: str) -> bool:
        try:
            c = self._conn().cursor()
            t = now_s()
            c.execute(
                "INSERT INTO users (uid, username, password_hash, avatar, cover, bio, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (uid, username, password_hash, None, None, None, t, t),
            )
            self._conn().commit()
            return True
        except sqlite3.IntegrityError:
            return False

    def get_user_by_uid(self, uid: str) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM users WHERE uid = ?", (uid,)).fetchone()
        return dict(row) if row else None

    def get_user_by_username(self, username: str) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        return dict(row) if row else None

    def update_user(self, uid: str, data: dict) -> bool:
        allowed = {"username", "avatar", "cover", "bio"}
        fields = []
        values = []
        for k, v in data.items():
            if k in allowed:
                fields.append(f"{k} = ?")
                values.append(v)
        if not fields:
            return False
        values.append(now_s())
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
        c.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE uid = ?", (password_hash, now_s(), uid))
        self._conn().commit()
        return c.rowcount > 0

    def get_user_mount_points(self, uid: str) -> Dict[str, str]:
        c = self._conn().cursor()
        rows = c.execute("SELECT name, path FROM user_mount_points WHERE uid = ?", (uid,)).fetchall()
        return {r["name"]: r["path"] for r in rows}

    def get_all_user_mount_points(self) -> List[str]:
        """所有用户被分配过的挂载点路径（跨用户去重前也可直接用）。

        供下载模块清理失效白名单：某个路径只有在全局、匿名或任一用户的挂载点里
        才仍然有效，其余都是被删掉的历史残留。
        """
        c = self._conn().cursor()
        rows = c.execute("SELECT path FROM user_mount_points").fetchall()
        return [r["path"] for r in rows if r["path"]]

    def set_user_mount_points(self, uid: str, mounts: Dict[str, str]):
        c = self._conn().cursor()
        c.execute("DELETE FROM user_mount_points WHERE uid = ?", (uid,))
        for name, path in mounts.items():
            c.execute(
                "INSERT INTO user_mount_points (uid, name, path) VALUES (?, ?, ?)",
                (uid, name, path),
            )
        self._conn().commit()

    def get_all_users(self) -> List[dict]:
        c = self._conn().cursor()
        rows = c.execute(
            "SELECT uid, username, avatar, cover, bio, is_admin, created_at, updated_at FROM users WHERE uid != ? ORDER BY created_at",
            (GUEST_UID,),
        ).fetchall()
        return [dict(r) for r in rows]

    def delete_user_cascade(self, uid: str) -> bool:
        if uid == "719" or uid == GUEST_UID:
            return False
        c = self._conn().cursor()
        c.execute("DELETE FROM users WHERE uid = ?", (uid,))
        self._conn().commit()
        return c.rowcount > 0

    def get_bookmarks_count(self, uid: str) -> int:
        c = self._conn().cursor()
        row = c.execute("SELECT COUNT(*) AS cnt FROM bookmarks WHERE uid = ?", (uid,)).fetchone()
        return row["cnt"] if row else 0

    def get_posts_count(self, uid: str) -> int:
        c = self._conn().cursor()
        row = c.execute("SELECT COUNT(*) AS cnt FROM posts WHERE uid = ?", (uid,)).fetchone()
        return row["cnt"] if row else 0

    def get_db_size_bytes(self) -> int:
        try:
            return self.db_path.stat().st_size
        except Exception:
            return 0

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

    def get_session(self, sid: str) -> Optional[dict]:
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

    def get_remember_token(self, token: str) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM remember_tokens WHERE token = ? AND expires_at > ?", (token, now_ms())).fetchone()
        return dict(row) if row else None

    def delete_remember_token(self, token: str):
        c = self._conn().cursor()
        c.execute("DELETE FROM remember_tokens WHERE token = ?", (token,))
        self._conn().commit()

    # --- search engines ---

    _DEFAULT_SEARCH_ENGINES = [
        ("必应", "", "{bing:cnBaseURL}search?q=%s&{bing:cvid}{bing:msb}{google:assistedQueryStats}"),
        ("必应（备用）", "", "http://www.bing.com/search?q=%s&src=IE-SearchBox&FORM=IESR02"),
        ("百度", "", "https://www.baidu.com/#tn=68018901_7_oem_dg&ie={inputEncoding}&wd=%s"),
        ("搜狗", "", "https://www.sogou.com/web?ie={inputEncoding}&query=%s"),
        ("360", "", "https://www.so.com/s?ie={inputEncoding}&q=%s"),
        ("神马", "", "https://m.sm.cn/s?q=%s"),
        ("Yandex", "", "https://yandex.com/search/?text=%s&from=os&clid=1836588"),
        ("GitHub", "", "https://github.com/search?q=%s&ref=opensearch"),
    ]

    def get_search_engines(self, uid: str) -> List[dict]:
        c = self._conn().cursor()
        rows = c.execute(
            "SELECT * FROM search_engines WHERE uid = ? ORDER BY sort_order ASC, id ASC",
            (uid,),
        ).fetchall()
        return [dict(r) for r in rows]

    def get_default_search_engine(self, uid: str) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute(
            "SELECT * FROM search_engines WHERE uid = ? AND is_default = 1 LIMIT 1",
            (uid,),
        ).fetchone()
        if row:
            return dict(row)
        row = c.execute(
            "SELECT * FROM search_engines WHERE uid = ? ORDER BY sort_order ASC, id ASC LIMIT 1",
            (uid,),
        ).fetchone()
        return dict(row) if row else None

    def create_search_engine(self, uid: str, name: str, keyword: str, url_template: str, sort_order: int = 0, is_default: bool = False) -> int:
        c = self._conn().cursor()
        t = now_s()
        c.execute(
            "INSERT INTO search_engines (uid, name, keyword, url_template, sort_order, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (uid, name, keyword, url_template, sort_order, 1 if is_default else 0, t),
        )
        sid = c.lastrowid
        if is_default:
            c.execute(
                "UPDATE search_engines SET is_default = 0 WHERE uid = ? AND id != ?",
                (uid, sid),
            )
        self._conn().commit()
        return sid

    def update_search_engine(self, uid: str, sid: int, data: dict) -> bool:
        allowed = {"name", "keyword", "url_template", "sort_order", "is_default"}
        fields = []
        values = []
        for k, v in data.items():
            if k not in allowed:
                continue
            if k == "is_default":
                v = 1 if v else 0
            fields.append(f"{k} = ?")
            values.append(v)
        if not fields:
            return False
        values.extend([uid, sid])
        c = self._conn().cursor()
        c.execute(f"UPDATE search_engines SET {', '.join(fields)} WHERE uid = ? AND id = ?", values)
        if data.get("is_default"):
            c.execute(
                "UPDATE search_engines SET is_default = 0 WHERE uid = ? AND id != ?",
                (uid, sid),
            )
        self._conn().commit()
        return c.rowcount > 0

    def delete_search_engine(self, uid: str, sid: int) -> bool:
        c = self._conn().cursor()
        c.execute("DELETE FROM search_engines WHERE uid = ? AND id = ?", (uid, sid))
        self._conn().commit()
        return c.rowcount > 0

    def set_default_search_engine(self, uid: str, sid: int) -> bool:
        c = self._conn().cursor()
        c.execute(
            "UPDATE search_engines SET is_default = 0 WHERE uid = ?",
            (uid,),
        )
        c.execute(
            "UPDATE search_engines SET is_default = 1 WHERE uid = ? AND id = ?",
            (uid, sid),
        )
        self._conn().commit()
        return c.rowcount > 0

    def ensure_default_search_engines(self, uid: str):
        c = self._conn().cursor()
        count = c.execute(
            "SELECT COUNT(*) AS cnt FROM search_engines WHERE uid = ?",
            (uid,),
        ).fetchone()["cnt"]
        if count > 0:
            return
        t = now_s()
        for i, (name, keyword, url_template) in enumerate(self._DEFAULT_SEARCH_ENGINES):
            c.execute(
                "INSERT INTO search_engines (uid, name, keyword, url_template, sort_order, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (uid, name, keyword, url_template, i, 1 if i == 0 else 0, t),
            )
        self._conn().commit()

    # --- bookmarks ---

    def _enc_bookmark(self, title: str, url: str) -> Tuple[bytes, bytes]:
        return encrypt_field(self.kek, title), encrypt_field(self.kek, url)

    def _dec_bookmark(self, row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "uid": row["uid"],
            "title": decrypt_field(self.kek, row["title_encrypted"]),
            "url": decrypt_field(self.kek, row["url_encrypted"]),
            "icon": row["icon"],
            "category": row["category"],
            "folder_id": row["folder_id"],
            "sort_order": row["sort_order"],
            "display_order": row["display_order"] if "display_order" in row.keys() else row["sort_order"],
            "created_at": row["created_at"],
        }

    def create_bookmark(self, uid: str, title: str, url: str, icon: str = "", folder_id: Optional[int] = None, sort_order: int = 0) -> int:
        title_enc, url_enc = self._enc_bookmark(title, url)
        c = self._conn().cursor()
        c.execute(
            "INSERT INTO bookmarks (uid, title_encrypted, url_encrypted, icon, category, folder_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (uid, title_enc, url_enc, icon, "", folder_id, sort_order, now_s()),
        )
        bid = c.lastrowid
        # Assign a display order at the end of the target folder
        parent_id = folder_id
        if parent_id is None:
            main = self.get_main_folder(uid)
            parent_id = main["id"] if main else None
        if parent_id is not None:
            row = c.execute(
                "SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM bookmark_display_order WHERE uid = ? AND parent_id = ?",
                (uid, parent_id),
            ).fetchone()
            c.execute(
                "INSERT INTO bookmark_display_order (uid, parent_id, item_id, item_type, sort_order) VALUES (?, ?, ?, ?, ?)",
                (uid, parent_id, bid, "bookmark", (row["max_order"] + 1) if row else 0),
            )
        self._conn().commit()
        return bid

    def get_bookmarks(self, uid: str, folder_id: Optional[int] = None) -> List[dict]:
        c = self._conn().cursor()
        sql = """
            SELECT b.*, COALESCE(o.sort_order, b.sort_order) AS display_order
            FROM bookmarks b
            LEFT JOIN bookmark_display_order o ON o.uid = b.uid AND o.item_id = b.id AND o.item_type = 'bookmark' AND o.parent_id = b.folder_id
            WHERE b.uid = ?
        """
        params = [uid]
        if folder_id is not None:
            sql += " AND b.folder_id = ?"
            params.append(folder_id)
        sql += " ORDER BY b.folder_id, display_order, b.created_at"
        rows = c.execute(sql, params).fetchall()
        return [self._dec_bookmark(r) for r in rows]

    def update_bookmark(self, uid: str, bid: int, data: dict) -> bool:
        allowed = {"icon", "category", "folder_id"}
        fields = []
        values = []
        old_folder_id = None
        new_folder_id = data.get("folder_id")
        if new_folder_id is not None:
            c = self._conn().cursor()
            row = c.execute("SELECT folder_id FROM bookmarks WHERE uid = ? AND id = ?", (uid, bid)).fetchone()
            if row:
                old_folder_id = row["folder_id"]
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
        # Update display order parent when folder changes
        if old_folder_id is not None and old_folder_id != new_folder_id:
            c.execute(
                "DELETE FROM bookmark_display_order WHERE uid = ? AND item_id = ? AND item_type = 'bookmark'",
                (uid, bid),
            )
            parent_id = new_folder_id
            if parent_id is None:
                main = self.get_main_folder(uid)
                parent_id = main["id"] if main else None
            if parent_id is not None:
                row = c.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM bookmark_display_order WHERE uid = ? AND parent_id = ?",
                    (uid, parent_id),
                ).fetchone()
                c.execute(
                    "INSERT INTO bookmark_display_order (uid, parent_id, item_id, item_type, sort_order) VALUES (?, ?, ?, ?, ?)",
                    (uid, parent_id, bid, "bookmark", (row["max_order"] + 1) if row else 0),
                )
        self._conn().commit()
        return c.rowcount > 0

    def delete_bookmark(self, uid: str, bid: int) -> bool:
        c = self._conn().cursor()
        c.execute("DELETE FROM bookmarks WHERE uid = ? AND id = ?", (uid, bid))
        c.execute(
            "DELETE FROM bookmark_display_order WHERE uid = ? AND item_id = ? AND item_type = 'bookmark'",
            (uid, bid),
        )
        self._conn().commit()
        return c.rowcount > 0

    def reorder_bookmarks(self, uid: str, orders: List[Tuple[int, int]]) -> bool:
        c = self._conn().cursor()
        for bid, order in orders:
            c.execute("UPDATE bookmarks SET sort_order = ? WHERE uid = ? AND id = ?", (order, uid, bid))
        self._conn().commit()
        return True

    def reorder_bookmark_items(self, uid: str, items: List[dict]) -> bool:
        c = self._conn().cursor()
        for item in items:
            # Remove stale ordering records for this item so moves across parents work cleanly.
            c.execute(
                "DELETE FROM bookmark_display_order WHERE uid = ? AND item_id = ? AND item_type = ?",
                (uid, item["id"], item["type"]),
            )
            c.execute(
                """
                INSERT INTO bookmark_display_order (uid, parent_id, item_id, item_type, sort_order)
                VALUES (?, ?, ?, ?, ?)
                """,
                (uid, item["parent_id"], item["id"], item["type"], item["sort_order"]),
            )
            # Also keep legacy sort_order in sync for fallback
            if item["type"] == "bookmark":
                c.execute(
                    "UPDATE bookmarks SET sort_order = ?, folder_id = ? WHERE uid = ? AND id = ?",
                    (item["sort_order"], item["parent_id"], uid, item["id"]),
                )
            else:
                c.execute(
                    "UPDATE bookmark_folders SET sort_order = ?, parent_id = ? WHERE uid = ? AND id = ?",
                    (item["sort_order"], item["parent_id"], uid, item["id"]),
                )
        self._conn().commit()
        return True

    # --- bookmark folders ---

    def create_folder(self, uid: str, name: str, parent_id: Optional[int] = None, expanded: int = 1, sort_order: int = 0) -> int:
        c = self._conn().cursor()
        c.execute(
            "INSERT INTO bookmark_folders (uid, name, parent_id, expanded, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (uid, name, parent_id, expanded, sort_order, now_s()),
        )
        fid = c.lastrowid
        # Assign a display order at the end of the target parent
        parent = parent_id
        if parent is None:
            main = self.get_main_folder(uid)
            parent = main["id"] if main else None
        if parent is not None:
            row = c.execute(
                "SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM bookmark_display_order WHERE uid = ? AND parent_id = ?",
                (uid, parent),
            ).fetchone()
            c.execute(
                "INSERT INTO bookmark_display_order (uid, parent_id, item_id, item_type, sort_order) VALUES (?, ?, ?, ?, ?)",
                (uid, parent, fid, "folder", (row["max_order"] + 1) if row else 0),
            )
        self._conn().commit()
        return fid

    def get_folders(self, uid: str) -> List[dict]:
        c = self._conn().cursor()
        rows = c.execute(
            """
            SELECT f.*, COALESCE(o.sort_order, f.sort_order) AS display_order
            FROM bookmark_folders f
            LEFT JOIN bookmark_display_order o ON o.uid = f.uid AND o.item_id = f.id AND o.item_type = 'folder' AND o.parent_id = f.parent_id
            WHERE f.uid = ?
            ORDER BY f.is_main DESC, display_order, f.created_at
            """,
            (uid,),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "uid": r["uid"],
                "name": r["name"],
                "parent_id": r["parent_id"],
                "is_main": bool(r["is_main"]),
                "expanded": bool(r["expanded"]),
                "sort_order": r["sort_order"],
                "display_order": r["display_order"] if "display_order" in r.keys() else r["sort_order"],
                "created_at": r["created_at"],
            }
            for r in rows
        ]

    def get_main_folder(self, uid: str) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute(
            "SELECT * FROM bookmark_folders WHERE uid = ? AND is_main = 1 LIMIT 1",
            (uid,),
        ).fetchone()
        if not row:
            return None
        return {
            "id": row["id"],
            "uid": row["uid"],
            "name": row["name"],
            "parent_id": row["parent_id"],
            "is_main": bool(row["is_main"]),
            "expanded": bool(row["expanded"]),
            "sort_order": row["sort_order"],
            "created_at": row["created_at"],
        }

    def get_or_create_main_folder(self, uid: str, name: str = "主文件夹") -> dict:
        main = self.get_main_folder(uid)
        if main:
            return main
        c = self._conn().cursor()
        c.execute(
            "INSERT INTO bookmark_folders (uid, name, parent_id, is_main, expanded, sort_order, created_at) VALUES (?, ?, NULL, 1, 1, 0, ?)",
            (uid, name, now_s()),
        )
        fid = c.lastrowid
        self._conn().commit()
        return {
            "id": fid,
            "uid": uid,
            "name": name,
            "parent_id": None,
            "is_main": True,
            "expanded": True,
            "sort_order": 0,
            "created_at": now_s(),
        }

    def update_folder(self, uid: str, fid: int, data: dict) -> bool:
        allowed = {"name", "parent_id", "expanded", "sort_order"}
        fields = []
        values = []
        for k, v in data.items():
            if k in allowed:
                fields.append(f"{k} = ?")
                values.append(v)
        if not fields:
            return False
        values.append(uid)
        values.append(fid)
        c = self._conn().cursor()
        c.execute(f"UPDATE bookmark_folders SET {', '.join(fields)} WHERE uid = ? AND id = ?", values)
        self._conn().commit()
        return c.rowcount > 0

    def delete_folder(self, uid: str, fid: int) -> bool:
        c = self._conn().cursor()
        # Move direct bookmarks to root (folder_id = NULL)
        c.execute("UPDATE bookmarks SET folder_id = NULL WHERE uid = ? AND folder_id = ?", (uid, fid))
        # Move child folders to root
        c.execute("UPDATE bookmark_folders SET parent_id = NULL WHERE uid = ? AND parent_id = ?", (uid, fid))
        # Delete folder
        c.execute("DELETE FROM bookmark_folders WHERE uid = ? AND id = ?", (uid, fid))
        self._conn().commit()
        return c.rowcount > 0

    def reorder_folders(self, uid: str, orders: List[Tuple[int, int]]) -> bool:
        c = self._conn().cursor()
        for fid, order in orders:
            c.execute("UPDATE bookmark_folders SET sort_order = ? WHERE uid = ? AND id = ?", (order, uid, fid))
        self._conn().commit()
        return True

    # --- posts ---

    def create_post(
        self,
        uid: str,
        content: str,
        images: List[str],
        attachments: Optional[List[dict]] = None,
        column_id: Optional[int] = None,
        created_at: Optional[int] = None,
        updated_at: Optional[int] = None,
    ) -> int:
        if column_id is None:
            default = self.get_default_post_column(uid)
            if default is None:
                column_id = self.create_post_column(uid, "默认", 1, 0)
            else:
                column_id = default["id"]
        content_enc = encrypt_field(self.kek, content)
        c = self._conn().cursor()
        row = c.execute(
            "SELECT MAX(sort_order) AS max_order FROM posts WHERE column_id = ? AND pin_status = 'none'",
            (column_id,),
        ).fetchone()
        new_sort_order = (row["max_order"] + 1) if row["max_order"] is not None else 0
        now = now_s()

        def _normalize_ts(ts):
            if ts is None:
                return now
            return int(ts)

        created_at = _normalize_ts(created_at)
        updated_at = _normalize_ts(updated_at)
        c.execute(
            "INSERT INTO posts (uid, content_encrypted, images_json, attachments_json, sort_order, pin_status, column_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (uid, content_enc, json_dumps(images), json_dumps(attachments or []), new_sort_order, "none", column_id, created_at, updated_at),
        )
        self._conn().commit()
        return c.lastrowid

    def update_post(
        self,
        uid: str,
        pid: int,
        content: str,
        images: List[str],
        attachments: Optional[List[dict]] = None,
        column_id: Optional[int] = None,
        created_at: Optional[int] = None,
        updated_at: Optional[int] = None,
    ) -> bool:
        now = now_s()

        def _normalize_ts(ts):
            if ts is None:
                return None
            return int(ts)

        fields = [
            "content_encrypted = ?",
            "images_json = ?",
            "attachments_json = ?",
        ]
        values = [
            encrypt_field(self.kek, content),
            json_dumps(images),
            json_dumps(attachments or []),
        ]
        if column_id is not None:
            fields.append("column_id = ?")
            values.append(column_id)
        if created_at is not None:
            fields.append("created_at = ?")
            values.append(_normalize_ts(created_at))
        if updated_at is not None:
            fields.append("updated_at = ?")
            values.append(_normalize_ts(updated_at))
        else:
            fields.append("updated_at = ?")
            values.append(now)
        values.extend([uid, pid])
        c = self._conn().cursor()
        c.execute(f"UPDATE posts SET {', '.join(fields)} WHERE uid = ? AND id = ?", values)
        self._conn().commit()
        return c.rowcount > 0

    def get_posts(self, uid: str, column_id: Optional[int] = None, limit: int = 50, offset: int = 0) -> List[dict]:
        c = self._conn().cursor()
        sql = "SELECT * FROM posts WHERE uid = ?"
        params = [uid]
        if column_id is not None:
            sql += " AND column_id = ?"
            params.append(column_id)
        sql += (
            " ORDER BY CASE pin_status WHEN 'top' THEN 0 WHEN 'none' THEN 1 WHEN 'bottom' THEN 2 END,"
            " sort_order ASC, created_at DESC LIMIT ? OFFSET ?"
        )
        params.extend([limit, offset])
        rows = c.execute(sql, params).fetchall()
        return [
            {
                "id": r["id"],
                "uid": r["uid"],
                "content": decrypt_field(self.kek, r["content_encrypted"]),
                "images": json_loads(r["images_json"]),
                "attachments": json_loads(r["attachments_json"]),
                "column_id": r["column_id"],
                "sort_order": r["sort_order"],
                "pin_status": r["pin_status"],
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in rows
        ]

    def count_posts(self, uid: str, column_id: Optional[int] = None) -> int:
        c = self._conn().cursor()
        sql = "SELECT COUNT(*) AS cnt FROM posts WHERE uid = ?"
        params = [uid]
        if column_id is not None:
            sql += " AND column_id = ?"
            params.append(column_id)
        row = c.execute(sql, params).fetchone()
        return row["cnt"] if row else 0

    def get_post(self, uid: str, pid: int) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute("SELECT * FROM posts WHERE uid = ? AND id = ?", (uid, pid)).fetchone()
        if not row:
            return None
        return {
            "id": row["id"],
            "uid": row["uid"],
            "content": decrypt_field(self.kek, row["content_encrypted"]),
            "images": json_loads(row["images_json"]),
            "attachments": json_loads(row["attachments_json"]),
            "column_id": row["column_id"],
            "sort_order": row["sort_order"],
            "pin_status": row["pin_status"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def delete_post(self, uid: str, pid: int) -> bool:
        c = self._conn().cursor()
        c.execute("DELETE FROM posts WHERE uid = ? AND id = ?", (uid, pid))
        self._conn().commit()
        return c.rowcount > 0

    def update_post_sort_order(self, pid: int, sort_order: int) -> bool:
        c = self._conn().cursor()
        c.execute("UPDATE posts SET sort_order = ? WHERE id = ?", (sort_order, pid))
        self._conn().commit()
        return c.rowcount > 0

    def reorder_post_relative(self, source_id: int, target_id: int, position: str) -> bool:
        c = self._conn().cursor()
        source = c.execute(
            "SELECT column_id, pin_status FROM posts WHERE id = ?", (source_id,)
        ).fetchone()
        target = c.execute(
            "SELECT column_id, pin_status FROM posts WHERE id = ?", (target_id,)
        ).fetchone()
        if not source or not target:
            return False
        if source["column_id"] != target["column_id"]:
            return False
        if source["pin_status"] != "none" or target["pin_status"] != "none":
            return False
        column_id = source["column_id"]
        rows = c.execute(
            "SELECT id FROM posts WHERE column_id = ? AND pin_status = 'none' ORDER BY sort_order ASC, created_at DESC",
            (column_id,),
        ).fetchall()
        ids = [r["id"] for r in rows]
        if source_id not in ids or target_id not in ids:
            return False
        ids.remove(source_id)
        target_idx = ids.index(target_id)
        insert_idx = target_idx + (1 if position == "after" else 0)
        ids.insert(insert_idx, source_id)
        for i, pid in enumerate(ids):
            c.execute("UPDATE posts SET sort_order = ? WHERE id = ?", (i, pid))
        self._conn().commit()
        return True

    def update_post_pin_status(self, pid: int, pin_status: str) -> bool:
        if pin_status not in {"none", "top", "bottom"}:
            return False
        c = self._conn().cursor()
        c.execute("UPDATE posts SET pin_status = ? WHERE id = ?", (pin_status, pid))
        self._conn().commit()
        return c.rowcount > 0

    # --- post columns ---

    def create_post_column(self, uid: str, name: str, is_default: int = 0, sort_order: int = 0) -> int:
        c = self._conn().cursor()
        c.execute(
            "INSERT INTO post_columns (uid, name, is_default, sort_order, created_at) VALUES (?, ?, ?, ?, ?)",
            (uid, name, 1 if is_default else 0, sort_order, now_s()),
        )
        self._conn().commit()
        return c.lastrowid

    def get_post_columns(self, uid: str) -> List[dict]:
        c = self._conn().cursor()
        rows = c.execute(
            "SELECT * FROM post_columns WHERE uid = ? ORDER BY sort_order, created_at",
            (uid,),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "uid": r["uid"],
                "name": r["name"],
                "is_default": bool(r["is_default"]),
                "sort_order": r["sort_order"],
                "created_at": r["created_at"],
            }
            for r in rows
        ]

    def get_default_post_column(self, uid: str) -> Optional[dict]:
        c = self._conn().cursor()
        row = c.execute(
            "SELECT * FROM post_columns WHERE uid = ? AND is_default = 1 LIMIT 1",
            (uid,),
        ).fetchone()
        if not row:
            return None
        return {
            "id": row["id"],
            "uid": row["uid"],
            "name": row["name"],
            "is_default": bool(row["is_default"]),
            "sort_order": row["sort_order"],
            "created_at": row["created_at"],
        }

    def update_post_column(self, cid: int, name: Optional[str] = None, sort_order: Optional[int] = None) -> bool:
        fields = []
        values = []
        if name is not None:
            fields.append("name = ?")
            values.append(name)
        if sort_order is not None:
            fields.append("sort_order = ?")
            values.append(sort_order)
        if not fields:
            return False
        values.append(cid)
        c = self._conn().cursor()
        c.execute(f"UPDATE post_columns SET {', '.join(fields)} WHERE id = ?", values)
        self._conn().commit()
        return c.rowcount > 0

    def reorder_post_columns(self, uid: str, column_ids: List[int]) -> bool:
        c = self._conn().cursor()
        for order, cid in enumerate(column_ids):
            c.execute(
                "UPDATE post_columns SET sort_order = ? WHERE id = ? AND uid = ?",
                (order, cid, uid),
            )
        self._conn().commit()
        return True

    def delete_post_column(self, cid: int, fallback_column_id: int) -> bool:
        c = self._conn().cursor()
        c.execute("UPDATE posts SET column_id = ? WHERE column_id = ?", (fallback_column_id, cid))
        c.execute("DELETE FROM post_columns WHERE id = ?", (cid,))
        self._conn().commit()
        return c.rowcount > 0

    def move_posts_to_column(self, uid: str, from_cid: int, to_cid: int) -> None:
        c = self._conn().cursor()
        c.execute(
            "UPDATE posts SET column_id = ? WHERE uid = ? AND column_id = ?",
            (to_cid, uid, from_cid),
        )
        self._conn().commit()

    def backup_user_data(self, config, uid: str) -> dict:
        import datetime

        backups_dir = Path(config.data_dir) / "backups"
        backups_dir.mkdir(parents=True, exist_ok=True)

        user = self.get_user_by_uid(uid)
        if not user:
            raise ValueError("用户不存在")
        nickname = user.get("username") or "user"
        safe_nickname = "".join(
            c if c.isalnum() or c in ("-", "_", " ") else "_" for c in nickname
        ).strip()
        if not safe_nickname:
            safe_nickname = "user"

        timestamp = datetime.datetime.now().strftime("%Y%m%d%H%M%S")
        filename = f"{uid}-{safe_nickname}-{timestamp}.db"
        backup_path = backups_dir / filename

        src_conn = sqlite3.connect(str(config.db_path))
        dst_conn = sqlite3.connect(str(backup_path))

        try:
            src_cur = src_conn.cursor()
            dst_cur = dst_conn.cursor()

            # Copy table schemas
            src_cur.execute(
                "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
            for name, sql in src_cur.fetchall():
                if sql:
                    dst_cur.execute(sql)

            # Copy filtered data
            src_cur.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            )
            for (table,) in src_cur.fetchall():
                src_cur.execute(f"PRAGMA table_info({table})")
                columns = [row[1] for row in src_cur.fetchall()]

                if "user_id" in columns:
                    src_cur.execute(f"SELECT * FROM {table} WHERE user_id = ?", (uid,))
                elif "uid" in columns or table == "users":
                    src_cur.execute(f"SELECT * FROM {table} WHERE uid = ?", (uid,))
                else:
                    continue

                rows = src_cur.fetchall()
                if not rows:
                    continue

                placeholders = ", ".join(["?" for _ in columns])
                dst_cur.executemany(
                    f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({placeholders})",
                    rows,
                )

            dst_conn.commit()
            return {"filename": filename, "path": str(backup_path)}
        finally:
            src_conn.close()
            dst_conn.close()
