"""视频下载器（video-downloader 模块）的进程与状态管理。

本包是 SelfServer 与可拆卸视频下载模块之间的唯一适配层，只使用 Python 标准库，
不向项目引入任何第三方依赖（见 requirements.txt）。

职责边界：
- 只负责「模块是否可用 / 是否在运行 / 启停 / 下载目录白名单写入」；
- 不参与任何下载逻辑，下载仍由模块自己的 Node 服务完成；
- 拿不到模块目录或平台不支持时全部降级为「不可用」，绝不影响主页与其他功能。
"""

from __future__ import annotations

import http.client
import json
import os
import platform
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
        from shutil import which

        return which("node") or ""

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
        """扫描默认端口区间，返回第一个属于本模块的实例。"""
        for port in PORT_RANGE:
            info = self._probe(port)
            if info is not None:
                return port, info
        return None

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

    def _frame_ancestors(self) -> str:
        """算出允许嵌入本模块页面的来源列表。

        CSP 的 frame-ancestors 不支持端口通配，而本项目端口可配置，只能显式列出。
        """
        port = self._self_port()
        origins = [f"http://127.0.0.1:{port}", f"http://localhost:{port}"]
        lan_ip = self._lan_ip()
        if lan_ip:
            origins.append(f"http://{lan_ip}:{port}")
        return " ".join(origins)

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
            result["runtime"] = {
                "ytdlp": bool(info.get("ytdlp")),
                "ffmpeg": bool(info.get("ffmpeg")),
                "js_runtime": bool(info.get("jsRuntime")),
            }
            result["owned"] = self._proc is not None and self._owned_port == port
            if not result["runtime"]["ytdlp"]:
                result["message"] = "下载引擎 yt-dlp 未就绪，请运行模块自带的准备脚本"
            elif not result["runtime"]["ffmpeg"]:
                result["message"] = "未找到 FFmpeg，高清合并与完整性校验不可用"
            elif not result["runtime"]["js_runtime"]:
                result["message"] = "未找到 JavaScript 运行时，YouTube 等站点可能解析失败"
            return result

        result["dir"] = self.visible_dir(mount_points)
        result["message"] = "视频下载服务未运行"
        return result

    # ---------- 启停 ----------

    def start(self, mount_points: Optional[Dict[str, str]] = None) -> dict:
        """拉起模块服务并等待就绪。已在运行时直接返回当前端口。"""
        with self._lock:
            reason = self._unavailable_reason()
            if reason:
                return {"ok": False, "port": None, "message": reason}

            if mount_points:
                # 启动前先落一次白名单，保证模块首次读到就是合法目录
                self.sync_allowed_dirs(mount_points)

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

            try:
                self._open_log()
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                self._proc = subprocess.Popen(
                    [self._node_executable(), "server.js"],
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
        """只停止由本项目拉起的实例；外部启动的实例明确拒绝，避免误杀。"""
        with self._lock:
            if self._proc is None:
                found = self.find_running_port()
                if found is not None:
                    return {
                        "ok": False,
                        "port": found[0],
                        "message": "该实例不是由本项目启动的，请使用模块自带的 停止视频下载器-Windows.bat",
                    }
                return {"ok": True, "port": None, "message": "视频下载服务本就未运行"}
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

    def sync_allowed_dirs(self, mount_points: Dict[str, str]) -> None:
        """把宿主允许的挂载点并入模块白名单，并保证当前目录落在白名单内。

        白名单只增不减：每个条目都来自某个用户显式可见的挂载点，避免多用户
        交替调用时互相抹掉对方已授权的目录。

        只在启动服务与用户显式选择目录时调用。状态查询不得调用本方法：
        config.json 是所有用户与运行中实例共享的，轮询时写入会互相覆盖。
        """
        conf = self.read_config()
        allowed: List[str] = [p for p in (conf.get("allowedDirs") or []) if p]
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

    def set_download_dir(self, path: str, mount_points: Dict[str, str]) -> dict:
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
        try:
            # 先并入白名单（只增不减），再落本次选择，避免抹掉其他用户已授权的目录
            self.sync_allowed_dirs(mount_points)
            self.write_config({"dir": os.path.normpath(target), "allowedDirs": self.read_config().get("allowedDirs") or []})
        except RuntimeError as e:
            return {"ok": False, "message": str(e)}
        return {"ok": True, "dir": os.path.normpath(target), "message": "下载目录已更新"}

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
