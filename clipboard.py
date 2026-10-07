"""把文本写入「运行本服务的这台机器」的系统剪贴板。

用途：浏览器端读取用户当前设备的剪贴板，经 POST /api/clipboard 送到这里，
由服务端进程写进自己所在机器的剪贴板；之后在服务端直接按 Ctrl+V 就能粘出
同一份内容（相当于把本机剪贴板「推」给服务器）。

按项目约定只用标准库，不引入第三方依赖：
    Windows -> ctypes 调 user32/kernel32 的剪贴板 API
    macOS   -> pbcopy
    Linux   -> wl-copy（Wayland）/ xclip / xsel

注意：剪贴板属于「窗口站 / 桌面会话」级资源。若本服务以 Windows 服务、计划
任务（不登录运行时）或 SSH 会话方式启动，进程处在非交互会话（Session 0），
写进去的内容不会出现在交互桌面的剪贴板上，表现为粘贴出来还是旧内容。用
start self_server.bat（pythonw main.py）在登录会话里启动即可正常使用。
"""
import shutil
import subprocess
import sys
import time
from typing import Tuple

# 文本长度上限（UTF-8 字节）。剪贴板文本通常几 KB，1 MB 足够宽松，
# 同时避免超大请求把服务端内存和剪贴板都撑爆。
MAX_TEXT_BYTES = 1024 * 1024


def _set_windows(text: str) -> None:
    """用 Win32 剪贴板 API 写入 CF_UNICODETEXT（不依赖 pywin32）。"""
    import ctypes
    from ctypes import wintypes

    CF_UNICODETEXT = 13
    GMEM_MOVEABLE = 0x0002

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    # 64 位下必须显式声明返回值为指针类型，否则句柄会被截断成 int32。
    kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel32.GlobalLock.restype = wintypes.LPVOID
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
    user32.OpenClipboard.argtypes = [wintypes.HWND]
    user32.OpenClipboard.restype = wintypes.BOOL
    user32.EmptyClipboard.restype = wintypes.BOOL
    user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
    user32.SetClipboardData.restype = wintypes.HANDLE
    user32.CloseClipboard.restype = wintypes.BOOL

    buf = text.encode("utf-16-le") + b"\x00\x00"
    hmem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(buf))
    if not hmem:
        raise OSError(f"GlobalAlloc 失败（错误码 {ctypes.get_last_error()}）")
    ptr = kernel32.GlobalLock(hmem)
    if not ptr:
        kernel32.GlobalFree(hmem)
        raise OSError(f"GlobalLock 失败（错误码 {ctypes.get_last_error()}）")
    try:
        ctypes.memmove(ptr, buf, len(buf))
    finally:
        kernel32.GlobalUnlock(hmem)

    # 剪贴板同一时刻只能被一个进程打开，被占用时短暂重试。
    opened = False
    last_err = 0
    for _ in range(10):
        if user32.OpenClipboard(None):
            opened = True
            break
        last_err = ctypes.get_last_error()
        time.sleep(0.05)
    if not opened:
        kernel32.GlobalFree(hmem)
        raise OSError(f"剪贴板被其它程序占用（错误码 {last_err}）")

    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, hmem):
            raise OSError(f"SetClipboardData 失败（错误码 {ctypes.get_last_error()}）")
        # 成功后内存所有权移交给系统，绝不能再 GlobalFree。
        hmem = None
    finally:
        user32.CloseClipboard()
        if hmem:
            kernel32.GlobalFree(hmem)


def _run_pipe(cmd: list, text: str) -> None:
    proc = subprocess.run(cmd, input=text.encode("utf-8"), stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()
        raise OSError(err or f"{cmd[0]} 退出码 {proc.returncode}")


def _set_unix(text: str) -> None:
    if sys.platform == "darwin":
        _run_pipe(["pbcopy"], text)
        return
    # Wayland 优先，其次 X11 的 xclip / xsel
    if shutil.which("wl-copy"):
        _run_pipe(["wl-copy"], text)
    elif shutil.which("xclip"):
        _run_pipe(["xclip", "-selection", "clipboard"], text)
    elif shutil.which("xsel"):
        _run_pipe(["xsel", "--clipboard", "--input"], text)
    else:
        raise OSError("未找到剪贴板工具，请安装 wl-clipboard 或 xclip")


def set_clipboard_text(text: str) -> Tuple[bool, str]:
    """把 text 写进本机系统剪贴板，返回 (是否成功, 失败原因)。"""
    try:
        if sys.platform.startswith("win"):
            _set_windows(text)
        else:
            _set_unix(text)
        return True, ""
    except Exception as exc:
        return False, f"写入服务器剪贴板失败：{exc}"
