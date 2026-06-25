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
