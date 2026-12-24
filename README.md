# SelfServer

基于 **Python 标准库 + 原生 HTML/CSS/JS** 的本地个人主页与资源服务。纯本地运行，不依赖第三方框架，适合部署在自己的电脑、NAS 或局域网设备上。

## 功能

- **个人主页**：图文动态、书签（分组/排序/导入/图标）、搜索、个人资料与头像
- **资源浏览**：挂载本机目录，在线浏览、搜索、上传、下载和预览文件
- **Everything 风格文件模块**：目录列表、文件搜索、图片查看、MHTML 查看、抖音模式视频播放
- **账号与权限**：注册/登录、记住登录、可选游客匿名访问、管理员后台（用户管理、备份、修改密码）
- **实用能力**：剪贴板同步、favicon 抓取、数据库加密与备份、HTTPS（自签证书）
- **桌面体验**：tkinter GUI 控制台、Windows 系统托盘、开机自启
- **零重依赖**：仅使用 Python 标准库；Python 3.13+ 需 `legacy-cgi`；`ffmpeg` 为可选外部工具

## 环境要求

- Python 3（建议 3.10 及以上；已在 Windows + Python 3.14 上运行）
- Python 3.13+ 安装 `requirements.txt` 中的 `legacy-cgi`
- `ffmpeg` 可选：用于抖音模式中卡顿视频的 faststart 缓存

## 快速开始

```bash
git clone https://github.com/OneOunce/SelfServer.git
cd SelfServer
pip install -r requirements.txt
python main.py
```

Windows 也可以直接双击 `start self_server.bat`。

首次启动会要求设置 **数据库解锁密码**，并在 `data/` 下生成配置与数据库；随后启动服务并打开浏览器，默认地址为 `http://127.0.0.1:8080`。

### 命令行启动

无图形界面或需要脚本化启动时使用 CLI 模式：

```bash
python main.py --cli --host 0.0.0.0 --port 8080 --db-password "你的数据库密码"
```

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--cli` | 命令行模式，不启动 GUI |
| `--data-dir PATH` | 指定数据目录，默认 `data/` |
| `--host HOST` | 监听地址：`127.0.0.1` 本机、`0.0.0.0` 局域网、`::` IPv6 |
| `--port PORT` | 监听端口，默认 `8080` |
| `--db-password PASS` | 数据库解锁密码 |
| `--auto-open-browser true\|false` | 启动后是否自动打开浏览器 |
| `--https` | 启用 HTTPS，可配合 `--https-cert` / `--https-key` |

## 使用说明

1. 打开主页后注册账号并登录。
2. 在左侧面板切换模块：动态、书签、资源、搜索等（窄屏自动变为底部标签栏）。
3. 管理员账号可进入 `/admin/` 后台管理用户、查看统计与执行备份。
4. 在资源模块或后台中配置要挂载的本机目录，即可在线浏览和搜索文件。

## HTTPS 与剪贴板

浏览器只在 **HTTPS 或 localhost** 下开放剪贴板等敏感能力。局域网通过 `http://192.168.x.x` 访问时无法读取剪贴板，需要启用 HTTPS：

```bash
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 820 \
  -subj "/CN=SelfServer" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:192.168.1.10" \
  -keyout data/key.pem -out data/cert.pem
```

然后在 GUI 中勾选「启用 HTTPS」，或在 `data/config.ini` 中设置 `https_enabled = true`。证书里的 IP 需替换为实际访问地址。

启用后，同一端口用 HTTP 访问会自动跳转到 HTTPS。

## 数据与配置

运行时文件都放在 `data/`，**不会纳入 Git**：

- `data/config.ini`：服务配置（监听地址、端口、HTTPS、挂载目录等）
- `data/site.db`：SQLite 数据库，敏感字段加密存储
- `data/images/`、`data/backups/`：上传图片与备份
- `data/cert.pem`、`data/key.pem`：可选的自签 HTTPS 证书

注意事项：

- 数据库密码用于派生加密密钥，**无法找回或重置**；遗忘后加密数据不可恢复，请妥善保管并定期备份 `data/`。
- 勾选「记住密码」时，密码仅以 Base64 形式保存在 `config.ini`，并非强加密，请注意文件权限。
- 不要把 `data/`、`*.db`、`config.ini`、`cookies.txt` 等运行数据提交到仓库。

## 目录结构

```text
SelfServer/
├── main.py               # 入口：自动选择 GUI 或 CLI
├── gui.py                # tkinter 控制台、Windows 托盘、开机自启
├── server.py             # HTTP 服务、路由与 API
├── config.py             # 配置读写
├── db.py                 # SQLite 数据层（敏感字段加密）
├── auth.py               # 注册、登录、会话与权限
├── crypto.py             # 密码哈希、字段加密、Cookie 签名
├── everything_handler.py # 目录浏览、搜索、图片/MHTML/视频列表
├── video_stream.py       # 视频 faststart 缓存与流式准备
├── clipboard.py          # 写入运行机器的系统剪贴板
├── favicon.py            # 网站图标抓取
├── static/               # 前端页面、样式与脚本
├── docs/superpowers/     # 早期设计文档
├── data/                 # 运行数据（Git 忽略）
├── requirements.txt      # 依赖说明
├── AGENTS.md             # 项目开发约定
└── LICENSE               # GPL-3.0
```

## 开发约定

- 以 Python 标准库为主，不随意引入第三方依赖。
- 改动接口、数据结构或行为前先确认兼容性。
- 详细设计文档位于 `docs/superpowers/`，开发规则见 `AGENTS.md`。

## 许可证

本项目采用 **GNU General Public License v3.0（GPL-3.0）**，详见 [LICENSE](LICENSE)。
