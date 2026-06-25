# 个人主页服务器设计文档

> 状态：待实现  
> 日期：2026-06-25  
> 语言：中文

## 1. 项目目标

构建一个基于 Python 标准库 + HTML/JS/CSS 的个人主页服务器，具备以下核心能力：

- 通过 tkinter GUI 控制服务器启动、停止、端口、绑定地址、自动打开浏览器等配置。
- 支持用户注册/登录/修改个人信息，登录后进入个人博客主页。
- 主页采用类微信朋友圈的信息流，支持图文发布。
- 顶部提供可展开、可拖拽排序的书签栏。
- 使用 SQLite 作为数据库，敏感字段做应用层加密。
- 纯标准库实现，零第三方依赖，便于向 Linux、Android（Termux）移植。
- 支持 IPv4 局域网发布，并为未来公网/IPv6 发布预留接口。

## 2. 设计原则

- **零第三方依赖**：后端仅使用 Python 标准库；前端仅使用原生 HTML/JS/CSS。
- **跨平台优先**：Windows、Linux、macOS、Android Termux 均可运行；同一份代码无需修改。
- **个人/小范围使用**：不考虑高并发、集群、CDN 等企业级场景。
- **安全边界清晰**：数据库字段加密用于防止数据库文件被 casual 读取；如需公网部署，必须前置 HTTPS 反向代理。
- **渐进实现**：先实现核心闭环，再扩展细节。
- **GUI 与 CLI 并存**：有图形界面时使用 tkinter；无图形界面（如服务器、Termux、Docker）时提供命令行启动模式。

## 3. 技术栈

| 层级 | 技术 | 说明 |
|---|---|---|
| 后端 | Python 3.11+ | `http.server`、`sqlite3`、`hashlib`、`hmac`、`secrets`、`tkinter`、`threading` |
| 前端 | HTML5 + CSS3 + ES6 | 无框架、无构建步骤 |
| 数据库 | SQLite3 | 应用层加密敏感字段 |
| 密码哈希 | PBKDF2-HMAC-SHA256 | 60 万次迭代，16 字节随机 salt（OWASP 推荐参数） |
| 字段加密 | PBKDF2 + HMAC-CTR 流密码 + HMAC 认证 | 由 GUI 输入的数据库密码派生密钥 |
| 会话 | 服务端 Session + 签名 Cookie | Cookie 设置 HttpOnly、SameSite=Lax |

## 4. 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│                      用户桌面（Windows/Linux）                 │
│  ┌──────────────┐         ┌──────────────────────────────┐  │
│  │ tkinter GUI  │────────▶│ Python http.server 后台线程   │  │
│  │ 启动/停止/配置 │         │ 路由分发 + API + 静态文件服务  │  │
│  └──────────────┘         └──────────────────────────────┘  │
│                                      │                       │
│                                      ▼                       │
│                           ┌────────────────────┐            │
│                           │ SQLite (data/site.db)│            │
│                           │ 加密字段 + 会话表    │            │
│                           └────────────────────┘            │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
                        浏览器访问
               （本机 / 局域网 / 未来公网）
