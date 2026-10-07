#!/usr/bin/env node
'use strict';
// 抖音合集（剧集）枚举（内嵌版新增，独立脚本）。
//
// 背景：一集视频的分享链接里没有剧集列表，列表只在签名接口
// /aweme/v1/web/mix/aweme/ 里（要登录态 + a_bogus），yt-dlp 与游客通道都看不到。
// 该接口按 cursor/count 分页，而视频页只会取「当前集及其后 5 集」这一段窗口，所以枚举做法是：
//   ① 打开用户给的视频页            → 确认 mix_id，并得到本窗口
//   ② 打开 /collection/<mix_id>     → 拿到第一页（第 1..6 集）
//   ③ 反复打开「已知最大集号那一集」的视频页：每开一页窗口往后推 5 集，直到集数不再增长
// 实测 18 集只需 1+4 次导航。截获页面那条带签名的请求 URL、改 cursor 重放会被风控
//（返回 HTML），所以只能让页面自己发请求。
//
// 只输出「集号 → 视频 id → 标题」，不带播放地址：每集直链是带签名的、几小时就过期，
// 服务端会在轮到那一集下载时再单独解析它自己的地址。
//
// 隐私：cookie 只从本机 cookies.txt 读入临时浏览器，不导出、不落盘、不上传；临时 profile 用后即删。
//
// 用法：node douyin-mix-resolver.js <videoId> [cookieFile] [proxy]
// 输出：stdout 一行 JSON；进度写在 stderr 的 `#progress ...` 行上。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { findBrowser, CdpClient, waitForDevTools, findPageTarget, stopBrowser, watchBrowserOwner } = require('./douyin-anonymous-resolver');
const { parseCookieFile } = require('./douyin-media-resolver');

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const NAV_TIMEOUT_MS = 25000;     // 每次导航等「合集接口响应」的上限
const MAX_ROUNDS = 8;             // 窗口递进最多 8 轮（每轮 +5 集，足够覆盖长合集）
const BROWSER_ARGS = [
  '--headless=new', '--incognito', '--mute-audio', '--disable-gpu', '--disable-extensions',
  '--no-sandbox', '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required', '--lang=zh-CN',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isMixApiUrl = (value) => /\/aweme\/v1\/web\/mix\/aweme\//i.test(String(value || ''));

function report(message) {
  process.stderr.write(`#progress ${message}\n`);
}

async function resolveMix(videoId, cookieFile, proxy) {
  if (!/^\d{15,25}$/.test(String(videoId || ''))) throw new Error('抖音视频编号无效');
  const browser = findBrowser();
  if (!browser) throw new Error('需要安装 Chrome 或 Edge 才能启动临时浏览器');

  const cookies = parseCookieFile(cookieFile);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shinewood-douyin-media-'));
  const args = [...BROWSER_ARGS, '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'];
  if (proxy) args.splice(args.length - 1, 0, `--proxy-server=${proxy}`);
  const child = spawn(browser, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('error', () => {});
  const releaseOwnerWatch = watchBrowserOwner(child, 240000);

  const episodes = new Map();       // 集号 -> { id, title }
  let mixId = '';
  let lastCaptureAt = 0;
  let sawTail = false;              // 是否已看到 has_more=0（合集末尾）
  let cdp;
  try {
    const port = await waitForDevTools(profileDir, child);
    const target = await findPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.setUserAgentOverride', { userAgent: DESKTOP_UA, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Windows' });
    for (let i = 0; i < cookies.length; i += 40) {
      try { await cdp.send('Network.setCookies', { cookies: cookies.slice(i, i + 40) }); }
      catch { /* 少数条目被拒不影响整体 */ }
    }

    const jsonRequests = new Map();   // requestId -> url
    cdp.on(async (message) => {
      if (message.method === 'Network.requestWillBeSent') {
        const url = String((message.params.request || {}).url || '');
        if (!isMixApiUrl(url)) return;
        const found = new URL(url).searchParams.get('mix_id');
        if (!mixId && found && /^\d+$/.test(found)) mixId = found;
        return;
      }
      if (message.method === 'Network.responseReceived') {
        const { requestId, response } = message.params;
        if (/json/i.test(String(response.mimeType || ''))) jsonRequests.set(requestId, String(response.url || ''));
        return;
      }
      if (message.method !== 'Network.loadingFinished' || !jsonRequests.has(message.params.requestId)) return;
      const url = jsonRequests.get(message.params.requestId);
      jsonRequests.delete(message.params.requestId);
      if (!isMixApiUrl(url)) return;
      try {
        const body = await cdp.send('Network.getResponseBody', { requestId: message.params.requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        const data = JSON.parse(text);
        const order = JSON.parse(data.item_id_to_episode || '{}');
        for (const item of data.aweme_list || []) {
          const index = Number(order[item.aweme_id]);
          if (!index || episodes.has(index)) continue;
          episodes.set(index, {
            id: String(item.aweme_id),
            title: String(item.desc || `第${index}集`).replace(/\s+/g, ' ').slice(0, 90),
          });
        }
        if (Number(data.has_more) === 0) sawTail = true;
        lastCaptureAt = Date.now();
      } catch { /* 单条响应解析失败不影响整体 */ }
    });

    // 打开地址并等一次合集接口响应；wantNew 为真时要求集数确有增加
    const visit = async (url, wantNew) => {
      const before = episodes.size;
      lastCaptureAt = 0;
      await cdp.send('Page.navigate', { url });
      const deadline = Date.now() + NAV_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await sleep(1000);
        if (lastCaptureAt && (!wantNew || episodes.size > before)) return true;
      }
      return false;
    };

    report('确认视频所属合集');
    await visit(`https://www.douyin.com/video/${videoId}`, false);
    if (!mixId) return { id: String(videoId), mixId: '', total: 0, current: 0, episodes: [] };

    report(`找到合集 ${mixId}，读取第 1 页`);
    await visit(`https://www.douyin.com/collection/${mixId}`, false);

    const walked = new Set();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const numbers = [...episodes.keys()].sort((a, b) => a - b);
      if (!numbers.length) break;
      const contiguous = numbers[numbers.length - 1] - numbers[0] + 1 === numbers.length;
      // 尾部已知、中间也无缺口 → 整个合集已经枚举完整
      if (sawTail && contiguous) break;
      // 找「第一个缺口」：从最小集号开始连续到哪里为止；缺口前那一集就是让窗口继续往后推的入口
      let cursor = numbers[0];
      for (const n of numbers) { if (n === cursor) cursor += 1; else break; }
      const tail = episodes.get(cursor - 1);
      if (!tail || walked.has(tail.id)) break;
      walked.add(tail.id);
      report(`已找到 ${episodes.size} 集，继续向后翻页`);
      if (!await visit(`https://www.douyin.com/video/${tail.id}`, true)) break;
    }

    const numbers = [...episodes.keys()].sort((a, b) => a - b);
    report(`合集共 ${episodes.size} 集`);
    return {
      id: String(videoId),
      mixId,
      total: episodes.size,
      current: numbers.find((n) => episodes.get(n).id === String(videoId)) || 0,
      episodes: numbers.map((n) => ({ episode: n, id: episodes.get(n).id, title: episodes.get(n).title })),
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
  // 兜底看门狗：任何一步卡住都不会让父进程一直等（父进程另有 180 秒上限）
  const watchdog = setTimeout(() => {
    process.stderr.write('枚举合集剧集超时');
    process.exit(1);
  }, 200000);
  watchdog.unref();
  const result = await resolveMix(process.argv[2], process.argv[3] || '', process.argv[4] || '');
  clearTimeout(watchdog);
  process.stdout.write(JSON.stringify(result));
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(String(error.message || '临时浏览器没有取到合集列表'));
    process.exitCode = 1;
  }).finally(() => { if (process.connected) process.disconnect(); });
}

module.exports = { resolveMix, isMixApiUrl };
