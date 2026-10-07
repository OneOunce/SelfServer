#!/usr/bin/env node
/*
 * 视频下载器 · 单文件本地小工具
 * 贴链接(B站/YouTube/凡 yt-dlp 支持的站) → 选保存位置 → 下载,带实时进度。
 * Windows 启动脚本自动下载并校验 Node.js、yt-dlp 和 FFmpeg。
 * 只监听 127.0.0.1。分享源码启动包，不复制个人配置或运行目录(见 README)。
 */
'use strict';
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { once } = require('events');
const { finished } = require('stream/promises');
const { StringDecoder } = require('string_decoder');
const { verifiedRuntime, verifiedRuntimePath, useModuleTemp } = require('./scripts/runtime');
const yangshipin = require('./scripts/yangshipin');
const { describeDownloadError } = require('./scripts/download-errors');
const browserDiscovery = require('./scripts/browser-resolver');
const bilibiliDownload = require('./scripts/bilibili-download');

// Must run before any resolver spawns a child process: yt-dlp.exe is a
// single-file build that unpacks itself into the temp folder on every run.
const MODULE_TEMP = useModuleTemp(__dirname);

const CONF_PATH = path.join(__dirname, 'config.json');
const DEFAULT_DIR = path.join(os.homedir(), 'Downloads', '视频素材');
const APP_ID = 'shinewood-video-downloader';
const BUNDLED_BIN = path.join(__dirname, 'bin');
const DEPENDENCIES = require('./dependencies.windows.json');
const INSTANCE_ID = crypto.createHash('sha256').update(path.resolve(__dirname).toLowerCase()).digest('hex').slice(0, 12);
const BUILD_ID = crypto.createHash('sha256').update([
  'server.js', 'scripts/yangshipin.js', 'scripts/download-errors.js', 'scripts/douyin-anonymous-resolver.js', 'scripts/browser-resolver.js', 'scripts/runtime.js', 'dependencies.windows.json',
  'scripts/bilibili-download.js', 'scripts/yt-dlp-plugins/leetools/yt_dlp_plugins/extractor/leetools_bilibili.py',
].map(file => file + '\0' + fs.readFileSync(path.join(__dirname, file), 'utf8')).join('\0')).digest('hex').slice(0, 12);
const API_TOKEN = crypto.randomBytes(32).toString('base64url');
// 每次进程启动都会换 API_TOKEN，宿主据此判断内嵌页面是否已过期（需要重新载入）
const BOOT_ID = crypto.randomBytes(4).toString('hex');
const PAGE_NONCE = crypto.randomBytes(18).toString('base64url');
const MAX_JSON_BODY = 64 * 1024;
const DOUYIN_ANONYMOUS_RESOLVER = path.join(__dirname, 'scripts', 'douyin-anonymous-resolver.js');

// ── 环境探测 ──
const IS_WIN = process.platform === 'win32';
// 宿主注入的「项目外 node」。本机安全组件按可执行文件所在路径划界：位于项目目录内的
// 程序写不出该目录，它派生出来的临时浏览器（CDP 解析器）还会被立刻结束（退出码
// 0x80000003），抖音的匿名会话 / 浏览器通道因此全废、只剩不依赖浏览器的 yt-dlp。
// 宿主会把同一份 node.exe 复制到项目外并用它启动本模块，这里再校验一次哈希，
// 浏览器类解析器改由它派生。未注入或校验不过时行为与之前完全一致。
const EXTERNAL_NODE = String(process.env.SELF_NODE_PATH || '');
function pickNode() {
  if (EXTERNAL_NODE) {
    const verified = verifiedRuntimePath(EXTERNAL_NODE, DEPENDENCIES.node.executableSha256);
    if (verified) {
      console.log(`[node] 浏览器类解析器使用项目外 node：${verified}`);
      return verified;
    }
    console.log(`[node] SELF_NODE_PATH 校验未通过，回退模块自带 node：${EXTERNAL_NODE}`);
  }
  return verifiedRuntime(__dirname, 'node.exe', DEPENDENCIES.node.executableSha256);
}
function which(bin) {
  if (IS_WIN) {
    if (bin === 'node') return pickNode();
    return verifiedRuntime(__dirname, bin + '.exe', DEPENDENCIES.ffmpeg.sha256);
  }
  // 优先系统安装版(pip/brew 形式,冷启动秒开);没有再用自带 bundled(PyInstaller 打包版功能相同,但每次运行要解压自己、冷启动慢)
  const cands = [`/opt/homebrew/bin/${bin}`, `/usr/local/bin/${bin}`, `/usr/bin/${bin}`, bin];
  for (const c of cands) {
    try { const r = spawnSync(c, ['--version'], { timeout: 6000 }); if (!r.error && r.status !== null) return c; } catch {}  // ffmpeg --version 退出码可能非0,能跑即算有
  }
  const bundled = path.join(BUNDLED_BIN, bin);
  try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch {}
  return null;
}
const FFMPEG = which('ffmpeg');
const JS_NODE = which('node');

function extractUrl(value) {
  const m = String(value || '').match(/https?:\/\/[^\s<>"'，。！？；、）)\]】}>》」』]+/i);
  return m ? m[0].replace(/[，。！？；、,)\]}>]+$/g, '') : '';
}

function inspectMedia(file) {
  if (!FFMPEG || !file || !fs.existsSync(file)) return { video: false, audio: false };
  const r = spawnSync(FFMPEG, ['-hide_banner', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,mpegts,avi,flv,ogg', '-i', file,
    '-map', '0:v:0', '-map', '0:a:0', '-t', '0', '-f', 'null', '-'], { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const text = String(r.stderr || '') + String(r.stdout || '');
  return { video: r.status === 0 && !r.error, audio: r.status === 0 && !r.error, container: text.match(/Input #0, (.+?), from /)?.[1] || '' };
}

async function finishVideoJob(job) {
  // 只在「没有搬运通道」时要求最终文件已经落在目标目录里。
  // 宿主模式下产物故意先落在 bin\.tmp\staging，搬运由 relayToHost 交给宿主完成，
  // 宿主要求源必须在 staging 内、目标必须在挂载点内；此处再按 job.dir 判一次，
  // 等于把设计好的两段式流程判成越界——B 站 / YouTube 任务会必然失败。
  if (!RELAY_URL && job.dir && job.file && fs.existsSync(job.file)) {
    const relative = path.relative(fs.realpathSync(job.dir), fs.realpathSync(job.file));
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw new Error('最终文件不在指定保存目录内');
  }
  let streams = inspectMedia(job.file);
  if (!streams.video || !streams.audio) throw new Error(!fs.existsSync(job.file) ? '下载结束但没有找到最终视频' : '最终文件缺少画面或声音');
  // Without a bundled ffprobe, yt-dlp may leave HLS transport streams named .mp4.
  // Remux only that case, preserving the original until the replacement is verified.
  if (streams.container === 'mpegts' && path.extname(job.file).toLowerCase() === '.mp4') {
    job.phase = '整理 MP4 格式';
    const temp = job.file + '.' + crypto.randomBytes(6).toString('hex') + '.remux.mp4';
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-n', '-i', job.file,
          '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', temp],
        { windowsHide: true, stdio: 'ignore', timeout: 180000 });
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error('整理 MP4 失败，原下载文件已保留')));
      });
      streams = inspectMedia(temp);
      if (!streams.video || !streams.audio || !streams.container.includes('mp4')) throw new Error('整理后的 MP4 校验失败，原下载文件已保留');
      fs.renameSync(temp, job.file);
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  }
  job.status = 'done'; job.pct = 100; job.merging = false; job.phase = '完成';
}

// Windows 固定使用启动脚本按清单校验的 yt-dlp.exe，避免残留 zipapp 抢占引擎。
// 非 Windows 保留 python3 + zipapp 的快速启动路径。
function findPython310() {
  for (const c of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python3', '/usr/bin/python3']) {
    try { const r = spawnSync(c, ['-c', 'import sys;print(1 if sys.version_info>=(3,10) else 0)'], { encoding: 'utf8', timeout: 5000 }); if (r.stdout && r.stdout.trim() === '1') return c; } catch {}
  }
  return null;
}
const ZIPAPP = path.join(__dirname, 'bin', 'yt-dlp.pyz');
const ONEFILE = path.join(__dirname, 'bin', IS_WIN ? 'yt-dlp.exe' : 'yt-dlp');
const PY310 = IS_WIN ? null : findPython310();
let YTDLP_CMD = null;   // [可执行, ...前置参数]
if (!IS_WIN && PY310 && fs.existsSync(ZIPAPP)) YTDLP_CMD = [PY310, ZIPAPP];
else if (IS_WIN) { const executable = verifiedRuntime(__dirname, 'yt-dlp.exe', DEPENDENCIES.ytDlp.sha256); if (executable) YTDLP_CMD = [executable]; }
else if (fs.existsSync(ONEFILE)) YTDLP_CMD = [ONEFILE];

let ACTIVE_PROXY = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
const PROXY_CANDIDATES = [
  { port: 7897, scheme: 'http' }, // Clash Verge 常用 mixed-port
  { port: 7890, scheme: 'http' },
  { port: 10809, scheme: 'http' },
  { port: 7891, scheme: 'socks5' },
  { port: 10808, scheme: 'socks5' },
  { port: 1080, scheme: 'socks5' },
];
function detectProxy(cb) {
  if (ACTIVE_PROXY) return cb(ACTIVE_PROXY);
  const net = require('net');
  let index = 0;
  const tryNext = () => {
    if (index >= PROXY_CANDIDATES.length) return cb('');
    const candidate = PROXY_CANDIDATES[index++];
    let settled = false;
    const finish = (found) => {
      if (settled) return;
      settled = true;
      if (found) cb(`${candidate.scheme}://127.0.0.1:${candidate.port}`);
      else tryNext();
    };
    const s = net.connect({ host: '127.0.0.1', port: candidate.port, timeout: 500 });
    s.on('connect', () => { s.destroy(); finish(true); });
    s.on('error', () => finish(false));
    s.on('timeout', () => { s.destroy(); finish(false); });
  };
  tryNext();
}

// ── 配置 ──
function loadConf() { try { const value = JSON.parse(fs.readFileSync(CONF_PATH, 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; } catch { return {}; } }
function saveConf(c) {
  const temp = CONF_PATH + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try { fs.writeFileSync(temp, JSON.stringify(c, null, 2), { flag: 'wx' }); fs.renameSync(temp, CONF_PATH); }
  finally { try { fs.unlinkSync(temp); } catch {} }
}
let conf = loadConf();
// SelfServer 内嵌版：下载目录白名单。非空时只允许列表内的目录，由宿主项目写入。
// 数组本身可变，宿主改动 config.json 后由 reloadConf() 就地刷新，无需重启服务。
const ALLOWED_DIRS = [];
reloadConf();

// 归一化并重新载入磁盘配置。宿主（SelfServer）在运行中改写 config.json 的
// 下载目录或白名单时，靠这里让运行中的实例立刻看到新值。
function reloadConf() {
  conf = loadConf();
  if (IS_WIN && typeof conf.dir === 'string') {
    conf.dir = conf.dir.replace(/%([^%]+)%/g, (all, name) => process.env[name] || all);
  }
  if (typeof conf.dir !== 'string' || !path.isAbsolute(conf.dir) || (IS_WIN && /^\/Users\//i.test(conf.dir))) conf.dir = DEFAULT_DIR;
  ALLOWED_DIRS.length = 0;
  if (Array.isArray(conf.allowedDirs)) {
    for (const d of conf.allowedDirs) {
      if (typeof d === 'string' && path.isAbsolute(d)) ALLOWED_DIRS.push(path.resolve(d));
    }
  }
  return conf;
}

// 当前进程能否写入下载目录。宿主（Python）与本模块可能运行在不同身份下，
// ACL 与「受控文件夹访问」对二者判定不同，因此必须由本模块自己探测。
// 结果缓存 30 秒，避免 /api/config 的高频轮询频繁创建文件。
// 启动时清理过期残留：超过 2 小时的 staging 目录多半是中断的任务留下的
function cleanupStaleStaging() {
  const root = path.join(__dirname, 'bin', '.tmp', 'staging');
  let names = [];
  try { names = fs.readdirSync(root); } catch { return; }
  const deadline = Date.now() - 2 * 60 * 60 * 1000;
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (fs.statSync(dir).mtimeMs < deadline) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 清理失败不影响启动 */ }
  }
}
cleanupStaleStaging();

const dirWritableCache = { at: 0, ok: true };
function dirWritable() {
  if (!conf.dir) return false;
  const now = Date.now();
  if (now - dirWritableCache.at < 30000) return dirWritableCache.ok;
  const probe = path.join(conf.dir, '.write-probe-' + process.pid);
  let ok = false;
  try { fs.writeFileSync(probe, '', { flag: 'wx' }); ok = true; } catch { ok = false; }
  try { if (ok) fs.unlinkSync(probe); } catch { /* 删除受限不影响写入判定 */ }
  dirWritableCache.at = now;
  dirWritableCache.ok = ok;
  return ok;
}

function isDirAllowed(dir) {
  if (!ALLOWED_DIRS.length) return true;               // 未配置白名单：与上游行为一致，不限制
  const raw = String(dir || '');
  if (!raw) return false;
  // Windows 路径大小写不敏感，且 path.resolve 不改大小写，比较前统一小写
  const key = p => (IS_WIN ? p.toLowerCase() : p);
  const target = key(path.resolve(raw));
  return ALLOWED_DIRS.some(base => {
    const b = key(base);
    return target === b || target.startsWith(b + path.sep);
  });
}

// ── 下载任务 ──
const jobs = new Map(); // id -> {id,url,name,pct,speed,eta,status,err,file,dir}
const DOUYIN_MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36';

function isDouyinUrl(value) {
  try {
    return /(^|\.)douyin\.com$|(^|\.)iesdouyin\.com$/i.test(new URL(value).hostname);
  } catch {
    return false;
  }
}

function isDouyinMediaUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'www.douyin.com'
      || host === 'aweme.snssdk.com'
      || host.endsWith('.douyinvod.com')
      || host.endsWith('.byteimg.com')
      || host.endsWith('.douyin.com');
  } catch {
    return false;
  }
}

function isYouTubeUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

function isXiaohongshuUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'xhslink.com' || host.endsWith('.xhslink.com')
      || host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com');
  } catch {
    return false;
  }
}

