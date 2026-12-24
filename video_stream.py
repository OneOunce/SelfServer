"""抖音模式「加载卡顿视频」的按需 faststart 处理。

背景
----
部分 mp4 的 moov 索引被写在文件**尾部**（下载器合流时常见）。播放器必须先把
文件读到末尾才能拿到索引，于是表现为：potplayer 起播很慢、vlc 拖动进度条时
画面乱序。用 ``ffmpeg -c copy -movflags +faststart`` 重排一次即可消除该现象。

本模块的做法
------------
播放时按需在**缓存目录**里生成一份 faststart 副本，播放器读副本，
**原视频始终只读、不会被改名也不会被改写**。缓存以「路径 + 大小 + mtime」
为键，原文件变动后自动失效重算。

依赖
----
仅使用 Python 标准库。ffmpeg 是可选的外部依赖，找不到时整体降级为
直接播放原文件，功能不受影响（只是仍会慢）。
"""
from __future__ import annotations

import glob
import hashlib
import os
import re
import shutil
import subprocess
import threading
import time
from typing import Dict, Optional

# 缓存目录名，放在 data_dir 下。列表/搜索接口会主动排除该目录，
# 避免生成的副本被当成用户视频再扫一遍。
STREAM_CACHE_DIRNAME = "stream_cache"

# 只有 mp4 家族存在 moov 前置问题，mkv/avi/webm 等不需要处理。
FASTSTART_EXTENSIONS = {".mp4", ".m4v", ".mov"}

# 缓存总量上限，超出后按「最久未使用优先」淘汰；正在播放的文件会被系统锁住而跳过。
DEFAULT_MAX_CACHE_BYTES = 4 * 1024 ** 3

# 生成过程中若持续无人等待（前端切走了）超过该秒数就中止，避免白占 CPU。
JOB_IDLE_ABORT_SECONDS = 90.0

STATE_READY = "ready"                 # 缓存副本已就绪
STATE_NOT_STARTED = "not_started"     # 未请求启动：不主动转码，按原文件播放
STATE_NOT_NEEDED = "not_needed"       # 扩展名不支持转码，或缓存未配置
STATE_GENERATING = "generating"       # 正在生成
STATE_UNAVAILABLE = "unavailable"     # 没装 ffmpeg，降级播放原文件
STATE_ERROR = "error"                 # 生成失败，降级播放原文件
STATE_MISSING = "missing"             # 源文件不存在

# 失败状态在短期内不再自动重试，避免前端高频轮询把机器拖垮。
_RETRY_COOLDOWN_SECONDS = 30.0

_RE_DURATION = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_RE_OUT_TIME_US = re.compile(r"out_time_us=(\d+)")

_cache_dir: Optional[str] = None
_max_cache_bytes = DEFAULT_MAX_CACHE_BYTES
_jobs: Dict[str, Dict] = {}
_lock = threading.RLock()
_ffmpeg_path: Optional[str] = None
_ffmpeg_lookup_done = False


def configure_cache_dir(path: str, max_bytes: Optional[int] = None) -> None:
    """由 server 启动时调用，指定缓存目录与容量上限。"""
    global _cache_dir, _max_cache_bytes
    with _lock:
        _cache_dir = path
        if max_bytes and max_bytes > 0:
            _max_cache_bytes = int(max_bytes)
    try:
        os.makedirs(path, exist_ok=True)
    except OSError:
        pass


def is_cache_path(path: str) -> bool:
    """判断 *path* 是否位于缓存目录内（列表/搜索接口据此排除缓存文件）。"""
    with _lock:
        if not _cache_dir:
            return False
        cache_root = os.path.normcase(os.path.abspath(_cache_dir))
    try:
        target = os.path.normcase(os.path.abspath(path))
    except (OSError, ValueError):
        return False
    if target == cache_root:
        return True
    return target.startswith(cache_root + os.sep)


def find_ffmpeg() -> Optional[str]:
    """定位 ffmpeg 可执行文件，结果缓存。找不到返回 None。"""
    global _ffmpeg_path, _ffmpeg_lookup_done
    with _lock:
        if _ffmpeg_lookup_done:
            return _ffmpeg_path

    exe = None
    try:
        exe = shutil.which("ffmpeg")
    except Exception:
        exe = None

    if not exe:
        # PATH 里没有就扫几个常见的免安装 / 默认安装位置。
        candidates = []
        for base in (r"C:\SOFTWARE", r"C:\ffmpeg", r"C:\Program Files",
                     os.environ.get("ProgramFiles", ""),
                     os.environ.get("LOCALAPPDATA", "")):
            if base:
                candidates.append(os.path.join(base, "ffmpeg*", "bin", "ffmpeg.exe"))
        for pattern in candidates:
            try:
                for hit in sorted(glob.glob(pattern)):
                    if os.path.isfile(hit):
                        exe = hit
                        break
            except OSError:
                continue
            if exe:
                break

    with _lock:
        _ffmpeg_path = exe
        _ffmpeg_lookup_done = True
    return exe


