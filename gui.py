"""tkinter GUI for controlling the personal homepage server."""
import ctypes
import os
import queue
import re
import shutil
import socket
import sys
import threading
import time
import webbrowser
from ctypes import wintypes
from pathlib import Path
from tkinter import BooleanVar, Button, Canvas, Checkbutton, Entry, Frame, Label, StringVar, Tk, Toplevel, filedialog, messagebox
from tkinter import ttk
from typing import List, Optional, Tuple

from config import Config
from server import create_server


class ServerThread(threading.Thread):
    def __init__(self, config: Config):
        super().__init__(daemon=True)
        self.config = config
        self.server = None
        self.running = False
        self.error: Optional[BaseException] = None

    def run(self):
        try:
            self.server = create_server(self.config)
            self.running = True
            self.server.serve_forever()
        except Exception as e:
            self.running = False
            self.error = e
            # pythonw 启动时没有控制台，print 可能直接不可写；
            # 真正的错误由 GUI 弹窗展示（见 _check_server_started）
            try:
                print(f"Server error: {e}")
            except Exception:
                pass

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        self.running = False


def _windows_startup_dir() -> Path:
    appdata = os.environ.get("APPDATA")
    if not appdata:
        raise RuntimeError("APPDATA not found")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"


def create_startup_shortcut():
    if sys.platform != "win32":
        return
    try:
        startup = _windows_startup_dir()
        startup.mkdir(parents=True, exist_ok=True)
        target = sys.executable
        if target.lower().endswith("python.exe"):
            pythonw = Path(target).with_name("pythonw.exe")
            if pythonw.exists():
                target = str(pythonw)
        script = str(Path(__file__).parent / "main.py")
        vbs_path = startup / "SelfServer.vbs"
        # VBScript escapes an embedded quote by doubling it; the arguments must be
        # wrapped in "" so the path's own quotes survive into the command line.
        vbs_content = (
            f'Set WshShell = CreateObject("WScript.Shell")\n'
            f'WshShell.Run """{target}"" ""{script}""", 0, False\n'
        )
        vbs_path.write_text(vbs_content, encoding="utf-8")
    except Exception as e:
        print(f"Could not create startup shortcut: {e}")


def remove_startup_shortcut():
    if sys.platform != "win32":
        return
    try:
        vbs_path = _windows_startup_dir() / "SelfServer.vbs"
        if vbs_path.exists():
            vbs_path.unlink()
    except Exception:
        pass


def startup_shortcut_exists() -> bool:
    if sys.platform != "win32":
        return False
    try:
        return (_windows_startup_dir() / "SelfServer.vbs").exists()
    except Exception:
        return False


class _WindowsTrayIcon:
    """Minimal system-tray icon for Windows using ctypes (no third-party libs)."""

    # Constants
    WM_APP = 0x8000
    WM_TRAY = WM_APP + 1
    WM_COMMAND = 0x0111
    WM_LBUTTONUP = 0x0202
    WM_RBUTTONUP = 0x0205
    NIM_ADD = 0
    NIM_DELETE = 2
    NIF_ICON = 2
    NIF_MESSAGE = 1
    NIF_TIP = 4
    ID_TRAY_SHOW = 1001
    ID_TRAY_EXIT = 1002
    MF_STRING = 0x0000
    TPM_RIGHTALIGN = 0x0008
    TPM_BOTTOMALIGN = 0x0020
    TPM_LEFTBUTTON = 0x0000
    IMAGE_ICON = 1
    LR_LOADFROMFILE = 0x0010
    LR_DEFAULTSIZE = 0x0040
    IDI_APPLICATION = 32512
    PM_REMOVE = 0x0001

    class NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("hWnd", wintypes.HWND),
            ("uID", wintypes.UINT),
            ("uFlags", wintypes.UINT),
            ("uCallbackMessage", wintypes.UINT),
            ("hIcon", wintypes.HANDLE),
            ("szTip", wintypes.WCHAR * 128),
            ("dwState", wintypes.DWORD),
            ("dwStateMask", wintypes.DWORD),
            ("szInfo", wintypes.WCHAR * 256),
            ("uVersion", wintypes.UINT),
            ("szInfoTitle", wintypes.WCHAR * 64),
            ("dwInfoFlags", wintypes.DWORD),
            ("guidItem", ctypes.c_byte * 16),
            ("hBalloonIcon", wintypes.HANDLE),
        ]

    class WNDCLASSW(ctypes.Structure):
        _fields_ = [
            ("style", wintypes.UINT),
            ("lpfnWndProc", ctypes.c_void_p),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", wintypes.HINSTANCE),
            ("hIcon", wintypes.HANDLE),
            ("hCursor", wintypes.HANDLE),
            ("hbrBackground", wintypes.HANDLE),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
        ]

    class MSG(ctypes.Structure):
        _fields_ = [
            ("hWnd", wintypes.HWND),
            ("message", wintypes.UINT),
            ("wParam", wintypes.WPARAM),
            ("lParam", wintypes.LPARAM),
            ("time", wintypes.DWORD),
            ("pt", wintypes.POINT),
        ]

    def __init__(self, tooltip: str, icon_path: Optional[str], command_queue: queue.Queue):
        self.tooltip = tooltip
        self.icon_path = icon_path
        self._queue = command_queue
        self._hwnd = None
        self._hicon = None
        self._class_name = None
        self._thread = None
        self._running = False
        self._wc = None
        self._wndproc = None

    def _load_icon(self, instance):
        if self.icon_path and os.path.exists(self.icon_path):
            hicon = ctypes.windll.user32.LoadImageW(
                0, self.icon_path, self.IMAGE_ICON, 0, 0,
                self.LR_LOADFROMFILE | self.LR_DEFAULTSIZE
            )
            if hicon:
                return hicon
        return ctypes.windll.user32.LoadIconW(0, self.IDI_APPLICATION)

    def _create_window(self):
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        instance = kernel32.GetModuleHandleW(None)

        self._wndproc = ctypes.WINFUNCTYPE(
            wintypes.LPARAM, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM
        )(self._window_proc)

        wc = self.WNDCLASSW()
        wc.style = 0
        wc.lpfnWndProc = ctypes.cast(self._wndproc, ctypes.c_void_p).value
        wc.cbClsExtra = 0
        wc.cbWndExtra = 0
        wc.hInstance = instance
        wc.hIcon = 0
        wc.hCursor = 0
        wc.hbrBackground = 0
        wc.lpszMenuName = None
        wc.lpszClassName = "SelfServerTrayWnd"
        self._wc = wc

        atom = user32.RegisterClassW(ctypes.byref(wc))
        if not atom:
            raise RuntimeError("RegisterClassW failed")
        self._class_name = "SelfServerTrayWnd"

        self._hwnd = user32.CreateWindowExW(
            0, self._class_name, "SelfServerTray", 0,
            0, 0, 0, 0, None, None, instance, None
        )
        if not self._hwnd:
            raise RuntimeError("CreateWindowExW failed")

    def _window_proc(self, hwnd, msg, wparam, lparam):
        if msg == self.WM_TRAY:
            event = lparam & 0xFFFF
            if event == self.WM_LBUTTONUP:
                self._queue.put(("show",))
            elif event == self.WM_RBUTTONUP:
                self._show_context_menu(hwnd)
        elif msg == self.WM_COMMAND:
            cmd = wparam & 0xFFFF
            if cmd == self.ID_TRAY_SHOW:
                self._queue.put(("show",))
            elif cmd == self.ID_TRAY_EXIT:
                self._queue.put(("exit",))
        return ctypes.windll.user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def _show_context_menu(self, hwnd):
        user32 = ctypes.windll.user32
        hmenu = user32.CreatePopupMenu()
        if not hmenu:
            return
        user32.AppendMenuW(hmenu, self.MF_STRING, self.ID_TRAY_SHOW, "显示主窗口")
        user32.AppendMenuW(hmenu, self.MF_STRING, self.ID_TRAY_EXIT, "退出")
        pt = wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetForegroundWindow(hwnd)
        user32.TrackPopupMenu(
            hmenu,
            self.TPM_RIGHTALIGN | self.TPM_BOTTOMALIGN | self.TPM_LEFTBUTTON,
            pt.x, pt.y, 0, hwnd, None
        )
        user32.PostMessageW(hwnd, 0, 0, 0)
        user32.DestroyMenu(hmenu)

    def _message_loop(self):
        try:
            self._create_window()
            self._hicon = self._load_icon(ctypes.windll.kernel32.GetModuleHandleW(None))
            nid = self.NOTIFYICONDATAW()
            nid.cbSize = ctypes.sizeof(self.NOTIFYICONDATAW)
            nid.hWnd = self._hwnd
            nid.uID = 1
            nid.uFlags = self.NIF_ICON | self.NIF_MESSAGE | self.NIF_TIP
            nid.uCallbackMessage = self.WM_TRAY
            nid.hIcon = self._hicon
            nid.szTip = self.tooltip[:128]
            if not ctypes.windll.shell32.Shell_NotifyIconW(self.NIM_ADD, ctypes.byref(nid)):
                # 托盘没加上就通知 GUI 恢复窗口，避免隐藏后无法再打开
                self._queue.put(("tray_error", "Shell_NotifyIconW(NIM_ADD) 失败"))
                return
            msg = self.MSG()
            while self._running:
                while ctypes.windll.user32.PeekMessageW(
                    ctypes.byref(msg), None, 0, 0, self.PM_REMOVE
                ):
                    ctypes.windll.user32.TranslateMessage(ctypes.byref(msg))
                    ctypes.windll.user32.DispatchMessageW(ctypes.byref(msg))
                time.sleep(0.05)
        except Exception as e:
            # pythonw 启动时 sys.stdout 为 None，print 本身会抛异常；
            # 必须先入队，让主线程恢复窗口并提示用户。
            self._queue.put(("tray_error", str(e)))
            try:
                print(f"Tray icon error: {e}")
            except Exception:
                pass
        finally:
            self._destroy_icon()

    def _destroy_icon(self):
        user32 = ctypes.windll.user32
        shell32 = ctypes.windll.shell32
        if self._hwnd:
            nid = self.NOTIFYICONDATAW()
            nid.cbSize = ctypes.sizeof(self.NOTIFYICONDATAW)
            nid.hWnd = self._hwnd
            nid.uID = 1
            shell32.Shell_NotifyIconW(self.NIM_DELETE, ctypes.byref(nid))
            user32.DestroyWindow(self._hwnd)
            self._hwnd = None
        if self._hicon:
            user32.DestroyIcon(self._hicon)
            self._hicon = None
        if self._class_name:
            user32.UnregisterClassW(self._class_name, ctypes.windll.kernel32.GetModuleHandleW(None))
            self._class_name = None

    def show(self):
        if self._running:
            self._running = False
            if self._hwnd:
                ctypes.windll.user32.PostMessageW(self._hwnd, 0, 0, 0)
            self._thread.join(timeout=2)

    def start(self):
        self._running = True
        self._thread = threading.Thread(target=self._message_loop, daemon=True)
        self._thread.start()