function findXiaohongshuCookieBrowsers() {
  if (!IS_WIN) return [];
  const local = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';
  const candidates = [
    ['chrome', path.join(local, 'Google', 'Chrome', 'User Data')],
    ['edge', path.join(local, 'Microsoft', 'Edge', 'User Data')],
    ['brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    ['vivaldi', path.join(local, 'Vivaldi', 'User Data')],
    ['chromium', path.join(local, 'Chromium', 'User Data')],
    ['opera', path.join(roaming, 'Opera Software', 'Opera Stable')],
    ['firefox', path.join(roaming, 'Mozilla', 'Firefox', 'Profiles')],
  ];
  return candidates.filter(([, profile]) => profile && fs.existsSync(profile)).map(([browser]) => browser);
}

const XHS_COOKIE_BROWSERS = findXiaohongshuCookieBrowsers();

// ── 平台与下载通道 ──
// 链接进来先认平台，再按「该平台配置的通道」下载。配置存在 config.json 的
// platformChannels 里（页面切换即写盘、重启仍生效），前端只负责显示与切换。
// 每个平台可选的通道 = auto + 通用两条 + 该平台专属通道；auto 仍是原来的逐级降级。
const PLATFORMS = [
  { id: 'douyin', name: '抖音', test: (url) => isDouyinUrl(url) },
  { id: 'bilibili', name: 'B 站', test: (url) => bilibiliDownload.isBilibiliUrl(url) },
  { id: 'xiaohongshu', name: '小红书', test: (url) => isXiaohongshuUrl(url) },
  { id: 'yangshipin', name: '央视频', test: (url) => yangshipin.isYangshipinUrl(url) },
  { id: 'youtube', name: 'YouTube', test: (url) => isYouTubeUrl(url) },
  { id: 'general', name: '其它站点', test: () => true },
];

const CHANNELS = [
  { id: 'auto', label: '自动（按站点依次降级）', sites: [] },
  { id: 'douyin-visitor', label: '游客分享页（上游主路径）', sites: ['douyin'] },
  { id: 'douyin-anonymous', label: '隔离匿名临时会话（H.264）', sites: ['douyin'] },
  { id: 'douyin-cookie', label: '登录态 yt-dlp（cookies.txt）', sites: ['douyin'] },
  { id: 'douyin-browser', label: '临时浏览器抓播放地址', sites: ['douyin'] },
  { id: 'xhs-public', label: '公开通道（不带登录态）', sites: ['xiaohongshu'] },
  { id: 'xhs-cookie', label: '登录态（读本机浏览器 Cookie）', sites: ['xiaohongshu'] },
  { id: 'yangshipin', label: '专用通道（央视频接口）', sites: ['yangshipin'] },
  { id: 'ytdlp', label: 'yt-dlp（通用引擎）', sites: ['any'] },
  { id: 'browser-discovery', label: '临时浏览器识别网页资源', sites: ['any'] },
];

function channelById(id) {
  return CHANNELS.find((item) => item.id === String(id || '')) || null;
}

// 认平台：拿到的第一个命中的就是它，general 永远兜底
function platformOf(url) {
  for (const platform of PLATFORMS) {
    try { if (platform.test(url)) return platform; } catch {}
  }
  return PLATFORMS[PLATFORMS.length - 1];
}

// 某平台能选的通道：不限站点的（auto）+ 通用两条 + 该平台专属
function channelsFor(platformId) {
  return CHANNELS.filter((item) => !item.sites.length
    || item.sites.includes('any')
    || item.sites.includes(platformId));
}

function channelAllowed(platformId, channelId) {
  return !!channelById(channelId) && channelsFor(platformId).some((item) => item.id === String(channelId));
}

// 各平台当前生效的通道。配置缺省或被改成不可用的值，一律回落 auto。
function platformChannels() {
  const saved = conf && typeof conf.platformChannels === 'object' && conf.platformChannels ? conf.platformChannels : {};
  const result = {};
  for (const platform of PLATFORMS) {
    const picked = String(saved[platform.id] || 'auto');
    result[platform.id] = channelAllowed(platform.id, picked) ? picked : 'auto';
  }
  return result;
}

// ── cookies.txt：用户显式提供的登录态 ──
// 约定放在模块根目录，格式为 Netscape cookies.txt（浏览器扩展导出）。
// 有了它就不必再折腾 --cookies-from-browser：Chromium 124+ 的 App-Bound 加密
// 让 yt-dlp 读不到本机 cookie，而扩展导出的是明文文件。
// 工具只把路径交给 yt-dlp，不读取、不解析、不上传文件内容。
const COOKIES_FILE = path.join(__dirname, 'cookies.txt');
const cookieFileCache = { mtime: 0, ok: false };

// 为本次运行准备一份 cookie 副本。
// yt-dlp 退出时会把 cookie jar 写回 --cookies 指定的文件（cookies.py save）。用户放进来的
// cookies.txt 若被编辑器占用、被杀毒软件临时锁定，或同时有第二个实例在写，保存就会抛
// PermissionError；这个异常未被 yt-dlp 捕获，整个进程以退出码 1 结束——哪怕视频早就下载、
// 合并、落盘完毕，界面却只显示「退出码 1」，成品被留在临时目录里搬不回去。
// 改用每任务独立的副本：原文件只读不动，写回落在副本上，用完即删。
function prepareCookieRun(jobId) {
  if (!hasCookieFile()) return '';
  const copy = path.join(__dirname, 'bin', '.tmp', `cookies-run-${jobId}.txt`);
  try {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(COOKIES_FILE, copy);
    return copy;
  } catch (error) {
    // 复制失败就退回原文件：宁可可能撞上写入失败，也不能让登录态功能整个失效
    console.log(`[cookie] 副本创建失败（${error.message}），改用原文件`);
    return COOKIES_FILE;
  }
}

function hasCookieFile() {
  let stat;
  try { stat = fs.statSync(COOKIES_FILE); } catch { return false; }
  if (!stat.isFile()) return false;
  if (stat.mtimeMs === cookieFileCache.mtime) return cookieFileCache.ok;
  let head = '';
  let fd = null;
  try {
    fd = fs.openSync(COOKIES_FILE, 'r');
    const buf = Buffer.alloc(256);
    const read = fs.readSync(fd, buf, 0, 256, 0);
    head = buf.slice(0, read).toString('utf8');
  } catch { return false; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
  // Netscape 文件要么以标识注释开头，要么每行含制表符分隔的 7 个字段
  const ok = /Netscape HTTP Cookie File/i.test(head) || head.includes('\t');
  cookieFileCache.mtime = stat.mtimeMs;
  cookieFileCache.ok = ok;
  return ok;
}

// ── 抖音：本机默认浏览器的登录态 ──
// 抖音已不再向未登录游客分享页内联播放数据，只能借本机浏览器的登录态。
// 优先用 Windows 设置里的默认浏览器，再按 Chrome / Edge / Firefox 兜底。
const BROWSER_PROGID_MAP = {
  chromehtml: 'chrome',
  chromiumhtm: 'chromium',
  msedgehtm: 'edge',
  msedge: 'edge',
  firefoxurl: 'firefox',
  operas: 'opera',
  opstable: 'opera',
  operahtml: 'opera',
  bravehtml: 'brave',
  vivaldihtm: 'vivaldi',
  yandexbrowser: 'yandex',
};

// 读 Windows 记录的默认浏览器 ProgId。标准位置在部分系统上不存在，
// 因此再查 UrlAssociations 下的 http/https 两处。
function readDefaultBrowserProgId() {
  if (!IS_WIN) return '';
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\UserChoice',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice',
  ];
  for (const key of keys) {
    try {
      const result = spawnSync('reg', ['query', key, '/v', 'ProgId'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const matched = String(result.stdout || '').match(/ProgId\s+REG_SZ\s+(\S+)/i);
      if (matched) return matched[1];
    } catch { /* 换下一个位置 */ }
  }
  return '';
}

let douyinCookieBrowsersCache = null;
function douyinCookieBrowsers() {
  if (douyinCookieBrowsersCache) return douyinCookieBrowsersCache;
  const list = [];
  const mapped = BROWSER_PROGID_MAP[readDefaultBrowserProgId().split('.')[0].toLowerCase()];
  if (mapped) list.push(mapped);
  for (const browser of ['chrome', 'edge', 'firefox']) {
    if (!list.includes(browser)) list.push(browser);
  }
  // 只保留本机确实装了资料目录的浏览器，避免 yt-dlp 报「找不到浏览器」
  const installed = findXiaohongshuCookieBrowsers();
  douyinCookieBrowsersCache = list.filter((browser) => installed.includes(browser) && hasCookieSource(browser));
  return douyinCookieBrowsersCache;
}

// Firefox 的 Profiles 目录可能存在却没有 cookies.sqlite（装过又卸过、或只剩空壳），
// 此时 yt-dlp 只会报「找不到 cookies database」，白跑一趟。
function hasCookieSource(browser) {
  if (browser !== 'firefox') return true;
  const roaming = process.env.APPDATA || '';
  if (!roaming) return false;
  const dir = path.join(roaming, 'Mozilla', 'Firefox', 'Profiles');
  try {
    return fs.readdirSync(dir).some((name) => {
      const profile = path.join(dir, name);
      return fs.statSync(profile).isDirectory() && fs.existsSync(path.join(profile, 'cookies.sqlite'));
    });
  } catch { return false; }
}

function safeFileName(value) {
  const cleaned = String(value || '抖音视频')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  return (cleaned || '抖音视频').slice(0, 80);
}

function findDouyinItem(value, id) {
  if (!value || typeof value !== 'object') return null;
  if (String(value.aweme_id || '') === String(id) && value.video) return value;
  for (const child of Object.values(value)) {
    const found = findDouyinItem(child, id);
    if (found) return found;
  }
  return null;
}

async function fetchText(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': DOUYIN_MOBILE_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    });
    if (!response.ok) throw new Error(`页面请求失败（HTTP ${response.status}）`);
    return { url: response.url, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveXiaohongshuUrl(value) {
  if (!isXiaohongshuUrl(value)) return value;
  let host = '';
  try { host = new URL(value).hostname.toLowerCase(); } catch { return value; }
  if (host !== 'xhslink.com' && !host.endsWith('.xhslink.com')) return value;
  const resolved = await fetchText(value, 20000);
  return isXiaohongshuUrl(resolved.url) ? resolved.url : value;
}

function extractDouyinVideoId(value) {
  const text = String(value || '');
  const pathId = text.match(/\/(?:video|note)\/(\d{15,25})(?:[/?#]|$)/i)?.[1];
  if (pathId) return pathId;
  try {
    const parsed = new URL(text);
    for (const key of ['modal_id', 'aweme_id', 'item_id', 'item_ids']) {
      const candidate = String(parsed.searchParams.get(key) || '').match(/^\d{15,25}$/)?.[0];
      if (candidate) return candidate;
    }
  } catch {}
  return '';
}

async function getDouyinVideoInfo(originalUrl) {
  let id = extractDouyinVideoId(originalUrl);
  if (!id) {
    const resolved = await fetchText(originalUrl);
    id = extractDouyinVideoId(resolved.url)
      || resolved.text.match(/"(?:aweme_id|itemId)"\s*:\s*"(\d{15,25})"/i)?.[1]
      || '';
  }
  if (!id) throw new Error('没有从抖音链接中识别出视频编号');
  try {
    const share = await fetchText(`https://www.iesdouyin.com/share/video/${id}/`);
    const routerJson = share.text.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/)?.[1];
    if (!routerJson) throw new Error('抖音游客页面没有返回视频数据');
    let data;
    try { data = JSON.parse(routerJson); } catch { throw new Error('抖音游客页面数据解析失败'); }
    const item = findDouyinItem(data, id);
    const videoId = item?.video?.play_addr?.uri;
    if (!item || !videoId) throw new Error('抖音游客页面暂未提供这个视频的播放地址');

    return {
      id,
      title: safeFileName(item.desc),
      url: `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(videoId)}&ratio=1080p&line=0`,
      userAgent: DOUYIN_MOBILE_UA,
      referer: 'https://www.iesdouyin.com/',
    };
  } catch (error) {
    error.douyinVideoId = id;
    throw error;
  }
}

function cancelResolver(child) {
  if (child.connected) { try { child.send('cancel', () => {}); } catch {} }
  else { try { child.kill(); } catch {} }
  const kill = setTimeout(() => { if (child.exitCode === null) { try { child.kill(); } catch {} } }, 15000);
  kill.unref();
}

function getDouyinAnonymousVideoInfo(id) {
  return new Promise((resolve, reject) => {
    if (!JS_NODE || !fs.existsSync(DOUYIN_ANONYMOUS_RESOLVER)) {
      return reject(new Error('匿名临时会话组件不可用'));
    }
    const args = [DOUYIN_ANONYMOUS_RESOLVER, String(id)];
    if (ACTIVE_PROXY) args.push(ACTIVE_PROXY);
    const child = spawn(JS_NODE, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, NO_COLOR: '1' } });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      cancelResolver(child);
      finish(new Error('匿名临时会话解析超时'));
    }, 45000);
    child.stdout.on('data', (data) => {
      stdout += data.toString('utf8');
      if (stdout.length > 1024 * 1024) {
        cancelResolver(child);
        finish(new Error('匿名临时会话返回数据异常'));
      }
    });
    child.stderr.on('data', (data) => { stderr = (stderr + data.toString('utf8')).slice(-600); });
    child.on('error', (error) => finish(new Error(`匿名临时会话启动失败：${error.message}`)));
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) return finish(new Error(stderr.trim() || '匿名临时会话没有取得播放地址'));
      try {
        const data = JSON.parse(stdout);
        if (String(data.id) !== String(id) || !isDouyinMediaUrl(data.url)) throw new Error('返回的视频信息不匹配');
        finish(null, {
          id: String(id),
          title: safeFileName(data.title),
          url: data.url,
          userAgent: String(data.userAgent || DOUYIN_MOBILE_UA),
          referer: String(data.referer || 'https://www.douyin.com/'),
        });
      } catch (error) {
        finish(new Error(`匿名临时会话数据无效：${error.message}`));
      }
    });
  });
}

function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  if (bytesPerSecond >= 1024 * 1024) return `${(bytesPerSecond / 1024 / 1024).toFixed(1)}MiB/s`;
  return `${Math.round(bytesPerSecond / 1024)}KiB/s`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const rounded = Math.ceil(seconds);
  const minutes = Math.floor(rounded / 60);
  return `${String(minutes).padStart(2, '0')}:${String(rounded % 60).padStart(2, '0')}`;
}

async function saveDouyinVideo(job, videoUrl, partFile, requestHeaders = {}, kind = 'video', progress) {
  // progress: [起始百分比, 结束百分比]。分轨下载时把总进度分段，避免两轨共用
  // 同一个 0-100 造成「进度条满了却失败」的错觉
  const range = Array.isArray(progress) ? progress : [0, 99.5];
  const mapPct = (value) => range[0] + ((range[1] - range[0]) * (Number(value) || 0)) / 100;
  if (!isDouyinMediaUrl(videoUrl)) throw new Error('抖音播放地址未通过安全检查');
  const controller = new AbortController();
  let idleTimer;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(), 30000);
  };
  resetIdleTimer();
  let response;
  try {
    response = await fetch(videoUrl, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': requestHeaders.userAgent || DOUYIN_MOBILE_UA,
        Referer: requestHeaders.referer || 'https://www.iesdouyin.com/',
      },
    });
    if (!response.ok) throw new Error(`视频请求失败（HTTP ${response.status}）`);
    const contentType = String(response.headers.get('content-type') || '');
    // 视频轨要 video/*，音频轨（media-audio-*）是 audio/mp4
    const typeOk = kind === 'audio' ? /^(?:video|audio)\//i.test(contentType) : /^video\//i.test(contentType);
    if (!typeOk) throw new Error(`抖音返回的内容不是${kind === 'audio' ? '音频' : '视频'}（${contentType || '未知类型'}）`);
    if (!response.body) throw new Error('抖音没有返回视频数据');

    const total = Number(response.headers.get('content-length')) || 0;
    const output = fs.createWriteStream(partFile, { flags: 'wx' });
    const outputFinished = finished(output);
    let received = 0;
    let sampleBytes = 0;
    let sampleTime = Date.now();
    try {
      for await (const chunk of response.body) {
        resetIdleTimer();
        received += chunk.length;
        if (!output.write(chunk)) await Promise.race([once(output, 'drain'), outputFinished]);
        const now = Date.now();
        if (now - sampleTime >= 500) {
          const speed = (received - sampleBytes) * 1000 / (now - sampleTime);
          job.speed = formatSpeed(speed);
          job.pct = total ? mapPct(Math.min(99.5, received * 100 / total)) : range[0];
          job.eta = total && speed > 0 ? formatEta((total - received) / speed) : '';
          sampleBytes = received;
          sampleTime = now;
        }
      }
      output.end();
      await outputFinished;
    } catch (error) {
      output.destroy();
      try { await outputFinished; } catch {}
      throw error;
    }
    if (!received || (total && received !== total)) throw new Error('视频文件接收不完整');
  } finally {
    clearTimeout(idleTimer);
  }
}

// 抖音：游客分享页已限制访问，因此优先用本机默认浏览器的登录态，
// 登录态通道彻底失败后才回落到游客页 + 隔离匿名会话（各只走一次，不循环）。
// ── 抖音：带登录态的临时浏览器抓播放地址（内嵌版新增）──
// yt-dlp 的抖音提取器缺 a_bogus 签名实现，只能靠真实浏览器拿到媒体请求地址。
const DOUYIN_MEDIA_RESOLVER = path.join(__dirname, 'scripts', 'douyin-media-resolver.js');
const DOUYIN_MIX_RESOLVER = path.join(__dirname, 'scripts', 'douyin-mix-resolver.js');

function getDouyinMediaInfo(id) {
  return new Promise((resolve, reject) => {
    if (!JS_NODE || !fs.existsSync(DOUYIN_MEDIA_RESOLVER)) {
      return reject(new Error('临时浏览器组件不可用'));
    }
    const args = [DOUYIN_MEDIA_RESOLVER, String(id), hasCookieFile() ? COOKIES_FILE : '', ACTIVE_PROXY || ''];
    const child = spawn(JS_NODE, args, {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => { cancelResolver(child); finish(new Error('临时浏览器抓取播放地址超时')); }, 70000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data) => { stdout += data.toString('utf8'); });
    child.stderr.on('data', (data) => { stderr = (stderr + data.toString('utf8')).slice(-600); });
    child.on('error', (error) => finish(new Error(`临时浏览器启动失败：${error.message}`)));
    // 注意：子进程的 'exit' 比 'close' 先触发，且正常完成时 code=0。
    // 这里只记日志，绝不 settle —— 否则会把成功的抓取误判为失败；
    // 真正的异常退出（非 0 退出码）由下面的 'close' 分支处理。
    child.on('exit', (code) => {
      if (code !== 0) console.log(`[douyin-media] resolver 异常退出 code=${code} stderr=${stderr.trim() || '(空)'}`);
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        // 原始 stderr 写进宿主日志：出错时能看清是哪一步、哪句话触发的
        console.log(`[douyin-media] exit=${code} stderr=${stderr.trim() || '(空)'}`);
        return finish(new Error(stderr.trim() || '临时浏览器没有抓到播放地址'));
      }
      try {
        const data = JSON.parse(stdout);
        if (String(data.id) !== String(id) || !isDouyinMediaUrl(data.url)) throw new Error('返回的播放地址无效');
        finish(null, {
          id: String(id),
          title: safeFileName(data.title || '抖音视频'),
          url: data.url,
          audioUrl: isDouyinMediaUrl(data.audioUrl) ? String(data.audioUrl) : '',
          userAgent: String(data.userAgent || DOUYIN_MOBILE_UA),
          referer: String(data.referer || 'https://www.douyin.com/'),
        });
      } catch (error) {
        finish(new Error(`临时浏览器返回的数据无效：${error.message}`));
      }
    });
  });
}

