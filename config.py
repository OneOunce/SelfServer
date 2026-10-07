"""Configuration management with cross-platform data directory support."""
import base64
import json
import os
import shutil
from configparser import ConfigParser
from pathlib import Path
from typing import Dict, Optional


DEFAULT_CONFIG = {
    "server": {
        "host": "127.0.0.1",
        "port": "8080",
        "auto_start": "false",
        "auto_open_browser": "false",
        "remember_password": "false",
        # HTTPS（TLS）。证书/密钥留空时回退到数据目录下的 cert.pem / key.pem。
        "https_enabled": "false",
        "https_cert": "",
        "https_key": "",
    },
    "security": {
        "db_password_b64": "",
    },
    "database": {
        # 留空 = 数据目录下的 site.db；可填任意路径以直接加载指定的库文件
        "db_file": "",
    },
    "everything": {
        "mount_points": '{"本地磁盘": "C:/"}',
    },
    "anonymous": {
        "enabled": "false",
        "label": "游客",
        "mount_points": "{}",
    },
    "gui": {
        "close_to_tray": "false",
        "auto_hide_to_tray": "false",
        "window_geometry": "",
        "window_maximized": "false",
    },
    "video_download": {
        "enabled": "false",
    },
}


class Config:
    def __init__(self, data_dir: Optional[Path] = None):
        self.data_dir = Path(data_dir) if data_dir else Path(__file__).parent / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = self.data_dir / "config.ini"
        self.images_dir = self.data_dir / "images"
        self.images_dir.mkdir(parents=True, exist_ok=True)
        self.upload_dir = Path(__file__).parent / "upload"
        self.upload_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "site.db"   # 占位，load() 后按 [database] 重新解析
        self.parser = ConfigParser()
        self.load()

    def load(self):
        if self.config_path.exists():
            self.parser.read(self.config_path, encoding="utf-8")
        else:
            self.parser.read_dict(DEFAULT_CONFIG)
        if not self.parser.has_section("anonymous"):
            self.parser.add_section("anonymous")
        if not self.parser.has_section("database"):
            self.parser.add_section("database")
        self._bind_db_path()

    def _bind_db_path(self):
        """按 [database] db_file 解析实际使用的数据库文件。

        留空即数据目录下的 site.db（默认、也是旧配置的行为）；相对路径按数据目录解析，
        绝对路径则直接加载该文件——用于挑选已有的某个库来加载。
        """
        raw = self.get("database", "db_file", "").strip()
        path = Path(raw) if raw else self.data_dir / "site.db"
        if not path.is_absolute():
            path = self.data_dir / path
        parent = path.parent
        if parent and not parent.exists():
            try:
                parent.mkdir(parents=True, exist_ok=True)
            except OSError:
                pass
        self.db_path = path

    def save(self):
        with open(self.config_path, "w", encoding="utf-8") as f:
            self.parser.write(f)

    def get(self, section: str, key: str, fallback: str = "") -> str:
        return self.parser.get(section, key, fallback=fallback)

    def set(self, section: str, key: str, value: str):
        if not self.parser.has_section(section):
            self.parser.add_section(section)
        self.parser.set(section, key, value)

    # --- 数据库文件 ---

    def get_db_file(self) -> str:
        """配置中记录的数据库文件路径；空字符串表示使用数据目录下的 site.db。"""
        return self.get("database", "db_file", "").strip()

    def set_db_file(self, value: str):
        """设置要加载的数据库文件（传空值即恢复为数据目录下的 site.db）。"""
        self.set("database", "db_file", value or "")
        self.save()
        self._bind_db_path()

    # --- HTTPS ---

    def get_https_enabled(self) -> bool:
        return self.get("server", "https_enabled", "false").lower() in ("1", "true", "yes", "on")

    def set_https_enabled(self, value: bool):
        self.set("server", "https_enabled", "true" if value else "false")
        self.save()

    def get_https_paths(self):
        """返回 (证书, 私钥) 的 Path。留空或相对路径都相对数据目录解析。"""
        cert = self.get("server", "https_cert", "").strip()
        key = self.get("server", "https_key", "").strip()
        cert_path = Path(cert) if cert else self.data_dir / "cert.pem"
        key_path = Path(key) if key else self.data_dir / "key.pem"
        if not cert_path.is_absolute():
            cert_path = self.data_dir / cert_path
        if not key_path.is_absolute():
            key_path = self.data_dir / key_path
        return cert_path, key_path

    def set_https_paths(self, cert: str, key: str):
        self.set("server", "https_cert", cert or "")
        self.set("server", "https_key", key or "")
        self.save()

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

    def get_mount_points(self) -> Dict[str, str]:
        raw = self.get("everything", "mount_points", "")
        if raw:
            try:
                return json.loads(raw)
            except Exception:
                pass
        return json.loads(DEFAULT_CONFIG["everything"]["mount_points"])

    def save_mount_points(self, mount_points: Dict[str, str]):
        self.set("everything", "mount_points", json.dumps(mount_points, ensure_ascii=False))
        self.save()

    # --- anonymous access ---

    def get_anonymous_enabled(self) -> bool:
        return self.get("anonymous", "enabled", "false").lower() in ("1", "true", "yes", "on")

    def set_anonymous_enabled(self, value: bool):
        self.set("anonymous", "enabled", "true" if value else "false")
        self.save()

    def get_anonymous_label(self) -> str:
        return self.get("anonymous", "label", "游客") or "游客"

    def set_anonymous_label(self, value: str):
        self.set("anonymous", "label", value or "游客")
        self.save()

    def get_anonymous_mount_points(self) -> Dict[str, str]:
        raw = self.get("anonymous", "mount_points", "{}")
        if raw:
            try:
                return json.loads(raw)
            except Exception:
                pass
        return {}

    def set_anonymous_mount_points(self, mount_points: Dict[str, str]):
        self.set("anonymous", "mount_points", json.dumps(mount_points, ensure_ascii=False))
        self.save()

    # --- video downloader module ---

    def get_video_enabled(self) -> bool:
        """视频下载模块入口是否启用。模块文件缺失时也应保持关闭状态。"""
        return self.get("video_download", "enabled", "false").lower() in ("1", "true", "yes", "on")

    def set_video_enabled(self, value: bool):
        self.set("video_download", "enabled", "true" if value else "false")
        self.save()

    def change_data_dir(self, new_dir: Path, migrate: bool = False):
        """Switch data directory and optionally migrate existing files."""
        new_dir = Path(new_dir).resolve()
        new_dir.mkdir(parents=True, exist_ok=True)

        old_dir = self.data_dir.resolve()
        if new_dir != old_dir and migrate:
            old_config = old_dir / "config.ini"
            old_db = old_dir / "site.db"
            old_images = old_dir / "images"
            if old_config.exists():
                shutil.copy2(old_config, new_dir / "config.ini")
            if old_db.exists():
                shutil.copy2(old_db, new_dir / "site.db")
            if old_images.exists():
                target_images = new_dir / "images"
                target_images.mkdir(parents=True, exist_ok=True)
                for item in old_images.iterdir():
                    if item.is_dir():
                        shutil.copytree(item, target_images / item.name, dirs_exist_ok=True)
                    else:
                        shutil.copy2(item, target_images / item.name)

        self.data_dir = new_dir
        self.config_path = new_dir / "config.ini"
        self.images_dir = new_dir / "images"
        self.images_dir.mkdir(parents=True, exist_ok=True)
        self.load()
        # 目录整体搬迁（含 site.db）后，数据库文件路径回归「数据目录内」，
        # 否则新数据目录里的 config.ini 会继续带着旧目录的绝对路径。
        self.set("database", "db_file", "")
        self._bind_db_path()
        self.save()


def get_data_dir_from_env() -> Optional[Path]:
    env = os.environ.get("PHS_DATA_DIR")
    return Path(env) if env else None
