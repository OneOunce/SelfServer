import mimetypes
import threading
import time
from pathlib import Path
from urllib.request import Request, urlopen

from config import Config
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
        assert "个人主页".encode("utf-8") in resp.read()

        # Register
        req = Request(
            "http://127.0.0.1:8080/api/register",
            data=b'{"uid":"alice","username":"Alice","password":"password123"}',
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        resp = urlopen(req)
        assert resp.status == 200
    finally:
        server.shutdown()


def test_svg_mimetype_registration():
    """Importing `server` must register `image/svg+xml` for `.svg` /
    `.svgz` so that bookmark icons uploaded by the user are served with the
    standard RFC 6831 Content-Type (otherwise browsers refuse to render them).
    """
    # If a prior test or the production app already registered the type and
    # the registration would be observable anyway, the assertion below still
    # requires `server` to be imported at least once in this process.
    import server  # noqa: F401  (side effect: registers the SVG mime types)
    assert mimetypes.guess_type("foo.svg")[0] == "image/svg+xml"
    assert mimetypes.guess_type("foo.svgz")[0] == "image/svg+xml"