// 枚举抖音合集（剧集）列表，走独立的 douyin-mix-resolver.js。只取「集号 → 视频 id → 标题」，
// 不带播放地址——每集直链是带签名的、几小时就过期，轮到那一集时再单独解析更稳。
function getDouyinMixInfo(id, onProgress) {
  return new Promise((resolve, reject) => {
    if (!JS_NODE || !fs.existsSync(DOUYIN_MIX_RESOLVER)) {
      return reject(new Error('临时浏览器组件不可用'));
    }
    const args = [DOUYIN_MIX_RESOLVER, String(id), hasCookieFile() ? COOKIES_FILE : '', ACTIVE_PROXY || ''];
    const child = spawn(JS_NODE, args, {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    let progressBuf = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    // 枚举要开 5 页左右，正常 1-2 分钟；给 3 分钟上限，超时即取消子进程
    const timer = setTimeout(() => { cancelResolver(child); finish(new Error('枚举合集剧集超时')); }, 180000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data) => { stdout += data.toString('utf8'); });
    child.stderr.on('data', (data) => {
      const text = data.toString('utf8');
      stderr = (stderr + text).slice(-600);
      if (typeof onProgress !== 'function') return;
      // 解析器用 `#progress <文案>` 回报进度，其余 stderr 当作错误信息留着
      progressBuf += text;
      const lines = progressBuf.split(/\r?\n/);
      progressBuf = lines.pop() || '';
      for (const line of lines) {
        const found = line.match(/^#progress\s+(.*)$/);
        if (found) onProgress(found[1]);
      }
    });
    child.on('error', (error) => finish(new Error(`临时浏览器启动失败：${error.message}`)));
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        console.log(`[douyin-mix] exit=${code} stderr=${stderr.trim() || '(空)'}`);
        return finish(new Error(stderr.trim() || '临时浏览器没有取到合集列表'));
      }
      try {
        const data = JSON.parse(stdout);
        const mixId = /^\d+$/.test(String(data.mixId || '')) ? String(data.mixId) : '';
        const episodes = Array.isArray(data.episodes) ? data.episodes
          .filter((item) => item && /^\d{15,25}$/.test(String(item.id || '')) && Number(item.episode) > 0)
          .map((item) => ({
            episode: Number(item.episode),
            id: String(item.id),
            title: safeFileName(item.title || `第${item.episode}集`),
          })) : [];
        finish(null, {
          id: String(id),
          mixId,
          total: episodes.length || Number(data.total) || 0,
          current: Number(data.current) || 0,
          episodes,
        });
      } catch (error) {
        finish(new Error(`合集数据无效：${error.message}`));
      }
    });
  });
}

function isDouyinMediaUrl(value) {
  const url = String(value || '');
  if (!/^https?:/i.test(url)) return false;
  if (/(?:^|\/\/|\.)douyinvod\.com|(?:^|\/\/|\.)bytecdn\.cn|(?:^|\/\/|\.)zjcdn\.com/i.test(url)) return true;
  return /\/aweme\/v1\/play\//i.test(url);
}

// 抖音的降级链（与上游一致起步，逐步兜底）：
//   1) 游客分享页 `_ROUTER_DATA`      —— 上游主路径，实测对不少视频仍然有效
//   2) 隔离匿名临时会话                —— 上游兜底
//   3) 登录态 yt-dlp（cookies.txt）    —— 抖音详情接口要 a_bogus 签名，yt-dlp 目前做不到
//   4) 临时浏览器抓媒体请求地址         —— 实测可用，能拿到 douyinvod CDN 的签名直链
async function runDouyinJob(job) {
  // 勾了「下载整个合集」：先枚举剧集（这一条会顺带拿到自己在合集里的集号），
  // 再把兄弟剧集排队；枚举失败只写进 note，不影响本次下载。
  if (job.downloadMix && !job.mixPrepared) await prepareDouyinMix(job);
  runDouyinVisitorChain(job).catch((error) => {
    if (job.douyinYtTried) { runDouyinViaBrowserWithReason(job, error); return; }
    job.douyinYtTried = true;
    job.visitorError = error.message;
    if (!hasCookieFile()) { runDouyinViaBrowserWithReason(job, error); return; }
    job.phase = '游客通道受限，改用登录态';
    job.err = '';
    runYtdlpJob(job, { douyinFallback: true, cookieBrowsers: [] });
  });
}

// 合集任务的文件名前缀：第 07 集（补零，按名称排序时不会 1、10、2 乱序）
function mixPrefix(job) {
  const index = Number(job && job.mixIndex);
  if (!index) return '';
  const width = Number(job && job.mixTotal) >= 100 ? 3 : 2;
  return `第${String(index).padStart(width, '0')}集 `;
}

async function prepareDouyinMix(job) {
  job.mixPrepared = true;
  const id = await resolveDouyinId(job.url);
  if (!id) { job.mixNote = '合集枚举失败：没能从链接里识别出视频编号'; return; }
  job.phase = '枚举合集剧集';
  try {
    const mix = await getDouyinMixInfo(id, (message) => { job.phase = `枚举合集剧集 · ${message}`; });
    if (!mix.mixId || !mix.episodes.length) { job.mixNote = '该视频不属于合集，按单条下载'; return; }
    const mine = mix.episodes.find((item) => item.id === id);
    if (mine) { job.mixIndex = mine.episode; job.mixTotal = mix.total; }
    let queued = 0;
    for (const item of mix.episodes) {
      if (item.id === id) continue;
      const url = `https://www.douyin.com/video/${item.id}`;
      let active = false;
      for (const other of jobs.values()) if (other.url === url && isActive(other)) { active = true; break; }
      if (active) continue;
      newJob(url, job.dir, { mixIndex: item.episode, mixTotal: mix.total });
      queued += 1;
    }
    const where = mine ? `当前第 ${mine.episode} 集` : '当前视频';
    job.mixNote = `该视频属于合集（共 ${mix.total} 集，${where}），已排队 ${queued} 集`;
  } catch (error) {
    job.mixNote = `合集枚举失败：${error.message}`.slice(0, 120);
    job.err = '';
  }
}

// 从任意抖音链接（含短链）解析出视频编号；解析器与嗅探都用它
async function resolveDouyinId(url) {
  const direct = extractDouyinVideoId(url);
  if (direct) return direct;
  try {
    const resolved = await fetchText(url);
    return extractDouyinVideoId(resolved.url)
      || String(resolved.text.match(/"(?:aweme_id|itemId)"\s*:\s*"(\d{15,25})"/i)?.[1] || '');
  } catch { return ''; }
}

// ── 合集嗅探 ──
// 「嗅探合集」是先看后下的入口：起一次枚举，把剧集列表挂在 sniffs 里让页面轮询，
// 用户勾完再调 /api/mix-download 逐集建任务。和下载任务分开存，不占并发名额。
const sniffs = new Map();

function publicSniff(record) {
  return {
    id: record.id, status: record.status, phase: record.phase, err: record.err, note: record.note,
    mixId: record.mixId, total: record.total, current: record.current, episodes: record.episodes,
  };
}

function sniffMix(url) {
  const id = crypto.randomBytes(5).toString('hex');
  const record = {
    id, url, status: 'running', phase: '识别抖音视频编号', err: '', note: '',
    mixId: '', total: 0, current: 0, episodes: [], t: Date.now(),
  };
  sniffs.set(id, record);
  // 只留最近的记录，避免长期运行把内存堆起来
  if (sniffs.size > 30) {
    [...sniffs.values()].sort((a, b) => a.t - b.t).slice(0, sniffs.size - 20).forEach((old) => sniffs.delete(old.id));
  }
  (async () => {
    try {
      const videoId = await resolveDouyinId(url);
      if (!videoId) throw new Error('没能从链接里识别出抖音视频编号');
      record.phase = '枚举合集剧集';
      const mix = await getDouyinMixInfo(videoId, (message) => { record.phase = `枚举合集剧集 · ${message}`; });
      if (!mix.mixId || !mix.episodes.length) {
        record.status = 'done'; record.phase = '完成'; record.note = '该视频不属于合集';
        return;
      }
      record.mixId = mix.mixId;
      record.total = mix.total;
      record.current = mix.current;
      record.episodes = mix.episodes.map((item) => ({
        episode: item.episode,
        title: item.title,
        url: `https://www.douyin.com/video/${item.id}`,
      }));
      record.status = 'done'; record.phase = '完成';
    } catch (error) {
      record.status = 'error';
      record.phase = '失败';
      record.err = (error && error.message) || '合集枚举失败';
    }
  })();
  return record;
}

async function runDouyinVisitorChain(job) {
  // 新一轮抓地址前清掉上一轮留下的通道原因。job 会被「再试一次」复用，
  // 不清的话旧的 cookieErrText / visitorError 会串进这次的状态与错误文案。
  job.cookieErrText = '';
  job.visitorError = '';
  job.phase = '获取抖音游客视频信息';
  let info;
  try {
    info = await getDouyinVideoInfo(job.url);
  } catch (visitorError) {
    const id = visitorError.douyinVideoId || extractDouyinVideoId(job.url);
    if (!id) throw visitorError;
    job.phase = '建立隔离匿名临时会话';
    try {
      info = await getDouyinAnonymousVideoInfo(id);
      job.note = '游客页受限，已自动使用隔离匿名临时会话';
    } catch (anonymousError) {
      throw new Error(`${visitorError.message}；${anonymousError.message}`);
    }
  }
  await saveDouyinToDir(job, info, '下载抖音视频（游客模式）');
}

function runDouyinViaBrowserWithReason(job, cause) {
  job.phase = '改用临时浏览器获取播放地址';
  job.err = '';
  const giveUp = (error) => {
    // 按实际尝试顺序标注每一段，用户能直接看出游客通道是否真的试过
    const parts = [];
    if (cause && cause.message) parts.push(`① 游客分享页/匿名会话：${cause.message}`);
    if (job.cookieErrText) parts.push(`② 登录态 yt-dlp：${job.cookieErrText}`);
    parts.push(`③ 临时浏览器抓地址：${error.message}`);
    finishDouyinError(job, new Error(parts.join('\n')));
  };
  runDouyinViaBrowser(job).catch((error) => {
    // 抖音对短时间内的重复自动化请求会限流（页面直接显示未登录）。
    // 换一个新的临时 profile、等 8 秒再试一次，多数情况能过。
    if ((job.browserTries || 0) >= 2) { giveUp(error); return; }
    job.browserTries = (job.browserTries || 0) + 1;
    console.log(`[douyin] 浏览器通道第 ${job.browserTries} 次尝试失败：${error.message}`);
    job.phase = `浏览器通道未取到地址，8 秒后重试（${job.browserTries}/2）`;
    job.note = `第 ${job.browserTries} 次未取到地址：${error.message}`.slice(0, 120);
    setTimeout(() => runDouyinViaBrowser(job).catch(giveUp), 8000);
  });
}

async function runDouyinViaBrowser(job) {
  const id = await resolveDouyinId(job.url);
  if (!id) throw new Error('没有从抖音链接中识别出视频编号');
  job.phase = '启动临时浏览器获取播放地址';
  const info = await getDouyinMediaInfo(id);
  job.note = '已通过临时浏览器取得播放地址';
  await saveDouyinToDir(job, info, '下载抖音视频（浏览器地址）');
}

async function runDouyinVisitorJob(job, cause) {
  if (job.douyinVisitorTried) {
    finishDouyinError(job, new Error(cause && cause.message
      ? cause.message
      : '抖音游客页已限制访问，临时浏览器与登录态通道都没能取到播放地址'));
    return;
  }
  job.douyinVisitorTried = true;
  job.phase = '游客页与匿名会话';
  job.err = '';
  await downloadDouyinDirect(job);
}

// 成品已完整落盘并通过音画校验，只是没能搬进目标目录。这不是下载失败：
// 任务转为「已暂存」，并把可直接取用的完整路径写进 note，避免用户白等一次重下。
function markStaged(job, productFile, cause) {
  job.status = 'staged';
  job.phase = '已完成，暂存在临时目录';
  job.pct = 100;
  job.speed = ''; job.eta = ''; job.merging = false;
  job.file = productFile;
  job.name = path.basename(productFile);
  job.err = '';
  const reason = (cause && (cause.message || cause)) || '未知原因';
  // 令牌失效 / 通道未放行是宿主侧改动后最常见的原因，明确告诉用户怎么救
  const hint = /令牌/.test(reason) ? '，搬运令牌在宿主重启后已失效，请停止后重新启动视频下载服务'
    : /未登录/.test(reason) ? '，搬运通道未放行，请先重启 SelfServer，再停止并启动视频下载服务'
      : '';
  job.note = `视频已完整下载并通过音画校验（${reason}${hint}）。未能自动放进目标目录，可直接取用：${productFile}`;
}

// 在临时目录里找这次视频已经合并好的成品。只认文件名里带同一个视频编号的文件，
// 找不到编号就宁可不给结论——把别的视频当成这次的成果，正是之前误报「下载失败」的根源。
function findStagedProduct(job) {
  // ① 任务自己知道的最终文件。yt-dlp 会在 [download] Destination 与 after_move 两个时机
  //    把它写进 job.file，B 站 / YouTube / 通用直链都走这条路，文件名是「标题 [id].mp4」，
  //    不带 -merged，所以必须在这里认。
  for (const file of [job.file].filter(Boolean)) {
    if (/-merged\.mp4$/i.test(file)) continue;   // 抖音的合并产物交给下面按编号匹配
    try {
      if (fs.statSync(file).size < 1024) continue;
      const streams = inspectMedia(file);
      if (streams.video && streams.audio) return file;
    } catch { /* 文件已被挪走或读不到，换下一个 */ }
  }
  // ② 抖音：文件名里带同一个视频编号的 -merged.mp4
  let id = '';
  try { id = extractDouyinVideoId(job.url) || ''; } catch { id = ''; }
  if (!id) return '';
  const dirs = [job.stageDir, job.dir && path.join(job.dir, '.视频下载器临时')].filter(Boolean);
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/-merged\.mp4$/i.test(name) || !name.includes(`[${id}]`)) continue;
      const file = path.join(dir, name);
      const streams = inspectMedia(file);
      if (streams.video && streams.audio) return file;
    }
  }
  return '';
}

function finishDouyinError(job, error) {
  // 关键：先看临时目录里有没有这次视频的成品。已经完整合并并通过校验的产物
  // 绝不能报「下载失败」——那会让用户以为白下了一次，实际文件就在磁盘上。
  const staged = findStagedProduct(job);
  if (staged) { markStaged(job, staged, error); return; }
  // 各通道的原因由调用方汇总（runDouyinViaBrowserWithReason 已经拼好 visitorError /
  // cookieErrText / 浏览器错误），这里只补超时与兜底文案，避免同一段话出现两次
  job.status = 'error';
  job.phase = '失败';
  const message = error.name === 'AbortError' ? '抖音请求超时，请重试' : (error.message || '抖音下载失败');
  // 失败时把残留位置说出来，否则用户看到「下载失败」却找不到已经下载的那几兆数据
  const leftover = (job.stageDir || path.join(job.dir, '.视频下载器临时'));
  job.err = message + (hasLeftover(leftover) ? `（已下载的部分文件保留在：${leftover}）` : '');
}

function hasLeftover(dir) {
  try { return fs.existsSync(dir) && fs.readdirSync(dir).length > 0; }
  catch { return false; }
}

async function downloadDouyinDirect(job) {
  const tempDir = path.join(job.dir, '.视频下载器临时');
  try {
    job.phase = '获取抖音游客视频信息';
    let info;
    try {
      info = await getDouyinVideoInfo(job.url);
    } catch (visitorError) {
      const id = visitorError.douyinVideoId || extractDouyinVideoId(job.url);
      if (!id) throw visitorError;
      job.phase = '建立隔离匿名临时会话';
      try {
        info = await getDouyinAnonymousVideoInfo(id);
        job.note = '游客页受限，已自动使用隔离匿名临时会话';
      } catch (anonymousError) {
        throw new Error(`${visitorError.message}；${anonymousError.message}`);
      }
    }
    await saveDouyinToDir(job, info, '下载抖音视频（游客模式）');
  } catch (error) {
    throw error;
  }
}

