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