def _probe_faststart(path: str) -> Optional[bool]:
    """检测 mp4 的 moov 是否已前置。

    返回 True=已前置可直读；False=moov 在尾部需要重排；
    None=不是 mp4 家族或文件损坏，调用方按「无需处理」处理。

    只读文件头 64KB：faststart 时 moov 在最前面能立刻读到类型；
    非 faststart 时第一个顶层 atom 就是 mdat，据此即可判定，无需扫全文件。
    """
    try:
        with open(path, "rb") as f:
            header = f.read(65536)
    except OSError:
        return None

    total = len(header)
    off = 0
    while off + 8 <= total:
        atom_size = int.from_bytes(header[off:off + 4], "big")
        atom_type = bytes(header[off + 4:off + 8])
        if atom_type == b"moov":
            return True
        if atom_type == b"mdat":
            return False
        if atom_size == 1:
            # 64 位长度的大 atom，不可能是 moov，放弃判定。
            return None
        if atom_size < 8:
            return None
        off += atom_size
    return None


def _needs_faststart(path: str) -> Optional[bool]:
    """探测源文件是否 moov 未前置（仅供诊断，不再作为转码触发条件）。

    是否启动转码改由前端的实际播放结果决定：视频一直无法开播时才带
    start=True 请求过来。缓存产物的有效性仍由 _probe_faststart 校验。
    """
    ext = os.path.splitext(path)[1].lower()
    if ext not in FASTSTART_EXTENSIONS:
        return None
    return _probe_faststart(path)


def _cache_key(path: str) -> str:
    """缓存键绑定 路径 + 大小 + mtime，原文件一变即自动失效。"""
    try:
        st = os.stat(path)
        raw = "%s|%d|%d" % (os.path.normcase(os.path.abspath(path)), st.st_size, int(st.st_mtime))
    except OSError:
        raw = os.path.normcase(os.path.abspath(path))
    return hashlib.sha1(raw.encode("utf-8", "replace")).hexdigest()


def _final_path(path: str) -> str:
    ext = os.path.splitext(path)[1].lower() or ".mp4"
    return os.path.join(_cache_dir, _cache_key(path) + "_faststart" + ext)


def _part_path(path: str) -> str:
    """生成中的临时文件名。先写 .part 再改名，避免半成品被当成可用缓存。"""
    ext = os.path.splitext(path)[1].lower() or ".mp4"
    return os.path.join(_cache_dir, _cache_key(path) + ".part" + ext)


def cached_copy(path: str) -> Optional[str]:
    """返回可播放的缓存副本路径；尚未就绪返回 None。"""
    with _lock:
        if not _cache_dir:
            return None
        final = _final_path(path)
        hit = os.path.isfile(final)
    if hit and _probe_faststart(final):
        return final
    return None


def _silent_remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


