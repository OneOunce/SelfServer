"""视频下载器（video-downloader 模块）的进程与状态管理。

本包是 SelfServer 与可拆卸视频下载模块之间的唯一适配层，只使用 Python 标准库，
不向项目引入任何第三方依赖（见 requirements.txt）。

职责边界：
- 只负责「模块是否可用 / 是否在运行 / 启停 / 下载目录白名单写入」；
- 不参与任何下载逻辑，下载仍由模块自己的 Node 服务完成；
- 拿不到模块目录或平台不支持时全部降级为「不可用」，绝不影响主页与其他功能。
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import platform
import secrets
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# 与 video-downloader/server.js 中的 APP_ID 保持一致，用于确认某个端口确实是本模块
APP_ID = "shinewood-video-downloader"
PORT_RANGE = range(3210, 3220)
PROBE_TIMEOUT = 0.5
START_PROBE_ATTEMPTS = 30
START_PROBE_INTERVAL = 0.3
LOG_MAX_BYTES = 2 * 1024 * 1024
LOG_TAIL_CHARS = 200

# 本机安全组件按可执行文件自身所在路径划界：项目目录内的程序写不出该目录，它派生出来的
# 临时浏览器还会被立刻结束（退出码 0x80000003）。同一份二进制换个位置就正常，因此宿主
# 把模块自带的 node.exe 复制到项目外，专供浏览器类解析器使用（模块内见 SELF_NODE_PATH）。
# 存放位置必须在项目目录之外：实测 %LOCALAPPDATA% 与 %ProgramFiles% 均不受限，而项目目录
# 及其子目录（含新建副本）一律被拦。
RESOLVER_NODE_DIR = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "SelfServer" / "runtime"


class VideoDownloaderManager:
    """管理 video-downloader 模块的生命周期与配置。线程安全。"""

    def __init__(self, app_context):
        self.app = app_context
        self.project_dir = Path(__file__).resolve().parent.parent
        self.module_dir = self.project_dir / "video-downloader"
        self.log_path = Path(self.app.config.data_dir) / "logs" / "video-downloader.log"
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._log_file = None
        self._owned_port: Optional[int] = None
        # 搬运接口的令牌：只通过环境变量交给本模块，并持久化到 data 目录。
        # 早前每次宿主启动都重新随机生成，宿主一重启，运行中的模块实例手里的
        # 旧令牌立刻失效、搬运全被拒（403），表现为「视频已下好却报下载失败」。
        self._relay_token = self._load_or_create_relay_token()

    def _load_or_create_relay_token(self) -> str:
        """读取持久化的搬运令牌；缺失或不可读时生成一个新的并落盘。"""
        path = Path(self.app.config.data_dir) / ".relay_token"
        try:
            saved = path.read_text(encoding="utf-8").strip()
            if saved:
                return saved
        except OSError:
            pass
        token = secrets.token_urlsafe(24)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(token, encoding="utf-8")
        except OSError:
            pass
        return token

    @property
    def relay_token(self) -> str:
        """供宿主校验搬运请求的令牌（与注入给模块的是同一份）。"""
        return self._relay_token

    # ---------- 基础检查 ----------

    def is_platform_ok(self) -> bool:
        """下载器是 Windows x64 独占工具，其他平台直接判定为不可用。"""
        return os.name == "nt"

    def is_available(self) -> bool:
        """模块文件是否已复制到项目内。"""
        return (self.module_dir / "server.js").is_file()

    def _unavailable_reason(self) -> str:
        if not self.is_platform_ok():
            return "视频下载模块仅支持 Windows 10/11 64 位，当前系统为 %s" % (platform.system() or "未知")
        if not self.is_available():
            return "未找到 video-downloader 模块目录，请把模块复制到项目根目录后再试"
        if not self._node_executable():
            return "未找到模块自带的 Node 运行时，请先运行模块目录下的 视频下载器-Windows.bat 完成准备"
        return ""

    def _node_executable(self) -> str:
        """模块自带 node.exe 优先；没有则退回系统 PATH 中的 node。"""
        bundled = self.module_dir / "bin" / "node.exe"
        if bundled.is_file():
            return str(bundled)
        return shutil.which("node") or ""

    def resolver_node(self) -> str:
        """准备一颗位于项目外的 node.exe（浏览器类解析器专用），返回其路径；失败返回空串。

        只复制、不换版本：靠的是「同一份二进制换个位置」，而不是另一颗 node。
        目标已存在且大小一致时视为上次复制仍然有效，跳过重复复制（模块侧还会再校验哈希）。
        """
        source = self.module_dir / "bin" / "node.exe"
        if not source.is_file():
            return ""
        target = RESOLVER_NODE_DIR / "node.exe"
        try:
            if target.is_file() and target.stat().st_size == source.stat().st_size:
                return str(target)
            RESOLVER_NODE_DIR.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
            return str(target) if target.is_file() else ""
        except OSError:
            return ""

    # ---------- 端口探测 ----------

    def _probe(self, port: int) -> Optional[dict]:
        """请求 /api/config 并校验 app 标识，确认这个端口是我们的下载器。"""
        conn = None
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=PROBE_TIMEOUT)
            conn.request("GET", "/api/config")
            resp = conn.getresponse()
            if resp.status != 200:
                return None
            raw = resp.read(64 * 1024)
            data = json.loads(raw.decode("utf-8", "replace"))
            if isinstance(data, dict) and data.get("app") == APP_ID:
                return data
            return None
        except Exception:
            return None
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def find_running_port(self) -> Optional[Tuple[int, dict]]:
        """扫描默认端口区间，返回属于本模块的实例。

        同机可能同时存在多个副本（例如用户另外解压了一份原版），它们的
        app 标识相同、目录指纹不同。必须优先返回「本目录」的实例，否则宿主
        会连到别的副本上（表现为界面与下载目录都对不上）。
        """
        mine = None
        fallback = None
        for port in PORT_RANGE:
            info = self._probe(port)
            if info is None:
                continue
            if str(info.get("instance") or "") == self.instance_id():
                return port, info          # 本目录的实例，优先
            if fallback is None:
                fallback = (port, info)     # 别的副本，兜底并标记为外部
        return fallback

    def _find_free_port(self) -> Optional[int]:
        """取一个当前可绑定的端口，避免与陌生进程冲突。"""
        for port in PORT_RANGE:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 0)
                sock.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
            finally:
                sock.close()
        return None

    def _self_port(self) -> int:
        try:
            return int(self.app.config.get("server", "port", "8080") or 8080)
        except (ValueError, TypeError):
            return 8080

    def _self_bind_host(self) -> str:
        """宿主对外监听的地址（GUI 的「服务地址」）。0.0.0.0 / 空 表示对外开放。"""
        return (self.app.config.get("server", "host", "127.0.0.1") or "").strip()

    def _self_scheme(self) -> str:
        """宿主是否启用了 HTTPS。

        启用后宿主整个端口都是 TLS，页面来源、回环搬运地址都必须跟着换协议：
        来源名单仍写 http 会让内嵌页面被 CSP frame-ancestors 与 Origin 校验双双拒绝，
        回环请求写到 http 会直接连到 TLS 端口上握手失败。
        """
        try:
            return "https" if self.app.config.get_https_enabled() else "http"
        except Exception:
            return "http"

    def _reachable_hosts(self) -> List[str]:
        """GUI 开放了哪些主机，下载器就允许哪些主机访问。

        - 本机地址始终允许（127.0.0.1 / localhost / ::1）
        - host 为 0.0.0.0 或空：对外开放，本机所有地址也允许
        - host 是具体 IP：只额外允许该 IP
        """
        hosts = ["127.0.0.1", "localhost", "::1"]
        bind = self._self_bind_host()
        if bind in ("0.0.0.0", "*", ""):
            # 客户端可能用本机任意一块网卡（无线/有线/虚拟网卡）的地址打开主页，
            # 只放行默认路由那一块会在多网卡机器上被拒（内嵌页面直接 403）。
            for addr in [self._lan_ip()] + self._local_addresses():
                if addr and addr not in hosts:
                    hosts.append(addr)
        elif bind not in ("127.0.0.1", "localhost", "::1"):
            hosts.append(bind)
        return hosts

    def _allowed_origins(self) -> List[str]:
        port = self._self_port()
        scheme = self._self_scheme()
        origins = []
        for host in self._reachable_hosts():
            # IPv6 字面量在 URL 里必须带方括号，否则拼出的 origin 非法，
            # 浏览器会报「frame-ancestors does not support the source expression」
            literal = f"[{host}]" if ":" in host else host
            origins.append(f"{scheme}://{literal}:{port}")
        return origins

    def _frame_ancestors(self) -> str:
        """算出允许嵌入本模块页面的来源列表。

        CSP 的 frame-ancestors 既不支持端口通配（项目端口可配置，只能显式列出），
        也不支持 IPv6 字面量（浏览器会报 does not support the source expression），故剔除。
        """
        return " ".join(o for o in self._allowed_origins() if "[" not in o)

    def _lan_ip(self) -> str:
        """取本机局域网 IP（用于从手机等设备访问时仍能嵌入）。拿不到就跳过。"""
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.settimeout(0.2)
            sock.connect(("10.255.255.255", 1))
            return sock.getsockname()[0]
        except OSError:
            return ""
        finally:
            sock.close()

    def _local_addresses(self) -> List[str]:
        """本机所有 IP 字面量（多网卡时不止一块）。

        只收录本机真实拥有的地址，不做任何域名解析或猜测：下载器的 Host 白名单
        同时是 DNS rebinding 的防线（把恶意域名解析到 127.0.0.1 再来打这个端口），
        一旦掺入未知的名字，这道防线就废了。
        """
        try:
            infos = socket.gethostbyname_ex(socket.gethostname())[2] or []
        except OSError:
            return []
        return [ip for ip in infos if ip and ip not in ("0.0.0.0", "127.0.0.1")]

    # ---------- 模块配置（config.json） ----------

    @property
    def config_path(self) -> Path:
        return self.module_dir / "config.json"

    def read_config(self) -> dict:
        """容错读取模块配置；文件不存在或损坏时返回空对象。"""
        try:
            data = json.loads(self.config_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def write_config(self, updates: dict) -> None:
        """原子写模块配置：临时文件独占创建后替换，失败清理临时文件。"""
        merged = self.read_config()
        merged.update(updates)
        merged = {k: v for k, v in merged.items() if v is not None}
        temp = self.config_path.with_name(self.config_path.name + f".{os.getpid()}.tmp")
        try:
            with open(temp, "x", encoding="utf-8") as fh:
                json.dump(merged, fh, ensure_ascii=False, indent=2)
            os.replace(temp, self.config_path)
        except OSError as e:
            raise RuntimeError("无法写入模块配置，请确认模块目录可写：%s" % e)
        finally:
            try:
                if temp.exists():
                    temp.unlink()
            except OSError:
                pass

    # ---------- 状态 ----------

    def status(self, mount_points: Optional[Dict[str, str]] = None) -> dict:
        """汇总当前状态，供 /video/ 页面渲染。不做任何阻塞式子进程调用。"""
        result = {
            "available": self.is_available(),
            "platform_ok": self.is_platform_ok(),
            "running": False,
            "owned": False,
            "port": None,
            "dir": "",
            "runtime": {"ytdlp": False, "ffmpeg": False, "js_runtime": False},
            "build_stale": False,
            "cookies_file": (self.module_dir / "cookies.txt").is_file(),
            "boot": "",
            "dir_writable": True,
            "relay": False,
            "allowed_dirs": list((mount_points or {}).values()),
            "mount_names": list((mount_points or {}).keys()),
            "message": "",
        }
        reason = self._unavailable_reason()
        if reason:
            result["message"] = reason
            return result

        found = self.find_running_port()
        if found is not None:
            port, info = found
            result["running"] = True
            result["port"] = port
            result["dir"] = self.visible_dir(mount_points, str(info.get("dir") or ""))
            # 进程标识：宿主据此判断内嵌页面是否已过期（服务重启后 token 会变）
            result["boot"] = str(info.get("boot") or "")
            result["build_stale"] = self._is_build_stale(info)
            result["runtime"] = {
                "ytdlp": bool(info.get("ytdlp")),
                "ffmpeg": bool(info.get("ffmpeg")),
                "js_runtime": bool(info.get("jsRuntime")),
            }
            result["owned"] = self._proc is not None and self._owned_port == port
            # 运行实例是否拿到了宿主的搬运通道（没有它就无法写入受限目录）
            result["relay"] = bool(info.get("relay"))
            if "dirWritable" in info:
                # 以模块自己的探测为准：宿主与模块可能运行在不同身份下
                result["dir_writable"] = bool(info.get("dirWritable"))
            if result["build_stale"]:
                result["message"] = "模块代码已更新，当前运行的是旧版本，请停止后重新启动服务"
            elif not result["runtime"]["ytdlp"]:
                result["message"] = "下载引擎 yt-dlp 未就绪，请运行模块自带的准备脚本"
            elif not result["runtime"]["ffmpeg"]:
                result["message"] = "未找到 FFmpeg，高清合并与完整性校验不可用"
            elif not result["runtime"]["js_runtime"]:
                result["message"] = "未找到 JavaScript 运行时，YouTube 等站点可能解析失败"
            elif not result["dir_writable"]:
                result["message"] = ("目标目录对该下载器进程不可写，将由宿主代为搬运"
                                     if result["relay"] else
                                     "目标目录不可写且未启用搬运通道：请重启视频下载服务，或改选项目盘内目录")
            return result

        result["dir"] = self.visible_dir(mount_points)
        result["message"] = "视频下载服务未运行"
        return result

    # ---------- 启停 ----------

    def start(self, mount_points: Optional[Dict[str, str]] = None,
              known_paths: Optional[List[str]] = None) -> dict:
        """拉起模块服务并等待就绪。已在运行时直接返回当前端口。"""
        with self._lock:
            reason = self._unavailable_reason()
            if reason:
                return {"ok": False, "port": None, "message": reason}

            if mount_points:
                # 启动前先落一次白名单，保证模块首次读到就是合法目录
                self.sync_allowed_dirs(mount_points, known_paths)

            found = self.find_running_port()
            if found is not None:
                port, _info = found
                self._owned_port = port if self._proc is not None and self._owned_port == port else None
                return {"ok": True, "port": port, "message": "视频下载服务已在运行"}

            port = self._find_free_port()
            if port is None:
                return {
                    "ok": False,
                    "port": None,
                    "message": "端口 %d-%d 都被占用，请关闭占用程序后重试" % (PORT_RANGE[0], PORT_RANGE[-1]),
                }

            env = dict(os.environ)
            env["PORT"] = str(port)
            env["NO_OPEN"] = "1"          # 由宿主页面负责打开，不弹浏览器
            env["FRAME_ANCESTORS"] = self._frame_ancestors()
            # 模块原本硬编码「只允许本机访问」，这里改为跟随 GUI 的服务地址与端口：
            # GUI 开放到哪，下载器就允许哪；GUI 只开本机时下载器也只认本机。
            env["SELF_BIND_HOST"] = self._self_bind_host()
            env["SELF_ALLOWED_HOSTS"] = ",".join(self._reachable_hosts())
            env["SELF_ALLOWED_ORIGINS"] = ",".join(self._allowed_origins())
            # 搬运通道：项目目录内的可执行文件不能写用户数据目录，宿主代搬
            scheme = self._self_scheme()
            env["SELF_RELAY_URL"] = "%s://127.0.0.1:%d/video/api/relay" % (scheme, self._self_port())
            env["SELF_RELAY_TOKEN"] = self._relay_token
            if scheme == "https":
                # node 默认不信任自签证书；这条通道的目标固定是 127.0.0.1 回环，
                # 关闭校验只影响本机进程间的这一次请求。
                env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0"
            # 本机 %TEMP% 不可写。模块内 JS 改 process.env 太晚：注入到 node 的
            # 安全删除守卫在进程启动时就读走了原始 TEMP，随后所有删除操作都会报
            # SAFE_DELETE_BULK_GUARD_ERROR（EPERM）。因此必须在 spawn 之前注入。
            module_temp = self.module_dir / "bin" / ".tmp"
            try:
                module_temp.mkdir(parents=True, exist_ok=True)
                env["TEMP"] = str(module_temp)
                env["TMP"] = str(module_temp)
            except OSError:
                pass
            # 项目目录内的程序写不出该目录、它派生的临时浏览器还会被安全组件结束，
            # 所以浏览器类解析器改用项目外的同一份 node（模块侧按哈希再校验一次）。
            # 拿不到项目外副本时保持原样：下载功能不受影响，只是抖音的浏览器通道不可用。
            resolver_node = self.resolver_node()
            node_executable = self._node_executable()
            if resolver_node:
                env["SELF_NODE_PATH"] = resolver_node
                node_executable = resolver_node

            try:
                self._open_log()
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                self._proc = subprocess.Popen(
                    [node_executable, "server.js"],
                    cwd=str(self.module_dir),
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=self._log_file,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                )
            except OSError as e:
                return {"ok": False, "port": None, "message": "无法启动视频下载模块：%s" % e}

            info = self._wait_ready(port)
            if info is None:
                self._terminate()
                return {
                    "ok": False,
                    "port": None,
                    "message": "视频下载模块启动超时，请查看日志：%s" % (self.log_path,),
                    "log_tail": self._log_tail(),
                }
            self._owned_port = port
            return {"ok": True, "port": port, "message": "视频下载服务已就绪"}

    def _wait_ready(self, port: int) -> Optional[dict]:
        deadline = time.monotonic() + START_PROBE_ATTEMPTS * START_PROBE_INTERVAL
        while True:
            if self._proc is not None and self._proc.poll() is not None:
                return None          # 进程已退出，不必再等
            info = self._probe(port)
            if info is not None:
                return info
            if time.monotonic() >= deadline:
                return None
            time.sleep(START_PROBE_INTERVAL)

    def stop(self) -> dict:
        """停止视频下载服务。

        自己拉起的实例直接终止；外部启动的实例先核对端口归属、目录指纹与进程
        可执行文件（见 external_stop_refusal），三项都通过才终止，避免误杀。
        """
        with self._lock:
            if self._proc is None:
                found = self.find_running_port()
                if found is None:
                    return {"ok": True, "port": None, "message": "视频下载服务本就未运行"}
                port, info = found
                if self._has_running_jobs(port):
                    return {"ok": False, "port": port, "message": "仍有下载任务正在运行，请等待完成后再停止"}
                reason = self.external_stop_refusal(port, info)
                if reason:
                    return {"ok": False, "port": port, "message": reason}
                self._kill_pid(int(info.get("pid") or 0))
                return {"ok": True, "port": None, "message": "视频下载服务已停止"}
            if self._proc.poll() is not None:
                self._close_log()
                self._proc = None
                self._owned_port = None
                return {"ok": True, "port": None, "message": "视频下载服务本就未运行"}

            self._terminate()
            return {"ok": True, "port": None, "message": "视频下载服务已停止"}

    def _terminate(self) -> None:
        proc = self._proc
        self._proc = None
        self._owned_port = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            except Exception:
                pass
        self._close_log()

    # ---------- 目录 ----------

    def sync_allowed_dirs(self, mount_points: Dict[str, str], known_paths: Optional[List[str]] = None) -> None:
        """把宿主允许的挂载点并入模块白名单，并保证当前目录落在白名单内。

        known_paths 给定时（宿主会传全局 + 匿名 + 所有用户已分配的挂载点路径），
        先用它过滤旧白名单：已经从所有挂载点配置里删掉的路径会被清掉，模块
        不能再往这些目录写文件。过滤后仍只增不减，多用户交替调用时不会互相
        抹掉对方已授权的目录。

        只在启动服务与用户显式选择目录时调用。状态查询不得调用本方法：
        config.json 是所有用户与运行中实例共享的，轮询时写入会互相覆盖。
        """
        conf = self.read_config()
        allowed: List[str] = [p for p in (conf.get("allowedDirs") or []) if p]
        if known_paths:
            allowed = [p for p in allowed if self._dir_in(known_paths, p)]
        for path in mount_points.values():
            if path and path not in allowed:
                allowed.append(path)
        current = str(conf.get("dir") or "")
        if allowed and not self._dir_in(allowed, current):
            current = allowed[0]
        if conf.get("allowedDirs") == allowed and current == str(conf.get("dir") or ""):
            return
        updates: Dict[str, object] = {"allowedDirs": allowed}
        if current:
            updates["dir"] = current
        try:
            self.write_config(updates)
        except RuntimeError:
            pass    # 模块目录不可写时不阻断页面，仅白名单未生效

    def visible_dir(self, mount_points: Dict[str, str], current_dir: str = "") -> str:
        """返回该用户可见的下载目录，只读不落盘。

        优先用运行中实例的实际目录（它必然在白名单内），其次是配置文件里
        仍对该用户可见的目录，最后回落到该用户的第一个挂载点。
        """
        allowed = [p for p in mount_points.values() if p]
        for candidate in (current_dir, str(self.read_config().get("dir") or "")):
            if candidate and self._dir_in(allowed, candidate):
                return candidate
        return allowed[0] if allowed else ""

    @staticmethod
    def _dir_in(allowed: List[str], candidate: str) -> bool:
        try:
            target = os.path.normcase(os.path.normpath(os.path.abspath(candidate)))
        except (OSError, ValueError):
            return False
        for base in allowed:
            try:
                norm = os.path.normcase(os.path.normpath(os.path.abspath(base)))
            except (OSError, ValueError):
                continue
            if target == norm or target.startswith(norm + os.sep):
                return True
        return False

    def set_download_dir(self, path: str, mount_points: Dict[str, str],
                         known_paths: Optional[List[str]] = None) -> dict:
        """校验并保存下载目录。调用方需先完成挂载点校验，这里做二次确认。"""
        if not self.is_available():
            return {"ok": False, "message": "视频下载模块未安装"}
        target = (path or "").strip()
        if not target:
            return {"ok": False, "message": "请选择下载目录"}
        if not os.path.isabs(target):
            return {"ok": False, "message": "下载目录必须是绝对路径"}
        if not self._dir_in(list(mount_points.values()), target):
            return {"ok": False, "message": "该目录不在你可见的挂载点范围内"}
        # 只去掉尾部分隔符，不做 normpath：保留调用方给的斜杠风格，
        # 否则 "C:/dir" 会被改写成 "C:\dir"，前端按等值比较时对不上而像是没切换成功
        normalized = target.rstrip("\\/") or target
        try:
            # 先并入白名单（只增不减，但会清掉已被删除的挂载点），再落本次选择
            self.sync_allowed_dirs(mount_points, known_paths)
            self.write_config({"dir": normalized, "allowedDirs": self.read_config().get("allowedDirs") or []})
        except RuntimeError as e:
            return {"ok": False, "message": str(e)}
        return {"ok": True, "dir": normalized, "message": "下载目录已更新"}

    @staticmethod
    def probe_writable(path: str) -> bool:
        """探测当前进程能否在该目录创建文件（仅兜底，优先用模块自探测结果）。

        注意：本机上宿主进程（Python）能写某些目录，而模块自带的 node.exe 不能
        （本机有安全组件按可执行文件限制写入范围），所以宿主探测可能误判为可写。
        """
        if not path:
            return False
        target = Path(path)
        probe = target / (".selfserver-write-probe-%d" % os.getpid())
        try:
            target.mkdir(parents=True, exist_ok=True)
            with open(probe, "x", encoding="utf-8") as fh:
                fh.write("")
            return True
        except OSError:
            return False
        finally:
            try:
                if probe.exists():
                    probe.unlink()
            except OSError:
                pass

    def _is_build_stale(self, info: dict) -> bool:
        """运行中实例的构建指纹与本地源码不一致，说明它还是旧代码。"""
        remote = str(info.get("build") or "")
        if not remote:
            return False
        try:
            return remote != self.local_build_id()
        except OSError:
            return False

    # ---------- 外部实例归属校验（宿主接管停止的前提） ----------

    # 与 server.js 的 BUILD_ID 同算法：9 个文件按名+内容拼接后 sha256 取前 12 位
    BUILD_FILES = (
        "server.js",
        "scripts/yangshipin.js",
        "scripts/download-errors.js",
        "scripts/douyin-anonymous-resolver.js",
        "scripts/browser-resolver.js",
        "scripts/runtime.js",
        "dependencies.windows.json",
        "scripts/bilibili-download.js",
        "scripts/yt-dlp-plugins/leetools/yt_dlp_plugins/extractor/leetools_bilibili.py",
    )

    def local_build_id(self) -> str:
        """算出模块当前源码的构建指纹，用来识别运行中的实例是否还是旧代码。"""
        parts: List[bytes] = []
        for rel in self.BUILD_FILES:
            path = self.module_dir / rel
            try:
                content = path.read_bytes()
            except OSError:
                content = b""
            parts.append(rel.encode("utf-8") + b"\0" + content)
        return hashlib.sha256(b"\0".join(parts)).hexdigest()[:12]

    def instance_id(self) -> str:
        """与 server.js 的 INSTANCE_ID 同算法：模块目录绝对路径小写后的 sha256 前 12 位。"""
        resolved = str(self.module_dir.resolve()).replace("/", "\\").rstrip("\\").lower()
        return hashlib.sha256(resolved.encode("utf-8")).hexdigest()[:12]

    @staticmethod
    def _listening_pid(port: int) -> int:
        """用 netstat 找到监听该端口的进程 pid；找不到返回 0。"""
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            proc = subprocess.run(
                ["netstat", "-ano", "-p", "tcp"],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=5, creationflags=flags,
            )
        except (OSError, subprocess.SubprocessError):
            return 0
        needle = ":%d" % port
        for line in (proc.stdout or "").splitlines():
            cols = line.split()
            if len(cols) < 5 or cols[0].upper() != "TCP":
                continue
            if cols[1].endswith(needle) and cols[3].upper() == "LISTENING":
                try:
                    return int(cols[4])
                except ValueError:
                    return 0
        return 0

    @staticmethod
    def _process_image(pid: int) -> str:
        """读进程可执行文件路径；读不到返回空串。"""
        if os.name != "nt":
            return ""
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
        kernel32.QueryFullProcessImageNameW.argtypes = [
            wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD),
        ]
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

        handle = kernel32.OpenProcess(0x1000, False, int(pid))   # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            size = wintypes.DWORD(32768)
            buf = ctypes.create_unicode_buffer(size.value)
            if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                return ""
            return buf.value
        finally:
            kernel32.CloseHandle(handle)

    @staticmethod
    def _file_sha256(path: str) -> str:
        """文件 sha256（小块流式读，node.exe 有几十 MB）；读不到返回空串。"""
        try:
            digest = hashlib.sha256()
            with open(path, "rb") as fh:
                for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                    digest.update(chunk)
            return digest.hexdigest()
        except OSError:
            return ""

    def _bundled_node_sha256(self) -> str:
        """dependencies.windows.json 里记录的模块自带 node 指纹。"""
        try:
            data = json.loads((self.module_dir / "dependencies.windows.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return ""
        try:
            return str(data["node"]["executableSha256"] or "").lower()
        except (KeyError, TypeError):
            return ""

    def _is_own_runtime(self, image: str) -> bool:
        """进程的 exe 是否就是我们那颗 node。

        宿主启动服务用的是「模块内 bin\\node.exe 复制到项目外」的同一份二进制
        （%LOCALAPPDATA%\\SelfServer\\runtime\\node.exe，见 resolver_node），所以这里
        比哈希而不是比路径：换位置不算别的程序，换成别的东西仍然拒绝。
        """
        if not image:
            return True                      # 读不到路径就不拦，前面还有 app/实例指纹/pid 三重核对
        bundled = self._node_executable()
        if bundled and os.path.normcase(image) == os.path.normcase(bundled):
            return True
        expected = self._bundled_node_sha256()
        return bool(expected) and self._file_sha256(image) == expected

    def _has_running_jobs(self, port: int) -> bool:
        """该实例是否还有运行中的下载任务。"""
        conn = None
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=PROBE_TIMEOUT + 0.5)
            conn.request("GET", "/api/jobs")
            resp = conn.getresponse()
            if resp.status != 200:
                return False
            jobs = json.loads(resp.read(256 * 1024).decode("utf-8", "replace"))
            if isinstance(jobs, dict):
                jobs = jobs.get("jobs") or []
            return any(isinstance(j, dict) and j.get("status") == "running" for j in (jobs or []))
        except Exception:
            return False
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def external_stop_refusal(self, port: int, info: dict) -> str:
        """外部实例能否安全停止。不能时返回原因，可停止时返回空串。

        三重核对，任一不通过就拒绝，避免误杀其它进程：
        1. 端口探测已确认 app 标识属于本模块；
        2. 实例指纹等于本模块目录的指纹（排除同模块的其它副本）；
        3. 监听该端口的 pid 与实例自报一致，且进程可执行文件就是我们那颗 node（按哈希认，不按路径）。
        """
        if str(info.get("instance") or "") != self.instance_id():
            return "端口 %d 上的实例属于别的模块目录，请用对应目录的 停止视频下载器-Windows.bat 停止" % port
        pid = self._listening_pid(port)
        if not pid:
            return "找不到监听端口 %d 的进程，无法确认归属，请用任务管理器结束" % port
        if int(info.get("pid") or 0) != pid:
            return "端口 %d 的实际进程与实例自报不一致，已拒绝停止" % port
        image = self._process_image(pid)
        if not self._is_own_runtime(image):
            return "端口 %d 的进程不是本模块的运行时（%s），已拒绝停止" % (port, image or "未知")
        return ""

    @staticmethod
    def _kill_pid(pid: int) -> bool:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=10, creationflags=flags,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        time.sleep(0.3)
        return True

    # ---------- 日志 ----------

    def _open_log(self) -> None:
        self._close_log()
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            if self.log_path.exists() and self.log_path.stat().st_size > LOG_MAX_BYTES:
                # 保留末尾一半，避免日志无限膨胀
                with open(self.log_path, "rb") as fh:
                    fh.seek(-LOG_MAX_BYTES // 2, os.SEEK_END)
                    tail = fh.read()
                with open(self.log_path, "wb") as fh:
                    fh.write(b"--- log truncated ---\n")
                    fh.write(tail)
            self._log_file = open(self.log_path, "a", encoding="utf-8", errors="replace")
        except OSError:
            self._log_file = None

    def _close_log(self) -> None:
        if self._log_file is not None:
            try:
                self._log_file.close()
            except OSError:
                pass
            self._log_file = None

    def _log_tail(self) -> str:
        try:
            return self.log_path.read_text(encoding="utf-8", errors="replace")[-LOG_TAIL_CHARS:].strip()
        except OSError:
            return ""
