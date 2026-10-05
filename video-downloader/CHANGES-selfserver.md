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

## 未改动的部分（上游安全不变量全部保留）

- 环回绑定 `server.listen(port, '127.0.0.1')`
- `isAllowedHost` / `isAllowedOrigin` / 每进程 POST token / 同源检查
- `MAX_JSON_BODY = 64 KiB` 请求体上限
- URL 参数用 `--` 与前置参数分离
- 输出文件名长度限制、任务历史有界（最多 30 条）、并发上限 3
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

## 运行组件

`bin/`（`node.exe` / `ffmpeg.exe` / `yt-dlp.exe`，约 183 MB）**不入库**，由本目录自带的
`scripts/bootstrap-windows.ps1` 与 `视频下载器-Windows.bat` 重建。SelfServer 侧不参与、不下载、不校验这些文件，
`requirements.txt` 也不因此增加任何依赖。

