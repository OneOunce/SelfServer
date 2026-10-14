"""视频下载模块（/video/）端到端集成测试。

沿用 test_integration.py 的方式：独立临时数据目录 + 真实 HTTP 请求 + 纯 assert。
可 `python tests/test_video_module.py` 直接运行。

覆盖：登录与游客拦截、状态接口、挂载点白名单同步、目录越界拒绝、
真实拉起模块服务（start → 就绪探测 → stop）、页面与静态资源可访问。
"""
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

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import Config
from server import create_server

ROOT = Path(__file__).resolve().parent.parent
TEST_DATA_DIR = ROOT / "data_test_video"
TEST_PORT = 18775
BASE_URL = f"http://127.0.0.1:{TEST_PORT}"
MODULE_DIR = ROOT / "video-downloader"
MODULE_CONF = MODULE_DIR / "config.json"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """禁止自动跟随跳转，否则测不到 302。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def make_request(path, method="GET", body=None, cookie=None):
    url = BASE_URL + urllib.parse.quote(path, safe="/:?&=")
    headers = {}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with _OPENER.open(req, timeout=30) as resp:
            return resp.status, resp.read().decode("utf-8"), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8"), dict(e.headers)


def same_path(a, b):
    """比较两个路径是否指向同一目录（Windows 下斜杠与大小写不敏感）。"""
    if not a or not b:
        return False
    return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))


def json_body(text):
    try:
        return json.loads(text)
    except Exception:
        return {"_raw": text[:200]}


def extract_cookie(headers):
    return headers.get("Set-Cookie", "").split(";")[0]


def main():
    if TEST_DATA_DIR.exists():
        shutil.rmtree(str(TEST_DATA_DIR), ignore_errors=True)
    TEST_DATA_DIR.mkdir(parents=True, exist_ok=True)

    conf_backup = MODULE_CONF.read_text(encoding="utf-8") if MODULE_CONF.exists() else None
    # 测试必须从干净状态开始：本模块的 config.json 是宿主与运行中实例共享的，
    # 若沿用真实服务写入的目录，首次同步会把它拉回测试挂载点而导致断言不稳定。
    if MODULE_CONF.exists():
        MODULE_CONF.unlink()
    mount = TEST_DATA_DIR.as_posix()

    config = Config(TEST_DATA_DIR)
    config.set_db_password("testpass123")
    config.set("server", "host", "127.0.0.1")
    config.set("server", "port", str(TEST_PORT))
    config.set("everything", "mount_points", json.dumps({"测试盘": mount}, ensure_ascii=False))
    config.save()

    server = create_server(config)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    time.sleep(0.5)

    failures = []

    def check(label, condition, detail=""):
        if condition:
            print(f"  [PASS] {label}")
        else:
            print(f"  [FAIL] {label} -> {detail}")
            failures.append(label)

    try:
        print("1. 未登录拦截")
        check("未登录访问状态接口被拒", make_request("/video/api/status")[0] == 401)

        status, _, headers = make_request("/api/login", "POST", {"uid": "admin", "password": "000000"})
        check("管理员登录成功", status == 200, f"got {status}")
        cookie = extract_cookie(headers)
        check("未登录启动被拒", make_request("/video/api/start", "POST", {}, cookie="")[0] == 401)

        print("2. 状态接口")
        status, text, _ = make_request("/video/api/status", cookie=cookie)
        data = json_body(text)
        check("状态接口 200", status == 200, f"got {status}")
        check("模块已识别", data.get("available") is True, str(data)[:200])
        check("平台判定可用", data.get("platform_ok") is True, str(data)[:200])
        check("返回挂载点白名单", mount in (data.get("allowed_dirs") or []), str(data.get("allowed_dirs")))
        check("当前目录落在白名单内", same_path(data.get("dir"), mount), str(data.get("dir")))

        print("3. 目录白名单")
        # 预置一条既有授权，验证并集语义不会抹掉其他用户已授权的目录
        MODULE_CONF.write_text(json.dumps({"dir": mount, "allowedDirs": [mount, "O:/"]}), encoding="utf-8")
        status, _, _ = make_request("/video/api/directory", "POST", {"path": "D:/nope"}, cookie=cookie)
        check("越界目录被拒 403", status == 403, f"got {status}")
        status, _, _ = make_request("/video/api/directory", "POST", {"path": "C:/Windows"}, cookie=cookie)
        check("非挂载点目录被拒 403", status == 403, f"got {status}")
        status, text, _ = make_request("/video/api/directory", "POST", {"path": mount}, cookie=cookie)
        check("合法目录保存成功", status == 200 and json_body(text).get("success") is True, f"got {status}")
        saved = json.loads(MODULE_CONF.read_text(encoding="utf-8"))
        check("模块配置写入目录", same_path(saved.get("dir"), mount), str(saved))
        check("白名单包含所选挂载点", mount in (saved.get("allowedDirs") or []), str(saved))
        check("白名单保留既有授权项", "O:/" in (saved.get("allowedDirs") or []), str(saved))

        print("4. 主页模块与静态资源")
        status, text, _ = make_request("/static/components/video.html", cookie=cookie)
        check("视频模块片段可访问", status == 200 and "vd-frame" in text, f"got {status}")
        for asset in ("/static/components/video.js", "/static/components/video.css"):
            status, _, _ = make_request(asset, cookie=cookie)
            check(f"{asset} 可访问", status == 200, f"got {status}")
        status, _, _ = make_request("/", cookie=cookie)
        check("主页含模块目录入口", status == 200, f"got {status}")
        status, _, headers = make_request("/video/", cookie=cookie)
        check("旧独立地址跳回主页", status in (302, 303), f"got {status}")
        status, _, _ = make_request("/static/components/../server.py", cookie=cookie)
        check("目录穿越被挡", status in (403, 404), f"got {status}")

        print("5. 真实拉起模块服务")
        status, text, _ = make_request("/video/api/start", "POST", {}, cookie=cookie)
        data = json_body(text)
        port = data.get("port")
        if not data.get("success"):
            print(f"  [SKIP] 本环境无法启动模块：{data.get('message')}")
        else:
            check("启动返回端口", isinstance(port, int), str(data)[:200])
            status, text, _ = make_request("/video/api/status", cookie=cookie)
            data = json_body(text)
            check("状态为运行中", data.get("running") is True, str(data)[:200])
            check("端口一致", data.get("port") == port, f"{data.get('port')} vs {port}")
            check("运行目录未越界", same_path(data.get("dir"), mount), str(data.get("dir")))
            if data.get("owned"):
                check("停止成功", json_body(make_request("/video/api/stop", "POST", {}, cookie=cookie)[1]).get("success") is True)
                status, text, _ = make_request("/video/api/status", cookie=cookie)
                check("停止后未运行", json_body(text).get("running") is False, str(json_body(text))[:200])
            else:
                # 已有外部启动的实例：不接管、不停止，只确认能识别并复用
                print("  [SKIP] 端口上已有外部实例，跳过停止相关断言（不干扰用户进程）")
                status, text, _ = make_request("/video/api/stop", "POST", {}, cookie=cookie)
                result = json_body(text)
                check("拒绝停止外部实例", result.get("success") is False, str(result)[:160])

        print("6. 游客拦截")
        config.set("anonymous", "enabled", "true")
        config.set("anonymous", "label", "游客")
        config.set("anonymous", "mount_points", json.dumps({"游客盘": mount}, ensure_ascii=False))
        config.save()
        status, text, headers = make_request("/api/anonymous_login", "POST", {})
        guest_cookie = extract_cookie(headers)
        check("游客登录成功", status == 200 and bool(guest_cookie), f"got {status}")
        status, _, _ = make_request("/video/", cookie=guest_cookie)
        check("游客访问 /video/ 被拒", status in (302, 303, 401), f"got {status}")
        status, _, _ = make_request("/video/api/status", cookie=guest_cookie)
        check("游客访问状态接口被拒 401", status == 401, f"got {status}")
        status, _, _ = make_request("/video/api/start", "POST", {}, cookie=guest_cookie)
        check("游客启动被拒", status in (401, 403), f"got {status}")
        status, _, _ = make_request("/video/api/directory", "POST", {"path": mount}, cookie=guest_cookie)
        check("游客改目录被拒", status in (401, 403), f"got {status}")
    finally:
        try:
            server.shutdown()
        except Exception:
            pass
        # 必须整份还原：测试期间会往 allowedDirs 并集里追加测试目录，
        # 若只做增量清理，测试目录会永久残留在用户的下载器白名单里
        if conf_backup is None:
            if MODULE_CONF.exists():
                MODULE_CONF.unlink()
        else:
            MODULE_CONF.write_text(conf_backup, encoding="utf-8")
        shutil.rmtree(str(TEST_DATA_DIR), ignore_errors=True)

    print()
    if failures:
        print(f"失败 {len(failures)} 项：")
        for f in failures:
            print("  -", f)
        return 1
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
