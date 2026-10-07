'use strict';
// 抖音播放地址捕获（内嵌版新增）。
//
// 背景：抖音详情接口 /aweme/v1/web/aweme/detail/ 现已要求浏览器端生成的 a_bogus 签名，
// yt-dlp 的抖音提取器尚未实现（源码里留有 TODO），无论 cookie 与版本都取不到播放地址。
// 这里改走「真实浏览器」路线：用带用户 cookie 的临时无头浏览器打开视频页，监听网络请求
// 直接抓取媒体地址（抖音网页播放器必然会请求），交回服务端下载。
//
// 与上游 douyin-anonymous-resolver.js 的区别：
//   上游：拦截 XHR/JSON 响应体，从详情 JSON 里挑播放地址（现已拿不到）
//   本文件：直接匹配媒体请求 URL（不解析 JSON，对抖音的接口风控不敏感）
//
// 隐私：cookie 只从本机 cookies.txt 读入浏览器，不导出、不落盘、不上传。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { findBrowser, CdpClient, waitForDevTools, findPageTarget, stopBrowser, watchBrowserOwner } = require('./douyin-anonymous-resolver');

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MEDIA_TIMEOUT_MS = 50000;
const BROWSER_ARGS = [
  '--headless=new', '--incognito', '--mute-audio', '--disable-gpu', '--disable-extensions',
  '--no-sandbox', '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required', '--lang=zh-CN',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 解析 Netscape cookies.txt ──
function parseCookieFile(file) {
  if (!file || !fs.existsSync(file)) return [];
  const out = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    let line = raw;
    if (!line) continue;
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    else if (line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 7) continue;
    const domain = cols[0];
    const pathValue = cols[2];
    const secure = String(cols[3]).toUpperCase() === 'TRUE';
    const expires = Number(cols[4]);
    const name = cols[5];
    const value = cols.slice(6).join('\t');
    if (!domain || !name) continue;
    out.push({ name, value, domain, path: pathValue || '/', secure, expires: expires > 0 ? Math.floor(expires) : -1 });
  }
  return out;
}

function isMediaUrl(value) {
  const url = String(value || '');
  if (!/^https?:/i.test(url)) return false;
  if (/(?:^|\/\/|\.)douyinvod\.com|(?:^|\/\/|\.)bytecdn\.cn|(?:^|\/\/|\.)zjcdn\.com/i.test(url)) return true;
  // 只认抖音自己的播放接口，不认任意站点的 .mp4（页面里常有无关媒体）
  return /\/aweme\/v1\/play\//i.test(url);
}

const isM3u8 = (value) => /\.m3u8(?:\?|$)/i.test(String(value || ''));

