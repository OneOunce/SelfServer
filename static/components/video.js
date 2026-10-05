/**
 * 主页「下载视频」模块：服务状态、启停、目录选择与下载器界面嵌入。
 * 由 app.js 在该模块被切换到前台时调用 activate()，切到后台时调用 deactivate() 停掉轮询。
 * 依赖 app.js 定义的全局 API 对象。
 */
window.VideoModule = (function() {
    'use strict';

    const POLL_READY_MS = 2000;
    const POLL_IDLE_MS = 5000;

    const IDS = {
        dot: 'vd-dot',
        statusText: 'vd-status-text',
        runtime: 'vd-runtime',
        start: 'vd-start',
        stop: 'vd-stop',
        refreshBtn: 'vd-refresh',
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
    let busy = false;

    const VAPI = window.API;

    function escapeHtml(text) {
        return String(text == null ? '' : text).replace(/[&<>"']/g, c => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
        ));
    }

    function toast(message, isError) {
        el.toast.textContent = message || '';
        el.toast.classList.toggle('is-error', !!isError);
        el.toast.classList.add('is-show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.toast.classList.remove('is-show'), 2600);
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

    function renderDirOptions(names, paths, currentDir) {
        if (!names.length) {
            el.dir.innerHTML = '<option value="">（没有可用挂载点）</option>';
            el.dir.disabled = true;
            return;
        }
        el.dir.innerHTML = names.map((name, i) => (
            '<option value="' + escapeHtml(paths[i]) + '"' + (paths[i] === currentDir ? ' selected' : '') + '>'
            + escapeHtml(name) + '</option>'
        )).join('');
        el.dir.disabled = false;
    }

    function showFrame(port) {
        const src = 'http://127.0.0.1:' + port + '/';
        if (el.frame.getAttribute('src') !== src) {
            el.frameLoading.classList.remove('is-hidden');
            el.frame.setAttribute('src', src);
        }
        el.frameWrap.hidden = false;
        el.guide.hidden = true;
    }

    function hideFrame() {
        el.frameWrap.hidden = true;
        el.guide.hidden = false;
    }

    function applyState(data) {
        const running = !!data.running;
        const usable = !!data.available && !!data.platform_ok;
        const port = data.port;

        el.start.disabled = running || busy || !usable;
        el.guideStart.disabled = el.start.disabled;
        el.stop.disabled = busy || !(running && data.owned);
        el.openTab.classList.toggle('is-disabled', !running);
        el.openTab.href = running ? 'http://127.0.0.1:' + port + '/' : '#';

        renderRuntime(running ? data.runtime : null);

        if (running) {
            setDot('ready');
            el.statusText.textContent = '已就绪 · 端口 ' + port + (data.owned ? '' : '（外部启动）');
            showFrame(port);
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
        if (busy) { schedulePoll(POLL_READY_MS); return; }
        if (document.hidden) { schedulePoll(POLL_IDLE_MS); return; }
        const data = await VAPI.get('/video/api/status').catch(() => null);
        if (!data || !data.success) {
            setDot('error');
            el.statusText.textContent = '无法获取服务状态';
            hideFrame();
            schedulePoll(POLL_IDLE_MS);
            return;
        }
        applyState(data);
    }

    async function start() {
        if (busy) return;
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
        el.dir.disabled = true;
        const data = await VAPI.post('/video/api/directory', { path }).catch(() => null);
        el.dir.disabled = false;
        if (data && data.success) {
            toast('下载目录已更新');
        } else {
            toast((data && data.message) || '目录更新失败', true);
        }
        await refreshStatus();
    }

    let bound = false;

    /** 模块切到后台：停掉轮询，避免在其它模块时也去探测端口。 */
    function deactivate() {
        clearTimeout(pollTimer);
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
            el.refreshBtn.addEventListener('click', () => { clearTimeout(pollTimer); refreshStatus(); });
            el.dir.addEventListener('change', changeDir);
            el.frame.addEventListener('load', () => el.frameLoading.classList.add('is-hidden'));
            el.frame.addEventListener('error', () => {
                el.frameLoading.classList.remove('is-hidden');
                el.frameLoading.lastElementChild.textContent = '下载器界面载入失败，请点「刷新」重试';
            });
        }
        await refreshStatus();
    }

    return { activate, deactivate };
})();
