"""Smoke test: ensure uploaded SVG bookmark icons are served with the
correct (image/svg+xml) Content-Type.
"""
import io
import json
import mimetypes
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.request import Request, urlopen

# Ensure project root is importable
PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from config import Config
from server import create_server


def _multipart(boundary: str, name: str, filename: str, mime: str, body: bytes) -> bytes:
    head = (
        f"--{boundary}\r\n"
        f"Content-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
        f"Content-Type: {mime}\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
    return head + body + tail


def main() -> int:
    # Pre-condition: importing server must register image/svg+xml for .svg
    import server  # noqa: F401
    assert mimetypes.guess_type("foo.svg")[0] == "image/svg+xml", (
        "server.py must call mimetypes.add_type('image/svg+xml', '.svg')"
    )

    tmp = Path(tempfile.mkdtemp())
    config = Config(tmp)
    config.set("server", "host", "127.0.0.1")
    config.set("server", "port", "8081")
    config.set("server", "auto_open_browser", "false")
    config.set_db_password("testpass")
    config.save()

    srv = create_server(config)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    time.sleep(0.4)

    try:
        # Register a user (no auto-login)
        req = Request(
            "http://127.0.0.1:8081/api/register",
            data=b'{"uid":"alice","username":"Alice","password":"password123"}',
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        resp = urlopen(req)
        assert resp.status == 200

        # Log in to obtain the session cookie
        req = Request(
            "http://127.0.0.1:8081/api/login",
            data=b'{"uid":"alice","password":"password123"}',
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        resp = urlopen(req)
        assert resp.status == 200
        set_cookie = resp.headers.get_all("Set-Cookie") or []
        cookie = "; ".join(c.split(";", 1)[0] for c in set_cookie)
        assert cookie, "login did not return a Set-Cookie header"

        # Upload SVG via /api/upload/image
        boundary = "TESTBOUNDARY"
        svg_bytes = (
            b'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" '
            b'viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="red"/></svg>'
        )
        body = _multipart(boundary, "file", "test.svg", "image/svg+xml", svg_bytes)
        req = Request(
            "http://127.0.0.1:8081/api/upload/image",
            data=body,
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Cookie": cookie,
            },
            method="POST",
        )
        resp = urlopen(req)
        assert resp.status == 200
        payload = json.loads(resp.read().decode("utf-8"))
        assert payload.get("success"), f"upload failed: {payload}"
        rel_path = payload["path"].lstrip("/")

        # Fetch the uploaded SVG and verify Content-Type
        req = Request(
            f"http://127.0.0.1:8081/{rel_path}",
            headers={"Cookie": cookie},
        )
        resp = urlopen(req)
        assert resp.status == 200
        ctype = resp.headers.get("Content-Type", "")
        body_out = resp.read()
        print(f"Upload returned path: {rel_path}")
        print(f"Response Content-Type: {ctype!r}")
        print(f"Body[:64]: {body_out[:64]!r}")
        assert ctype == "image/svg+xml", (
            f"Expected Content-Type 'image/svg+xml', got {ctype!r}. "
            "Browsers (CORB / ORB) refuse to render SVGs with non-standard "
            "MIME types via <img>, which is why manually-uploaded SVG "
            "bookmark icons appeared blank."
        )
        print("PASS: SVG icon served with correct Content-Type.")
        return 0
    finally:
        srv.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
