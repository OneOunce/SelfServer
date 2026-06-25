from pathlib import Path
from crypto import derive_key
from db import Database


def test_db_crud(tmp_path: Path):
    kek = derive_key("test", b"salt" * 4)
    db = Database(tmp_path / "test.db", kek)

    assert db.create_user("alice", "Alice", "hashhash")
    assert db.get_user_by_uid("alice")["username"] == "Alice"

    assert db.create_session("s1", "alice", 9999999999999)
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