def _evict_locked() -> None:
    """按最久未使用优先清理缓存，直到总量回到上限以内。调用方须持有 _lock。"""
    if not _cache_dir or not os.path.isdir(_cache_dir):
        return
    try:
        entries = []
        total = 0
        for name in os.listdir(_cache_dir):
            full = os.path.join(_cache_dir, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            total += st.st_size
            entries.append((st.st_mtime, st.st_size, full))
    except OSError:
        return

    if total <= _max_cache_bytes:
        return

    entries.sort()
    for _mtime, size, full in entries:
        if total <= _max_cache_bytes:
            break
        try:
            os.remove(full)
            total -= size
        except OSError:
            # 正在被播放/生成的文件会被 Windows 锁住，留到下一轮。
            continue


def _update_job(key: str, **kwargs) -> None:
    with _lock:
        job = _jobs.get(key)
        if job is None:
            return
        job.update(kwargs)
        if kwargs.get("state") in (STATE_ERROR, STATE_UNAVAILABLE):
            job["finished_at"] = time.time()


def _start_job(path: str, key: str) -> None:
    def run() -> None:
        ffmpeg = find_ffmpeg()
        if not ffmpeg:
            _update_job(key, state=STATE_UNAVAILABLE, error="未找到 ffmpeg")
            return

        part = _part_path(path)
        final = _final_path(path)
        cmd = [
            ffmpeg, "-hide_banner", "-nostdin", "-y",
            "-i", path,
            "-c", "copy",
            "-movflags", "+faststart",
            # 进度走 pipe:1，避免解析统计行；stderr 并入同一管道以便读出 Duration。
            "-progress", "pipe:1", "-nostats",
            part,
        ]
        kwargs = {}
        if os.name == "nt":
            # 不弹黑框，否则每生成一次视频都会闪一次控制台窗口。
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        duration = None
        try:
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **kwargs
            )
        except OSError as e:
            _update_job(key, state=STATE_ERROR, error="启动 ffmpeg 失败: %s" % e)
            return

        aborted = False
        try:
            for raw in (proc.stdout or ()):
                line = raw.decode("utf-8", "replace").strip()
                if not line:
                    continue
                if duration is None:
                    m = _RE_DURATION.search(line)
                    if m:
                        duration = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                m = _RE_OUT_TIME_US.search(line)
                if m and duration:
                    seconds = int(m.group(1)) / 1_000_000.0
                    _update_job(
                        key,
                        progress=max(1, min(99, int(seconds / duration * 100))),
                        last_watch=time.time(),
                    )
                # 无人等待就中止，防止用户切走后仍白占 CPU 与磁盘。
                with _lock:
                    job = _jobs.get(key)
                    idle = bool(job) and (time.time() - job.get("last_watch", 0) > JOB_IDLE_ABORT_SECONDS)
                if idle:
                    proc.terminate()
                    aborted = True
                    break
            proc.wait()
        except Exception as e:
            _silent_remove(part)
            _update_job(key, state=STATE_ERROR, error="生成中断: %s" % e)
            return

        if aborted:
            _silent_remove(part)
            _update_job(key, state=STATE_ERROR, error="长时间无人等待，已中止生成")
            return

        if proc.returncode != 0:
            _silent_remove(part)
            _update_job(key, state=STATE_ERROR,
                        error="ffmpeg 处理失败（退出码 %s）" % proc.returncode)
            return

        # 校验产物：必须真的已前置索引，否则没有替换原播放方式的意义。
        if _probe_faststart(part) is not True:
            _silent_remove(part)
            _update_job(key, state=STATE_ERROR, error="生成的副本仍未前置索引")
            return

        try:
            with _lock:
                os.replace(part, final)
        except OSError as e:
            _silent_remove(part)
            _update_job(key, state=STATE_ERROR, error="写入缓存失败: %s" % e)
            return

        with _lock:
            _update_job(key, state=STATE_READY, progress=100)
            _jobs.pop(key, None)
            _evict_locked()

    threading.Thread(target=run, daemon=True, name="faststart-%s" % key[:8]).start()


def prepare_stream(path: str, start: bool = False) -> Dict:
    """查询播放副本状态；只有 start=True 时才按需启动转码。

    前端播放时先用 start=False 查缓存：命中就播副本，未命中就先播原文件；
    只有原视频「一直无法开始播放」时，前端才带 start=True 再调一次，
    服务端此时才检查扩展名白名单并启动后台 remux。

    本函数幂等且可重复轮询：前端反复调用它推进 UI，直到 state 变成
    ready / not_needed（可播放），或 unavailable / error（降级播放原文件）。
    """
    if not path or not os.path.isfile(path):
        return {"state": STATE_MISSING, "progress": 0, "error": "文件不存在"}

    with _lock:
        if not _cache_dir:
            return {"state": STATE_NOT_NEEDED, "progress": 0, "error": ""}
        # 缓存命中最快，直接返回，不必再探测源文件。
        final = _final_path(path)
        if os.path.isfile(final) and _probe_faststart(final):
            return {"state": STATE_READY, "progress": 100, "error": ""}
        key = _cache_key(path)

    # 关键：没有显式启动请求就不碰源文件、不起任务。旧逻辑在这里探测 moov
    # 并立即转码，导致「索引在尾部但本来就能正常播放」的视频也被提前 remux。
    # 现在把触发权交给前端的实际播放结果。
    if not start:
        return {"state": STATE_NOT_STARTED, "progress": 0, "error": ""}

    # 只有 mp4 家族才存在 moov 前置问题，其他格式播放失败也不必尝试。
    ext = os.path.splitext(path)[1].lower()
    if ext not in FASTSTART_EXTENSIONS:
        return {"state": STATE_NOT_NEEDED, "progress": 0, "error": ""}

    if not find_ffmpeg():
        return {"state": STATE_UNAVAILABLE, "progress": 0, "error": "未找到 ffmpeg"}

    with _lock:
        job = _jobs.get(key)
        if job is not None:
            if job.get("state") == STATE_GENERATING:
                job["last_watch"] = time.time()
                return {"state": STATE_GENERATING, "progress": job.get("progress", 0), "error": ""}
            finished_at = job.get("finished_at", 0)
            if finished_at and (time.time() - finished_at) < _RETRY_COOLDOWN_SECONDS:
                return {"state": job["state"], "progress": 0, "error": job.get("error", "")}
            _jobs.pop(key, None)
        _evict_locked()
        _jobs[key] = {"state": STATE_GENERATING, "progress": 0, "error": "",
                      "last_watch": time.time(), "finished_at": 0}

    _start_job(path, key)
    return {"state": STATE_GENERATING, "progress": 0, "error": ""}