// 抖音网页播放器用 MSE 分轨播放，浏览器通道会分别拿到视频轨与音频轨，
// 两条轨各自下载后用 FFmpeg 无损合并（-c copy，不重编码）。
function mergeAvTracks(videoFile, audioFile, outFile) {
  return new Promise((resolve, reject) => {
    if (!FFMPEG) { reject(new Error('缺少 FFmpeg，无法合并音视频')); return; }
    const args = ['-y', '-i', videoFile, '-i', audioFile, '-c', 'copy',
      '-map', '0:v:0', '-map', '1:a:0', '-shortest', '-f', 'mp4', outFile];
    const child = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    if (child.stderr) child.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-500); });
    child.on('error', (error) => reject(new Error(`FFmpeg 启动失败：${error.message}`)));
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(outFile)) { resolve(); return; }
      const tail = err.split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
      reject(new Error(`音视频合并失败（退出码 ${code}）${tail ? '：' + tail : ''}`));
    });
  });
}

// ── 搬运通道（内嵌版）──
// 本机有一条按路径划界的策略：位于 SelfServer 项目目录内的可执行文件不能写
// 用户数据目录（Downloads 等），同一份二进制换个位置就能写。所以下载与合并都在
// 项目盘内完成，最后请宿主（其身份的进程不受该限制）搬到目标目录。
// 宿主没注入 SELF_RELAY_URL 时退化为本地移动，独立运行行为不变。
const RELAY_URL = String(process.env.SELF_RELAY_URL || '');
const RELAY_TOKEN = String(process.env.SELF_RELAY_TOKEN || '');

async function relayToHost(source, target) {
  if (!RELAY_URL) {                       // 无宿主：直接本地移动
    fs.renameSync(source, target);
    return target;
  }
  const response = await fetch(RELAY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Relay-Token': RELAY_TOKEN },
    body: JSON.stringify({ source, target }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) throw new Error(data.error || '宿主搬运失败');
  return String(data.path || target);
}

// 两条抖音通道共用。四个阶段彼此独立：
//   1) 下载（唯一允许重试的阶段，重试前清场）
//   2) 合并（失败只报错，绝不重下已到手的两轨）
//   3) 校验（FFprobe 确认音画齐备）
//   4) 搬运（宿主代搬到目标目录）
// 之前把下载与合并塞在同一个重试循环里，导致"两轨已下完、只差合并"时被连着重下
// 三十多兆，还会因残留文件抛 EEXIST 把整个服务带崩。
async function saveDouyinToDir(job, info, firstPhaseLabel) {
  const tempDir = job.stageDir || path.join(job.dir, '.视频下载器临时');
  let partFile = '';
  try {
    job.name = `${mixPrefix(job)}${info.title} [${info.id}].mp4`;
    job.file = path.join(job.dir, job.name);
    if (fs.existsSync(job.file)) {
      const streams = inspectMedia(job.file);
      if (streams.video && streams.audio) {
        job.status = 'done'; job.phase = '完成'; job.pct = 100; job.note = '此前已下载过';
        return;
      }
      job.file = path.join(job.dir, `${mixPrefix(job)}${info.title} [${info.id}-${job.id.slice(0, 4)}].mp4`);
      job.name = path.basename(job.file);
    }

    fs.mkdirSync(tempDir, { recursive: true });
    // 产物按「视频标题 [id]」命名，中间文件也看得懂；合并输出必须是 .mp4 ——
    // FFmpeg 靠扩展名判断容器，*.mp4.part 会报「Error initializing the muxer」。
    const baseName = `${info.title} [${info.id}]`;
    partFile = path.join(tempDir, `${baseName}-merged.mp4`);
    const videoPart = path.join(tempDir, `${baseName}-video.mp4`);
    const audioPart = path.join(tempDir, `${baseName}-audio.mp4`);
    const drop = (file) => { try { fs.unlinkSync(file); } catch {} };

    // ── 阶段 1：逐轨下载。已完整的轨道直接复用，只补缺的那一轨 ──
    // （之前这里是「两轨一起清场再一起下」，音频轨断线就会把已下好的 22MB 视频轨删掉）
    for (let attempt = 1; attempt <= 2; attempt++) {
      job.attempt = attempt;
      try {
        if (info.audioUrl && trackComplete(videoPart, 'video') && trackComplete(audioPart, 'audio')) {
          job.note = '复用已下载的两轨';
          break;
        }
        if (!trackComplete(videoPart, 'video')) {
          drop(videoPart); drop(partFile);
          job.phase = attempt === 1 ? firstPhaseLabel : `${firstPhaseLabel}（重试视频轨）`;
          await saveDouyinVideo(job, info.url, videoPart, info, 'video', [0, 92]);
        }
        if (info.audioUrl && !trackComplete(audioPart, 'audio')) {
          drop(audioPart); drop(partFile);
          // 分轨播放：音频轨是另一条请求，合并后才有声音
          job.phase = '下载音频轨';
          await saveDouyinVideo(job, info.audioUrl, audioPart, info, 'audio', [92, 99]);
        }
        break;
      } catch (error) {
        if (attempt === 2) throw new Error(`下载两轨失败：${error.message}`);
        job.pct = 0; job.speed = ''; job.eta = '';
        await new Promise(resolve => setTimeout(resolve, 800));
      }
    }

    // ── 阶段 2：合并（不重下）──
    if (info.audioUrl) {
      job.phase = '合并音视频';
      try {
        await mergeAvTracks(videoPart, audioPart, partFile);
      } catch (error) {
        // 两轨是完整的，保留它们，只把合并失败的原因说清楚
        throw new Error(`${error.message}；两轨文件已保留在 ${tempDir}，重新点「重试」只会再合并一次、不会重新下载`);
      }
    } else {
      fs.renameSync(videoPart, partFile);
    }

    // ── 阶段 3：校验 ──
    job.phase = '校验音视频';
    const streams = inspectMedia(partFile);
    if (!streams.video || !streams.audio) throw new Error('下载文件缺少画面或声音');
    if (RELAY_URL) {
      job.phase = '搬运到目标目录';
      try {
        await relayToHost(partFile, job.file);
        try { fs.unlinkSync(partFile); } catch {}
      } catch (relayError) {
        // 成品已经完整落盘并通过音画校验，搬运失败不等于下载失败。
        // 保留 staging 里的成品，任务转为「已暂存」，用户能直接取走这个文件。
        markStaged(job, partFile, relayError);
        partFile = '';
        return;
      }
    } else {
      fs.renameSync(partFile, job.file);
    }
    // 成功即清干净：成品已就位，两轨和临时目录都不该留下。
    // 此前只在有 job.stageDir 时删整个目录，独立运行（RELAY_URL 为空、stageDir 也为空）
    // 时只 unlink 了合并产物，几十兆的两轨会一直堆在 .视频下载器临时 里。
    cleanupAfterSuccess([partFile, videoPart, audioPart], tempDir, job.stageDir);
    partFile = '';
    job.status = 'done'; job.phase = '完成'; job.pct = 100; job.speed = ''; job.eta = '';
  } catch (error) {
    // 刻意不删任何产物：合并 / 校验 / 搬运失败时，已下载的两轨与合并结果都留着，
    // 重新点「重试」会直接复用，不必再花流量重下。
    throw error;
  }
}

// 单个轨道是否已完整落盘：文件够大且 FFprobe 认得出对应的流。
// 逐轨判断的意义：音频轨断线时，已经下好的视频轨要留下，不要跟着重下。// 成功收尾时清掉中间产物。
// 宿主模式下每个任务有独立 stageDir，整目录删除最彻底；独立运行时多个任务共用
// job.dir/.视频下载器临时，只能删本次自己的文件，再尝试删空目录——删不掉说明还有
// 别的任务在用，绝不能为了清理把别人的中间文件一起带走。
function cleanupAfterSuccess(files, tempDir, stageDir) {
  for (const file of files) {
    if (!file) continue;
    try { fs.unlinkSync(file); } catch {}
  }
  if (stageDir) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    return;
  }
  if (tempDir) {
    try { fs.rmdirSync(tempDir); } catch {}
  }
}

function trackComplete(file, kind) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < 1024) return false;
    const media = inspectMedia(file);
    return kind === 'audio' ? !!media.audio : !!media.video;
  } catch {
    return false;
  }
}

async function runYangshipinJob(job) {
  // 有宿主搬运通道时先落在项目盘内，完工再搬到目标目录
  const outDir = job.stageDir || job.dir;
  const tempDir = path.join(outDir, '.视频下载器临时');
  let partFile = '';
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      job.attempt = attempt;
      job.phase = attempt === 1 ? '获取央视频公开播放信息' : '重新获取央视频播放地址';
      try {
        const info = await yangshipin.resolve(job.url);
        const title = safeFileName(info.title);
        const preferred = path.join(outDir, `${title} [${info.id}].mp4`);
        job.name = path.basename(preferred);
        job.note = `央视频 · ${info.height}p`;
        if (await yangshipin.verifyFile(preferred, info)) {
          const streams = inspectMedia(preferred);
          if (streams.video && streams.audio) {
            job.file = path.join(job.dir, path.basename(preferred));
            job.note += ' · 此前已下载过';
            job.status = 'done'; job.phase = '完成'; job.pct = 100;
            return;
          }
        }
        fs.mkdirSync(tempDir, { recursive: true });
        partFile = path.join(tempDir, `yangshipin-${info.id}-${job.id}-${attempt}.mp4.part`);
        job.phase = `下载央视频 ${info.height}p 视频`;
        let sampleBytes = 0, sampleTime = Date.now();
        await yangshipin.download(info, partFile, (received, total) => {
          const now = Date.now();
          job.pct = Math.min(99.5, received * 100 / total);
          if (now - sampleTime >= 500) {
            const speed = (received - sampleBytes) * 1000 / (now - sampleTime);
            job.speed = formatSpeed(speed); job.eta = formatEta((total - received) / speed);
            sampleBytes = received; sampleTime = now;
          }
        });
        job.phase = '校验音视频';
        const streams = inspectMedia(partFile);
        if (!streams.video || !streams.audio) throw new Error('下载文件缺少画面或声音');
        // Hard-link only after validation: atomic publication without overwriting any existing file.
        let destination = preferred;
        try { fs.linkSync(partFile, destination); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          destination = path.join(outDir, `${title} [${info.id}-${job.id}].mp4`);
          fs.linkSync(partFile, destination);
        }
        fs.unlinkSync(partFile); partFile = '';
        if (RELAY_URL) {
          // 搬运到目标目录：项目盘内不受限，目标目录由宿主代写
          job.phase = '搬运到目标目录';
          const finalPath = path.join(job.dir, path.basename(destination));
          await relayToHost(destination, finalPath);
          try { fs.unlinkSync(destination); } catch {}
          job.file = finalPath;
        } else {
          if (destination !== preferred) fs.renameSync(destination, preferred);
          job.file = preferred;
        }
        job.name = path.basename(job.file);
        // 成功即清掉本次的临时目录（与抖音路径一致，避免 staging 越积越多）
        cleanupAfterSuccess([], path.join(outDir, '.视频下载器临时'), job.stageDir);
        job.status = 'done'; job.phase = '完成'; job.pct = 100; job.speed = ''; job.eta = '';
        return;
      } catch (error) {
        if (partFile) { try { fs.unlinkSync(partFile); } catch {} partFile = ''; }
        const transient = error.retryable || /AbortError|TimeoutError|TypeError/.test(error.name);
        if (attempt === 2 || !transient) throw error;
        job.pct = 0; job.speed = ''; job.eta = '';
        await new Promise(resolve => setTimeout(resolve, 800));
      }
    }
  } catch (error) {
    job.status = 'error'; job.phase = '失败'; job.speed = ''; job.eta = '';
    job.err = /AbortError|TimeoutError/.test(error.name) ? '央视频连接超时，请重试'
      : error.name === 'TypeError' ? '连接央视频失败，请检查网络后重试' : error.message;
  }
}

let browserQueue = Promise.resolve();
let browserPending = 0;
const BROWSER_SLOTS = 3;
async function discoverPageVideo(job) {
  // 识别能力本身是串行队列，满了就等空位（最多 60 秒），不再直接拒绝任务
  const deadline = Date.now() + 60000;
  while (browserPending >= BROWSER_SLOTS) {
    if (Date.now() > deadline) throw new Error('网页识别排队超时，请稍后重试');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  browserPending++;
  const previous = browserQueue;
  let release;
  browserQueue = new Promise(resolve => { release = resolve; });
  job.phase = '等待识别网页视频';
  await previous;
  try {
    job.phase = '识别网页视频（临时浏览器）';
    return await new Promise((resolve, reject) => {
      const args = [path.join(__dirname, 'scripts', 'browser-resolver.js'), job.url, ACTIVE_PROXY || ''];
      const child = spawn(JS_NODE || process.execPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env } });
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      let stdout = '', stderr = '', settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => { cancelResolver(child); finish(new Error('网页识别超时，请稍后重试')); }, 55000);
      child.stdout.on('data', chunk => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 65536) { cancelResolver(child); finish(new Error('网页返回的播放信息过大')); }
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-600); });
      child.on('error', () => finish(new Error('临时浏览器识别组件启动失败')));
      child.on('close', code => {
        if (settled) return;
        if (code !== 0) return finish(new Error(stderr || '网页未提供可公开下载的视频'));
        try {
          const info = JSON.parse(stdout);
          if (!browserDiscovery.publicUrl(info.url) || !browserDiscovery.publicUrl(info.referer)
              || typeof info.userAgent !== 'string' || /[\r\n]/.test(info.userAgent)) throw new Error('地址无效');
          finish(null, { mediaUrl: info.url, referer: info.referer, userAgent: info.userAgent.slice(0, 300), title: safeFileName(info.title), fromBrowser: true });
        } catch { finish(new Error('网页返回了无效的播放信息')); }
      });
    });
  } finally { browserPending--; release(); }
}

// ── 任务调度：同时最多跑 MAX_PARALLEL_DOWNLOADS 个，其余进 pendingQueue 排队 ──
// 任务总数没有上限：超出并发数的照常创建，只是显示「排队中」等空位。
const MAX_PARALLEL_DOWNLOADS = 3;
const pendingQueue = [];   // 排队中的任务 id，先进先出

function isActive(job) { return job.status === 'running' || job.status === 'queued'; }
function runningCount() { let n = 0; for (const j of jobs.values()) if (j.status === 'running') n++; return n; }
function queueDepth() { return pendingQueue.length; }
// 彻底移除一个任务：连带从排队队列里摘掉，避免队列里留下悬空 id。
function dropJob(id) {
  const index = pendingQueue.indexOf(id);
  if (index >= 0) pendingQueue.splice(index, 1);
  return jobs.delete(id);
}

// 真正启动一个任务（只在并发未满时调用）。
// 兜底：任务内部的意外异常只把这个任务标记为失败，绝不允许拖垮整个服务
// （曾因 EEXIST 未被接住而让 node 进程直接退出）
function startJob(job) {
  const index = pendingQueue.indexOf(job.id);
  if (index >= 0) pendingQueue.splice(index, 1);
  job.status = 'running';
  job.phase = '准备下载';
  const guard = (runner) => { try { runner(); } catch (error) { onJobCrash(job, error); } };
  // 平台配置的通道：只跑这一条，失败不自动切换（建任务时已按平台取过配置）
  const channel = job.channel || 'auto';
  if (channel !== 'auto') {
    switch (channel) {
      case 'douyin-visitor':
      case 'douyin-anonymous':
      case 'douyin-cookie':
      case 'douyin-browser':
        return guard(() => runDouyinChannel(job, channel));
      case 'xhs-public':
        return guard(() => runYtdlpJob(job, { cookieBrowsers: [], singleChannel: true }));
      case 'xhs-cookie':
        return guard(() => runYtdlpJob(job, {
          cookieBrowsers: XHS_COOKIE_BROWSERS,
          startWithCookie: XHS_COOKIE_BROWSERS.length > 0,
          singleChannel: true,
        }));
      case 'yangshipin':
        return guard(() => runYangshipinJob(job));
      case 'browser-discovery':
        return guard(() => {
          job.phase = '临时浏览器识别网页资源';
          discoverPageVideo(job)
            .then((info) => runYtdlpJob(job, { ...info, singleChannel: true }))
            .catch((error) => { job.status = 'error'; job.phase = '失败'; job.err = error.message; });
        });
      case 'ytdlp':
      default:
        return guard(() => runYtdlpJob(job, { singleChannel: true }));
    }
  }
  if (yangshipin.isYangshipinUrl(job.url)) return guard(() => runYangshipinJob(job));
  if (isDouyinUrl(job.url)) return guard(() => runDouyinJob(job));
  return guard(() => runYtdlpJob(job));
}

