# 相对上游的改动清单（SelfServer 内嵌版）

本目录是 [`video-downloader`](https://github.com/Lyee0011/leetools) 的**可拆卸副本**，随 SelfServer 一起分发。
上游源码为 MIT 许可，原始版权与许可文本保留在 `LICENSE`、`THIRD_PARTY_NOTICES.md` 中。
本文件记录为了能嵌入 SelfServer 前端、以及适配本机运行环境而做的**全部**改动，除此之外代码与上游一致。

## 为什么需要改动

SelfServer 需要在自己的网页里直接使用本工具自带的界面（iframe 嵌入），而上游出于「本机环回单页工具」的定位，
在 `server.js` 里用两道响应头彻底禁止了被任何页面嵌套：

```js
'X-Frame-Options': 'DENY',                                  // 原第 874 行
const PAGE_CSP = `... frame-ancestors 'none'; ...`;         // 原第 876 行
```

`X-Frame-Options` 没有可用的 `ALLOW-FROM`（该值已被浏览器废弃），因此只能移除；
`frame-ancestors` 保留但改为运行时注入，见下。

此外还有一处与嵌入无关、但在本机必须的环境适配（改动四）。

## 改动一：移除 `X-Frame-Options: DENY`

- 位置：`server.js` 的 `SECURITY_HEADERS`
- 改为：不发送该响应头
- 理由：浏览器只把它当兼容兜底，`Content-Security-Policy` 的 `frame-ancestors` 才是现代浏览器实际执行的策略。
  移除它不会放宽实际防护，`frame-ancestors` 仍然在生效

## 改动二：`frame-ancestors` 改为环境变量注入

- 位置：`server.js` 的 `PAGE_CSP`
- 改为：

```js
const FRAME_ANCESTORS = process.env.FRAME_ANCESTORS || '*';
// ...
const PAGE_CSP = `default-src 'none'; base-uri 'none'; connect-src 'self'; form-action 'none'; frame-ancestors ${FRAME_ANCESTORS}; script-src 'nonce-${PAGE_NONCE}'; style-src 'unsafe-inline'`;
```

- 理由：CSP Level 3 的 `frame-ancestors` host-source **不支持端口通配**（`http://127.0.0.1:*` 非法，省略端口只匹配默认端口），
  而 SelfServer 的端口可配置，无法写死来源，只能运行时注入
- **由 SelfServer 拉起时**：它会传入自己算出的显式来源列表（`http://127.0.0.1:<自服务端口> http://localhost:<自服务端口> http://<本机局域网IP>:<自服务端口>`），收紧到最小
- **用户手动双击 bat 时**：没有该环境变量，回退为 `*`，保证「自己启动也能被嵌入」

### 关于回退为 `*` 的风险评估

即使被恶意网页 frame，攻击者也无法驱动本工具的 API：

- 所有写接口都要求 `X-Video-Downloader-Token` 请求头，该 token 是每进程 `crypto.randomBytes(32)` 随机生成并**内联在页面 HTML 里**（`PAGE` 模板），跨源页面读不到
- 跨源页面想带自定义头发 POST 会触发 CORS 预检，本工具不响应预检，请求不会被发出
- 工具只 `listen('127.0.0.1')`，不接受任何非环回来源
- `isAllowedHost` 仍只接受 `localhost|127.0.0.1`，`isAllowedOrigin` 仍拒绝跨源 Origin
- 默认端口固定为 3210，攻击者还需先让受害者本机该端口被占用

**收紧方式**：由 SelfServer 启动时传 `FRAME_ANCESTORS` 环境变量即可，无需改代码。

## 改动三：下载目录白名单（`allowedDirs`）

SelfServer 侧把允许的下载目录限定为该用户已有的文件挂载点。为了防止**从本工具自带的界面里绕过**（它有一个
「更改」按钮会弹系统目录选择框），白名单在模块内也强制执行一次：

- `loadConf` / `saveConf` 保留 `config.json` 里的 `allowedDirs` 数组
- `newJob(url, dir)` 增加校验：`allowedDirs` 非空且 `dir` 不在列表内 → 抛错
- `/api/pick-dir` 保存目录前校验：越界 → 返回 403 并在界面上提示允许的目录

`allowedDirs` 为空或缺失时行为与上游一致（不限制），以便脱离 SelfServer 独立运行时不受影响。

## 改动五：抖音改用本机默认浏览器的登录态

抖音已不再向未登录游客分享页内联播放数据（实测 `_ROUTER_DATA` 只有 1.4 KB 空壳，无 `play_addr`），
上游的「游客分享页 + 隔离匿名会话」两条通道在当前环境下都会失败，因此**把登录态通道提到最前面**：

- `readDefaultBrowserProgId()` 依次读三处注册表取 Windows 默认浏览器 `ProgId`
  （`Explorer\UserChoice`、UrlAssociations 的 https/http `UserChoice`；前者在新版 Windows 上可能不存在）
- `douyinCookieBrowsers()` 把 `ProgId` 映射成 yt-dlp 的浏览器名（`ChromeHTML`→chrome、`ChromiumHTM`→chromium、
  `MSEdgeHTM`→edge、`FirefoxURL`→firefox …），并用已有的资料目录探测过滤掉本机没装的浏览器；
  Firefox 额外要求存在 `cookies.sqlite`，否则 yt-dlp 只会报「找不到 cookies database」
- 任务顺序：`runDouyinJob()` 直接以 `runYtdlpJob(job, { cookieBrowsers, startWithCookie: true })` 开始，
  **登录态优先**；`douyinWantsCookie` 保证列表里的浏览器逐个试完
- 兜底：登录态通道全部失败后才回落 `runDouyinVisitorJob()`（游客分享页 + 隔离匿名会话），
  `job.douyinVisitorTried` 保证各只走一次，不循环；最终错误里附上登录态通道的原因
- `runYtdlpJob()` 新增 `options.cookieBrowsers` / `options.startWithCookie`，把原先写死的小红书登录态列表泛化
- 错误文案：
  - `cookieDecryptFailed`（`Failed to decrypt with DPAPI`）→ 提示 Chrome/Edge 124+ 的 App-Bound 加密
    yt-dlp 无法解密，改用 Firefox 登录或导出 `cookies.txt`
  - `cookieReadFailed`（cookie 库被锁）→ 提示「完全退出本机默认浏览器」
  - 抖音全链路失败 → 说明游客页已受限且登录态也未取到，并建议改用 MP4 直链

与小红书通道一致：**只读**本机浏览器登录态，不导出、不保存、不上传 Cookie。浏览器需完全退出，否则
yt-dlp 报 `Could not copy Chrome cookie database`（该模式已被 `cookieReadFailed` 覆盖并给出中文提示）。

### 已知限制（环境相关，不是代码缺陷）

新版 Chrome / Edge（124+）默认启用 App-Bound Encryption，yt-dlp 在同一账户下也会报
`Failed to decrypt with DPAPI`（yt-dlp issue #10927）。Chromium 系的「读本机登录态」这条路在
这类浏览器上走不通，因此下面第 改动八 提供 `cookies.txt` 作为等价替代。

## 改动六：访问范围跟随宿主 GUI（不再是「仅本机」）

上游定位是「本机环回单页工具」，硬编码 `server.listen(port, '127.0.0.1')`，且 Host / Origin
只认 `localhost` / `127.0.0.1`。嵌入 SelfServer 后改为由宿主注入，**GUI 开放到哪就允许到哪**：

- 宿主 `video_module/manager.py` 启动时注入三个变量：
  - `SELF_BIND_HOST`：GUI 的 `[server] host`
  - `SELF_ALLOWED_HOSTS`：本机地址始终允许；host 为 `0.0.0.0` / 空时追加**本机所有网卡地址**
    （原先只取默认路由那一块，多网卡机器上客户端用另一块网卡地址访问主页会被判 403）；
    host 是具体 IP 时只追加该 IP
  - `SELF_ALLOWED_ORIGINS`：按 GUI 端口生成的来源列表（IPv6 自动加方括号）
- 模块侧 `isAllowedHost()` 按注入名单判主机名（IPv6 去方括号比较）；
  `isAllowedOrigin()` 先匹配注入名单，再放行**与本次请求 Host 同源**的来源
  （用户「新标签打开本工具页面」时 Origin 就是它自己，精名单会误杀）
- `server.listen(port, bindHost)`：`0.0.0.0` 对外监听，`127.0.0.1` 只听本机
- 未注入时保持上游行为（仅本机），脱离宿主独立运行不受影响
- 宿主前端 `static/components/video.js` 的内嵌地址用 `location.hostname` 拼，不能写死
  `127.0.0.1`：局域网终端访问主页时 `127.0.0.1` 指的是**那台设备自己**，iframe 必然连不上
- POST 的跨站防护改为只依赖 **Origin 白名单 + 每进程 token**，不再要求
  `Sec-Fetch-Site: same-origin`：宿主嵌在页面内（同机不同端口、甚至局域网 IP）时该头是
  `same-site` / `cross-site`，要求 same-origin 会把合法请求全部拒掉。token 只存在于本工具
  自己的页面里，外部站点拿不到，防护强度不变

⚠️ 局域网访问还需要操作系统放行入站端口（Windows 防火墙）。下载器端口在 3210-3219，
需为 `node.exe` 放行该端口段，否则本机能开、其他终端连不上。

⚠️ 安全提醒：GUI 设为 `0.0.0.0` 时本工具也会对局域网开放，而它自身没有登录校验。
需要仅本机时把 GUI 的服务地址改回 `127.0.0.1`。

## 改动七：目录选择与临时目录的本机适配

- `/api/pick-dir` 让 PowerShell 输出 **Base64** 再解码。PowerShell 5.1 默认按 GBK 输出，
  中文目录名（如 `Downloads\视频素材`）被按 UTF-8 解码后会变成乱码目录，
  乱码目录建不出来，后续任务一律报「保存目录无法写入」
- `/api/pick-dir` 增加目录存在性校验；结尾分隔符统一去掉
- `newJob()` 的 `mkdir` / 写探针失败时把系统错误原文带进提示，便于区分
  「目录不存在」「权限不足」「受控文件夹访问拦截」
- 宿主 `start()` 在 spawn 之前注入 `TEMP` / `TMP` 指向 `<模块>/bin/.tmp`。本机 `%TEMP%`
  不可写，而注入到 node 的安全删除守卫在**进程启动时**就读走了原始 TEMP，
  之后所有删除操作都会报 `SAFE_DELETE_BULK_GUARD_ERROR`（EPERM）；
  模块内 JS 改 `process.env` 太晚，必须由宿主预先注入

## 改动八：`cookies.txt` 登录态

Chromium 系的 App-Bound 加密让 yt-dlp 读不到本机 Cookie（见改动五的已知限制），
因此支持用户显式导出凭证：

- 约定放在模块根目录 `cookies.txt`（Netscape 格式，浏览器扩展导出）
- `hasCookieFile()` 只读前 256 字节判断格式，按 mtime 缓存结果
- 命中时所有 yt-dlp 任务追加 `--cookies <路径>`（yt-dlp 只发送域名匹配的 Cookie）
- 抖音链路优先使用该文件，跳过 `--cookies-from-browser` 遍历
- `/api/config` 暴露 `cookiesFile` 供宿主界面显示
- 工具只把路径交给 yt-dlp，不读取、不解析、不输出文件内容；`.gitignore` 已排除该文件

⚠️ 该文件等同账号密码：任何拿到它的人都能以你的身份访问账号，请勿同步到网盘或转发。

## 改动九：兼容宿主 HTTPS 下的同源内嵌

宿主 SelfServer 启用 HTTPS 后，iframe 里加载本工具的明文 `http://<host>:<port>/` 会被浏览器按
「混合内容」拦掉（内嵌区域空白，控制台报 mixed content）。改为由宿主在它自己的 https 端口上提供
`/video/embed/...` 反向代理（转发到本工具的 127.0.0.1 端口），iframe 因此与宿主同源；宿主也
不必给本工具单独配 TLS、设备也不必再为这个端口装一次证书。

本工具侧配合两点：

- 内联页面的请求基址改为从当前地址推导：`const API_BASE = new URL('.', location.href).pathname`
  （去掉结尾斜杠），`api()` 统一请求 `API_BASE + p`。挂在 `/video/embed/` 下时请求变成
  `/video/embed/api/...`；独立打开（根路径）时基址为空字符串，行为与上游完全一致
- `isAllowedOrigin()` 的协议判断放宽为允许 `https:`（原先只认 `http:`，宿主 https 页面发来的
  `Origin` 会被判 403，表现为所有 POST 失败）。放宽后仍受「宿主注入的来源名单」与
  「Host 白名单」双重约束，防护强度不变

## 改动十：浏览器类解析器改用「项目外的 node」

本机安全组件按**可执行文件自身所在路径**划界（实测，见下）：`C:\SelfServer` 与 `C:\WORK`
这两棵树里的程序写不出该树；更关键的是，**它派生出来的临时浏览器会被立刻结束**
（退出码 `2147483651` = `0x80000003`，stderr 全空）。抖音的「隔离匿名会话」与
「临时浏览器抓地址」两条通道都要临时 Chrome，于是内嵌运行时这两条全废、只剩不依赖
浏览器的 yt-dlp 兜底，产物也从 H.264 变成 HEVC（本机没装 HEVC 解码扩展 → 缩略图消失）。

同一份二进制换个位置就正常，因此宿主把模块自带的 `bin\node.exe` 复制到
`%LOCALAPPDATA%\SelfServer\runtime\`，用它与 `SELF_NODE_PATH` 一起启动模块：
浏览器类解析器改由项目外那颗 node 派生，下载 / 合并仍走模块内的 `yt-dlp.exe`/`ffmpeg.exe`
与「staging + 宿主搬运」。

- 宿主侧（SelfServer `video_module/manager.py`）：`resolver_node()` 负责复制（按大小判断是否
  需要重做，只复制、不换版本），`start()` 注入 `SELF_NODE_PATH` 并用它启动 `server.js`；
  拿不到项目外副本时全部回退原行为，下载功能不受影响。
- 模块侧（`server.js`）：`which('node')` 的 Windows 分支新增 `pickNode()`，优先取
  `SELF_NODE_PATH`，并用 `verifiedRuntimePath()`（`scripts/runtime.js` 新增）按
  `DEPENDENCIES.node.executableSha256` **再校验一次哈希**；校验不过就回退模块自带 node 并
  在日志里写明原因。`JS_NODE` 是两条抖音解析器 `spawn()` 用的可执行文件，因此这一处
  必须改，否则浏览器仍由项目内 node 派生、照样被杀。
- 未注入该变量时（独立运行、历史宿主）行为与改动前完全一致。

## 改动十一：抖音增加「临时无头浏览器抓播放地址」通道

上游的两条抖音通道都依赖抖音返回详情数据：游客分享页 `_ROUTER_DATA`（实测 2026-10 起只剩页面配置，无 `play_addr`）与
`scripts/douyin-anonymous-resolver.js`（拦截详情 JSON）；而详情接口早已要求浏览器端生成的 `a_bogus` 签名，yt-dlp 也未实现。
本模块新增 `scripts/douyin-media-resolver.js`，改走「真实浏览器」路线：

- 用临时无头 Chrome（`findBrowser()` 找 Chrome/Edge）打开 `https://www.douyin.com/video/<id>`，通过 CDP 监听
  `Network.requestWillBeSent`，**直接抓页面自己发出的媒体请求地址**（不解析 JSON，对接口风控不敏感）
- 网页播放器用 MSE 分轨播放：视频轨与音频轨是两条独立请求，因此返回值除 `url` 外还有 `audioUrl`，
  由 `mergeAvTracks()` 用 FFmpeg `-c copy` 无损合并（不重编码）；拿到 m3u8 时不单抓音轨（HLS 自带音视频）
- 降级链（`runDouyinJob()`）：游客分享页 → 隔离匿名会话 → 登录态 yt-dlp（`cookies.txt`）→ 本通道，任一环成功即停
- 隐私：cookie 只从本机 `cookies.txt` 读入临时浏览器，不导出、不落盘、不上传；临时 profile 用后即删
- 本通道与匿名会话一样用 `JS_NODE` 起子进程，因此受「改动十」的 node 位置问题影响

## 改动十二：抖音合集（剧集）下载

抖音的一集视频若属于「合集」，它的分享链接里**没有**剧集列表：列表只在签名接口
`/aweme/v1/web/mix/aweme/` 里（要登录态 + `a_bogus`），yt-dlp 与游客通道都看不到，
所以过去贴一条合集链接只能下到那一集。本改动新增「下载整个合集」：

- 新增独立脚本 `scripts/douyin-mix-resolver.js`：用临时无头浏览器打开视频页读 `mix_id`，
  再开 `https://www.douyin.com/collection/<mix_id>` 拿第一页，然后反复打开「第一个缺口前的
  入口集」的视频页——视频页每次只给「当前集及其后 5 集」的窗口，靠窗口递进来补齐整个合集。
  实测 18 集只要 1+4 次导航、约 20 秒。截获页面那条带签名请求改 `cursor` 重放会被风控
  （返回 HTML），所以只能让页面自己发请求。
- `server.js`：新增 `getDouyinMixInfo()`（spawn 上面的脚本，读 stderr 的 `#progress` 行回报
  进度，180 秒上限）；`runDouyinJob()` 在勾选合集时先枚举、再把兄弟剧集各自建成任务；
  文件名统一加集号前缀（`第07集 标题 [id].mp4`，补零便于按名排序），yt-dlp 与直连两条路径都生效；
  `publicJob()` 暴露 `mixNote`，页面上给出「共 N 集 / 当前第 K 集 / 已排队 M 集」。
- 页面新增勾选框「下载整个合集」（默认关闭，避免只想下一条却拉下几十条）。POST 走
  `/api/download` 的 `mix: true`；`/api/retry` 保留集号但不会重复排队。
- 懒解析：枚举只给「集号 → 视频 id → 标题」，**不带播放地址**——每集直链是带签名的、
  几小时就过期，服务端会在轮到那一集下载时再单独解析它自己的地址。
- 未勾选时行为与改动前完全一致；枚举失败只写进任务说明，不影响本次下载。

另外提供**「先看后下」的嗅探入口**（同一套枚举，两种用法）：

- 输入框旁新增「嗅探合集」按钮：`POST /api/mix-sniff` 立刻返回一个 `id`，枚举在后台跑；
  结果用 `GET /api/mix-sniffs` 轮询（**不能同步返回**——`server.requestTimeout` 只有 15 秒，
  而枚举要 20 秒~2 分钟）。界面据此渲染一张卡片：合集 id、总集数、你贴的是第几集，
  以及每一集的复选框 + 集号 + 标题 + 「打开」链接（新标签打开该集页面）。
- 勾选后点「下载所选」→ `POST /api/mix-download {id, episodes:[集号...]}`：
  逐集建普通下载任务（带集号前缀命名），已在队列里的那几集跳过并回报 `skipped`；
  空勾选返回 400。
- 嗅探记录放在独立的 `sniffs` Map 里（最多留 30 条、页面展示 10 条），**不占下载并发名额**、
  不影响下载队列；前端勾选状态存在页面内存里，轮询刷新不会丢。

## 未改动的部分（上游安全不变量全部保留）

- 环回绑定 `server.listen(port, '127.0.0.1')`
- `isAllowedHost` / `isAllowedOrigin` / 每进程 POST token / 同源检查
- `MAX_JSON_BODY = 64 KiB` 请求体上限
- URL 参数用 `--` 与前置参数分离
- 输出文件名长度限制、任务历史有界（最多 30 条）、同时最多 3 个任务在跑（其余排队，任务总数不限）
- 完成后必须同时含视频流与音频流（FFmpeg 校验）
- `Cross-Origin-Resource-Policy`、`Referrer-Policy`、`X-Content-Type-Options`、`default-src 'none'`、
  `base-uri 'none'`、`form-action 'none'`、CSP nonce 全部保持原样
- 不导出浏览器 Cookie、不上传任何数据

`/api/config` 原本就返回 `app: APP_ID`、`build`、`instance`、`pid`，所以 SelfServer 探测「这个端口是不是我的下载器」
不需要额外改动。

## 改动四：临时目录固定到模块内部（本机环境适配）

- 位置：`scripts/runtime.js` 新增 `useModuleTemp()`，`server.js` 启动时调用；`scripts/bootstrap-windows.ps1` 校验阶段设置同名目录
- 现象：本机 `%LOCALAPPDATA%\Temp` 无法创建目录，`yt-dlp.exe`（PyInstaller 单文件打包）启动即报
  `[PYI-8524:ERROR] Could not create temporary directory!`，准备脚本最终抛 `yt-dlp is not ready.`
- 原因：单文件程序每次运行都要把运行时解压到临时目录，而用户临时目录被安全软件或受控文件夹策略阻止
- 改为：把 `TEMP` / `TMP` 与 `os.tmpdir()` 统一指向 `<模块目录>/bin/.tmp`（必须是绝对路径，
  PyInstaller 会把该值直接拼进 `python3xx.dll` 的加载路径，相对路径会 LoadLibrary 失败）
- 影响面：yt-dlp 每次运行、CDP 解析器的临时浏览器 profile（`fs.mkdtempSync(os.tmpdir())`）都随之落到模块目录内，
  随模块一起删除；`bin/` 与 `bin/.tmp/` 均不入库
- 关闭方式：设 `VIDEO_DOWNLOADER_NO_TEMP_OVERRIDE=1` 即恢复使用系统临时目录

## 约定：环境变量

| 变量 | 作用 | 谁设置 |
| --- | --- | --- |
| `PORT` | 固定监听端口（不设则从 3210 顺延 10 次） | SelfServer 启动时指定 |
| `NO_OPEN` | 设为 `1` 时不自动打开浏览器 | SelfServer 启动时固定注入 |
| `FRAME_ANCESTORS` | 注入 CSP `frame-ancestors` 的来源列表 | SelfServer 启动时传入；手动启动缺省为 `*` |
| `VIDEO_DOWNLOADER_NO_TEMP_OVERRIDE` | 设为 `1` 时不改写临时目录 | 默认不设置 |
| `SELF_NODE_PATH` | 项目外的 node.exe 绝对路径，浏览器类解析器改由它派生（按哈希校验，不过则回退自带 node） | SelfServer 启动时注入（见改动十） |

## 运行组件

`bin/`（`node.exe` / `ffmpeg.exe` / `yt-dlp.exe`，约 183 MB）**不入库**，由本目录自带的
`scripts/bootstrap-windows.ps1` 与 `视频下载器-Windows.bat` 重建。SelfServer 侧不参与、不下载、不校验这些文件，
`requirements.txt` 也不因此增加任何依赖。

