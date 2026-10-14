"""Integration smoke test for EverythingServer integration."""
import json
import os
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from config import Config
from server import create_server


TEST_DATA_DIR = Path(__file__).parent / "data_test"
TEST_PORT = 18765
BASE_URL = f"http://127.0.0.1:{TEST_PORT}"


def make_request(path, method="GET", body=None, cookie=None):
    url = BASE_URL + urllib.parse.quote(path, safe="/:?&=")
    headers = {}
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    else:
        data = None
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read().decode("utf-8"), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8"), dict(e.headers)


def json_body(status, text, headers):
    try:
        return json.loads(text)
    except Exception:
        return {"_raw": text, "_status": status}


def extract_cookie(headers):
    cookie = headers.get("Set-Cookie", "")
    if not cookie:
        return ""
    # Keep only the cookie name/value part before ;
    return cookie.split(";")[0]


def main():
    # Prepare clean data directory
    if TEST_DATA_DIR.exists():
        shutil.rmtree(str(TEST_DATA_DIR), ignore_errors=True)
    TEST_DATA_DIR.mkdir(parents=True, exist_ok=True)

    config = Config(TEST_DATA_DIR)
    config.set_db_password("testpass123")
    config.set("server", "host", "127.0.0.1")
    config.set("server", "port", str(TEST_PORT))
    config.save()

    server = create_server(config)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.5)

    errors = []

    try:
        # 1. admin login
        status, text, headers = make_request("/api/login", "POST", {"uid": "admin", "password": "000000"})
        if status != 200:
            errors.append(f"admin login failed: {status} {text}")
        admin_cookie = extract_cookie(headers)
        print(f"admin login: {status}, cookie={admin_cookie[:30]}...")

        # 2. register normal user
        status, text, headers = make_request("/api/register", "POST", {"uid": "u001", "username": "normal", "password": "123456"})
        print(f"register normal user: {status}")

        # 3. normal user login
        status, text, headers = make_request("/api/login", "POST", {"uid": "u001", "password": "123456"})
        if status != 200:
            errors.append(f"normal login failed: {status} {text}")
        user_cookie = extract_cookie(headers)
        print(f"normal login: {status}, cookie={user_cookie[:30]}...")

        # 4. normal user should see no mounts initially
        status, text, _ = make_request("/api/me", "GET", cookie=user_cookie)
        me = json_body(status, text, {})
        if not me.get("success") or me["user"].get("mount_points"):
            errors.append(f"normal user mounts should be empty initially: {me}")
        print(f"normal /api/me mount_points: {me.get('user', {}).get('mount_points')}")

        # 5. admin assigns mount point to normal user
        status, text, _ = make_request(
            "/admin/api/users/u001/mounts",
            "PUT",
            {"mounts": {"本地磁盘": "C:/"}},
            cookie=admin_cookie,
        )
        if status != 200 or not json_body(status, text, {}).get("success"):
            errors.append(f"assign mounts failed: {status} {text}")
        print(f"assign mounts: {status}")

        # 6. normal user now sees the mount
        status, text, _ = make_request("/api/me", "GET", cookie=user_cookie)
        me = json_body(status, text, {})
        mounts = me.get("user", {}).get("mount_points", {})
        if "本地磁盘" not in mounts:
            errors.append(f"normal user did not receive mount: {mounts}")
        print(f"normal /api/me mount_points after assign: {mounts}")

        # 7. normal user can browse assigned mount
        status, text, _ = make_request("/everything/api/list?mount=本地磁盘", "GET", cookie=user_cookie)
        data = json_body(status, text, {})
        if not data.get("success") or not data.get("items"):
            errors.append(f"browse assigned mount failed: {data}")
        print(f"browse assigned mount: {status}, items={len(data.get('items', []))}")

        # 8. normal user cannot access admin API
        status, text, _ = make_request("/admin/api/users", "GET", cookie=user_cookie)
        if status != 403:
            errors.append(f"normal user should be denied admin API: {status} {text[:200]}")
        print(f"normal access /admin/api/users: {status} {text[:200]}")

        # 9. normal user cannot browse unassigned path
        status, text, _ = make_request("/everything/api/list?path=D:/", "GET", cookie=user_cookie)
        if status != 403 and status != 400:
            errors.append(f"unassigned path should be denied: {status}")
        print(f"normal access unassigned path: {status}")

        # 10. admin stats include global mounts
        status, text, _ = make_request("/admin/api/stats", "GET", cookie=admin_cookie)
        stats = json_body(status, text, {})
        if not stats.get("success") or not stats.get("stats", {}).get("global_mount_points"):
            errors.append(f"admin stats missing global mounts: {stats}")
        print(f"admin stats global_mount_count: {stats.get('stats', {}).get('global_mount_count')}")

        # 11. admin backup
        status, text, _ = make_request("/admin/api/backup", "POST", cookie=admin_cookie)
        backup = json_body(status, text, {})
        if not backup.get("success"):
            errors.append(f"backup failed: {backup}")
        print(f"admin backup: {backup}")

        # 12. backup list
        status, text, _ = make_request("/admin/api/backups", "GET", cookie=admin_cookie)
        backups = json_body(status, text, {})
        if not backups.get("success") or not backups.get("backups"):
            errors.append(f"backup list empty: {backups}")
        print(f"backup list count: {len(backups.get('backups', []))}")

    finally:
        server.shutdown()
        server.server_close()
        time.sleep(0.2)
        if TEST_DATA_DIR.exists():
            shutil.rmtree(str(TEST_DATA_DIR), ignore_errors=True)

    if errors:
        print("\nFAILURES:")
        for e in errors:
            print(" -", e)
        sys.exit(1)
    print("\nAll integration checks passed.")


if __name__ == "__main__":
    main()