// 抖音被配置了具体通道时：只走那一条，失败就是失败，不再往下退
async function runDouyinChannel(job, channel) {
  if (job.downloadMix && !job.mixPrepared) await prepareDouyinMix(job);
  try {
    if (channel === 'douyin-visitor') {
      job.phase = '抖音 · 游客分享页';
      const info = await getDouyinVideoInfo(job.url);
      await saveDouyinToDir(job, info, '下载抖音视频（游客分享页）');
      return;
    }
    const id = await resolveDouyinId(job.url);
    if (!id) throw new Error('没能从链接里识别出抖音视频编号');
    if (channel === 'douyin-anonymous') {
      job.phase = '抖音 · 隔离匿名临时会话';
      const info = await getDouyinAnonymousVideoInfo(id);
      await saveDouyinToDir(job, info, '下载抖音视频（隔离匿名会话）');
      return;
    }
    if (channel === 'douyin-browser') {
      job.phase = '抖音 · 临时浏览器抓播放地址';
      const info = await getDouyinMediaInfo(id);
      await saveDouyinToDir(job, info, '下载抖音视频（浏览器地址）');
      return;
    }
    // douyin-cookie：登录态 yt-dlp（cookies.txt），禁止再退到浏览器通道
    job.phase = '抖音 · 登录态 yt-dlp';
    runYtdlpJob(job, { douyinFallback: true, cookieBrowsers: [], singleChannel: true });
  } catch (error) {
    finishDouyinError(job, new Error(`${error.message}（抖音当前配置的通道失败，未自动切换到其它通道）`));
  }
}

// 有空位就按提交顺序把排队任务拉起来，直到并发数再次满。
function pumpQueue() {
  while (pendingQueue.length) {
    if (runningCount() >= MAX_PARALLEL_DOWNLOADS) return;
    const job = jobs.get(pendingQueue.shift());
    if (!job || job.status !== 'queued') continue;   // 已被清空或取消
    startJob(job);
  }
}
// 任务收尾（成功或失败）都会腾出并发名额。收尾分支散落在各处，
// 用定时兜底自动补位，比在每个分支里手动回调更不容易漏。
setInterval(pumpQueue, 700).unref();

function newJob(url, dir, options = {}) {
  if (!isDirAllowed(dir)) throw httpError(403, '该保存目录不在允许的目录范围内，请在宿主页面中重新选择');
  // 有宿主搬运通道时，一切中间产物都落在项目盘内（那里对本进程可写），
  // 完成后再由宿主搬进目标目录；否则按原样直接写目标目录。
  // 目录按「视频」而不是「任务」划分：同一个视频重复下载（重试、合并失败后再试）
  // 会落进同一个目录，从而复用已下完的音视频轨，不必重复下载几十兆。
  const stagingRoot = RELAY_URL ? path.join(__dirname, 'bin', '.tmp', 'staging') : '';
  const videoKey = extractDouyinVideoId(url)
    || crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
  const stageDir = stagingRoot
    ? path.join(stagingRoot, `dy-${videoKey}`)
    : path.join(dir, '.视频下载器临时');
  try { fs.mkdirSync(stageDir, { recursive: true }); }
  catch (error) { throw httpError(400, `无法创建临时目录：${error.message}`); }
  if (!stagingRoot) {
    try { fs.mkdirSync(dir, { recursive: true }); }
    catch (error) { throw httpError(400, `无法创建保存目录：${error.message}`); }
  }
  const probe = path.join(stageDir, '.write-test-' + crypto.randomBytes(6).toString('hex'));
  try { fs.writeFileSync(probe, '', { flag: 'wx' }); }
  catch (error) {
    // 实测结论（2026-10-07，探针可复现）：本机安全组件按「可执行文件自身所在的路径」划界——
    // 位于 C:\SelfServer（以及 C:\WORK）树内的程序写不出该树，而同一份二进制复制到
    // %LOCALAPPDATA%、%ProgramFiles% 下就能写。改文件名、原地重写文件、改成单独启动，
    // 全都不起作用（限制与文件内容/哈希/启动者无关，只认路径）。
    // 因此有宿主搬运通道时，下载落在项目盘内再由宿主搬过去。
    const hint = /EPERM|EACCES|permission/i.test(String(error.code || '') + error.message)
      ? (RELAY_URL
        ? '。目标目录对该进程不可写，下载会先落在项目盘内再由宿主搬运'
        : '。本机安全组件按「可执行文件自身所在的路径」划界：位于受保护目录（如 SelfServer 项目目录）'
          + '内的程序写不出该目录。把同一份程序复制到别的位置就能写，仅改成单独启动无效。'
          + '请重启视频下载服务以启用宿主搬运通道，或把保存位置改到该目录内，'
          + '或把本模块整体移出该项目目录')
      : '';
    throw httpError(400, `保存目录无法写入：${error.message}${hint}`);
  }
  finally { try { fs.unlinkSync(probe); } catch {} }
  // 防内存泄漏:任务 Map 只增不减,超 60 条时清掉最老的已结束任务(进行中与排队中的不动),保留最近 40
  if (jobs.size > 60) { [...jobs.values()].sort((a, b) => a.t - b.t).slice(0, jobs.size - 40).forEach((j) => { if (!isActive(j)) dropJob(j.id); }); }
  const id = crypto.randomBytes(5).toString('hex');
  // 平台与通道都由后端决定：认出平台后，取该平台在 config.json 里配置的通道
  const platform = platformOf(url);
  const job = {
    id, url, name: url, pct: 0, speed: '', eta: '', status: 'queued', err: '', file: '', dir, stageDir,
    merging: false, phase: '排队中', attempt: 1, t: Date.now(),
    platform: platform.id,
    channel: platformChannels()[platform.id],
    // 合集相关：勾选标记、该视频在合集里的集号与总集数、给界面看的说明
    downloadMix: options.downloadMix === true,
    mixIndex: Number(options.mixIndex) || 0,
    mixTotal: Number(options.mixTotal) || 0,
    mixNote: '',
  };
  jobs.set(id, job);
  if (runningCount() >= MAX_PARALLEL_DOWNLOADS) pendingQueue.push(id);
  else startJob(job);
  return job;
}

function onJobCrash(job, error) {
  console.log(`[job ${job.id}] 未捕获异常：${(error && error.stack) || error}`);
  if (job.status === 'running') {
    job.status = 'error';
    job.phase = '失败';
    job.err = `任务内部异常：${(error && error.message) || error}`;
  }
}

function runYtdlpJob(job, options = {}) {
  const { url } = job;
  const dir = job.dir;
  // 有宿主搬运通道时，所有产物先落在项目盘内（那里对本进程可写），完工再搬运
  const outDir = job.stageDir || dir;
  const downloadUrl = options.mediaUrl || url;
  const isXhs = isXiaohongshuUrl(url);
  const isBili = !options.fromBrowser && bilibiliDownload.isBilibiliUrl(url);
  // 需要借登录态的浏览器列表：小红书固定用本机已装的；抖音用默认浏览器优先的列表
  const cookieBrowsers = options.cookieBrowsers || (isXhs ? XHS_COOKIE_BROWSERS : []);
  const siteName = options.douyinFallback ? '抖音' : (isXhs ? '小红书' : (isYouTubeUrl(url) ? 'YouTube' : '该网站'));
  const tempDir = path.join(outDir, '.yt-dlp', job.id);
  const args = ['--no-config', '--encoding', 'utf-8', '--newline', '--progress', '--no-playlist', '--no-overwrites', '--abort-on-unavailable-fragments', '-P', outDir, '-P', `temp:${tempDir}`, '-o', `${mixPrefix(job)}%(title).80s [%(id)s].%(ext)s`,
    '--print', 'after_move:__FINAL_FILE__%(filepath)s',
    '--socket-timeout', '20',                       // 20秒握手/读取超时:网络抖一下就快速失败重来,不再卡 0.0% 干等
    '--retries', '10', '--fragment-retries', '10',  // 偶发失败自动重试10次:治 B站 TLS 握手偶发超时导致的硬失败
    '--concurrent-fragments', '8'];                 // 8线程并发下载:突破 YouTube 单连接限速(实测 82→870KiB/s,快10倍)
  // 新版 YouTube 需要外部 JavaScript 运行时来处理网页挑战。项目已自带 Node。
  if (JS_NODE) args.push('--js-runtimes', `node:${JS_NODE}`);
  // 优先 m4a(AAC) 音轨:opus 塞进 mp4 后 QuickTime 播放无声;B站本就是 AAC 不受影响
  if (FFMPEG) { args.push('-f', 'bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b', '--merge-output-format', 'mp4', '--ffmpeg-location', FFMPEG); }
  else { args.push('-f', 'b'); }
  if (!isBili && ACTIVE_PROXY) args.push('--proxy', ACTIVE_PROXY);
  // 用户提供的 cookies.txt 对所有站点生效：yt-dlp 只会发送域名匹配的 Cookie。
  // 传每任务独立的副本，避免 yt-dlp 退出时写回用户原文件失败（PermissionError → 退出码 1）
  const cookieRun = prepareCookieRun(job.id);
  if (cookieRun) args.push('--cookies', cookieRun);
  if (options.fromBrowser) {
    args.push('--referer', options.referer, '--user-agent', options.userAgent);
    const videoId = crypto.createHash('sha256').update(url).digest('hex').slice(0, 10);
    args.push('-o', `${options.title.replace(/%/g, '%%')} [${videoId}].%(ext)s`);
    job.note = '已自动识别网页播放资源';
  }

  const startAttempt = (attempt, cookieIndex = -1) => {
    const cookieBrowser = cookieIndex >= 0 ? cookieBrowsers[cookieIndex] : '';
    job.attempt = attempt;
    job.status = 'running';
    job.phase = cookieBrowser ? `读取 ${cookieBrowser} 登录状态后下载${siteName}`
      : (attempt > 1 ? '自动重试' : options.fromBrowser ? '下载网页视频'
        : (options.douyinFallback ? '尝试 yt-dlp 直接解析抖音链接' : '准备下载'));
    if (isBili) job.phase = attempt > 1 && ACTIVE_PROXY ? '切换直连并检测B站备用地址' : '检测B站可用下载地址';
    job.err = '';
    job.pct = 0;
    job.speed = '';
    job.eta = '';
    const childEnv = {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    };
    const runArgs = args.slice();
    if (isBili) runArgs.push(...bilibiliDownload.attemptArgs(__dirname, ACTIVE_PROXY, attempt));
    if (cookieBrowser) runArgs.push('--cookies-from-browser', cookieBrowser);
    runArgs.push('--', downloadUrl);   // 原链接和识别后的地址都通过独立参数传递。
    const child = spawn(YTDLP_CMD[0], YTDLP_CMD.slice(1).concat(runArgs), { env: childEnv, windowsHide: true });
    let buf = '';
    let errTail = '';
    const onLine = (line) => {
      let m;
      if ((m = line.match(/^__FINAL_FILE__(.+)$/))) {
        job.file = m[1].trim(); job.name = path.basename(job.file); job.phase = '校验音视频';
      }
      if ((m = line.match(/\[download\]\s+Destination:\s+(.+)$/))) {
        job.file = m[1].trim(); job.name = path.basename(job.file); job.merging = false;
        job.pct = 0; job.speed = ''; job.eta = '';
        job.phase = /\.f\d+\.(m4a|aac|opus|webm)$/i.test(job.file) ? '下载音频轨' : '下载视频轨';
      }
      if ((m = line.match(/\[Merger\].*?"(.+?)"/))) {
        job.file = m[1]; job.name = path.basename(job.file); job.merging = true; job.phase = '合并音视频';
      }
      if ((m = line.match(/\[download\]\s+([\d.]+)%(?:.*?at\s+([^\s]+))?(?:.*?ETA\s+([^\s]+))?/))) {
        job.pct = Math.min(100, parseFloat(m[1]) || 0);
        if (m[2]) job.speed = m[2];
        if (m[3]) job.eta = m[3];
      }
      if (/has already been downloaded/.test(line)) { job.pct = 100; job.note = '此前已下载过'; }
    };
    const eat = (d) => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } if (buf.length > 65536) buf = buf.slice(-65536); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', eat);
    child.stderr.on('data', (d) => { const s = d.toString('utf8'); errTail = (errTail + s).slice(-2400); eat(d); });
    child.on('error', (e) => { job.status = 'error'; job.err = 'yt-dlp 启动失败: ' + e.message; });
    child.on('close', async (code) => {
      if (cookieRun) { try { fs.unlinkSync(cookieRun); } catch {} }   // 副本用完即删，不留残余
      if (job.status === 'error') return;
      if (buf) onLine(buf);
      // A failed transfer may leave playable but incomplete tracks. Never turn a nonzero exit into success.
      if (code === 0) {
        job.phase = '校验音视频';
        try {
          await finishVideoJob(job);
          // 有宿主搬运通道时，文件先落在项目盘内，校验通过再搬到目标目录
          if (RELAY_URL && job.file) {
            job.phase = '搬运到目标目录';
            const finalPath = path.join(job.dir, path.basename(job.file));
            await relayToHost(job.file, finalPath);
            job.file = finalPath;
          }
        }
        catch (error) {
          // 校验与搬运都在成品落盘之后才做，失败不等于没下到东西。
          const staged = findStagedProduct(job);
          if (staged) { markStaged(job, staged, error); return; }
          job.status = 'error'; job.phase = '失败'; job.err = error.message;
        }
        return;
      }
      // 非零退出时把 yt-dlp 的原始输出落进日志。界面上只有「退出码 1」，
      // 不记的话事后无从判断是节点抖动、格式不支持还是解析器报错。
      if (code !== 0) {
        console.log(`[ytdlp] 退出码 ${code}｜${siteName}｜${url}\n${errTail.slice(-1500)}`);
      }
      // 非零退出同样可能是「文件已经完整落盘，之后才报错」：B 站合并完才退出 1、
      // 搬运被拒、post-process 收尾失败都会这样。先看产物再决定要不要报失败。
      const stagedOnFailure = findStagedProduct(job);
      if (stagedOnFailure) {
        markStaged(job, stagedOnFailure, new Error(`下载器退出码 ${code}`));
        return;
      }
      const known = errTail.match(/ERROR:\s*([^\n]+)/);
      const message = known ? known[1].slice(0, 240) : ('退出码 ' + code);
      const youtubeIpChallenge = isYouTubeUrl(url)
        && /Sign in to confirm you(?:'|’)?re not a bot|confirm your age|not a bot/i.test(errTail);
      const xhsNeedsLogin = isXhs
        && /No video formats found|login|log in|cookie|captcha|forbidden|HTTP Error 403|initial state/i.test(errTail);
      const cookieReadFailed = !!cookieBrowser
        && /Could not copy .*cookie database|Failed to decrypt|cookie.*(?:locked|permission denied)|CookieLoadError|Unsupported browser|not a supported browser/i.test(errTail);
      // Chrome/Edge 124+ 的 App-Bound 加密：yt-dlp 无法用当前账户解密，只能换浏览器或用 cookies.txt
      const cookieDecryptFailed = !!cookieBrowser
        && /Failed to decrypt with DPAPI|app.?bound/i.test(errTail);
      const douyinNeedsLogin = !!options.douyinFallback
        && /No video formats found|login|log in|cookie|captcha|forbidden|HTTP Error 403|initial state|Unsupported URL|sign in/i.test(errTail);
      // 抖音已确认游客通道不可用：进入登录态模式后，把本机可用的浏览器逐个试完
      const douyinWantsCookie = !!options.douyinFallback && cookieIndex + 1 < cookieBrowsers.length;
      if (!options.fromBrowser && !options.singleChannel && browserDiscovery.eligible(url, errTail)) {
        job.pct = 0; job.speed = ''; job.eta = ''; job.merging = false;
        discoverPageVideo(job).then(info => runYtdlpJob(job, info)).catch(error => {
          job.status = 'error'; job.phase = '失败'; job.err = error.message;
        });
        return;
      }
      // 登录态通道逐个浏览器尝试：先不带 Cookie，再按列表依次带上
      if (cookieBrowsers.length && (xhsNeedsLogin || douyinWantsCookie || cookieBrowser)
          && cookieIndex + 1 < cookieBrowsers.length) {
        job.phase = '尝试本机浏览器登录状态'; job.err = ''; job.pct = 0; job.merging = false;
        return setTimeout(() => startAttempt(attempt + 1, cookieIndex + 1), 300);
      }
      // 抖音：登录态通道全部失败后，改用临时浏览器抓媒体请求地址
      if (options.douyinFallback && !options.singleChannel && !job.douyinBrowserTried) {
        job.douyinBrowserTried = true;
        job.cookieErrText = describeDownloadError(message);
        job.phase = '登录态未成功，改用临时浏览器抓取播放地址';
        job.err = ''; job.pct = 0; job.speed = ''; job.eta = ''; job.merging = false;
        return setTimeout(() => runDouyinViaBrowserWithReason(job, new Error(job.visitorError || '')), 200);
      }
      if (isBili && attempt < 2 && bilibiliDownload.isConnectionFailure(errTail)) {
        job.phase = ACTIVE_PROXY ? '准备切换直连重试' : '重新获取B站下载地址';
        job.err = ''; job.pct = 0; job.merging = false;
        return setTimeout(() => startAttempt(attempt + 1, cookieIndex), 600);
      }
      if (attempt < 2 && (/No such file|timed out|timeout|handshake|TLS|SSL|EOF|ConnectionReset|10054|reset by peer|远程主机|temporar|HTTP Error (?:4(?:12|29)|5)/i.test(errTail) || youtubeIpChallenge)) {
        job.phase = '自动重试'; job.err = '第一次下载异常，正在自动重试'; job.pct = 0; job.merging = false;
        return setTimeout(() => startAttempt(attempt + 1, cookieIndex), youtubeIpChallenge ? 1800 : 600);
      }
      job.status = 'error';
      job.phase = '失败';
      if (youtubeIpChallenge) {
        job.err = 'YouTube 当前代理节点触发了临时风控（不是本工具要求 Cookie）。请在 Clash 切换节点后重新下载。';
      } else if (cookieDecryptFailed) {
        job.err = '已识别抖音链接，但 yt-dlp 无法解密本机 Chromium 系浏览器（Chrome / Edge 124+ 启用了 App-Bound 加密）。请改用 Firefox 登录抖音后重试；或用浏览器扩展导出 Netscape 格式的 cookies.txt 放到模块目录再下载。';
      } else if (cookieReadFailed) {
        job.err = `已识别${siteName}链接，但 Windows 暂时无法读取浏览器登录状态。请完全退出本机默认浏览器（Chrome / Edge / Chromium 系）后重新下载；不会删除或上传 Cookie。`;
      } else if (options.douyinFallback) {
        // 说明真实原因：不是 cookie 不对，而是抖音要求浏览器端签名，yt-dlp 还做不到
        job.err = '抖音接口要求浏览器端签名（a_bogus），yt-dlp 目前无法生成，因此抖音页面链接暂时不能直接下载。'
          + (job.cookieErrText ? `（yt-dlp 原始提示：${job.cookieErrText.slice(0, 110)}）` : '')
          + '请在浏览器里打开该视频，用开发者工具的 Network 面板复制 mp4 / m3u8 直链后粘贴到此处，或改用 B 站、YouTube 等来源。';
      } else if (isXhs && xhsNeedsLogin) {
        job.err = XHS_COOKIE_BROWSERS.length
          ? '小红书没有返回可下载的视频。请确认这是视频笔记，并从小红书“分享→复制链接”取得最新地址后重试。'
          : '小红书页面需要登录状态，但这台电脑未找到可读取的 Chrome、Edge 或 Firefox 浏览器资料。';
      } else {
        job.err = (isBili && bilibiliDownload.describeFailure(errTail)) || describeDownloadError(message);
        if (isYouTubeUrl(url) && !ACTIVE_PROXY) job.err += '（YouTube 需先启动 Clash，再重启工具）';
      }
    });
  };
  startAttempt(1, options.startWithCookie && cookieBrowsers.length ? 0 : -1);
  return job;
}