async function resolveMedia(videoId, cookieFile, proxy) {
  if (!/^\d{15,25}$/.test(String(videoId || ''))) throw new Error('抖音视频编号无效');
  const browser = findBrowser();
  if (!browser) throw new Error('需要安装 Chrome 或 Edge 才能启动临时浏览器');

  const cookies = parseCookieFile(cookieFile);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shinewood-douyin-media-'));
  const args = [...BROWSER_ARGS, '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'];
  if (proxy) args.splice(args.length - 1, 0, `--proxy-server=${proxy}`);
  const child = spawn(browser, args, { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let browserLog = '';
  if (child.stdout) child.stdout.on('data', (d) => { browserLog = (browserLog + d.toString('utf8')).slice(-300); });
  if (child.stderr) child.stderr.on('data', (d) => { browserLog = (browserLog + d.toString('utf8')).slice(-300); });
  child.on('error', () => {});
  const releaseOwnerWatch = watchBrowserOwner(child, MEDIA_TIMEOUT_MS + 20000);

  let cdp;
  try {
    const port = await waitForDevTools(profileDir, child).catch((error) => {
      throw new Error(`${error.message}（exit=${child.exitCode}${browserLog ? ' | ' + browserLog.replace(/\s+/g, ' ').slice(0, 160) : ''}）`);
    });
    const target = await findPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.setUserAgentOverride', { userAgent: DESKTOP_UA, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Windows' });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})" });
    for (let i = 0; i < cookies.length; i += 40) {
      try { await cdp.send('Network.setCookies', { cookies: cookies.slice(i, i + 40) }); }
      catch { /* 少数条目被拒不影响整体 */ }
    }

    const media = new Map();   // url -> 'video' | 'audio' | 'hls'
    const kindOf = (url) => {
      if (isM3u8(url)) return 'hls';
      if (/media-audio|[-_]audio[-_]|audio\//i.test(url)) return 'audio';
      return 'video';
    };
    cdp.on((message) => {
      if (message.method !== 'Network.requestWillBeSent') return;
      const url = String((message.params.request || {}).url || '');
      if (!isMediaUrl(url)) return;
      if (!media.has(url)) media.set(url, kindOf(url));
    });

    // 双保险：页面 <video> 元素的真实 src
    (async () => {
      for (let i = 0; i < MEDIA_TIMEOUT_MS / 1000; i++) {
        await sleep(1000);
        try {
          const result = await cdp.send('Runtime.evaluate', {
            returnByValue: true,
            expression: "(() => { const v=[...document.querySelectorAll('video')].sort((a,b)=>b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight)[0]; return v ? (v.currentSrc||v.src||'') : ''; })()",
          });
          const src = String((result.result || {}).value || '');
          if (src && isMediaUrl(src) && !media.has(src)) media.set(src, kindOf(src));
        } catch { /* 页面还在导航 */ }
        if (media.size) return;
      }
    })().catch(() => {});

    await cdp.send('Page.navigate', { url: `https://www.douyin.com/video/${videoId}` });

    const started = Date.now();
    while (Date.now() - started < MEDIA_TIMEOUT_MS) {
      if (media.size) break;
      await sleep(1000);
    }
    // 抖音网页播放器用 MSE 分轨播放：视频轨与音频轨是两条独立请求，缺一不可
    const pick = (kind) => { for (const [url, k] of media) if (k === kind) return url; return ''; };
    const hls = pick('hls');
    const video = pick('video');
    const audio = pick('audio');
    const primary = hls || video;
    if (!primary) {
      throw new Error('临时浏览器没有抓到播放地址。常见原因：抖音弹出了登录/验证要求（登录态已失效），'
        + '或短时间内请求过于频繁被限流。建议先在浏览器里确认该视频能正常播放，再等 1-3 分钟后重试'
        + '（连续重试会加重限流）');
    }

    let title = '';
    try {
      const result = await cdp.send('Runtime.evaluate', { returnByValue: true, expression: 'document.title.slice(0,200)' });
      title = String((result.result || {}).value || '');
    } catch { /* 标题取不到不影响下载 */ }

    return {
      id: String(videoId),
      title,
      url: primary,
      audioUrl: hls ? '' : audio,     // m3u8 自带音视频，不需要单独抓音频
      userAgent: DESKTOP_UA,
      referer: `https://www.douyin.com/video/${videoId}`,
    };
  } finally {
    releaseOwnerWatch();
    try { cdp && cdp.close(); } catch { /* 忽略 */ }
    stopBrowser(child);
    await sleep(300);
    const base = path.basename(profileDir);
    if (!base.startsWith('shinewood-douyin-media-')) throw new Error('临时目录检查失败');
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }); } catch { /* 忽略 */ }
  }
}

async function main() {
  const result = await resolveMedia(process.argv[2], process.argv[3] || '', process.argv[4] || '');
  process.stdout.write(JSON.stringify(result));
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(String(error.message || '临时浏览器抓取播放地址失败'));
    process.exitCode = 1;
  }).finally(() => { if (process.connected) process.disconnect(); });
}

module.exports = { parseCookieFile, isMediaUrl, resolveMedia };