```

## 5. 目录结构

```
personal-homepage-server/
├── main.py                  # 程序入口，启动 GUI
├── gui.py                   # tkinter 配置窗口
├── server.py                # http.server 路由与启动
├── db.py                    # 数据库初始化与所有 CRUD
├── crypto.py                # 密码哈希、字段加解密、Cookie 签名
├── auth.py                  # 登录/注册/会话/权限装饰器
├── config.py                # 本地配置读写（端口、记住密码等）
├── utils.py                 # 通用工具函数
├── static/
│   ├── index.html           # 单页应用：登录/注册/主页
│   ├── style.css            # 全局样式
│   └── app.js               # 前端路由与交互
├── data/
│   ├── site.db              # SQLite 数据库
│   └── images/              # 用户上传图片
│       └── {uid}/
├── docs/
│   └── superpowers/
│       └── specs/           # 本设计文档
└── README.md                # 使用说明
```

## 6. 数据模型

### 6.1 users（用户表）

| 字段 | 类型 | 说明 |
|---|---|---|
| `uid` | TEXT PRIMARY KEY | 用户唯一标识，可由用户修改（修改前检查唯一性） |
| `username` | TEXT UNIQUE | 显示昵称 |
| `password_hash` | TEXT | PBKDF2 哈希结果（含 salt 和迭代次数） |
| `avatar` | TEXT | 头像图片相对路径，可为空 |
| `bio` | TEXT | 个人简介，可为空 |
| `created_at` | INTEGER | 创建时间戳 |
| `updated_at` | INTEGER | 更新时间戳 |

### 6.2 sessions（会话表）

| 字段 | 类型 | 说明 |
|---|---|---|
| `sid` | TEXT PRIMARY KEY | 随机 session id |
| `uid` | TEXT | 关联用户 |
| `expires_at` | INTEGER | 过期时间戳 |
| `remember` | INTEGER | 是否为 remember-me 会话（0/1） |

### 6.3 bookmarks（书签表）

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PRIMARY KEY | 自增 ID |
| `uid` | TEXT | 所属用户 |
| `title_encrypted` | BLOB | 加密后的标题 |
| `url_encrypted` | BLOB | 加密后的 URL |
| `icon` | TEXT | 图标 URL 或相对路径，可为空 |
| `category` | TEXT | 分类名称，默认 "常用" |
| `sort_order` | INTEGER | 同一分类内的排序号 |
| `created_at` | INTEGER | 创建时间戳 |

### 6.4 posts（动态/笔记表）

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PRIMARY KEY | 自增 ID |
| `uid` | TEXT | 发布用户 |
| `content_encrypted` | BLOB | 加密后的正文 |
| `images_json` | TEXT | 图片路径 JSON 数组（明文） |
| `created_at` | INTEGER | 创建时间戳 |
| `updated_at` | INTEGER | 更新时间戳 |

## 7. GUI 设计

### 7.1 启动窗口

首次启动或数据库未解锁时显示：

- 数据库密码输入框（带显示/隐藏切换）
- 「记住密码」复选框
- 「自动启动服务」复选框
- 「自动打开浏览器」复选框
- 「开机自启 GUI」复选框（Windows）
- 「启动服务」按钮

### 7.2 服务运行窗口

服务启动后显示：

- 当前绑定地址与端口（可点击复制）
- 服务状态（运行中/已停止）
- 「打开浏览器」按钮
- 「停止服务」按钮
- 「重新配置」按钮（返回启动窗口）
- 访问日志简要显示区

### 7.3 配置持久化

- 配置文件：`data/config.ini`
- 保存项：端口、绑定地址、三个自动选项、是否记住密码、Base64 编码后的数据库密码（见安全章节说明）。
- 不保存：用户登录密码、session id。

### 7.4 CLI 模式（无图形界面）

当系统没有图形环境（如 Linux 服务器、Termux、Docker、SSH 远程主机）时，支持命令行直接启动：

```bash
python main.py --cli \
  --host 0.0.0.0 \
  --port 8080 \
  --db-password "your_db_password" \
  --auto-open-browser false
```

参数说明：

| 参数 | 说明 |
|---|---|
| `--cli` | 强制使用命令行模式，不启动 tkinter GUI |
| `--host` | 绑定地址：`127.0.0.1`、`0.0.0.0`、`::` |
| `--port` | 监听端口 |
| `--db-password` | 数据库解锁密码；也可通过环境变量 `PHS_DB_PASSWORD` 传入 |
| `--data-dir` | 自定义数据目录，默认使用项目目录下的 `data/` |
| `--auto-open-browser` | 是否自动打开浏览器 |

CLI 模式下：
- 不依赖 `tkinter`，任何装有 Python 的系统都能运行。
- 配置优先从命令行参数读取，其次从 `--data-dir` 下的 `config.ini` 读取。
- 日志直接输出到控制台。

## 8. Web 页面设计

### 8.1 未登录态：登录/注册页

- Tab 切换登录/注册
- 登录：user_id / 密码 / 记住我
- 注册：user_id / 用户名 / 密码 / 确认密码
- 自动跳转：若存在有效 session cookie 或 remember-me cookie，自动进入主页

### 8.2 登录态：个人主页

布局从上到下：

1. **顶部导航栏**
   - 左侧：展开/折叠书签栏按钮
   - 右侧：用户头像下拉（个人设置 / 退出登录）

2. **书签区**
   - 默认折叠为一行（前 N 个常用）
   - 点击展开显示全部书签（多行，按分类分组）
   - 编辑模式下支持拖拽排序、添加/删除/修改
   - 每个书签：图标 + 标题，点击新标签页打开

3. **发布区**
   - 文本输入框（多行）
   - 多图片上传（限制单张大小、总数量）
   - 「发布」按钮

4. **动态流**
   - 按时间倒序排列
   - 每条动态：头像、用户名、时间、正文、图片网格、删除按钮（仅自己）
   - 移动端自适应单列

### 8.3 个人设置页

- 修改 user_id（检查唯一性）
- 修改用户名
- 修改头像
- 修改个人简介
- 修改密码（需要旧密码）

## 9. API 接口设计

### 9.1 认证相关

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/register` | 注册 |
| POST | `/api/login` | 登录，设置 session cookie |
| POST | `/api/logout` | 退出登录，清除 cookie |
| GET | `/api/me` | 获取当前登录用户信息 |

