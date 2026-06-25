"""tkinter GUI for controlling the personal homepage server."""
import os
import sys
import threading
import webbrowser
from pathlib import Path
from tkinter import BooleanVar, Button, Checkbutton, Entry, Frame, Label, StringVar, Tk, messagebox

from config import Config
from server import create_server


class ServerThread(threading.Thread):
    def __init__(self, config: Config):
        super().__init__(daemon=True)
        self.config = config
        self.server = None
        self.running = False

    def run(self):
        try:
            self.server = create_server(self.config)
            self.running = True
            self.server.serve_forever()
        except Exception as e:
            self.running = False
            print(f"Server error: {e}")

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
        script = str(Path(__file__).parent / "main.py")
        vbs_path = startup / "PersonalHomepage.vbs"
        vbs_content = (
            f'Set WshShell = CreateObject("WScript.Shell")\n'
            f'WshShell.Run "\\"{target}\\" \\"{script}\\"", 0, False\n'
        )
        vbs_path.write_text(vbs_content, encoding="utf-8")
    except Exception as e:
        print(f"Could not create startup shortcut: {e}")


def remove_startup_shortcut():
    if sys.platform != "win32":
        return
    try:
        vbs_path = _windows_startup_dir() / "PersonalHomepage.vbs"
        if vbs_path.exists():
            vbs_path.unlink()
    except Exception:
        pass


class GUI:
    def __init__(self, config: Config):
        self.config = config
        self.server_thread: ServerThread | None = None
        self.root = Tk()
        self.root.title("个人主页服务器")
        self.root.geometry("480x420")
        self.build_start_window()

    def build_start_window(self):
        for widget in self.root.winfo_children():
            widget.destroy()

        frame = Frame(self.root, padx=20, pady=20)
        frame.pack(fill="both", expand=True)

        Label(frame, text="数据库解锁密码", anchor="w").pack(fill="x", pady=(0, 5))
        self.pw_var = StringVar(value=self.config.get_db_password())
        self.pw_entry = Entry(frame, textvariable=self.pw_var, show="*")
        self.pw_entry.pack(fill="x", pady=(0, 10))

        self.remember_var = BooleanVar(value=self.config.get("security", "remember_password", "false").lower() == "true")
        Checkbutton(frame, text="记住密码（配置文件可逆编码，仅本地使用）", variable=self.remember_var).pack(anchor="w")

        self.auto_start_var = BooleanVar(value=self.config.get("server", "auto_start", "false").lower() == "true")
        Checkbutton(frame, text="自动启动服务", variable=self.auto_start_var).pack(anchor="w")

        self.auto_open_var = BooleanVar(value=self.config.get("server", "auto_open_browser", "false").lower() == "true")
        Checkbutton(frame, text="自动打开浏览器", variable=self.auto_open_var).pack(anchor="w")

        self.startup_var = BooleanVar(value=False)
        if sys.platform == "win32":
            Checkbutton(frame, text="开机自启 GUI", variable=self.startup_var).pack(anchor="w")

        Label(frame, text="绑定地址", anchor="w").pack(fill="x", pady=(10, 5))
        self.host_var = StringVar(value=self.config.get("server", "host", "127.0.0.1"))
        Entry(frame, textvariable=self.host_var).pack(fill="x", pady=(0, 10))

        Label(frame, text="端口", anchor="w").pack(fill="x", pady=(0, 5))
        self.port_var = StringVar(value=self.config.get("server", "port", "8080"))
        Entry(frame, textvariable=self.port_var).pack(fill="x", pady=(0, 10))

        Button(frame, text="启动服务", command=self.on_start).pack(fill="x", pady=(10, 0))

        if self.auto_start_var.get() and self.pw_var.get():
            self.root.after(500, self.on_start)

    def on_start(self):
        password = self.pw_var.get().strip()
        if not password:
            messagebox.showerror("错误", "请输入数据库解锁密码")
            return

        try:
            port = int(self.port_var.get().strip())
            if not (1 <= port <= 65535):
                raise ValueError
        except ValueError:
            messagebox.showerror("错误", "端口号无效")
            return

        self.config.set("server", "host", self.host_var.get().strip())
        self.config.set("server", "port", str(port))
        self.config.set("server", "auto_start", str(self.auto_start_var.get()).lower())
        self.config.set("server", "auto_open_browser", str(self.auto_open_var.get()).lower())
        self.config.set("security", "remember_password", str(self.remember_var.get()).lower())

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

        if self.auto_open_var.get():
            host = self.host_var.get().strip()
            url = f"http://127.0.0.1:{port}/"
            self.root.after(800, lambda: webbrowser.open(url))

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
        self.url = f"http://{display_host}:{port}/"

        Label(frame, text="服务运行中", fg="green").pack(pady=(0, 10))
        Label(frame, text=f"地址：{self.url}").pack()

        Button(frame, text="打开浏览器", command=lambda: webbrowser.open(self.url)).pack(fill="x", pady=(10, 5))
        Button(frame, text="停止服务", command=self.on_stop).pack(fill="x", pady=(0, 5))
        Button(frame, text="重新配置", command=self.on_reconfig).pack(fill="x", pady=(0, 5))

    def on_stop(self):
        if self.server_thread:
            self.server_thread.stop()
            self.server_thread.join(timeout=2)
        self.build_start_window()

    def on_reconfig(self):
        if self.server_thread:
            self.server_thread.stop()
            self.server_thread.join(timeout=2)
        self.build_start_window()

    def run(self):
        self.root.mainloop()


def run_gui(config: Config):
    gui = GUI(config)
    gui.run()