// ── HTML 界面(内嵌单页) ──
const PAGE = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>小伊工具箱 · 视频下载器</title>
<style>
:root{color-scheme:light;--bg:#f5f5f7;--surface:rgba(255,255,255,.78);--surface-solid:#fff;--field:#f5f5f7;--line:rgba(0,0,0,.08);--line-strong:rgba(0,0,0,.13);--tx:#1d1d1f;--tx2:#6e6e73;--tx3:#98989d;--blue:#0071e3;--blue-hover:#0077ed;--red:#d70015;--green:#168c4b;--shadow:0 22px 70px rgba(0,0,0,.10)}
*{box-sizing:border-box;margin:0;padding:0}
html{min-height:100%;background:var(--bg)}
body{background:radial-gradient(circle at 50% -15%,rgba(0,113,227,.13),transparent 38%),var(--bg);color:var(--tx);font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','PingFang SC','Microsoft YaHei',sans-serif;min-height:100vh;display:flex;justify-content:center;padding:68px 24px 44px;-webkit-font-smoothing:antialiased}
.wrap{width:100%;max-width:760px}
.hero{text-align:center;margin-bottom:34px}
.appicon{width:48px;height:48px;margin:0 auto 18px;border-radius:14px;display:grid;place-items:center;background:linear-gradient(155deg,#2997ff,#0066cc);box-shadow:0 10px 30px rgba(0,113,227,.28);color:#fff;font-size:25px;font-weight:500;line-height:1}
h1{font-size:34px;line-height:1.15;font-weight:680;letter-spacing:-1.2px}
.sub{color:var(--tx2);font-size:14px;margin-top:10px;letter-spacing:.1px}
.platforms{display:flex;justify-content:center;gap:7px;flex-wrap:wrap;margin-top:18px}
.platforms span{padding:5px 10px;border:1px solid var(--line);border-radius:999px;background:rgba(255,255,255,.42);color:var(--tx2);font-size:11px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:24px;padding:26px;box-shadow:var(--shadow);backdrop-filter:blur(28px) saturate(145%);-webkit-backdrop-filter:blur(28px) saturate(145%)}
.label{display:block;color:var(--tx2);font-size:12px;font-weight:600;margin:0 0 9px 2px}
.row{display:flex;gap:10px}
input[type=text]{flex:1;min-width:0;height:56px;background:var(--field);border:1px solid transparent;border-radius:14px;padding:0 17px;color:var(--tx);font:inherit;font-size:15px;outline:none;box-shadow:inset 0 0 0 1px var(--line);transition:border-color .18s,box-shadow .18s,background .18s}
input[type=text]::placeholder{color:var(--tx3)}
input[type=text]:focus{background:var(--surface-solid);border-color:var(--blue);box-shadow:0 0 0 4px rgba(0,113,227,.14)}
button{border:1px solid var(--line);background:var(--surface-solid);color:var(--tx);border-radius:12px;padding:10px 16px;font:inherit;font-size:13px;font-weight:560;cursor:pointer;white-space:nowrap;transition:transform .15s,background .15s,border-color .15s,opacity .15s}
button:hover{background:var(--field);border-color:var(--line-strong)}
button:active{transform:scale(.98)}
button.primary{height:56px;min-width:112px;background:var(--blue);border-color:var(--blue);color:#fff;font-size:15px;font-weight:650}
button.primary:hover{background:var(--blue-hover);border-color:var(--blue-hover)}
button:disabled{opacity:.45;cursor:default;transform:none}
.formerr{display:none;color:var(--red);font-size:12px;margin:10px 2px 0;line-height:1.55}
.formerr.show{display:block}
.mixopt{display:flex;align-items:center;gap:7px;margin:12px 2px 0;color:var(--tx2);font-size:12px;cursor:pointer;user-select:none;-webkit-user-select:none}
.mixopt input{width:auto;margin:0;flex:none;accent-color:var(--blue)}
.mixnote{margin:8px 2px 0;color:var(--tx2);font-size:11px;line-height:1.5}
.chrow{display:flex;align-items:center;gap:10px;margin-bottom:14px}
.chrow .label{margin:0;flex:none}
.chrow select{flex:1;min-width:0;height:40px;background:var(--field);border:1px solid var(--line);border-radius:11px;padding:0 12px;color:var(--tx);font:inherit;font-size:13px;outline:none;cursor:pointer}
.chrow select:focus{background:var(--surface-solid);border-color:var(--blue);box-shadow:0 0 0 4px rgba(0,113,227,.14)}
.chrow .hint{flex:none;color:var(--tx3);font-size:11px}
.chbadge{display:inline-block;margin-left:6px;padding:1px 7px;border:1px solid var(--line);border-radius:999px;color:var(--tx3);font-size:10px}
.mixbar{display:flex;align-items:center;gap:10px;margin:12px 2px 0}
.mixbar button{flex:none;padding:5px 11px;font-size:12px;border-radius:999px}
.sniffcard{background:var(--surface);border:1px solid var(--line);border-radius:17px;padding:14px 16px;margin-top:14px}
.sniffhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:var(--tx2);font-size:12px}
.sniffhead b{color:var(--tx);font-weight:600}
.sniffhead button{padding:4px 10px;font-size:11px;border-radius:999px}
.sniffhead .spacer{flex:1}
.snifflist{margin-top:10px;max-height:290px;overflow:auto;display:flex;flex-direction:column;gap:1px}
.sniffrow{display:flex;align-items:center;gap:8px;padding:4px 2px;border-radius:9px;font-size:12px;color:var(--tx2);cursor:pointer;user-select:none;-webkit-user-select:none}
.sniffrow:hover{background:rgba(127,127,127,.1)}
.sniffrow input{width:auto;margin:0;flex:none;accent-color:var(--blue)}
.sniffrow .ep{flex:none;color:var(--tx3);font-variant-numeric:tabular-nums}
.sniffrow .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--tx)}
.sniffrow a{flex:none;color:var(--blue);text-decoration:none}
.sniffrow a:hover{text-decoration:underline}
.sniffmsg{margin-top:9px;font-size:11px;color:var(--tx2);line-height:1.5}
#sniffPanel:empty{display:none}
.dirrow{display:flex;align-items:center;gap:14px;margin-top:22px;padding-top:20px;border-top:1px solid var(--line)}
.location{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.location .eyebrow{color:var(--tx3);font-size:11px}
.dirrow .path{color:var(--tx2);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left}
.actions{display:flex;gap:8px}
#jobs{margin-top:14px;display:flex;flex-direction:column;gap:10px}
.jobs-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:18px 2px 0;color:var(--tx3);font-size:11px}
.jobs-head button{padding:6px 9px;color:var(--tx2);font-size:11px}
.jobs-head button:hover:not(:disabled){color:var(--red);border-color:rgba(255,69,58,.35);background:rgba(255,69,58,.06)}
.job{background:var(--surface);border:1px solid var(--line);border-radius:17px;padding:17px 18px;box-shadow:0 8px 30px rgba(0,0,0,.05);backdrop-filter:blur(22px);-webkit-backdrop-filter:blur(22px)}
.job .name{font-size:13px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:12px}
.bar{height:5px;background:var(--field);border-radius:999px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--blue);border-radius:999px;transition:width .4s ease}
.job.done .bar i{background:var(--green)}
.job.queued{opacity:.72}
.job.queued .bar i{background:var(--tx3)}
.meta{display:flex;justify-content:space-between;gap:12px;margin-top:9px;font-size:11px;color:var(--tx2)}
.meta .st-done{color:var(--green)} .meta .st-err{color:var(--red)} .meta .st-warn{color:#b06a00;font-weight:600} .meta .st-queue{color:var(--tx2);font-weight:600}
.meta a{color:var(--blue);text-decoration:none;cursor:pointer}
.meta a:hover{text-decoration:underline}
.err{color:var(--red);font-size:11px;margin-top:8px;line-height:1.55;word-break:break-all}
.warn{color:#b06a00;font-size:11px;margin-top:8px;line-height:1.55;word-break:break-all}
.empty{padding:20px 12px;text-align:center;color:var(--tx3);font-size:12px}
.foot{margin:18px auto 0;padding:12px 16px;max-width:680px;text-align:center;font-size:10.5px;color:var(--tx3);line-height:2;background:rgba(255,255,255,.34);border:1px solid var(--line);border-radius:14px;backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px)}
.badge{display:inline-block;padding:0 7px;border:1px solid var(--line);border-radius:999px;margin:0 2px;background:rgba(255,255,255,.3)}
.badge.on{color:var(--green);border-color:rgba(22,140,75,.22)}
.badge.off{color:var(--tx3)}
.foot a{color:var(--tx2);text-decoration:none}.foot a:hover{text-decoration:underline}
.status{margin-top:3px}.status summary{cursor:pointer;color:var(--tx2);list-style:none}.status summary::-webkit-details-marker{display:none}.status summary::before{content:'＋';margin-right:4px}.status[open] summary::before{content:'－'}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#050507;--surface:rgba(28,28,30,.72);--surface-solid:#1c1c1e;--field:#242426;--line:rgba(255,255,255,.09);--line-strong:rgba(255,255,255,.17);--tx:#f5f5f7;--tx2:#a1a1a6;--tx3:#6e6e73;--blue:#0a84ff;--blue-hover:#2490ff;--red:#ff453a;--green:#30d158;--shadow:0 28px 80px rgba(0,0,0,.42)}body{background:radial-gradient(circle at 50% -18%,rgba(10,132,255,.18),transparent 40%),var(--bg)}.platforms span,.badge,.foot{background:rgba(28,28,30,.42)}}
@media(max-width:620px){body{padding:38px 14px 28px}.hero{margin-bottom:25px}.appicon{width:44px;height:44px;border-radius:13px;margin-bottom:15px}h1{font-size:29px}.card{padding:17px;border-radius:19px}.row{flex-direction:column}.row .primary{width:100%}.dirrow{align-items:flex-end}.actions{flex-shrink:0}.dirrow button{padding:9px 11px}.foot{font-size:10px}}
</style></head><body><div class="wrap">
<!-- 标题区（图标 / 标题 / 副标题 / 平台标签）已按要求停用。
     恢复显示：把下面这段 HTML 注释去掉即可，配套样式仍保留在 <style> 里。
<header class="hero">
  <div class="appicon" aria-hidden="true">↓</div>
  <h1>小伊工具箱 · 视频下载器</h1>
  <div class="sub">把不好用的地方改一改，再分享给你。</div>
  <div class="platforms"><span>抖音</span><span>小红书</span><span>B 站</span><span>YouTube</span><span>更多网站与视频直链</span></div>
</header>
-->
<main class="card">
  <div class="chrow">
    <label class="label" for="channel">各平台通道</label>
    <select id="channel" title="按平台分别指定下载通道；切换立即生效并记住，重启服务后依然有效"></select>
    <span class="hint">切换即记住</span>
  </div>
  <label class="label" for="url">把视频链接贴在这里</label>
  <div class="row">
    <input id="url" type="text" placeholder="粘贴抖音、小红书、B站、YouTube 等视频链接" autocomplete="off" autofocus>
    <button id="go" class="primary">开始下载</button>
  </div>
  <div class="mixbar">
    <label class="mixopt" title="仅对抖音合集有效：贴其中任意一集，其余剧集会自动排队下载"><input type="checkbox" id="mixAll"> 下载整个合集（抖音）</label>
    <button id="sniff" type="button" title="先列出合集里的每一集，勾选后再下载（仅抖音）">嗅探合集</button>
  </div>
  <div class="formerr" id="formErr"></div>
  <p style="color:var(--tx3);font-size:11px;line-height:1.6;margin-top:12px">文件只保存在你的电脑里，不会上传到我的服务器。不同网站能下载的内容和清晰度可能不同。</p>
  <div class="dirrow">
    <div class="location"><span class="eyebrow">文件保存到</span><span class="path" id="dir">…</span></div>
    <!-- 「更改」与「打开文件夹」已停用：点目录选择器要另起系统对话框、点打开文件夹要拉起
         explorer.exe，本机这两条路都弹不出来（模块自带的 node 拉不动资源管理器）。
         恢复显示：去掉这段注释，并把下面 <script> 里 #pick / #openDir 两行事件一起取消注释。
    <div class="actions"><button id="pick">更改</button><button id="openDir">打开文件夹</button></div>
    -->
  </div>
</main>
<div id="sniffPanel"></div>
<div class="jobs-head"><span>下载记录</span><button id="clearHistory" type="button">清空记录（不会删视频）</button></div>
<div id="jobs"></div>
<div class="foot" id="foot"></div>
<script nonce="${PAGE_NONCE}">
const $=s=>document.querySelector(s);
const API_TOKEN=${JSON.stringify(API_TOKEN)};
/* SelfServer 内嵌版：本页可能被宿主以 iframe 挂在子路径下（例如 https://宿主/video/embed/），
   而下面的请求写的都是绝对根路径。这里从当前地址推导基址，独立运行（挂在根路径）时基址为空，
   行为与上游一致。 */
const API_BASE=(()=>{const p=new URL('.',location.href).pathname;return p.endsWith('/')?p.slice(0,-1):p;})();
/* 各平台的下载通道：平台、可用通道、当前生效值全部由服务端给（/api/config）。
   这里只做显示与切换，切换即 POST 回后端写进 config.json，重启后依然生效。 */
let PLATFORM_LIST=[];      // [{id,name,channels:[{id,label}]}]
let PLATFORM_PICK={};      // {platformId: channelId}
function platformName(id){const p=PLATFORM_LIST.find(x=>x.id===id);return p?p.name:'通用';}
function channelName(id){for(const p of PLATFORM_LIST){const c=p.channels.find(x=>x.id===id);if(c)return c.label;}return id;}
function renderPlatformChannels(){
  const sel=$('#channel');if(!sel)return;
  const focus=(sel.dataset.focus||'').split(':');
  sel.textContent='';
  PLATFORM_LIST.forEach(p=>{
    const current=PLATFORM_PICK[p.id]||'auto';
    const g=document.createElement('optgroup');
    g.label=p.name+(p.id==='general'?'（其它链接）':'');
    p.channels.forEach(c=>{
      const o=document.createElement('option');
      o.value=p.id+':'+c.id;
      o.textContent=c.label+(c.id===current?'　✓ 当前':'');
      g.appendChild(o);
    });
    sel.appendChild(g);
  });
  const want=focus.length===2?focus[0]+':'+(PLATFORM_PICK[focus[0]]||'auto'):'';
  sel.value=(want&&Array.prototype.some.call(sel.options,o=>o.value===want))?want:(sel.options.length?sel.options[0].value:'');
}
(function bindChannelSelect(){
  const sel=$('#channel');if(!sel)return;
  sel.onchange=async()=>{
    sel.dataset.focus=sel.value;
    const parts=sel.value.split(':');
    if(parts.length!==2)return;
    try{
      const r=await api('/api/platform-channel',{platform:parts[0],channel:parts[1]});
      PLATFORM_PICK=r.platformChannels||PLATFORM_PICK;
      renderPlatformChannels();
    }catch(error){
      const field=$('#formErr');field.textContent=error.message;field.classList.add('show');
      sel.value=sel.dataset.focus;
    }
  };
})();
async function api(p,body){const r=await fetch(API_BASE+p,body?{method:'POST',headers:{'Content-Type':'application/json','X-Video-Downloader-Token':API_TOKEN},body:JSON.stringify(body)}:undefined);const data=await r.json();if(!r.ok)throw new Error(data.err||('HTTP '+r.status));return data;}
async function refreshConf(){const c=await api('/api/config');$('#dir').textContent=c.dir;
  PLATFORM_LIST=c.platforms||[];PLATFORM_PICK=c.platformChannels||{};renderPlatformChannels();
  $('#foot').innerHTML='小伊做的小工具 · <a href="https://github.com/Lyee0011/leetools">开源于 GitHub</a><br>本地运行，文件不上传；请只下载你有权保存的内容。<details class="status"><summary>查看运行状态</summary>引擎 yt-dlp <span class="badge '+(c.ytdlp?'on">✓':'off">缺失')+'</span> 高清合并 <span class="badge '+(c.ffmpeg?'on">✓':'off">无ffmpeg')+'</span> YouTube 运行时 <span class="badge '+(c.jsRuntime?'on">✓':'off">缺失')+'</span> 代理 <span class="badge '+(c.proxy?'on">已连 '+esc(c.proxyPort||''):'off">未开')+'</span><br>各平台可用哪条下载通道可在上方下拉框分别指定（默认「自动」按站点降级，指定后失败不自动切换）；切换立即生效并记住，重启服务后依然有效。小红书登录态只在本机读取、不保存不上传 Cookie。</details>';}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function render(list){$('#clearHistory').disabled=list.some(j=>j.status==='running');$('#jobs').innerHTML=list.length?list.map(j=>{
  const running=(j.phase?esc(j.phase)+' · ':'')+j.pct.toFixed(1)+'% '+(j.speed?'· '+esc(j.speed):'')+' '+(j.eta&&j.eta!=='Unknown'?'ETA '+esc(j.eta):'');
  const ahead=Math.max(0,(j.queuePos||1)-1);
  const st=j.status==='done'?'<span class="st-done">下载好了'+(j.note?' · '+esc(j.note):'')+'</span>':j.status==='staged'?'<span class="st-warn">下载好了，未搬移</span>':j.status==='error'?'<span class="st-err">下载失败</span>':j.status==='queued'?'<span class="st-queue">'+esc(j.phase||'排队中')+' · 前面还有 '+ahead+' 个任务</span>':running;
  const detail=j.status==='staged'?(j.note?'<div class="warn">'+esc(j.note)+'</div>':''):(j.err?'<div class="err">'+esc(j.err)+'</div>':'');
  const mixLine=j.mixNote?'<div class="mixnote">'+esc(j.mixNote)+'</div>':'';
  const action=j.status==='done'||j.status==='staged'?'<a href="#" data-reveal-job="'+esc(j.id)+'">打开文件所在位置</a>':j.status==='error'?'<a href="#" data-retry-job="'+esc(j.id)+'">再试一次</a>':'';
  const chText=platformName(j.platform)+(j.channel==='auto'?' · 自动':' · '+channelName(j.channel));
  const chBadge='<span class="chbadge">'+esc(chText)+'</span>';
  return '<div class="job '+esc(j.status)+'"><div class="name">'+esc(j.name)+chBadge+'</div><div class="bar"><i style="width:'+j.pct+'%"></i></div><div class="meta"><span>'+st+'</span>'+action+'</div>'+mixLine+detail+'</div>';
}).join(''):'<div class="empty">还没有下载记录，贴一个链接试试。</div>';$('#jobs').querySelectorAll('[data-reveal-job]').forEach(a=>a.addEventListener('click',e=>{e.preventDefault();api('/api/reveal',{id:a.dataset.revealJob});}));
$('#jobs').querySelectorAll('[data-retry-job]').forEach(a=>a.addEventListener('click',async e=>{e.preventDefault();if(a.dataset.busy)return;a.dataset.busy='1';a.textContent='正在重试…';try{await api('/api/retry',{id:a.dataset.retryJob});tick();}catch(error){const field=$('#formErr');field.textContent=error.message;field.classList.add('show');a.textContent='重试';delete a.dataset.busy;}}));}
$('#clearHistory').onclick=async()=>{const btn=$('#clearHistory');if(btn.disabled)return;btn.disabled=true;btn.textContent='正在清空…';try{await api('/api/clear-history',{});await tick();}catch(error){const field=$('#formErr');field.textContent=error.message||'清空记录失败';field.classList.add('show');}finally{btn.textContent='清空记录（不会删视频）';}};
async function refreshDir(){try{const c=await api('/api/config');if(c&&c.dir)$('#dir').textContent=c.dir;}catch{}}
/* 合集嗅探：先列出合集里的每一集，勾选后再下载 */
const sniffSel=new Map();      // sniffId -> Set(集号)，跨轮询保留勾选状态
const sniffMsgs=new Map();     // sniffId -> 面板提示文案
const hiddenSniffs=new Set();  // 用户点过「关闭」的记录
function selOf(id){if(!sniffSel.has(id))sniffSel.set(id,new Set());return sniffSel.get(id);}
function renderSniffs(list){
  const box=$('#sniffPanel'),shown=list.filter(s=>!hiddenSniffs.has(s.id));
  if(!shown.length){box.innerHTML='';return;}
  box.innerHTML=shown.map(s=>{
    const sel=selOf(s.id);
    const head=s.status==='running'?esc(s.phase||'枚举中…'):s.status==='error'?'<span class="st-err">嗅探失败</span>':'合集 '+esc(s.mixId||'')+' · 共 <b>'+s.total+'</b> 集'+(s.current?'（你贴的是第 '+s.current+' 集）':'');
    const actions=s.status==='done'&&s.episodes.length?'<button type="button" data-sniff-all="'+esc(s.id)+'">'+(sel.size===s.episodes.length?'取消全选':'全选')+'</button><button type="button" data-sniff-go="'+esc(s.id)+'">下载所选（'+sel.size+'）</button>':'';
    const msg=sniffMsgs.get(s.id)?'<div class="sniffmsg">'+esc(sniffMsgs.get(s.id))+'</div>':'';
    const detail=s.status==='error'?'<div class="err">'+esc(s.err||'嗅探失败')+'</div>':(s.note?'<div class="sniffmsg">'+esc(s.note)+'</div>':'');
    const rows=s.episodes.map(ep=>'<label class="sniffrow"><input type="checkbox" data-sniff="'+esc(s.id)+'" data-ep="'+ep.episode+'"'+(sel.has(ep.episode)?' checked':'')+'><span class="ep">第'+String(ep.episode).padStart(2,'0')+'集</span><span class="nm">'+esc(ep.title)+'</span><a href="'+esc(ep.url)+'" target="_blank" rel="noreferrer noopener">打开</a></label>').join('');
    return '<div class="sniffcard"><div class="sniffhead">'+head+'<span class="spacer"></span>'+actions+'<button type="button" data-sniff-close="'+esc(s.id)+'">关闭</button></div>'+msg+detail+(rows?'<div class="snifflist">'+rows+'</div>':'')+'</div>';
  }).join('');
  box.querySelectorAll('input[data-sniff]').forEach(cb=>{cb.onchange=()=>{const set=selOf(cb.dataset.sniff),ep=Number(cb.dataset.ep);if(cb.checked)set.add(ep);else set.delete(ep);const go=box.querySelector('[data-sniff-go="'+cb.dataset.sniff+'"]');if(go)go.textContent='下载所选（'+set.size+'）';const all=box.querySelector('[data-sniff-all="'+cb.dataset.sniff+'"]'),s=shown.find(x=>x.id===cb.dataset.sniff);if(all&&s)all.textContent=set.size===s.episodes.length?'取消全选':'全选';};});
  box.querySelectorAll('[data-sniff-all]').forEach(btn=>{btn.onclick=()=>{const s=shown.find(x=>x.id===btn.dataset.sniffAll);if(!s)return;const set=selOf(s.id);if(set.size===s.episodes.length)set.clear();else s.episodes.forEach(e=>set.add(e.episode));renderSniffs(list);};});
  box.querySelectorAll('[data-sniff-go]').forEach(btn=>{btn.onclick=async()=>{const id=btn.dataset.sniffGo,set=selOf(id);if(!set.size){sniffMsgs.set(id,'请先勾选要下载的剧集');renderSniffs(list);return;}btn.disabled=true;btn.textContent='正在加入队列…';try{const r=await api('/api/mix-download',{id,episodes:[...set]});sniffMsgs.set(id,'已加入下载队列 '+r.queued+' 集'+(r.skipped?'（另有 '+r.skipped+' 集已在队列里）':''));}catch(e){sniffMsgs.set(id,e.message||'加入队列失败');}renderSniffs(list);tick();};});
  box.querySelectorAll('[data-sniff-close]').forEach(btn=>{btn.onclick=()=>{hiddenSniffs.add(btn.dataset.sniffClose);renderSniffs(list);};});
}
$('#sniff').onclick=async()=>{const input=$('#url'),err=$('#formErr'),btn=$('#sniff'),u=input.value.trim();if(!u){err.textContent='先把合集里任意一集的链接贴在上面的输入框里';err.classList.add('show');return;}err.classList.remove('show');err.textContent='';btn.disabled=true;btn.textContent='嗅探中…';try{const r=await api('/api/mix-sniff',{url:u});sniffMsgs.set(r.id,'已开始枚举（约 20 秒～2 分钟），完成后在下面勾选');tick();}catch(e){err.textContent=e.message||'嗅探失败';err.classList.add('show');}finally{btn.disabled=false;btn.textContent='嗅探合集';}};
async function tick(){const l=await api('/api/jobs');render(l);let sn=[];try{sn=await api('/api/mix-sniffs');renderSniffs(sn);}catch{}if(document.visibilityState==='visible')refreshDir();if(l.some(j=>j.status==='running'||j.status==='queued')||sn.some(s=>s.status==='running'))setTimeout(tick,800);else setTimeout(tick,3000);}
$('#go').onclick=async()=>{const input=$('#url'),btn=$('#go'),err=$('#formErr'),u=input.value.trim();if(!u)return;err.classList.remove('show');err.textContent='';btn.disabled=true;btn.textContent='正在添加…';try{await api('/api/download',{url:u,mix:$('#mixAll').checked});input.value='';tick();}catch(e){err.textContent=e.message||'下载任务创建失败';err.classList.add('show');}finally{btn.disabled=false;btn.textContent='开始下载';}};
$('#url').addEventListener('keydown',e=>{if(e.key==='Enter')$('#go').click();});
/* 「更改」「打开文件夹」按钮已停用，对应事件一并注释（元素不在 DOM 里，
   保留这两行会因 $('#pick') 为 null 抛错，导致后面的 refreshConf()/tick() 都不执行）。
   恢复显示：取消下面两行注释，并把上面 .actions 那段 HTML 注释去掉。
$('#pick').onclick=async()=>{const r=await api('/api/pick-dir',{});if(r.dir)$('#dir').textContent=r.dir;};
$('#openDir').onclick=()=>api('/api/reveal',{dir:1});
*/
refreshConf();tick();
</script></div></body></html>`;

// ── HTTP 服务 ──
let PROXY_ON = !!ACTIVE_PROXY;
// SelfServer 内嵌版：允许本工具页面被宿主项目的 /video/ 页以 iframe 嵌套。
// CSP host-source 不支持端口通配，而宿主端口可配置，因此只能运行时注入；手动启动时缺省为 '*'。
const FRAME_ANCESTORS = process.env.FRAME_ANCESTORS || '*';
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  // 原为 'X-Frame-Options': 'DENY'。该头无 ALLOW-FROM 可用（已废弃），
  // 真正的嵌套策略由下面 CSP 的 frame-ancestors 执行，移除它不会放宽实际防护。
};
const PAGE_CSP = `default-src 'none'; base-uri 'none'; connect-src 'self'; form-action 'none'; frame-ancestors ${FRAME_ANCESTORS}; script-src 'nonce-${PAGE_NONCE}'; style-src 'unsafe-inline'`;

// ── 访问范围：跟随宿主 GUI 的「服务地址 / 端口」──
// 上游定位是「仅本机访问」，硬编码只认 localhost / 127.0.0.1。嵌入 SelfServer 后
// 由宿主注入：GUI 开放到哪（含 0.0.0.0 的局域网 IP），这里就允许哪；
// GUI 只开本机时行为与上游一致。脱离宿主独立运行时用下面的兜底名单。
function envList(name) {
  return String(process.env[name] || '').split(',').map(s => s.trim()).filter(Boolean);
}
// IPv6 在 URL 里带方括号（[::1]），统一去掉再比较
const normalizeHost = (value) => String(value || '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
const ALLOWED_HOSTS = envList('SELF_ALLOWED_HOSTS').length
  ? envList('SELF_ALLOWED_HOSTS').map(normalizeHost)
  : ['127.0.0.1', 'localhost'];
const ALLOWED_ORIGINS = envList('SELF_ALLOWED_ORIGINS');
const BIND_HOST = String(process.env.SELF_BIND_HOST || '').trim();

function isAllowedHost(value) {
  if (typeof value !== 'string' || !value) return false;
  let hostname;
  try { hostname = new URL(`http://${value}`).hostname; } catch { return false; }
  return ALLOWED_HOSTS.includes(normalizeHost(hostname));
}

function isAllowedOrigin(value, requestHost) {
  if (!value) return true;                       // 非浏览器调用（curl 等）不带 Origin
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  // SelfServer 内嵌版：宿主启用 HTTPS 后，iframe 里发来的 Origin 是 https://…，
  // 只认 http: 会把所有 POST 判 403。放宽协议后仍受下方来源名单与 Host 白名单约束。
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!ALLOWED_ORIGINS.length) {                 // 独立运行：沿用上游的本机限制
    return parsed.origin === value
      && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  }
  // 1) 宿主注入的来源（主页 iframe）
  if (ALLOWED_ORIGINS.includes(value)) return true;
  // 2) 同源：用户「在新标签打开本工具页面」时 Origin 就是它自己的 host:port。
  //    请求 Host 已被 isAllowedHost 校验过，因此这里不会放宽到外部站点。
  return !!requestHost && parsed.host.toLowerCase() === String(requestHost).toLowerCase();
}