_TRAY_WIN32_CONFIGURED = False


def _configure_tray_win32():
    """为托盘实现用到的 Win32 API 显式声明参数/返回类型。

    ctypes 默认把所有整数参数按 32 位 c_int 转换。64 位 Windows 上 HWND/HMENU/
    HANDLE 这类句柄经常大于 2^31：若不给 DefWindowProcW、CreateWindowExW、
    TrackPopupMenu 等声明 argtypes，调用时会抛 "OverflowError: int too long to
    convert"。窗口过程在 CreateWindowExW 期间收到 WM_NCCREATE，其 lParam 正是一个
    大指针；回调一旦抛异常，CreateWindowExW 直接失败，后面的
    Shell_NotifyIconW(NIM_ADD) 根本不会执行——于是窗口被 withdraw() 隐藏后
    没有任何托盘图标可以用来恢复，只能靠任务管理器结束进程。
    """
    global _TRAY_WIN32_CONFIGURED
    if _TRAY_WIN32_CONFIGURED or sys.platform != "win32":
        return
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    shell32 = ctypes.windll.shell32

    # 窗口过程与消息循环
    user32.DefWindowProcW.argtypes = [
        wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM
    ]
    user32.DefWindowProcW.restype = wintypes.LPARAM  # LRESULT 与 LONG_PTR/LPARAM 等宽
    user32.RegisterClassW.argtypes = [ctypes.POINTER(_WindowsTrayIcon.WNDCLASSW)]
    user32.RegisterClassW.restype = wintypes.ATOM
    user32.CreateWindowExW.argtypes = [
        wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
    ]
    user32.CreateWindowExW.restype = wintypes.HWND
    user32.UnregisterClassW.argtypes = [wintypes.LPCWSTR, wintypes.HINSTANCE]
    user32.UnregisterClassW.restype = wintypes.BOOL
    user32.PeekMessageW.argtypes = [
        ctypes.POINTER(_WindowsTrayIcon.MSG), wintypes.HWND,
        wintypes.UINT, wintypes.UINT, wintypes.UINT,
    ]
    user32.PeekMessageW.restype = wintypes.BOOL
    user32.TranslateMessage.argtypes = [ctypes.POINTER(_WindowsTrayIcon.MSG)]
    user32.TranslateMessage.restype = wintypes.BOOL
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(_WindowsTrayIcon.MSG)]
    user32.DispatchMessageW.restype = wintypes.LPARAM
    user32.PostMessageW.argtypes = [
        wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM
    ]
    user32.PostMessageW.restype = wintypes.BOOL

    # 图标句柄
    kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    kernel32.GetModuleHandleW.restype = wintypes.HMODULE
    user32.LoadImageW.argtypes = [
        wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT,
        ctypes.c_int, ctypes.c_int, wintypes.UINT,
    ]
    user32.LoadImageW.restype = wintypes.HANDLE
    user32.LoadIconW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR]
    user32.LoadIconW.restype = wintypes.HICON
    user32.DestroyIcon.argtypes = [wintypes.HICON]
    user32.DestroyIcon.restype = wintypes.BOOL
    user32.DestroyWindow.argtypes = [wintypes.HWND]
    user32.DestroyWindow.restype = wintypes.BOOL

    # 右键菜单
    user32.CreatePopupMenu.argtypes = []
    user32.CreatePopupMenu.restype = wintypes.HMENU
    user32.AppendMenuW.argtypes = [
        wintypes.HMENU, wintypes.UINT, wintypes.WPARAM, wintypes.LPCWSTR
    ]
    user32.AppendMenuW.restype = wintypes.BOOL
    user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    user32.GetCursorPos.restype = wintypes.BOOL
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.SetForegroundWindow.restype = wintypes.BOOL
    user32.TrackPopupMenu.argtypes = [
        wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int,
        wintypes.UINT, wintypes.HWND, ctypes.c_void_p,
    ]
    user32.TrackPopupMenu.restype = wintypes.BOOL
    user32.DestroyMenu.argtypes = [wintypes.HMENU]
    user32.DestroyMenu.restype = wintypes.BOOL

    # 托盘图标
    shell32.Shell_NotifyIconW.argtypes = [
        wintypes.DWORD, ctypes.POINTER(_WindowsTrayIcon.NOTIFYICONDATAW)
    ]
    shell32.Shell_NotifyIconW.restype = wintypes.BOOL

    _TRAY_WIN32_CONFIGURED = True