### 9.2 书签相关

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/bookmarks` | 获取当前用户书签列表 |
| POST | `/api/bookmarks` | 新增书签 |
| PUT | `/api/bookmarks/{id}` | 修改书签 |
| DELETE | `/api/bookmarks/{id}` | 删除书签 |
| POST | `/api/bookmarks/reorder` | 批量更新排序 |

### 9.3 动态相关

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/posts` | 获取当前用户动态流（可分页） |
| POST | `/api/posts` | 发布动态（含图片上传） |
| DELETE | `/api/posts/{id}` | 删除自己的动态 |

### 9.4 用户相关

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/users/{uid}` | 获取公开用户信息 |
| PUT | `/api/users/{uid}` | 修改当前用户资料 |
| PUT | `/api/users/{uid}/password` | 修改密码 |
| POST | `/api/upload/avatar` | 上传头像 |

### 9.5 静态资源

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 返回 `static/index.html` |
| GET | `/static/*` | 返回静态文件 |
| GET | `/data/images/*` | 返回用户上传图片（需登录） |

## 10. 安全设计

### 10.1 用户密码

- 使用 `hashlib.pbkdf2_hmac('sha256', password, salt, 600000)` 生成 32 字节哈希 [1]。
- 数据库存储格式：`pbkdf2_sha256$600000$<salt_hex>$<hash_hex>`。
- 这是 OWASP 当前对 PBKDF2-SHA256 的推荐参数 [1]。

### 10.2 数据库字段加密

- 用户在 GUI 启动服务时输入「数据库密码」。
- 通过 PBKDF2 从该密码派生 32 字节加密密钥 `KEK`。
- 对每个待加密字段：
  1. 生成随机 16 字节 nonce。
  2. 使用 `HMAC(KEK, nonce || counter)` 生成密钥流，与明文 XOR。
  3. 计算 `HMAC(KEK, ciphertext)` 作为认证标签。
  4. 存储：`nonce || ciphertext || tag`。
- 解密时先验证 tag，再 XOR 还原。
- 加密范围：书签 title/url、帖子 content。
- 图片文件本身不加密。

### 10.3 Session 与 Cookie

- Session id 使用 `secrets.token_urlsafe(32)` 生成。
- Cookie 设置：
  - `HttpOnly`：防止 XSS 窃取 session
  - `SameSite=Lax`：防止 CSRF
  - `Path=/`
  - 有效期与 session 表一致
- Remember-me token：随机 32 字节，存储于数据库，与 session 关联，有效期 30 天。

### 10.4 配置文件中记住密码

- 勾选「记住密码」后，将数据库密码以 Base64 编码存入 `data/config.ini`。
- **安全提示**：此方式仅用于个人可信环境，配置文件被拷贝即可还原密码。
- 若用户不勾选，每次启动 GUI 需手动输入。

### 10.5 输入校验

- 所有写接口校验 Content-Type、字段长度、图片大小与格式。
- 文件上传限制扩展名（jpg/jpeg/png/gif/webp）和大小。
- user_id 限制字母、数字、下划线、连字符，长度 3-32。

## 11. 跨平台与部署

### 11.1 可移植性设计要点

- **路径统一使用 `pathlib.Path`**：所有文件/数据库路径拼接都通过 `pathlib` 完成，避免 Windows 反斜杠与 Linux 正斜杠差异。
- **数据目录可配置**：默认数据放在项目目录 `data/`，可通过 `--data-dir` 或环境变量 `PHS_DATA_DIR` 指定到其他位置（便于 Docker 挂载、多版本共存）。
- **零第三方依赖检查**：启动时检测 `tkinter` 是否可用，不可用则自动降级为 CLI 模式并给出提示。
- **数据库迁移友好**：所有表创建使用 `IF NOT EXISTS`，后续加字段通过版本化迁移脚本完成，不破坏旧数据。
- **配置与数据分离**：`config.ini` 与 `site.db`、`images/` 同处 `data/` 目录，备份时只需复制该目录。

### 11.2 Windows

**方式一：源码直接运行**

```powershell
# 确保 Python 3.11+ 已安装
python main.py
```

**方式二：开机自启 GUI**

- GUI 勾选「开机自启 GUI」后，程序在 `shell:startup` 目录创建快捷方式。
- 用户登录 Windows 后自动弹出 GUI，若同时勾选了「自动启动服务」和「记住密码」，则自动启动 HTTP 服务并打开浏览器。

**方式三：作为后台服务运行（无界面）**

```powershell
python main.py --cli --host 0.0.0.0 --port 8080 --db-password "your_password"
```

**方式四：NSSM 包装为 Windows Service（可选）**

如需服务器重启后无人值守运行，可用 NSSM 将 CLI 命令注册为系统服务：

```powershell
nssm install PersonalHomepage "C:\Python311\python.exe" "C:\app\main.py --cli --host 0.0.0.0 --port 80 --db-password your_password"
nssm start PersonalHomepage
```

### 11.3 Linux / macOS

**方式一：源码直接运行**

```bash
python3 main.py
```

**方式二：CLI 后台运行**

```bash
python3 main.py --cli --host 0.0.0.0 --port 8080 --db-password "$DB_PASS" --data-dir /var/lib/phs
```

**方式三：systemd 服务（推荐用于长期运行）**

创建 `/etc/systemd/system/phs.service`：

```ini
[Unit]
Description=Personal Homepage Server
After=network.target

[Service]
Type=simple
User=phs
Group=phs
WorkingDirectory=/opt/phs
Environment="PHS_DB_PASSWORD=your_password"
Environment="PHS_DATA_DIR=/var/lib/phs"
ExecStart=/usr/bin/python3 /opt/phs/main.py --cli --host 0.0.0.0 --port 8080
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

启用并启动：

```bash
sudo systemctl daemon-reload
sudo systemctl enable phs
sudo systemctl start phs
```

**方式四：桌面环境开机自启**

创建 `~/.config/autostart/phs.desktop`：

```ini
[Desktop Entry]
Type=Application
Name=PersonalHomepage
Exec=python3 /opt/phs/main.py
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
```

### 11.4 Android（Termux）

Termux 通常没有图形环境，因此主要使用 CLI 模式。

```bash
# 安装 Python
pkg install python

# 克隆或拷贝项目到 Termux
cd ~/personal-homepage-server

# 启动服务（绑定 0.0.0.0 才能在手机浏览器访问）
python main.py --cli --host 0.0.0.0 --port 8080 --db-password "your_password"
```

访问方式：
- 本机浏览器：`http://127.0.0.1:8080`
- 同一局域网其他设备：`http://<手机IP>:8080`

**Termux 后台保活建议**：
- 使用 `termux-wake-lock` 保持 CPU 唤醒。
- 配合 Termux:Boot 插件实现开机启动脚本。

### 11.5 Docker（可选，便于服务器部署）

虽然项目本身零依赖，但提供 Dockerfile 可以方便地在 NAS、VPS、树莓派上部署。

**Dockerfile 示例**：

```dockerfile
FROM python:3.11-slim
WORKDIR /app
COPY . /app
ENV PHS_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080
CMD ["python", "main.py", "--cli", "--host", "0.0.0.0", "--port", "8080"]
```

**运行**：

```bash
docker build -t personal-homepage-server .
docker run -d \
  --name phs \
  -p 8080:8080 \
  -v /host/data:/data \
  -e PHS_DB_PASSWORD=your_password \
  personal-homepage-server
```

### 11.6 IPv6 / 公网

- GUI 或 CLI 提供绑定地址选项：`127.0.0.1`、`0.0.0.0`、`::`。
- 选择 `::` 时启用 IPv6 双栈监听（如系统支持）。
- **强烈建议**：公网部署时前置 Nginx/Caddy 并提供 HTTPS，不要直接使用 `http.server` 暴露于公网。
- 反向代理示例（Nginx）：

```nginx
server {
    listen 443 ssl http2;
    server_name your.domain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### 11.7 备份与迁移

- **备份**：复制 `data/` 目录到安全位置（包含 `config.ini`、`site.db`、`images/`）。
- **迁移**：在新机器上安装 Python，拷贝项目源码和 `data/` 目录，启动即可。
- **升级**：保留 `data/` 目录，替换源码文件；数据库迁移脚本会自动升级表结构。

## 12. 未来扩展（本次不做）

- Markdown 支持
- 评论/点赞
- 多主题切换
- 图片压缩与缩略图
- 数据导入/导出
- 移动端 App

## 13. 参考项目

- `bastienwirtz/homer`：极简导航页、YAML 配置、分组与搜索、PWA [2]
- `hslr-s/sun-panel`：NAS 导航面板、内外网模式切换、多账号隔离、可视化拖拽布局 [3]

---

## Sources

1. OWASP Password Storage Cheat Sheet - PBKDF2 with HMAC-SHA-256, 600,000+ iterations. https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet
2. bastienwirtz/homer GitHub repository. https://github.com/bastienwirtz/homer
3. hslr-s/sun-panel GitHub repository. https://github.com/hslr-s/sun-panel