function tokenMatches(value) {
  const received = Buffer.from(String(value || ''), 'utf8');
  const expected = Buffer.from(API_TOKEN, 'utf8');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function publicJob(job) {
  const { id, name, pct, speed, eta, status, err, merging, phase, attempt, note, t } = job;
  // 排队中的任务把「第几位」算进 phase，前端不必自己数队列
  const queuePos = status === 'queued' ? pendingQueue.indexOf(id) + 1 : 0;
  return { id, name, pct, speed, eta, status, err, merging, phase: status === 'queued' ? `排队中 · 第 ${queuePos} 位` : phase, attempt, note, t, queuePos, mixNote: job.mixNote || '', channel: job.channel || 'auto', platform: job.platform || 'general' };
}

function responseHeaders(contentType, extra = {}) {
  return { ...SECURITY_HEADERS, 'Content-Type': contentType, ...extra };
}

function json(res, obj, code = 200) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  res.writeHead(code, responseHeaders('application/json; charset=utf-8'));
  res.end(JSON.stringify(obj));
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function body(req) {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      const length = Number(declared);
      if (!Number.isSafeInteger(length) || length < 0) {
        req.resume();
        return reject(httpError(400, '无效的 Content-Length'));
      }
      if (length > MAX_JSON_BODY) {
        req.resume();
        return reject(httpError(413, '请求内容过大'));
      }
    }
    let data = '';
    const decoder = new StringDecoder('utf8');
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_JSON_BODY) return fail(httpError(413, '请求内容过大'));
      data += decoder.write(chunk);
    });
    req.on('aborted', () => fail(httpError(408, '请求已中断')));
    req.on('error', () => fail(httpError(400, '请求读取失败')));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const value = JSON.parse(data + decoder.end() || '{}');
        if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(httpError(400, '请求内容必须是 JSON 对象'));
        resolve(value);
      }
      catch { reject(httpError(400, 'JSON 格式无效')); }
    });
  });
}