_configure_tray_win32()


def _get_local_ips() -> List[str]:
    """Return common listen addresses plus available local IPv4/IPv6 addresses."""
    ips = ["127.0.0.1", "0.0.0.0", "::"]
    seen = set(ips)
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None):
            family = info[0]
            addr = info[4][0]
            if family == socket.AF_INET6:
                # Strip zone index (e.g. %16) for display/bind purposes.
                addr = addr.split("%")[0]
            if addr not in seen:
                seen.add(addr)
                ips.append(addr)
    except Exception:
        pass
    return ips


def _format_ip_choice(ip: str) -> str:
    if ip == "127.0.0.1":
        return "127.0.0.1 （仅本地使用）"
    if ip == "0.0.0.0":
        return "0.0.0.0 （全部开放 IPv4）"
    if ip == "::":
        return ":: （全部开放 IPv4+IPv6）"
    if ip.startswith("192.168."):
        return f"{ip} （固定IP / 局域网）"
    return f"{ip} （本机IP）"


def _parse_ip_choice(display_value: str) -> str:
    return display_value.split()[0] if display_value else "127.0.0.1"


def _port_in_use(host: str, port: int) -> bool:
    """探测端口是否已在监听。

    用于提示「可能已有一个实例在运行」：旧的 GUI 最小化到托盘时并不会退出，
    服务也还在跑，此时再启动一个新实例很容易出现两个进程抢同一个端口。
    """
    probe_host = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
    if probe_host.startswith("["):
        probe_host = probe_host.strip("[]")
    try:
        with socket.create_connection((probe_host, port), timeout=0.4):
            return True
    except OSError:
        return False


