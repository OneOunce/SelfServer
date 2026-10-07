/**
 * 主页「下载视频」模块：服务状态、启停、目录选择与下载器界面嵌入。
 * 由 app.js 在该模块被切换到前台时调用 activate()，切到后台时调用 deactivate() 停掉轮询。
 * 依赖 app.js 定义的全局 API 对象。
 */
window.VideoModule = (function() {
    'use strict';

    const POLL_READY_MS = 2000;
    const POLL_IDLE_MS = 5000;
    const FRAME_RETRY_DELAY_MS = 6000;   // 内嵌页面载入失败后的自动重试间隔
    const FRAME_MAX_RETRY = 3;           // 自动重试次数上限，超过后只提示不再刷

    const IDS = {
        dot: 'vd-dot',
        statusText: 'vd-status-text',
        runtime: 'vd-runtime',
        start: 'vd-start',
        stop: 'vd-stop',
        openTab: 'vd-open-tab',
        dir: 'vd-dir',
        dirCurrent: 'vd-dir-current',
        browse: 'vd-browse',
        frame: 'vd-frame',
        frameWrap: 'vd-frame-wrap',
        frameLoading: 'vd-frame-loading',
        guide: 'vd-guide',
        guideIcon: 'vd-guide-icon',
        guideTitle: 'vd-guide-title',
        guideDesc: 'vd-guide-desc',
        guideStart: 'vd-guide-start',
        guideLink: 'vd-guide-link',
        toast: 'vd-toast',
    };

    const el = {};
    let pollTimer = null;
    let toastTimer = null;
    let frameWatchdog = null;
    let busy = false;
    let lastBoot = null;      // 下载服务的进程标识，重启后变化 → 内嵌页面需重新载入
    let lastPort = null;      // 最近一次状态里的下载器端口，供载入失败后自动重试
    let frameRetryTimer = null;
    let frameRetryCount = 0;

    // app.js 里 API 是 const 顶层声明，只存在于全局词法环境，不会挂到 window 上
    //（window.API 恒为 undefined）。本模块是被 app.js 动态插入的经典脚本，与它共享
    // 同一个全局词法环境，因此必须直接引用全局 API。
    function api() {
        return typeof API !== 'undefined' ? API : (window.API || null);
    }

    function escapeHtml(text) {
        return String(text == null ? '' : text).replace(/[&<>"']/g, c => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
        ));
    }

    /** 统一走主页的全局提示（顶部居中），失败时用 ✕ 前缀区分。 */
    function toast(message, isError, duration) {
        const text = isError ? ('✕ ' + (message || '')) : (message || '');
        const ms = duration || (isError ? 3200 : 2200);
        if (typeof app !== 'undefined' && app && typeof app.showToast === 'function') {
            app.showToast(text, ms);
            return;
        }
        el.toast.textContent = text;
        el.toast.classList.toggle('is-error', !!isError);
        el.toast.classList.add('is-show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.toast.classList.remove('is-show'), ms);
    }

    function setDot(kind) {
        el.dot.className = 'vd-dot' + (kind ? ' is-' + kind : '');
    }

    function renderRuntime(runtime) {
        if (!runtime) { el.runtime.innerHTML = ''; return; }
        const items = [
            ['ytdlp', '引擎'],
            ['ffmpeg', '合并'],
            ['js_runtime', 'JS 运行时'],
        ];
        el.runtime.innerHTML = items.map(([key, label]) => {
            const on = !!runtime[key];
            return '<span class="vd-chip ' + (on ? 'on' : 'off') + '">' + label + (on ? ' ✓' : ' ✕') + '</span>';
        }).join('');
    }

    /** Windows 路径比较：忽略大小写与斜杠方向差异，避免选中态对不上。 */
    function samePath(a, b) {
        const norm = (v) => String(v == null ? '' : v).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return !!a && !!b && norm(a) === norm(b);
    }

    function renderDirOptions(names, paths, currentDir) {
        if (!names.length) {
            el.dir.innerHTML = '<option value="">（没有可用挂载点）</option>';
            el.dir.disabled = true;
            return;
        }
        el.dir.innerHTML = names.map((name, i) => (
            '<option value="' + escapeHtml(paths[i]) + '"' + (samePath(paths[i], currentDir) ? ' selected' : '') + '>'
            + escapeHtml(name) + '</option>'
        )).join('');
        el.dir.disabled = false;
    }

    /**
     * 下载器页面的地址：统一走宿主的同源反向代理 /video/embed/…（宿主转发到本机下载器端口）。
     *
     * 这样 iframe 与主页同源：https 主页里不会被浏览器按「混合内容」拦掉，也复用主页那张
     * 已信任的证书（不必给下载器单独配 TLS、不必再往设备里装一次证书）；局域网设备访问时
     * 也不用额外直连下载器端口。url 里的 port 仅用于提示文案。
     */
    function serviceUrl(port, query) {
        return '/video/embed/' + (query || '');
    }

    /** 更新载入遮罩里的提示文案（遮罩第二行是纯文字节点）。 */
    function setFrameLoadingText(text) {
        const line = el.frameLoading.lastElementChild;
        if (line) line.textContent = text;
    }

    /** iframe 连不上时多数浏览器不会触发 error 事件，用超时兜底后再转入自动重试。 */
    function armFrameWatchdog(port) {
        clearTimeout(frameWatchdog);
        frameWatchdog = setTimeout(() => {
            if (el.frameLoading.classList.contains('is-hidden')) return;
            scheduleFrameRetry('一直连不上下载器服务（本机端口 ' + port + '）');
        }, 12000);
    }

    function resetFrameRetry() {
        clearTimeout(frameRetryTimer);
        frameRetryCount = 0;
    }

    /**
     * 载入失败后的自动重试（页面里不再单独放「刷新」按钮）。
     * 每次重试都换一个 query，否则 src 不变浏览器不会重新加载。
     */
    function scheduleFrameRetry(reason) {
        clearTimeout(frameRetryTimer);
        if (frameRetryCount >= FRAME_MAX_RETRY) {
            setFrameLoadingText(reason + '。已自动重试 ' + FRAME_MAX_RETRY
                + ' 次仍未成功，请确认下载器服务已启动（本机可直接打开时，多半是防火墙未放行该端口）；'
                + '稍后切换到其它模块再回到本页即可重试');
            return;
        }
        frameRetryCount += 1;
        setFrameLoadingText(reason + '，' + Math.round(FRAME_RETRY_DELAY_MS / 1000)
            + ' 秒后自动重试（第 ' + frameRetryCount + ' 次）…');
        frameRetryTimer = setTimeout(() => {
            if (!lastPort) return;
            loadFrame(serviceUrl(lastPort, '?boot=' + lastBoot + '&retry=' + frameRetryCount));
        }, FRAME_RETRY_DELAY_MS);
    }

    /** 记录「期望的」内嵌地址：轮询期间地址未变就不要重设 src，避免页面反复重载。 */
    let frameSrc = null;

    function loadFrame(src, text) {
        if (frameSrc === src) return;
        frameSrc = src;
        if (text) setFrameLoadingText(text);
        el.frameLoading.classList.remove('is-hidden');
        el.frame.setAttribute('src', src);
        armFrameWatchdog(lastPort);
    }

    function showFrame(port) {
        loadFrame(serviceUrl(port), '正在载入下载器界面…');
        el.frameWrap.hidden = false;
        el.guide.hidden = true;
    }

    /** 强制重新载入内嵌页面（服务重启后 token 会变，旧页面的请求会被拒）。 */
    function reloadFrame(port) {
        resetFrameRetry();
        loadFrame(serviceUrl(port, '?boot=' + lastBoot), '下载器已重启，正在重新载入…');
        el.frameWrap.hidden = false;
        el.guide.hidden = true;
    }

    function hideFrame() {
        clearTimeout(frameWatchdog);
        resetFrameRetry();
        frameSrc = null;
        el.frameWrap.hidden = true;
        el.guide.hidden = false;
    }

    function applyState(data) {
        const running = !!data.running;
        const usable = !!data.available && !!data.platform_ok;
        const port = data.port;
        lastPort = port || lastPort;

        el.start.disabled = running || busy || !usable;
        el.guideStart.disabled = el.start.disabled;
        // 外部启动的实例同样允许停止：宿主会先核对目录指纹与进程可执行文件再终止
        el.stop.disabled = busy || !running;
        el.stop.title = running && !data.owned ? '该实例由外部启动，停止前会先核对归属' : '';
        el.openTab.classList.toggle('is-disabled', !running);
        el.openTab.href = running ? serviceUrl(port) : '#';

        renderRuntime(running ? data.runtime : null);

        if (running) {
            setDot('ready');
            el.statusText.textContent = '已就绪 · 端口 ' + port + (data.owned ? '' : '（外部启动）')
                + (data.build_stale ? ' · 代码已更新，需重启服务' : '')
                + (data.cookies_file ? ' · 已启用 cookies.txt' : '');
            // 服务重启后进程标识变化：旧页面持有过期 token，必须重新载入
            if (data.boot && lastBoot && data.boot !== lastBoot) {
                lastBoot = data.boot;
                reloadFrame(port);
                toast('下载器已重启，内嵌页面已自动重新载入');
            } else {
                lastBoot = data.boot || lastBoot;
                showFrame(port);
            }
        } else {
            setDot(usable ? 'stopped' : 'error');
            hideFrame();
        }
        el.statusText.title = data.message || '';

        // 引导态文案：区分「系统不支持」「模块未安装」「未运行」
        if (running) {
            el.guideIcon.textContent = '🎬';
            el.guideTitle.textContent = '服务运行中';
        } else if (!data.platform_ok) {
            el.guideIcon.textContent = '🖥️';
            el.guideTitle.textContent = '当前系统不支持';
            el.guideDesc.textContent = data.message || '';
        } else if (!data.available) {
            el.guideIcon.textContent = '📦';
            el.guideTitle.textContent = '模块尚未安装';
            el.guideDesc.textContent = '请把 video-downloader 模块目录复制到项目根目录，'
                + '再运行模块自带的 视频下载器-Windows.bat 完成运行环境准备。';
        } else {
            el.guideIcon.textContent = '🎬';
            el.guideTitle.textContent = '视频下载服务未运行';
            el.guideDesc.textContent = data.message
                || '启动后即可在此粘贴链接下载视频，下载完成的文件会出现在你的资源目录中。';
        }

        const names = data.mount_names || [];
        const paths = data.allowed_dirs || [];
        renderDirOptions(names, paths, data.dir || '');
        el.dirCurrent.textContent = data.dir ? ('当前：' + data.dir) : '';
        if (data.dir_writable === false) {
            // 运行中的实例拿不到搬运通道时才会真的写不进去；拿到的话由宿主代搬
            el.dirCurrent.textContent += data.relay
                ? '（本目录对该进程不可写，将由宿主代为搬运）'
                : '（本机安全组件限制该进程直接写入；请重启视频下载服务以启用宿主搬运通道）';
            el.dirCurrent.classList.add('is-error');
        } else {
            el.dirCurrent.classList.remove('is-error');
        }
        el.browse.href = data.dir
            ? '/everything/browse.html?path=' + encodeURIComponent(data.dir)
            : '/everything/';
        el.browse.classList.toggle('is-disabled', !data.dir);

        schedulePoll(running ? POLL_READY_MS : POLL_IDLE_MS);
    }

    function schedulePoll(delay) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(refreshStatus, delay);
    }

    async function refreshStatus() {
        if (busy) { schedulePoll(POLL_READY_MS); return null; }
        if (document.hidden) { schedulePoll(POLL_IDLE_MS); return null; }
        const VAPI = api();
        if (!VAPI) {
            setDot('error');
            el.statusText.textContent = '接口对象未就绪，请刷新页面';
            schedulePoll(POLL_IDLE_MS);
            return null;
        }
        const data = await VAPI.get('/video/api/status').catch(() => null);
        if (!data || !data.success) {
            setDot('error');
            el.statusText.textContent = '无法获取服务状态';
            hideFrame();
            schedulePoll(POLL_IDLE_MS);
            return null;
        }
        applyState(data);
        return data;
    }

    async function start() {
        if (busy) return;
        const VAPI = api();
        if (!VAPI) { toast('接口对象未就绪，请刷新页面', true); return; }
        busy = true;
        setDot('busy');
        el.statusText.textContent = '正在启动视频下载服务…';
        el.start.disabled = true;
        el.guideStart.disabled = true;
        const data = await VAPI.post('/video/api/start', {}).catch(() => null);
        busy = false;
        if (data && data.success) {
            toast(data.message || '已启动');
        } else {
            setDot('error');
            el.statusText.textContent = (data && data.message) || '启动失败';
            if (data && data.log_tail) {
                console.warn('video-downloader 日志尾部：\n' + data.log_tail);
            }
            toast((data && data.message) || '启动失败', true);
        }
        await refreshStatus();
    }

    async function stop() {
        if (busy) return;
        const VAPI = api();
        if (!VAPI) { toast('接口对象未就绪，请刷新页面', true); return; }
        busy = true;
        el.stop.disabled = true;
        const data = await VAPI.post('/video/api/stop', {}).catch(() => null);
        busy = false;
        if (data && data.success) {
            toast(data.message || '已停止');
        } else {
            toast((data && data.message) || '停止失败', true);
        }
        await refreshStatus();
    }

    async function changeDir() {
        const path = el.dir.value;
        if (!path) return;
        const VAPI = api();
        if (!VAPI) { toast('接口对象未就绪，请刷新页面', true); return; }
        const name = el.dir.options[el.dir.selectedIndex] ? el.dir.options[el.dir.selectedIndex].text : path;
        el.dir.disabled = true;
        el.dirCurrent.textContent = '正在切换到 ' + name + ' …';
        const data = await VAPI.post('/video/api/directory', { path }).catch(() => null);
        el.dir.disabled = false;
        const state = await refreshStatus();
        if (data && data.success) {
            // 用后端确认后的实际目录提示，避免界面与真实写入位置不一致
            const actual = (data.dir || path);
            const stale = state && state.build_stale;
            toast('下载目录已切换为 ' + (actual === path ? name : name + '（' + actual + '）')
                + (stale ? '；运行中的服务仍是旧代码，需停止后重新启动才会同步到下方界面' : ''),
                false, stale ? 5200 : 0);
        } else {
            toast((data && data.message) || '目录更新失败', true);
        }
    }

    let bound = false;

    /** 模块切到后台：停掉轮询，避免在其它模块时也去探测端口。 */
    function deactivate() {
        clearTimeout(pollTimer);
        clearTimeout(frameWatchdog);
        clearTimeout(frameRetryTimer);
    }

    /** 模块被切换到前台：首次绑定事件并拉取状态。 */
    async function activate() {
        for (const [key, id] of Object.entries(IDS)) {
            el[key] = document.getElementById(id);
        }
        if (!el.start) return;
        if (!bound) {
            bound = true;
            el.start.addEventListener('click', start);
            el.guideStart.addEventListener('click', start);
            el.stop.addEventListener('click', stop);
            el.dir.addEventListener('change', changeDir);
            el.frame.addEventListener('load', () => {
                clearTimeout(frameWatchdog);
                resetFrameRetry();
                el.frameLoading.classList.add('is-hidden');
            });
            el.frame.addEventListener('error', () => {
                clearTimeout(frameWatchdog);
                el.frameLoading.classList.remove('is-hidden');
                scheduleFrameRetry('下载器界面载入失败（' + (location.hostname || '127.0.0.1') + '）');
            });
        }
        // 重新进入本模块时给一次干净的重试机会（上次可能已用满重试次数）
        resetFrameRetry();
        await refreshStatus();
    }

    return { activate, deactivate };
})();
