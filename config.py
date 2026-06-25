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