class GUI:
    def __init__(self, config: Config):
        self.config = config
        self.server_thread: Optional[ServerThread] = None
        self._auto_started = False
        self._tray_icon: Optional[_WindowsTrayIcon] = None
        self._tray_queue: queue.Queue = queue.Queue()
        self.root = Tk()
        self.root.title("我的书页")
        icon_path = Path(__file__).parent / "icon.ico"
        if icon_path.exists() and sys.platform == "win32":
            self.root.iconbitmap(str(icon_path))
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self._apply_saved_window_state()
        self.close_to_tray_var = BooleanVar(
            value=self.config.get("gui", "close_to_tray", "false").lower() == "true"
        )
        self._poll_tray_queue()
        self._bind_window_geometry_save()
        self.build_start_window()

    def _is_first_launch(self) -> bool:
        """First launch means no database file exists yet."""
        return not self.config.db_path.exists()

    def _apply_saved_window_state(self):
        """Restore the last saved window size and maximized state."""
        geometry = self.config.get("gui", "window_geometry", "").strip()
        maximized = self.config.get("gui", "window_maximized", "false").lower() == "true"
        if geometry:
            self.root.geometry(geometry)
        else:
            self.root.geometry("640x560")
        if maximized:
            # Windows 只认 wm state("zoomed")；X11 的部分窗口管理器需要 attributes(-zoomed)
            try:
                self.root.state("zoomed")
            except Exception:
                try:
                    self.root.attributes("-zoomed", True)
                except Exception:
                    pass

    def _bind_window_geometry_save(self):
        """Save window geometry and maximized state after resize/move/state change."""
        self._geometry_save_after = None

        def _on_configure(_event):
            if self._geometry_save_after is not None:
                self.root.after_cancel(self._geometry_save_after)
            self._geometry_save_after = self.root.after(500, self._save_window_state)

        self.root.bind("<Configure>", _on_configure)

    def _is_maximized(self) -> bool:
        """Return True if the main window is currently maximized.

        Windows 上 attributes("-zoomed") 会直接抛 TclError（该属性只属于 X11），
        所以先问 wm_state：Windows 最大化返回 "zoomed"，X11 上它一般返回 "normal"，
        那时再用 attributes("-zoomed") 兜底。
        """
        try:
            if self.root.wm_state() == "zoomed":
                return True
        except Exception:
            pass
        try:
            return bool(self.root.attributes("-zoomed"))
        except Exception:
            return False

    def _save_window_state(self):
        """Persist the current window geometry and maximized state.

        - 最大化时只记状态、不覆盖 geometry：此时 Tk 报告的是屏幕尺寸，
          存下来会让下次「还原」得到错误的大小。
        - 窗口在托盘（withdrawn）或最小化（iconic）时读不到真实状态：Tk 会报告
          「非最大化」以及屏幕尺寸的 geometry。此时直接跳过，保留上一次的记录——
          否则「最大化 → 关闭到托盘 → 从托盘退出」会把最大化误记成普通窗口。
        """
        try:
            if self.root.wm_state() in ("withdrawn", "iconic"):
                return
        except Exception:
            pass
        maximized = self._is_maximized()
        state = "true" if maximized else "false"
        geometry = "" if maximized else (self.root.geometry() or "")
        changed = False
        if self.config.get("gui", "window_maximized", "false") != state:
            self.config.set("gui", "window_maximized", state)
            changed = True
        if geometry and self.config.get("gui", "window_geometry", "") != geometry:
            self.config.set("gui", "window_geometry", geometry)
            changed = True
        if changed:
            self.config.save()

    def on_checkbox_changed(self):
        """Save checkbox states immediately when toggled."""
        self.config.set("security", "remember_password", str(self.remember_var.get()).lower())
        self.config.set("server", "auto_start", str(self.auto_start_var.get()).lower())
        self.config.set("server", "auto_open_browser", str(self.auto_open_var.get()).lower())
        if hasattr(self, "auto_hide_to_tray_var"):
            self.config.set("gui", "auto_hide_to_tray", str(self.auto_hide_to_tray_var.get()).lower())
        if not self.remember_var.get():
            # User no longer wants the password remembered; clear it from disk now.
            self.config.set_db_password("")
        self.config.save()

    def on_startup_changed(self):
        """Handle Windows startup shortcut immediately."""
        if self.startup_var.get():
            create_startup_shortcut()
        else:
            remove_startup_shortcut()

    def on_host_port_changed(self):
        """Save host/port when focus leaves the entry fields."""
        self.config.set("server", "host", _parse_ip_choice(self.host_var.get().strip()))
        self.config.set("server", "port", self.port_var.get().strip())
        self.config.save()

    def on_https_changed(self):
        """HTTPS 开关与证书路径改动后立即落盘（路径统一存绝对路径）。"""
        self.config.set("server", "https_enabled", str(self.https_var.get()).lower())
        self.config.set("server", "https_cert", self._absolute_path(self.cert_var.get()))
        self.config.set("server", "https_key", self._absolute_path(self.key_var.get()))
        self.config.save()

    def _absolute_path(self, value: str) -> str:
        """规范成绝对路径；相对路径按数据目录解析（与 Config.get_https_paths 的规则一致）。"""
        text = (value or "").strip()
        if not text:
            return ""
        path = Path(text)
        if not path.is_absolute():
            path = self.config.data_dir / path
        return os.path.normpath(str(path))

    def _build_file_row(self, parent, var, dialog_title):
        """路径输入框 + 「选择…」按钮（与数据目录那一行同风格）。"""
        row = Frame(parent)
        entry = Entry(row, textvariable=var)
        entry.pack(side="left", fill="x", expand=True)
        entry.bind("<FocusOut>", lambda _e: self.on_https_changed())
        Button(
            row,
            text="选择…",
            width=8,
            command=lambda: self.pick_file_for(var, dialog_title),
        ).pack(side="right", padx=(8, 0))
        return row

    def pick_file_for(self, var, dialog_title):
        """用文件对话框选证书/私钥，选中后立即写入配置。"""
        path = filedialog.askopenfilename(
            title=dialog_title,
            filetypes=[("PEM 证书/私钥", "*.pem *.crt *.cer *.key"), ("所有文件", "*.*")],
        )
        if path:
            var.set(self._absolute_path(path))
            self.on_https_changed()

    def on_close_to_tray_changed(self):
        """Persist the close-to-tray preference."""
        self.config.set("gui", "close_to_tray", str(self.close_to_tray_var.get()).lower())
        self.config.save()

    def on_close(self):
        """Handle the window close button: minimize to tray if enabled and running."""
        if self.close_to_tray_var.get() and self.server_thread and self.server_thread.running:
            self.minimize_to_tray()
        else:
            self.exit_application()

    def exit_application(self):
        """Stop the server and quit the GUI."""
        # 退出前再存一次：<Configure> 的保存带 500ms 防抖，退出瞬间的改动会来不及落盘
        self._save_window_state()
        self.on_stop()
        if self._tray_icon:
            self._tray_icon.show()
            self._tray_icon = None
        self.root.quit()

    def minimize_to_tray(self):
        """Hide the main window and show the system tray icon."""
        self._save_window_state()
        self.root.withdraw()
        if sys.platform != "win32":
            # On non-Windows platforms just iconify; a real tray icon is not implemented.
            self.root.iconify()
            return
        if self._tray_icon is not None:
            self._tray_icon.show()
        icon_path = str(Path(__file__).parent / "icon.ico")
        if not os.path.exists(icon_path):
            icon_path = None
        self._tray_icon = _WindowsTrayIcon("我的书页", icon_path, self._tray_queue)
        self._tray_icon.start()

    def restore_from_tray(self):
        """Restore the main window and remove the tray icon."""
        if self._tray_icon:
            self._tray_icon.show()
            self._tray_icon = None
        self.root.deiconify()
        self._apply_saved_window_state()
        self.root.lift()

    def exit_from_tray(self):
        """Exit the application from the tray menu.

        这里刻意不先 restore_from_tray()：Windows 上 deiconify 不会恢复最大化，
        窗口会先变成普通尺寸，而退出路径又会保存一次状态，等于把「最大化」记成普通窗口
        （托盘里同样读不到真实状态）。窗口状态已在 minimize_to_tray() 时记录，
        托盘图标由 exit_application() 负责移除，直接退出即可，顺带避免退出时窗口闪现。
        """
        self.exit_application()

    def _poll_tray_queue(self):
        """Process commands posted by the tray icon thread."""
        try:
            while True:
                cmd = self._tray_queue.get_nowait()
                if cmd[0] == "show":
                    self.restore_from_tray()
                elif cmd[0] == "exit":
                    self.exit_from_tray()
                elif cmd[0] == "tray_error":
                    # 托盘创建失败时窗口可能已经被 withdraw，先恢复再提示
                    self.restore_from_tray()
                    messagebox.showwarning(
                        "托盘图标不可用",
                        "无法创建系统托盘图标，主窗口已恢复显示。\n"
                        f"原因：{cmd[1] if len(cmd) > 1 else '未知错误'}",
                    )
        except queue.Empty:
            pass
        self.root.after(100, self._poll_tray_queue)

    def on_db_file_changed(self):
        """数据库文件输入框失焦：空值回到数据目录下的 site.db，否则直接加载该文件。"""
        text = self.db_file_var.get().strip()
        if not text:
            self.config.set_db_file("")
        else:
            self.config.set_db_file(self._absolute_path(text))
        self.db_file_var.set(str(self.config.db_path))
        if not self.config.db_path.exists():
            messagebox.showwarning(
                "数据库文件不存在",
                f"该路径下没有数据库文件，启动后会新建一个空库：\n{self.config.db_path}",
            )

    def on_pick_db_file(self):
        """精确选择一个已有的 .db 文件来加载（而不是在目录里找固定名称的文件）。"""
        path = filedialog.askopenfilename(
            title="选择要加载的数据库文件",
            initialdir=str(self.config.db_path.parent),
            filetypes=[("SQLite 数据库", "*.db *.sqlite *.sqlite3"), ("所有文件", "*.*")],
        )
        if not path:
            return
        self.db_file_var.set(self._absolute_path(path))
        self.on_db_file_changed()

    def on_change_data_dir(self):
        new_dir = filedialog.askdirectory(initialdir=str(self.config.data_dir))
        if not new_dir:
            return
        self.apply_data_dir(Path(new_dir).resolve())

    def on_data_dir_typed(self):
        """数据库目录输入框失焦：手输路径按「选择目录」同一套流程处理。"""
        text = self.data_dir_var.get().strip()
        if not text:
            self.data_dir_var.set(str(self.config.data_dir.resolve()))
            return
        new_dir = Path(self._absolute_path(text))
        if new_dir.resolve() == self.config.data_dir.resolve():
            self.data_dir_var.set(str(self.config.data_dir.resolve()))
            return
        self.apply_data_dir(new_dir)

    def apply_data_dir(self, new_dir_path: Path):
        """切换数据目录（含确认与迁移），对话框选择与手输路径共用。"""
        old_dir_path = self.config.data_dir.resolve()
        if new_dir_path == old_dir_path:
            return

        has_config = (new_dir_path / "config.ini").exists()
        has_db = (new_dir_path / "site.db").exists()
        has_any = any(new_dir_path.iterdir()) if new_dir_path.exists() else False

        if has_config and has_db:
            ok = messagebox.askyesno(
                "已有数据库",
                f"所选目录已包含数据库文件：\n{new_dir_path}\n\n是否继续使用该已有数据库？",
            )
            if not ok:
                return
            migrate = False
        elif not has_any:
            ok = messagebox.askyesno(
                "创建新数据库",
                f"所选目录为空，是否在此创建新数据库？",
            )
            if not ok:
                return
            migrate = False
            if old_dir_path.exists() and any(old_dir_path.iterdir()):
                migrate = messagebox.askyesno(
                    "迁移数据",
                    "是否将原数据目录中的文件迁移到新目录？",
                )
        else:
            ok = messagebox.askyesno(
                "目录非空",
                f"所选目录非空，但其中没有可识别的数据库文件。\n是否仍要将其作为数据目录？",
            )
            if not ok:
                return
            migrate = False
            if old_dir_path.exists() and any(old_dir_path.iterdir()):
                migrate = messagebox.askyesno(
                    "迁移数据",
                    "是否将原数据目录中的文件迁移到新目录？",
                )

        try:
            self.config.change_data_dir(new_dir_path, migrate=migrate)
            messagebox.showinfo("完成", f"数据目录已更改为：\n{self.config.data_dir}")
            self.build_start_window()
        except Exception as e:
            messagebox.showerror("错误", f"更改数据目录失败：{e}")

    def _build_password_row(self, parent, label_text: str, var: StringVar, show: str = "*") -> Tuple[Entry, Button]:
        Label(parent, text=label_text, anchor="w").pack(fill="x", pady=(0, 5))
        row = Frame(parent)
        row.pack(fill="x", pady=(0, 10))
        entry = Entry(row, textvariable=var, show=show)
        entry.pack(side="left", fill="x", expand=True)
        toggle = Button(row, text="显示", width=6)
        toggle.pack(side="right", padx=(6, 0))

        def make_toggle(e, b):
            def _toggle():
                if e.cget("show") == "*":
                    e.config(show="")
                    b.config(text="隐藏")
                else:
                    e.config(show="*")
                    b.config(text="显示")
            return _toggle

        toggle.config(command=make_toggle(entry, toggle))
        return entry, toggle

    def _build_data_dir_row(self, parent):
        Label(parent, text="数据库目录：", anchor="w").pack(fill="x", pady=(10, 5))
        self.data_dir_var = StringVar(value=str(self.config.data_dir.resolve()))
        row = Frame(parent)
        row.pack(fill="x", pady=(0, 8))
        dir_entry = Entry(row, textvariable=self.data_dir_var)
        dir_entry.pack(side="left", fill="x", expand=True)
        dir_entry.bind("<FocusOut>", lambda _e: self.on_data_dir_typed())
        Button(row, text="选择…", width=8, command=self.on_change_data_dir).pack(side="right", padx=(8, 0))

        Label(parent, text="数据库文件：", anchor="w").pack(fill="x", pady=(0, 5))
        # 显示实际加载的绝对路径：可精确挑选任意位置的 .db 文件来加载
        self.db_file_var = StringVar(value=str(self.config.db_path))
        row2 = Frame(parent)
        row2.pack(fill="x", pady=(0, 4))
        db_entry = Entry(row2, textvariable=self.db_file_var)
        db_entry.pack(side="left", fill="x", expand=True)
        db_entry.bind("<FocusOut>", lambda _e: self.on_db_file_changed())
        Button(row2, text="选择…", width=8, command=self.on_pick_db_file).pack(side="right", padx=(8, 0))
        Label(
            parent,
            text="清空数据库文件即回到数据目录下的 site.db；配置文件与图片目录始终在「数据库目录」内。",
            anchor="w",
            wraplength=460,
            justify="left",
            fg="#666",
        ).pack(fill="x", pady=(0, 10))

    def build_start_window(self):
        for widget in self.root.winfo_children():
            widget.destroy()

        frame = Frame(self.root, padx=20, pady=20)
        frame.pack(fill="both", expand=True)

        first_launch = self._is_first_launch()
        saved_password = self.config.get_db_password()

        if first_launch:
            Label(
                frame,
                text="首次使用，请设置数据库解锁密码",
                fg="#07c160",
                anchor="w",
            ).pack(fill="x", pady=(0, 10))
            Label(
                frame,
                text="此密码用于加密数据库中的敏感字段。若遗忘且未备份，数据将无法恢复。",
                anchor="w",
                wraplength=460,
                justify="left",
                fg="#666",
            ).pack(fill="x", pady=(0, 10))

            self.pw_var = StringVar()
            self.pw2_var = StringVar()
            self._build_password_row(frame, "设置数据库解锁密码", self.pw_var)
            self._build_password_row(frame, "确认数据库解锁密码", self.pw2_var)
        else:
            if saved_password:
                Label(
                    frame,
                    text="已使用上次记住的密码",
                    fg="#666",
                    anchor="w",
                ).pack(fill="x", pady=(0, 5))
            else:
                Label(
                    frame,
                    text="请输入数据库解锁密码以继续",
                    fg="#666",
                    anchor="w",
                ).pack(fill="x", pady=(0, 5))
            self.pw_var = StringVar(value=saved_password)
            self.pw2_var = None
            self._build_password_row(frame, "数据库解锁密码", self.pw_var)

        self._build_data_dir_row(frame)

        self.remember_var = BooleanVar(value=self.config.get("security", "remember_password", "false").lower() == "true")
        Checkbutton(frame, text="记住密码", variable=self.remember_var, command=self.on_checkbox_changed).pack(anchor="w")

        self.auto_start_var = BooleanVar(value=self.config.get("server", "auto_start", "false").lower() == "true")
        Checkbutton(frame, text="自动启动服务", variable=self.auto_start_var, command=self.on_checkbox_changed).pack(anchor="w")

        self.auto_open_var = BooleanVar(value=self.config.get("server", "auto_open_browser", "false").lower() == "true")
        Checkbutton(frame, text="自动打开浏览器", variable=self.auto_open_var, command=self.on_checkbox_changed).pack(anchor="w")

        self.auto_hide_to_tray_var = BooleanVar(value=self.config.get("gui", "auto_hide_to_tray", "false").lower() == "true")
        Checkbutton(frame, text="启动时到托盘栏", variable=self.auto_hide_to_tray_var, command=self.on_checkbox_changed).pack(anchor="w")

        self.startup_var = BooleanVar(value=startup_shortcut_exists())
        if sys.platform == "win32":
            Checkbutton(frame, text="开机自启 GUI", variable=self.startup_var, command=self.on_startup_changed).pack(anchor="w")

        Checkbutton(
            frame,
            text="关闭时到托盘栏",
            variable=self.close_to_tray_var,
            command=self.on_close_to_tray_changed,
        ).pack(anchor="w")

        Label(frame, text="绑定地址", anchor="w").pack(fill="x", pady=(10, 5))
        ip_list = _get_local_ips()
        saved_host = self.config.get("server", "host", "127.0.0.1").strip()
        if saved_host not in ip_list:
            ip_list.append(saved_host)
        ip_display_values = [_format_ip_choice(ip) for ip in ip_list]
        saved_display = _format_ip_choice(saved_host)
        self.host_var = StringVar(value=saved_display)
        host_combobox = ttk.Combobox(frame, textvariable=self.host_var, values=ip_display_values, state="readonly")
        host_combobox.configure(height=len(ip_display_values))
        host_combobox.pack(fill="x", pady=(0, 10))
        host_combobox.bind("<<ComboboxSelected>>", lambda _e: self.on_host_port_changed())

        Label(frame, text="端口", anchor="w").pack(fill="x", pady=(0, 5))
        self.port_var = StringVar(value=self.config.get("server", "port", "8080"))
        port_entry = Entry(frame, textvariable=self.port_var)
        port_entry.pack(fill="x", pady=(0, 10))
        port_entry.bind("<FocusOut>", lambda _e: self.on_host_port_changed())

        self.https_var = BooleanVar(value=self.config.get_https_enabled())
        Checkbutton(
            frame,
            text="启用 HTTPS（TLS）",
            variable=self.https_var,
            command=self.on_https_changed,
        ).pack(anchor="w", pady=(6, 0))

        # 输入框显示配置解析后的绝对路径（留空时即数据目录下的 cert.pem / key.pem）
        cert_default, key_default = self.config.get_https_paths()
        Label(frame, text="证书文件（PEM，清空则用数据目录 cert.pem）", anchor="w").pack(fill="x", pady=(6, 3))
        self.cert_var = StringVar(value=str(cert_default))
        self._build_file_row(frame, self.cert_var, "选择证书文件").pack(fill="x", pady=(0, 6))

        Label(frame, text="私钥文件（PEM，清空则用数据目录 key.pem）", anchor="w").pack(fill="x", pady=(0, 3))
        self.key_var = StringVar(value=str(key_default))
        self._build_file_row(frame, self.key_var, "选择私钥文件").pack(fill="x", pady=(0, 10))

        Button(frame, text="启动服务", command=self.on_start).pack(fill="x", pady=(10, 0))

        if not first_launch:
            Button(
                frame,
                text="忘记密码？重置数据并重新开始",
                fg="#e64340",
                command=self.on_reset_data,
            ).pack(fill="x", pady=(8, 0))

        if self.auto_start_var.get() and self.pw_var.get() and not first_launch and not self._auto_started:
            self._auto_started = True
            self.root.after(500, self.on_start)

    def on_start(self):
        password = self.pw_var.get().strip()
        if not password:
            messagebox.showerror("错误", "请输入数据库解锁密码")
            return

        if self.pw2_var is not None:
            if password != self.pw2_var.get().strip():
                messagebox.showerror("错误", "两次输入的密码不一致")
                return
            if len(password) < 6:
                messagebox.showerror("错误", "密码长度至少 6 位")
                return

        try:
            port = int(self.port_var.get().strip())
            if not (1 <= port <= 65535):
                raise ValueError
        except ValueError:
            messagebox.showerror("错误", "端口号无效")
            return

        host = _parse_ip_choice(self.host_var.get().strip())
        if _port_in_use(host, port):
            ok = messagebox.askyesno(
                "端口已被占用",
                f"{host}:{port} 已在监听，可能已经有一个 SelfServer 实例在运行。\n\n"
                "注意：旧窗口勾了「关闭时到托盘」时并没有退出，服务仍在后台运行；\n"
                "两个实例抢同一个端口时，浏览器可能连到旧实例\n"
                "（表现就是「明明开了 HTTPS 却报 SSL 错误」）。\n\n"
                "建议先在托盘图标上右键退出旧实例。\n\n仍要继续启动吗？",
            )
            if not ok:
                return

        # 界面上还没失焦的路径改动也一并落盘，避免「改了但没生效」
        if hasattr(self, "db_file_var"):
            text = self.db_file_var.get().strip()
            self.config.set_db_file(self._absolute_path(text) if text else "")
            self.db_file_var.set(str(self.config.db_path))

        if self.config.get_db_file() and not self.config.db_path.exists():
            ok = messagebox.askyesno(
                "数据库文件不存在",
                f"指定的数据库文件不存在：\n{self.config.db_path}\n\n启动后将新建一个空库，是否继续？",
            )
            if not ok:
                return

        self.on_https_changed()
        if self.https_var.get():
            cert_path, key_path = self.config.get_https_paths()
            missing = [str(p) for p in (cert_path, key_path) if not p.is_file()]
            if missing:
                messagebox.showerror(
                    "错误",
                    "启用 HTTPS 需要证书与私钥文件，以下文件不存在：\n\n"
                    + "\n".join(missing)
                    + "\n\n可参考 README 用 openssl 生成自签证书，或取消勾选「启用 HTTPS」。",
                )
                return

        self.config.set("server", "host", _parse_ip_choice(self.host_var.get().strip()))
        self.config.set("server", "port", str(port))
        self.config.set("server", "auto_start", str(self.auto_start_var.get()).lower())
        self.config.set("server", "auto_open_browser", str(self.auto_open_var.get()).lower())
        self.config.set("security", "remember_password", str(self.remember_var.get()).lower())
        self.config.set("gui", "auto_hide_to_tray", str(self.auto_hide_to_tray_var.get()).lower())

        if self.remember_var.get():
            self.config.set_db_password(password)
        else:
            self.config.set_db_password("")

        self.config.save()

        if sys.platform == "win32":
            if self.startup_var.get():
                create_startup_shortcut()
            else:
                remove_startup_shortcut()

        self.start_server(password)
        self.build_running_window()
        self.root.after(800, self._check_server_started)

        if self.auto_hide_to_tray_var.get():
            self.root.after(500, self.minimize_to_tray)

        if self.auto_open_var.get():
            scheme = "https" if self.https_var.get() else "http"
            url = f"{scheme}://127.0.0.1:{port}/"
            self.root.after(800, lambda: webbrowser.open(url))

    def _check_server_started(self):
        """启动后确认服务真的起来了。

        pythonw 没有控制台，启动失败（端口被占、证书不可用等）原本是完全静默的，
        界面还会显示「服务运行中」。这里改为弹窗提示并退回启动界面。
        """
        thread = self.server_thread
        if thread is None or thread.running or thread.error is None:
            return
        messagebox.showerror(
            "服务启动失败",
            f"{thread.error}\n\n常见原因：端口已被占用、HTTPS 证书不可用、数据目录或数据库文件不可写。",
        )
        self.server_thread = None
        self.build_start_window()

    def on_reset_data(self):
        ok = messagebox.askokcancel(
            "重置数据",
            "数据库密码无法重置或找回。\n\n"
            "点击“确定”将把当前数据目录备份为带时间戳的旧目录，并创建一个全新的空数据目录。\n"
            "所有已有数据（用户、动态、书签、图片）都将保留在备份中，但新目录需要重新设置密码并创建账号。\n\n"
            "注意：若「数据库文件」指向数据目录之外的位置，那个库文件不会被移动或删除，重置后也不会再自动加载它。\n\n"
            "是否继续？",
        )
        if not ok:
            return

        try:
            data_dir = self.config.data_dir
            timestamp = data_dir.stat().st_mtime if data_dir.exists() else 0
            from datetime import datetime
            suffix = datetime.now().strftime("%Y%m%d_%H%M%S")
            backup_dir = Path(str(data_dir) + f".backup.{suffix}")
            if data_dir.exists():
                shutil.move(str(data_dir), str(backup_dir))
            messagebox.showinfo(
                "已重置",
                f"旧数据已备份至：\n{backup_dir}\n\n"
                "请重新启动程序以完成全新初始化。",
            )
            self.root.quit()
        except Exception as e:
            messagebox.showerror("错误", f"重置失败：{e}")

    def start_server(self, password: str):
        self.config.set_db_password(password)
        self.server_thread = ServerThread(self.config)
        self.server_thread.start()

    def build_running_window(self):
        for widget in self.root.winfo_children():
            widget.destroy()

        frame = Frame(self.root, padx=20, pady=20)
        frame.pack(fill="both", expand=True)

        host = self.config.get("server", "host")
        port = self.config.get("server", "port")
        display_host = "127.0.0.1" if host in ("0.0.0.0", "::") else host
        # IPv6 addresses must be enclosed in brackets in URLs.
        url_host = f"[{display_host}]" if ":" in display_host else display_host
        scheme = "https" if self.config.get_https_enabled() else "http"
        self.url = f"{scheme}://{url_host}:{port}/"

        Label(frame, text="服务运行中", fg="green").pack(pady=(0, 10))
        Label(frame, text=f"地址：{self.url}").pack()

        Button(frame, text="打开浏览器", command=lambda: webbrowser.open(self.url)).pack(fill="x", pady=(10, 5))
        Button(frame, text="全局挂载点管理", command=self.open_global_mount_manager).pack(fill="x", pady=(0, 5))
        Button(frame, text="匿名访问设置", command=self.open_anonymous_settings).pack(fill="x", pady=(0, 5))
        Button(frame, text="最小化到托盘", command=self.minimize_to_tray).pack(fill="x", pady=(0, 5))
        Button(frame, text="停止服务", command=self.on_stop).pack(fill="x", pady=(0, 5))

        Checkbutton(
            frame,
            text="关闭时到托盘栏",
            variable=self.close_to_tray_var,
            command=self.on_close_to_tray_changed,
        ).pack(anchor="w", pady=(10, 0))

    def on_stop(self):
        if self.server_thread:
            self.server_thread.stop()
            self.server_thread.join(timeout=2)
        self.build_start_window()

    def open_global_mount_manager(self):
        """Open a normal resizable window to manage global mount points."""
        window = Toplevel(self.root)
        window.title("全局挂载点管理")
        # Match the main GUI's default size so un-maximize returns to the same dimensions.
        window.geometry("640x560")
        icon_path = Path(__file__).parent / "icon.ico"
        if icon_path.exists() and sys.platform == "win32":
            window.iconbitmap(str(icon_path))
        # Use a normal top-level window instead of a transient dialog so the
        # title bar shows the minimize / maximize / close buttons like the main window.
        window.resizable(True, True)
        window.state("zoomed")
        window.focus_set()
        window.lift()
        window.grab_set()

        frame = Frame(window, padx=16, pady=16)
        frame.pack(fill="both", expand=True)

        mounts = dict(self.config.get_mount_points())
        self._mount_vars = []

        def _is_valid_mount_path(path: str) -> bool:
            """Return True if path exists or is a Windows drive-letter path."""
            if os.path.isdir(path):
                return True
            # 允许保存 Windows 盘符路径（如 Z:/），即使该驱动器当前未挂载；
            # 当驱动器重新挂载后会自动生效。
            if sys.platform == "win32":
                if re.match(r'^[A-Za-z]:([/\\]|$)', path.strip()):
                    return True
            return False

        list_frame = Frame(frame)
        list_frame.pack(fill="both", expand=True, pady=(0, 10))

        header = Frame(list_frame)
        header.pack(fill="x", pady=(0, 6))
        Label(header, text="名称", width=18, anchor="w").pack(side="left")
        Label(header, text="路径", width=38, anchor="w").pack(side="left")

        canvas = Canvas(list_frame, borderwidth=0, highlightthickness=0)
        scrollbar = ttk.Scrollbar(list_frame, orient="vertical", command=canvas.yview)
        self._mounts_inner = Frame(canvas)
        self._mounts_inner.bind("<Configure>", lambda e: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.create_window((0, 0), window=self._mounts_inner, anchor="nw")
        canvas.configure(yscrollcommand=scrollbar.set)
        canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")

        def render_mount_rows():
            for widget in self._mounts_inner.winfo_children():
                widget.destroy()
            self._mount_vars.clear()
            total = len(mounts)
            for idx, (name, path) in enumerate(mounts.items()):
                row = Frame(self._mounts_inner)
                row.pack(fill="x", pady=3)
                name_var = StringVar(value=name)
                path_var = StringVar(value=path)
                self._mount_vars.append((name_var, path_var))
                Entry(row, textvariable=name_var, width=20).pack(side="left", padx=(0, 6))
                Entry(row, textvariable=path_var, width=36).pack(side="left", padx=(0, 6))
                Button(row, text="浏览", width=6, command=lambda v=path_var: v.set(filedialog.askdirectory() or v.get())).pack(side="left", padx=(0, 6))
                Button(row, text="↑", width=3, state="normal" if idx > 0 else "disabled",
                       command=lambda i=idx: move_mount_row(i, -1)).pack(side="left", padx=(0, 3))
                Button(row, text="↓", width=3, state="normal" if idx < total - 1 else "disabled",
                       command=lambda i=idx: move_mount_row(i, 1)).pack(side="left", padx=(0, 6))
                Button(row, text="删除", width=6, command=lambda n=name: self._remove_mount_row(mounts, n, render_mount_rows)).pack(side="left")

        def add_mount_row():
            idx = 1
            while f"新挂载点{idx}" in mounts:
                idx += 1
            mounts[f"新挂载点{idx}"] = ""
            render_mount_rows()

        def move_mount_row(index, delta):
            items = list(mounts.items())
            new_index = index + delta
            if not (0 <= new_index < len(items)):
                return
            items[index], items[new_index] = items[new_index], items[index]
            mounts.clear()
            mounts.update(items)
            render_mount_rows()

        def save_mounts():
            new_mounts = {}
            seen = set()
            errors = []
            for name_var, path_var in self._mount_vars:
                name = name_var.get().strip()
                path = path_var.get().strip()
                if not name:
                    continue
                if name in seen:
                    errors.append(f"挂载点名称重复：{name}")
                    continue
                seen.add(name)
                if not _is_valid_mount_path(path):
                    errors.append(f"路径不存在或不是目录：{name} -> {path}")
                    continue
                new_mounts[name] = path
            if errors:
                messagebox.showerror("校验失败", "\n".join(errors), parent=window)
                return
            self.config.save_mount_points(new_mounts)
            messagebox.showinfo("保存成功", "全局挂载点已保存", parent=window)
            window.destroy()

        render_mount_rows()

        btn_frame = Frame(frame)
        btn_frame.pack(side="bottom", fill="x", pady=(10, 0))
        btn_container = Frame(btn_frame)
        btn_container.pack(side="right")
        Button(btn_container, text="取消", width=8, command=window.destroy).pack(side="left", padx=(8, 0))
        Button(btn_container, text="保存", width=8, command=save_mounts).pack(side="left", padx=(8, 0))
        Button(btn_container, text="新增挂载点", width=10, command=add_mount_row).pack(side="left")

    def _remove_mount_row(self, mounts, name, render_fn):
        if name in mounts:
            del mounts[name]
        render_fn()

    def open_anonymous_settings(self):
        """配置匿名（游客）访问：是否开启、显示名，以及对外开放的挂载点路径。"""
        window = Toplevel(self.root)
        window.title("匿名访问设置")
        window.geometry("640x600")
        icon_path = Path(__file__).parent / "icon.ico"
        if icon_path.exists() and sys.platform == "win32":
            window.iconbitmap(str(icon_path))
        window.resizable(True, True)
        window.state("zoomed")
        window.focus_set()
        window.lift()
        window.grab_set()

        frame = Frame(window, padx=16, pady=16)
        frame.pack(fill="both", expand=True)

        # 开关与显示名
        opt_frame = Frame(frame)
        opt_frame.pack(fill="x", pady=(0, 10))
        enabled_var = BooleanVar(value=self.config.get_anonymous_enabled())
        Checkbutton(opt_frame, text="允许匿名（游客）访问", variable=enabled_var).pack(side="left")
        Label(opt_frame, text="  游客显示名：").pack(side="left")
        label_var = StringVar(value=self.config.get_anonymous_label())
        Entry(opt_frame, textvariable=label_var, width=16).pack(side="left")

        mounts = dict(self.config.get_anonymous_mount_points())

        def _is_valid_mount_path(path: str) -> bool:
            if os.path.isdir(path):
                return True
            if sys.platform == "win32" and re.match(r'^[A-Za-z]:([/\\]|$)', path.strip()):
                return True
            return False

        list_frame = Frame(frame)
        list_frame.pack(fill="both", expand=True, pady=(0, 10))
        header = Frame(list_frame)
        header.pack(fill="x", pady=(0, 6))
        Label(header, text="名称", width=18, anchor="w").pack(side="left")
        Label(header, text="对外开放路径", width=38, anchor="w").pack(side="left")

        canvas = Canvas(list_frame, borderwidth=0, highlightthickness=0)
        scrollbar = ttk.Scrollbar(list_frame, orient="vertical", command=canvas.yview)
        inner = Frame(canvas)
        inner.bind("<Configure>", lambda e: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.create_window((0, 0), window=inner, anchor="nw")
        canvas.configure(yscrollcommand=scrollbar.set)
        canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")

        def render_mount_rows():
            for w in inner.winfo_children():
                w.destroy()
            total = len(mounts)
            for idx, (name, path) in enumerate(mounts.items()):
                row = Frame(inner)
                row.pack(fill="x", pady=3)
                name_var = StringVar(value=name)
                path_var = StringVar(value=path)
                Entry(row, textvariable=name_var, width=20).pack(side="left", padx=(0, 6))
                Entry(row, textvariable=path_var, width=36).pack(side="left", padx=(0, 6))
                Button(row, text="浏览", width=6, command=lambda v=path_var: v.set(filedialog.askdirectory() or v.get())).pack(side="left", padx=(0, 6))
                Button(row, text="↑", width=3, state="normal" if idx > 0 else "disabled", command=lambda i=idx: move_mount_row(i, -1)).pack(side="left", padx=(0, 3))
                Button(row, text="↓", width=3, state="normal" if idx < total - 1 else "disabled", command=lambda i=idx: move_mount_row(i, 1)).pack(side="left", padx=(0, 6))
                Button(row, text="删除", width=6, command=lambda n=name: remove_mount_row(n)).pack(side="left")

        def add_mount_row():
            idx = 1
            while f"公开资源{idx}" in mounts:
                idx += 1
            mounts[f"公开资源{idx}"] = ""
            render_mount_rows()

        def move_mount_row(index, delta):
            items = list(mounts.items())
            new_index = index + delta
            if not (0 <= new_index < len(items)):
                return
            items[index], items[new_index] = items[new_index], items[index]
            mounts.clear()
            mounts.update(items)
            render_mount_rows()

        def remove_mount_row(name):
            if name in mounts:
                del mounts[name]
            render_mount_rows()

        def save_settings():
            new_mounts = {}
            seen = set()
            errors = []
            for row in inner.winfo_children():
                entries = [w for w in row.winfo_children() if isinstance(w, Entry)]
                if len(entries) < 2:
                    continue
                name = entries[0].get().strip()
                path = entries[1].get().strip()
                if not name:
                    continue
                if name in seen:
                    errors.append(f"名称重复：{name}")
                    continue
                seen.add(name)
                if not _is_valid_mount_path(path):
                    errors.append(f"路径不存在或不是目录：{name} -> {path}")
                    continue
                new_mounts[name] = path
            if errors:
                messagebox.showerror("校验失败", "\n".join(errors), parent=window)
                return
            self.config.set_anonymous_enabled(enabled_var.get())
            self.config.set_anonymous_label(label_var.get().strip() or "游客")
            self.config.set_anonymous_mount_points(new_mounts)
            messagebox.showinfo("保存成功", "匿名访问设置已保存", parent=window)
            window.destroy()

        render_mount_rows()

        btn_frame = Frame(frame)
        btn_frame.pack(side="bottom", fill="x", pady=(10, 0))
        btn_container = Frame(btn_frame)
        btn_container.pack(side="right")
        Button(btn_container, text="取消", width=8, command=window.destroy).pack(side="left", padx=(8, 0))
        Button(btn_container, text="保存", width=8, command=save_settings).pack(side="left", padx=(8, 0))
        Button(btn_container, text="新增路径", width=10, command=add_mount_row).pack(side="left")

    def run(self):
        self.root.mainloop()


def run_gui(config: Config):
    gui = GUI(config)
    gui.run()
