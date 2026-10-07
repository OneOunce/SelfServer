# Personal Homepage Server (PHS)

一个基于 **纯 Python 标准库 + 原生 HTML/CSS/JS** 的个人主页服务器。支持类微信朋友圈的动态发布、书签栏、用户系统，以及通过浏览器自动登录。无需任何第三方依赖，易于在 Windows、Linux、macOS、Android（Termux）和 Docker 上移植部署。

---

## 目录

- [功能特性](#功能特性)
- [快速开始](#快速开始)
- [启动模式](#启动模式)
  - [GUI 模式](#gui-模式)
  - [CLI 模式](#cli-模式)
- [使用说明](#使用说明)
  - [注册与登录](#注册与登录)
  - [发布动态](#发布动态)
  - [管理书签](#管理书签)
  - [编辑个人资料](#编辑个人资料)
- [配置文件](#配置文件)
- [跨平台部署](#跨平台部署)
  - [Windows](#windows)
  - [Linux / systemd](#linux--systemd)
  - [macOS](#macos)
  - [Android (Termux)](#android-termux)
  - [Docker](#docker)
- [安全说明](#安全说明)
- [开发测试](#开发测试)
- [目录结构](#目录结构)
- [许可证](#许可证)

---

## 功能特性

- **零第三方依赖**：仅使用 Python 标准库（`http.server`、`sqlite3`、`tkinter`、`hashlib` 等）。
- **双启动模式**：优先启动 GUI 配置界面；无显示器或 tkinter 不可用时自动回退到 CLI。
- **网络绑定灵活**：支持本地环回、局域网、公网/IPv6 监听。
- **用户系统**：注册、登录、登出、记住密码自动登录、修改个人资料与唯一用户 ID。
- **微信朋友圈式主页**：支持文字、图片动态发布，图片上传后本地保存。
- **可展开书签栏**：支持多行显示、拖拽排序、新增/编辑/删除书签。
- **数据库字段加密**：使用 PBKDF2 + HMAC-CTR 流式加密 + HMAC 认证标签保护敏感字段。
- **会话管理**：服务端 SQLite 会话表 + HttpOnly / SameSite=Lax Cookie。
- **自动打开浏览器**：启动服务后自动打开主页。
- **开机自启支持**：Windows 通过生成 `.vbs` 脚本放入启动目录实现。
- **可拆卸的视频下载模块**：内置开源下载器 [video-downloader](https://github.com/Lyee0011/leetools)（MIT），在 `/video/` 页面内直接使用其界面，支持一键启停；模块目录可整体删除，不影响其余功能。
- **多平台部署**：提供 Windows、Linux/macOS、Android Termux、Docker、systemd 的部署示例。

---

## 快速开始

### 1. 克隆或复制项目

```bash
cd /path/to/phs
```

### 2. 启动服务

```bash
python main.py
```

首次启动（未检测到 `data/site.db`）会进入初始化流程：

1. 弹出 GUI 配置窗口（Windows/Linux 桌面环境）。
2. 要求**设置并确认数据库解锁密码**，用于加密数据库中的敏感字段。
3. 保存配置到 `data/config.ini`。
4. 启动本地服务器，默认监听 `127.0.0.1:8080`。
5. 自动打开浏览器进入主页。

后续启动时，若勾选了“记住密码”会自动填入；否则需要手动输入密码解锁已有数据库。

若系统无图形界面，将自动进入 CLI 模式：

```bash
python main.py --cli
```

### 3. 注册第一个账号

打开浏览器后，页面会显示登录/注册入口。注册第一个账号后，该账号即可使用完整功能。

---

## 启动模式

### GUI 模式

```bash
python main.py
```

界面功能：

- **数据库目录**：保存 `config.ini`、图片与默认数据库文件的目录，可直接输入路径，或点「选择…」挑目录。
- **数据库文件**：默认是数据目录下的 `site.db`，也可以**精确指定任意位置的 `.db` 文件来加载**（点「选择…」挑文件，或手输路径；清空即回到默认）。配置文件与图片目录始终位于「数据库目录」内。
- **监听地址**：
  - `127.0.0.1`：仅本机访问。
  - `0.0.0.0`：局域网内所有设备可访问。
  - `::`：IPv6 双栈监听（局域网/公网）。
- **端口**：默认 `8080`，可自定义。
- **HTTPS（可选）**：勾选即启用 TLS，可指定证书/私钥 PEM 路径，留空则用数据目录下的 `cert.pem` / `key.pem`。局域网内的手机等设备改用 https 打开主页后，浏览器才把页面当作安全上下文，剪贴板等受限能力才可用（详见下文「启用 HTTPS」）。
- **数据库密码**：
  - 首次启动会要求**设置并确认密码**。
  - 后续启动需要输入密码解锁已有数据库。
  - 可勾选“记住密码”，也可点击输入框旁的按钮显隐密码。
- **忘记密码**：GUI 提供“忘记密码？重置数据并重新开始”按钮，会将当前数据目录备份到带时间戳的目录，然后创建新的空数据目录。注意：数据库加密密码无法找回，未备份的数据无法恢复。
- **自动打开浏览器**：启动后自动打开主页。
- **自动登录**：记住密码后，启动服务时自动以最后登录用户进入主页。
- **开机自启（Windows）**：勾选后生成启动脚本到 Windows 启动目录。

### CLI 模式

无图形界面或需要自动化脚本时使用：

```bash
python main.py --cli [选项]
```

常用参数：

| 参数 | 说明 |
|------|------|
| `--data-dir PATH` | 指定数据目录 |
| `--host HOST` | 监听地址，如 `127.0.0.1`、`0.0.0.0`、`::` |
| `--port PORT` | 监听端口，默认 `8080` |
| `--db-password PASS` | 数据库密码（仅命令行传入，注意环境安全） |
| `--no-browser` | 启动后不自动打开浏览器 |
| `--remember-db-password` | 记住数据库密码 |
| `--https` | 启用 HTTPS（使用配置中的证书） |
| `--https-cert PATH` | HTTPS 证书文件（PEM），配合 `--https` |
| `--https-key PATH` | HTTPS 私钥文件（PEM），配合 `--https` |

示例：

```bash
python main.py --cli --host 0.0.0.0 --port 8080 --db-password mypass
```

### 启用 HTTPS

服务默认是明文 HTTP。只有 https 页面才被浏览器视为「安全上下文」，手机等设备才能使用读取剪贴板之类的受限能力；局域网地址（`http://192.168.x.x`）无论怎么授权都不行。

**1. 生成自签证书**（用系统里的 openssl，Windows 可借用 Git 自带的；有效期刻意设为 820 天，超过 825 天 iOS 会拒绝）：

```bash
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 820 \
  -subj "/CN=SelfServer" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:192.168.1.10" \
  -keyout data/key.pem -out data/cert.pem
```

把 `IP:192.168.1.10` 换成你实际的局域网地址（`ipconfig` 查看；可写多条）。证书里的名字必须包含你访问时用的地址，否则浏览器连「继续访问」都不给。

**2. 启用**：GUI 勾选「启用 HTTPS」，或在 `data/config.ini` 里设置：

```ini
[server]
https_enabled = true
https_cert = cert.pem
https_key = key.pem
```

证书路径留空即使用数据目录下的 `cert.pem` / `key.pem`；相对路径按数据目录解析。仅监听地址需要同时改成 `0.0.0.0`，局域网设备才能连上。

**3. 信任证书**（自签证书浏览器会报警告，点「高级 → 继续访问」也能用，但每次都有红警告）：

- 本机 Windows（用户级，仅当前账户生效，可用同名的 `delstore` 移除）：
  `certutil -user -addstore Root data\cert.pem`
- 手机：把 `cert.pem` 传到手机安装。Android 在「设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书」；iOS 安装描述文件后，还要到「设置 → 通用 → 关于本机 → 证书信任设置」里手动开启完全信任。
- 证书里的 IP 变了（例如换了热点）需要重新生成并重新安装。

**4. 注意**：

- 启用后**同一个地址用 http 访问会自动 301 跳到 https**（同一端口会先探测协议：TLS 握手走加密，明文请求只回一个跳转），因此旧书签不会失效；
- 反过来，**未启用 HTTPS 时用 `https://` 访问会直接报 `ERR_SSL_PROTOCOL_ERROR`**。这是协议不匹配（明文服务无法完成 TLS 握手）而不是服务故障，也**不可能**让它自动降级到 http——TLS 握手发生在 HTTP 之前，服务端没有证书就发不出任何 HTTP 响应；改用 `http://` 访问即可；
- 内嵌的视频下载器是明文 http 服务，https 页面在非本机地址下无法嵌入它（浏览器阻止混合内容），模块内会给出提示，可点「新标签页打开」直接访问。

---

## 使用说明

### 注册与登录

- 首次访问会进入登录/注册页面。
- 注册时设置用户 ID、昵称、密码。用户 ID 全局唯一，后续可在个人资料中修改（前提是新 ID 未被占用）。
- 登录时可勾选“记住密码”，浏览器会写入长期 Cookie，下次访问自动登录。

### 发布动态

- 登录后进入个人主页。
- 在输入框输入文字，可点击“添加图片”上传照片（支持多图）。
- 点击“发布”即可生成一条类微信朋友圈的动态。

### 管理书签

- 页面顶部为书签栏。
- 点击右侧“+”添加新书签。
- 鼠标悬停书签可编辑或删除。
- 拖拽书签可调整顺序，常用网址可放在最前面。
- 书签栏支持展开为多行显示。

### 编辑个人资料

- 点击页面右上角用户头像/名称，进入“个人资料”。
- 可修改昵称、简介、用户 ID、密码。

---

## 配置文件

配置文件默认位于 `data/config.ini`，内容示例：

```ini
[server]
host = 127.0.0.1
port = 8080
auto_open_browser = true

[security]
remember_db_password = true
db_password_b64 = UEBzc3cwcmQ=  ; Base64 编码的 remembered password
```

注意：

- `db_password_b64` 为 Base64 编码，**并非加密存储**。具备文件系统访问权限的人可以还原。
- 若对安全性要求更高，建议不勾选“记住密码”，每次启动时手动输入。

---

## 跨平台部署

### Windows

#### 直接运行

```powershell
python main.py
```

#### 开机自启

1. 在 GUI 中勾选“开机自启”。
2. 程序会在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` 生成 `phs-startup.vbs`。
3. 下次登录系统时会自动启动服务并打开浏览器。

#### 创建快捷方式

右键 `main.py` → 发送到桌面快捷方式，在“目标”末尾添加 `--data-dir "C:\Users\用户名\phs-data"`。

---

### Linux / systemd

#### 直接运行

```bash
python3 main.py
```

#### systemd 服务

项目已提供 `deploy/phs.service`，示例配置如下：

```ini
[Unit]
Description=Personal Homepage Server
After=network.target

[Service]
Type=simple
User=phs
Group=phs
WorkingDirectory=/opt/phs
ExecStart=/usr/bin/python3 /opt/phs/main.py --cli --host 0.0.0.0 --port 8080 --db-password your-db-password
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

部署步骤：

```bash
sudo cp -r /path/to/phs /opt/phs
sudo useradd -r -s /usr/sbin/nologin phs
sudo cp /opt/phs/deploy/phs.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now phs
```

查看状态：

```bash
sudo systemctl status phs
```

---

### macOS

```bash
python3 main.py
```

如需后台运行：

```bash
nohup python3 main.py --cli --host 127.0.0.1 --port 8080 > phs.log 2>&1 &
```

---

### Android (Termux)

1. 安装 Termux 应用。
2. 安装 Python：

```bash
pkg update
pkg install python -y
```

3. 上传或克隆项目到 Termux：

```bash
cd ~
# 例如通过 git 或 sftp 上传项目
```

4. 启动服务：

```bash
cd phs
python main.py --cli --host 0.0.0.0 --port 8080
```

5. 在同一局域网设备浏览器中访问 `http://<手机IP>:8080`。

注意：Termux 后台可能会被系统清理，可在 Termux 设置中关闭电池优化，或使用 `termux-wake-lock` 保持运行。

---

### Docker

项目已提供 `deploy/Dockerfile`：

```dockerfile
FROM python:3.11-slim
WORKDIR /app
COPY . /app
EXPOSE 8080
VOLUME ["/app/data"]
CMD ["python", "main.py", "--cli", "--host", "0.0.0.0", "--port", "8080"]
```

构建并运行：

```bash
cd /path/to/phs
docker build -t phs:latest -f deploy/Dockerfile .
docker run -d -p 8080:8080 -v phs-data:/app/data --name phs phs:latest
```

首次启动需要在日志中查看数据库密码提示，或提前挂载已配置好的 `data/config.ini`。

---

## 安全说明

- **用户密码**：使用 PBKDF2-HMAC-SHA256，600,000 次迭代，16 字节随机盐，安全哈希存储。
- **数据库加密**：敏感字段使用 PBKDF2 派生密钥 + HMAC-CTR 流式加密 + HMAC 认证标签，防止数据库文件泄露时直接读取内容。
- **Cookie 安全**：会话 Cookie 使用 `HttpOnly` 和 `SameSite=Lax`。
- **静态文件路径校验**：所有静态资源请求都会解析真实路径，防止目录穿越。
- **记住数据库密码**：为了方便， remembered password 以 Base64 形式保存于 `config.ini`。请确保数据目录文件权限仅限本人访问。
- **数据库密码遗忘**：数据库加密密钥由你设置的密码派生，**没有后门、没有默认密码、也无法重置**。若遗忘密码且未提前备份数据目录，已加密数据将永久不可读。请妥善保管密码，或定期备份 `data/` 目录。
- **公网发布注意**：若通过 `0.0.0.0` 或 `::` 对外发布，建议配合反向代理（Nginx/Caddy）启用 HTTPS，避免明文传输密码和 Cookie。

---

## 开发测试

项目使用 `pytest` 进行单元和集成测试：

```bash
python -m pytest tests/ -v
```

当前测试覆盖：

- `test_crypto.py`：密码哈希、字段加密、Cookie 签名。
- `test_db.py`：数据库 CRUD、用户/会话/书签/动态表。
- `test_auth.py`：注册、登录、会话验证。
- `test_server.py`：HTTP 静态文件与注册接口集成测试。

---

## 目录结构

```
phs/
├── main.py              # 入口：自动选择 GUI/CLI 模式
├── config.py            # 配置管理
├── crypto.py            # 密码哈希、字段加密、Cookie 签名
├── db.py                # SQLite 数据层
├── auth.py              # 认证与会话管理
├── server.py            # HTTP 路由与 API
├── gui.py               # tkinter GUI
├── utils.py             # 通用工具函数
├── video_module/        # 视频下载模块的适配层（纯标准库进程管理）
│   └── manager.py       # 端口探测、就绪检测、启停、日志、目录白名单
├── video-downloader/    # 可拆卸的视频下载模块本体（Node，可整体删除）
├── static/              # 前端静态资源
│   ├── index.html
│   ├── style.css
│   ├── app.js
│   └── video/           # 视频下载页（外壳 + 内嵌下载器界面）
├── data/                # 运行时数据（配置、数据库、上传图片）
├── deploy/              # 部署文件
│   ├── Dockerfile
│   ├── phs.service
│   └── phs.desktop
├── tests/               # 测试用例
│   ├── test_crypto.py
│   ├── test_db.py
│   ├── test_auth.py
│   ├── test_server.py
│   └── test_video_module.py
└── docs/                # 设计文档与实现计划
    └── superpowers/
        ├── specs/
        └── plans/
```

## 视频下载模块

内置一个可整体删除的独立模块 [`video-downloader/`](video-downloader/)（上游 MIT 许可），
在其自带界面中下载视频，下载完成的文件直接落到你已有的文件挂载点里，可在「资源」页在线播放。

- **入口**：主页头像左侧的模块目录按钮 → 「下载视频」。它是主页的一个模块，不跳转新页面。
- **两种启动方式**：在模块里点「启动服务」，或自己双击模块目录下的 `视频下载器-Windows.bat`。
  两种方式都可用，模块会自动探测并显示当前状态与端口。
- **首次使用**：先运行一次模块自带的 `视频下载器-Windows.bat`，它会下载约 135 MB 的运行组件
  （Node.js / FFmpeg / yt-dlp）到模块目录内。这些组件不进入本项目依赖，也不会被 git 提交。
- **目录受限于你的挂载点**：下载目录只能从已分配的挂载点中选择，模块自带的目录选择器同样受此限制。
- **平台**：模块是 Windows 10/11 x64 独占，其他系统会在模块里明确提示不可用，其余功能不受影响。
- **安全**：仅已登录用户可用，游客看不到该模块，接口也一律拒绝。

删除 `video-downloader/` 目录、去掉 `server.py` 中 `/video/api/` 的三处分发与 `static/app.js` 里模块列表的
一行，即可完全移除本功能。

相对上游的改动记录在 [video-downloader/CHANGES-selfserver.md](video-downloader/CHANGES-selfserver.md)。

## 主页模块

主页内容按模块划分，导航是**左侧悬浮的面板**（窄屏自动转为底部标签栏）：

| 模块 | 内容 |
| --- | --- |
| 动态 | 发布动态与动态列表（默认模块） |
| 书签 | 可展开书签栏 |
| 资源 | 挂载目录的浏览、预览与上传 |
| 下载视频 | 内嵌的视频下载模块（仅登录用户可见） |

面板行为：

- 悬停在左侧空白处，点击图标切换模块，当前模块绿色高亮
- **自动跟随**：滚动时自动收成图标条，画面静止约 0.4 秒后自动展开
- **右键面板**：在面板上点右键打开自定义菜单，「自动跟随」与「收起 / 展开面板」都在其中，
  带勾选表示当前状态；菜单会自动避开视口边缘，点外部或按 Esc 关闭
- 手动点「收起」后进入手动模式，不再随滚动变化；重新勾选「自动跟随」即交还给滚动联动
- 收起状态下鼠标悬停面板会临时展开，方便快速切换
- **窄屏（≤900px）**：面板变成底部标签栏，默认收起为左下角一个圆形按钮（面板整体隐藏），
  点它展开出完整标签栏，标签栏右侧有「收起」按钮；窄屏不做滚动联动
- 当前模块记在浏览器本地，刷新后停留原处；切到后台的模块会停止轮询与内嵌页面渲染

---

## 许可证

本项目为个人自用项目，代码可自由学习、修改和部署。请遵守当地法律法规，不要在未授权情况下将服务暴露到公网。