function bringExplorerToFront(folder) {
  const helper = path.join(BUNDLED_BIN, 'focus-explorer-v2.exe');
  if (!fs.existsSync(helper)) return;
  const focus = spawn(helper, [path.resolve(folder)], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
  });
  focus.on('error', () => {});
  focus.unref();
}

function revealInExplorer(target, showDirectory) {
  const resolved = path.resolve(target);
  const folder = showDirectory || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()
    ? resolved
    : path.dirname(resolved);
  const args = showDirectory || folder === resolved ? [folder] : [`/select,${resolved}`];
  const explorer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), args, { windowsHide: false, detached: true, stdio: 'ignore' });
  explorer.on('error', () => {});
  explorer.unref();
  setTimeout(() => bringExplorerToFront(folder), 500);
}

const server = http.createServer(async (req, res) => {
  try {
  if (!isAllowedHost(req.headers.host)) return json(res, { err: 'forbidden host' }, 403);
  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
    res.writeHead(200, responseHeaders('text/html; charset=utf-8', { 'Content-Security-Policy': PAGE_CSP }));
    return res.end(PAGE);
  }
  if (req.url.startsWith('/favicon')) { res.writeHead(204, SECURITY_HEADERS); return res.end(); }
  // 每次都以磁盘配置为准：宿主可能在运行中改写下载目录与白名单
  if (req.url.startsWith('/api/')) reloadConf();
  if (req.method === 'GET' && req.url === '/api/config') return json(res, {
    app: APP_ID,
    build: BUILD_ID,
    instance: INSTANCE_ID,
    pid: process.pid,
    dir: conf.dir,
    cookiesFile: hasCookieFile(),
    boot: BOOT_ID,
    dirWritable: dirWritable(),
    relay: !!RELAY_URL,
    ytdlp: !!YTDLP_CMD,
    ffmpeg: !!FFMPEG,
    jsRuntime: !!JS_NODE,
    proxy: PROXY_ON,
    proxyPort: ACTIVE_PROXY ? (ACTIVE_PROXY.match(/:(\d+)\/?$/) || [])[1] || '' : '',
    xiaohongshu: true,
    yangshipin: true,
    // 平台与通道清单交给页面渲染下拉列表，避免两侧各写一份
    platforms: PLATFORMS.map(({ id, name }) => ({
      id, name,
      channels: channelsFor(id).map((item) => ({ id: item.id, label: item.label })),
    })),
    platformChannels: platformChannels(),
  });
  if (req.method === 'GET' && req.url === '/api/jobs') return json(res, [...jobs.values()].sort((a, b) => b.t - a.t).slice(0, 30).map(publicJob));
  if (req.method === 'GET' && req.url === '/api/mix-sniffs') return json(res, [...sniffs.values()].sort((a, b) => b.t - a.t).slice(0, 10).map(publicSniff));
  if (req.method === 'GET' && req.url === '/api/platform-channel') return json(res, { platformChannels: platformChannels() });
  if (req.method !== 'POST') return json(res, { err: 'bad' }, 404);
  // 跨站防护靠「Origin 白名单 + 每进程 token」：token 只存在于本工具自己的页面里，
  // 外部站点既拿不到也无法跨源读取，因此不能再要求 Sec-Fetch-Site 为 same-origin
  // —— 宿主把本工具嵌在页面内（同机不同端口、甚至局域网 IP）都会被误判。
  if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
    req.resume();
    return json(res, { err: 'forbidden request：当前页面的来源不在允许列表内' }, 403);
  }
  if (!tokenMatches(req.headers['x-video-downloader-token'])) {
    req.resume();
    // 最常见的原因：服务重启后 token 变了，而宿主内嵌的页面还拿着旧 token
    return json(res, { err: 'forbidden request：页面已过期（服务重启过），请刷新本页面' }, 403);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
    req.resume();
    return json(res, { err: 'Content-Type 必须是 application/json' }, 415);
  }
  let b;
  try { b = await body(req); }
  catch (error) { return json(res, { err: error.message || '请求无效' }, error.statusCode || 400); }
  if (req.url === '/api/retry') {
    const previous = typeof b.id === 'string' ? jobs.get(b.id) : null;
    if (!previous || previous.status !== 'error') return json(res, { err: '没有找到可重试的失败任务' }, 400);
    for (const j of jobs.values()) if (j.url === previous.url && isActive(j)) return json(res, { id: j.id, note: '已在下载中' });
    return json(res, { id: newJob(previous.url, previous.dir, { mixIndex: previous.mixIndex, mixTotal: previous.mixTotal }).id });
  }
  if (req.url === '/api/clear-history') {
    let cleared = 0;
    for (const [id, job] of jobs) {
      // 进行中的任务不能删；排队中的可以，清空记录即取消排队
      if (job.status !== 'running') {
        dropJob(id);
        cleared++;
      }
    }
    return json(res, { ok: true, cleared });
  }
  if (req.url === '/api/platform-channel') {
    // 各平台的下载通道是持久配置：改一次写进 config.json，重启后仍是这条
    const platform = PLATFORMS.find((item) => item.id === String(b.platform || ''));
    if (!platform) return json(res, { err: '未知的平台' }, 400);
    const channel = String(b.channel || '');
    if (!channelAllowed(platform.id, channel)) return json(res, { err: `${platform.name}没有这条下载通道` }, 400);
    reloadConf();
    conf.platformChannels = { ...platformChannels(), [platform.id]: channel };
    try { saveConf(conf); }
    catch (error) { return json(res, { err: `保存平台通道配置失败：${error.message}` }, 500); }
    console.log(`[config] ${platform.name} 的下载通道改为 ${channel}`);
    return json(res, { ok: true, platformChannels: platformChannels() });
  }
  if (req.url === '/api/download') {
    if (typeof b.url !== 'string' || b.url.length > 16384) return json(res, { err: '请提供有效长度的视频链接文本' }, 400);
    let url = extractUrl(b.url);
    if (!url) return json(res, { err: '没有识别到 http/https 视频链接' }, 400);
    try { const u = new URL(url); if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error(); }
    catch { return json(res, { err: '视频链接格式无效或包含账号密码' }, 400); }
    if (yangshipin.isYangshipinUrl(url)) {
      try { url = yangshipin.normalizeUrl(url).href; }
      catch (error) { return json(res, { err: error.message }, 400); }
      if (!FFMPEG) return json(res, { err: '缺少音视频校验组件，请重新启动工具准备运行环境' }, 400);
    } else if (!YTDLP_CMD) return json(res, { err: '未找到可用的 yt-dlp 引擎' }, 400);
    if (!FFMPEG) return json(res, { err: '缺少通过校验的 FFmpeg，请重新运行安装入口' }, 503);
    if (isXiaohongshuUrl(url)) {
      try { url = await resolveXiaohongshuUrl(url); } catch {}
    }
    for (const j of jobs.values()) if (j.url === url && isActive(j)) return json(res, { id: j.id, note: '已在下载中' });  // 去重:同链接正在下或已排队就不重复起
    reloadConf();                                            // 以磁盘目录为准,避免用到宿主刚改过之前的旧值
    return json(res, { id: newJob(url, conf.dir, { downloadMix: b.mix === true }).id });
  }
  if (req.url === '/api/pick-dir') {
    // 异步 spawn:选择框会一直开着直到用户操作,若用 spawnSync 会阻塞整个单线程服务(下载全假卡)
    // 目录名可能含中文,而 PowerShell 5.1 默认按 GBK 输出,按 utf8 解码会得到乱码目录
    // (乱码目录建不出来,后续任务就会报「保存目录无法写入」),因此让 PowerShell 输出 Base64。
    const c = IS_WIN
      ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-STA', '-NoProfile', '-Command', "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.FolderBrowserDialog; if($f.ShowDialog() -eq 'OK'){[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($f.SelectedPath)))}"]]
      : ['osascript', ['-e', 'POSIX path of (choose folder with prompt "选择视频保存位置")']];
    const ch = spawn(c[0], c[1], { windowsHide: true });
    let out = '';
    ch.stdout.on('data', (d) => (out += d.toString('utf8')));
    ch.on('error', () => json(res, { dir: null }));
    ch.on('close', (code) => {
      const raw = out.trim();
      if (code === 0 && raw) {
        // Windows 分支输出的是 Base64；解不出有效目录时回退按明文处理
        let dir = raw;
        if (/^[A-Za-z0-9+/=]+$/.test(raw)) {
          const decoded = Buffer.from(raw, 'base64').toString('utf8');
          if (decoded && fs.existsSync(decoded)) dir = decoded;
        }
        if (!fs.existsSync(dir)) { json(res, { err: '没有获得有效的目录路径，请重试' }, 400); return; }
        // SelfServer 内嵌版：白名单存在时，界面里的目录选择器也不允许越界。
        if (!isDirAllowed(dir)) { json(res, { err: '该目录不在允许的目录范围内，请在宿主页面中重新选择' }, 403); return; }
        // 选目录期间宿主可能已改过配置，先重读再合并，避免把旧白名单写回磁盘
        try { const updated = { ...reloadConf(), dir: dir.replace(/[\\/]$/, '') }; saveConf(updated); conf = updated; json(res, { dir: conf.dir }); }
        catch { json(res, { err: '无法保存目录设置，请确认程序目录可写' }, 500); }
      }
      else json(res, { dir: null });
    });
    return;
  }
  if (req.url === '/api/reveal') {
    let target;
    let showDir = false;
    if (b.dir) {
      target = conf.dir;
      showDir = true;
    } else {
      const job = jobs.get(String(b.id || ''));
      if (!job || (job.status !== 'done' && job.status !== 'staged')) return json(res, { err: '没有找到已完成的下载任务' }, 404);
      target = job.file || job.dir;
    }
    if (!target) return json(res, { err: '没有可打开的路径' }, 404);
    if (!fs.existsSync(target)) { target = conf.dir; showDir = true; }
    if (IS_WIN) revealInExplorer(target, showDir);
    else { showDir ? spawnSync('open', [target]) : spawnSync('open', ['-R', target]); }
    return json(res, { ok: 1 });
  }
  if (req.url === '/api/mix-sniff') {
    // 嗅探只起一个后台枚举（20 秒~2 分钟），结果靠 GET /api/mix-sniffs 轮询；
    // server.requestTimeout 只有 15 秒，所以这里绝不能让请求一直挂着。
    if (typeof b.url !== 'string' || b.url.length > 16384) return json(res, { err: '请提供有效长度的视频链接文本' }, 400);
    let url = extractUrl(b.url);
    if (!url) return json(res, { err: '没有识别到 http/https 视频链接' }, 400);
    try { const u = new URL(url); if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error(); }
    catch { return json(res, { err: '链接格式不正确' }, 400); }
    if (!JS_NODE || !fs.existsSync(DOUYIN_MIX_RESOLVER)) {
      return json(res, { err: '缺少临时浏览器组件（node / 解析脚本），无法枚举合集' }, 503);
    }
    reloadConf();
    return json(res, { id: sniffMix(url).id });
  }
  if (req.url === '/api/mix-download') {
    const record = typeof b.id === 'string' ? sniffs.get(b.id) : null;
    if (!record) return json(res, { err: '没有找到这次嗅探记录，请重新嗅探' }, 400);
    if (record.status !== 'done') return json(res, { err: '合集还没枚举完成' }, 400);
    const wanted = Array.isArray(b.episodes)
      ? b.episodes.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
      : [];
    if (!wanted.length) return json(res, { err: '请先勾选要下载的剧集' }, 400);
    reloadConf();
    let queued = 0;
    let skipped = 0;
    for (const item of record.episodes) {
      if (!wanted.includes(item.episode)) continue;
      let active = false;
      for (const other of jobs.values()) if (other.url === item.url && isActive(other)) { active = true; break; }
      if (active) { skipped += 1; continue; }   // 同一集正在下载/已在队列里就不再排一次
      newJob(item.url, conf.dir, { mixIndex: item.episode, mixTotal: record.total });
      queued += 1;
    }
    if (!queued && skipped) return json(res, { queued: 0, skipped, note: '勾选的剧集都已在下载队列里' });
    if (!queued) return json(res, { err: '勾选的剧集与合集列表不匹配，请重新嗅探' }, 400);
    return json(res, { queued, skipped });
  }
  json(res, { err: 'bad' }, 404);
  } catch (error) { json(res, { err: error.statusCode ? error.message : '操作失败，请检查保存目录或重新启动工具' }, error.statusCode || 500); }
});
server.requestTimeout = 15000;
server.headersTimeout = 10000;

// 端口 3210 起顺延；重复启动复用相同版本，源码更新后避开尚未退出的旧实例。
function openBrowser(url) {
  if (process.env.NO_OPEN) return;
  IS_WIN ? spawnSync('cmd', ['/c', 'start', '', url]) : spawnSync('open', [url]);
}

function probeExisting(port, cb) {
  let settled = false;
  const finish = (value) => { if (!settled) { settled = true; cb(value); } };
  const req = http.get({ host: '127.0.0.1', port, path: '/api/config', timeout: 1000 }, (res) => {
    let data = '';
    res.on('data', (d) => (data += d));
    res.on('end', () => {
      try {
        const existing = JSON.parse(data);
        finish(existing.app === APP_ID && existing.build === BUILD_ID && existing.instance === INSTANCE_ID);
      } catch { finish(false); }
    });
  });
  req.on('timeout', () => { req.destroy(); finish(false); });
  req.on('error', () => finish(false));
}

function listen(port, tries) {
  server.once('error', (e) => {
    server.removeListener('listening', onListening);
    if (!['EADDRINUSE', 'EACCES'].includes(e.code)) { console.error('启动失败:', e.message); process.exit(1); }
    probeExisting(port, (sameApp) => {
      if (sameApp) {
        const url = `http://localhost:${port}`;
        console.log(`视频下载器已在运行 → ${url}`);
        openBrowser(url);
        process.exit(0);
      }
      if (tries > 0) listen(port + 1, tries - 1);
      else { console.error('启动失败:没有可用端口'); process.exit(1); }
    });
  });
  function onListening() {
    const url = `http://localhost:${port}`;
    detectProxy((proxyUrl) => {
      ACTIVE_PROXY = proxyUrl;
      PROXY_ON = !!proxyUrl;
      if (proxyUrl) {
        process.env.HTTPS_PROXY = proxyUrl;
        process.env.HTTP_PROXY = proxyUrl;
      }
      console.log(`\n  🎬 视频下载器 → ${url}`);
      console.log(`  引擎: ${YTDLP_CMD ? (YTDLP_CMD.length > 1 ? 'zipapp+python' : 'Windows 独立版') : '❌ 无'}  ffmpeg: ${FFMPEG ? '✓' : '无'}  Node: ${JS_NODE ? '✓' : '无'}  代理: ${ACTIVE_PROXY || '未开(YouTube不可用)'}\n`);
      openBrowser(url);
    });
  }
  // 监听地址同样跟随宿主：GUI 填 0.0.0.0 就对外监听，只填 127.0.0.1 则仅本机。
  // 空值按 Node 默认（全部接口）处理，宿主未注入时保持上游的 127.0.0.1。
  const bindHost = BIND_HOST && BIND_HOST !== '*' ? BIND_HOST : (BIND_HOST ? '0.0.0.0' : '127.0.0.1');
  server.listen(port, bindHost, onListening);
}
// 任何未被接住的 Promise 拒绝都不允许终止进程：下载任务里的异常应该只让
// 那一个任务失败，否则整个下载服务会闪退、主页 iframe 变成 ERR_CONNECTION_REFUSED。
process.on('unhandledRejection', (reason) => {
  console.log(`[unhandledRejection] ${(reason && reason.stack) || reason}`);
  for (const job of jobs.values()) {
    if (job.status === 'running') onJobCrash(job, reason instanceof Error ? reason : new Error(String(reason)));
  }
});
process.on('uncaughtException', (error) => {
  console.log(`[uncaughtException] ${(error && error.stack) || error}`);
});

if (require.main === module) {
  const configuredPort = Number(process.env.PORT);
  const hasConfiguredPort = Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535;
  listen(hasConfiguredPort ? configuredPort : 3210, hasConfiguredPort ? 0 : 9);
}

module.exports = {
  inspectMedia, isXiaohongshuUrl, resolveXiaohongshuUrl,
  extractDouyinVideoId, getDouyinVideoInfo, isDouyinMediaUrl, newJob, isAllowedHost, isAllowedOrigin,
  publicJob, MAX_JSON_BODY, BUILD_ID, INSTANCE_ID, finishVideoJob,
  isDirAllowed, APP_ID, douyinCookieBrowsers, readDefaultBrowserProgId, hasCookieFile,
  // 供测试脚本验证「同时最多 3 个、超出排队」这条调度规则
  MAX_PARALLEL_DOWNLOADS, queueDepth, runningCount, pumpQueue,
  // 供测试脚本验证「成品存在时不得报失败」这条判定
  findStagedProduct, markStaged, finishDouyinError, cleanupAfterSuccess,
};
