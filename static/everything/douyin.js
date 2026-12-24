(function() {
    'use strict';

    // 构建标记：用于确认浏览器加载的是哪一版代码。
    // 若控制台看不到这一行，说明拿到的是旧缓存。
    const BUILD = 'douyin-20261203d';
    try { console.log('[douyin] build ' + BUILD); } catch (_) { /* ignore */ }

    // 原视频「一直无法开始播放」的判定阈值：超过这个时间仍没有
    // canplay / playing 事件，就认为卡住，才请求服务端生成 faststart 副本。
    const PLAY_START_TIMEOUT_MS = 8000;
    // 只有 mp4 家族存在 moov 尾部问题，其他格式卡住也不必尝试 remux。
    const FASTSTART_EXT_RE = /\.(mp4|m4v|mov)$/i;

    // 点按容差。手指按下时总会有轻微抖动，14px 太紧：一旦位移超限就被判成
    // 拖动/滑动，这次 tap 被丢弃，双击也就凑不齐两次。放宽到 22px。
    const TAP_MAX_MOVE = 22;
    // 单次按下→抬起的时长上限，超过就不算一次"点按"。
    // 260ms 对慢一点的操作太紧（双击里的任意一击超时，整次双击就凑不齐两击），
    // 放宽到 420ms。上限需小于 LONG_PRESS_DELAY(500ms)，否则会与长按冲突。
    const TAP_MAX_DURATION = 420;
    // 双击判定窗口：两次 click 落在此窗口内即视为双击。
    // 这个值同时决定「单击中央隐藏/显示 UI」的延后时长（必须 >= 本窗口，
    // 否则单击会抢在双击之前执行）。按需求取 360ms。
    const DOUBLE_TAP_WINDOW = 360;
    const LONG_PRESS_DELAY = 500;
    const LONG_PRESS_PRE_MOVE = 22;
    const SWIPE_THRESHOLD = 50;
    const DRAG_THRESHOLD = 10;
    const SPEED_STEP_PX = 60;
    const SPEED_LEVELS = [0.5, 0.75, 1.5, 2, 2.5, 3, 3.5, 4];
    const DEFAULT_SPEED_INDEX = SPEED_LEVELS.indexOf(2);

    let videoList = [];
    let currentIndex = 0;
    let player;
    let loadingEl;
    let infoEl;
    let toastEl;
    let progressFill;
    let progressBar;
    // 拖动进度条期间为 true：此时进度条宽度由手指控制，
    // 不能被 timeupdate 按播放进度覆写，否则会被拽回去。
    let isScrubbing = false;
    let optimizeEl;
    let optimizeText;
    let optimizeFill;
    // 每次 playVideo 自增，用于让过期的等待循环自行退出
    let playToken = 0;
    // 开播检测的定时器与监听器；切视频时立即清掉，避免旧视频误触发转码。
    let playStartWatch = null;

    let pointerStart = null;
    // 本次点按的起点信息。click 事件在 pointerup 之后才触发，
    // 此时 pointerStart 已被清空，所以单独留一份给 click 判定用。
    let tapInfo = null;
    // 双击兜底时间窗口：浏览器 detail 判定失败（系统双击速度偏慢）时用它补齐
    let lastTapZone = '';
    let lastTapTime = 0;
    // 被延后执行的单击动作（左 ±5s / 中央 UI / 右 +5s），
    // 若随后判定为双击就取消它，避免与双击动作叠加
    let pendingTapAction = null;
    // 是否因为自动播放被拦截而降级静音（需要等用户点按后恢复声音）
    let mutedByFallback = false;
    let longPressTimer = null;
    let longPressActive = false;
    let speedIndex = DEFAULT_SPEED_INDEX;
    let speedStartY = 0;
    let hintHideTimer = null;
    let gestureMode = null;       // null | 'scrub' | 'swipe'
    let scrubOriginTime = 0;
    // 从资源列表点开单个视频时为 true：只播该文件，播完显示上一条/下一条。
    let singleMode = false;
    let videoNavEl = null;
    let prevVideoBtn = null;
    let nextVideoBtn = null;

    // 兼容 Windows（\）与 POSIX（/）路径，只用于单文件模式定位同目录视频。
    function getDirName(p) {
        if (!p) return '';
        const normalized = String(p).replace(/\\/g, '/');
        const idx = normalized.lastIndexOf('/');
        return idx <= 0 ? normalized : normalized.substring(0, idx);
    }

    function getBaseName(p) {
        if (!p) return '';
        const normalized = String(p).replace(/\\/g, '/');
        return normalized.substring(normalized.lastIndexOf('/') + 1);
    }

    // 单击/双击不再需要 lastTap / tapTimeout 计时器，改由 click.detail 判定
    async function init() {
        const me = await fetchMe();
        if (!checkLogin(me)) return;

        player = document.getElementById('video-player');
        loadingEl = document.getElementById('loading');
        infoEl = document.getElementById('info');
        toastEl = document.getElementById('douyin-toast');
        progressFill = document.getElementById('progress-fill');
                progressBar = document.getElementById('progress-bar');
        optimizeEl = document.getElementById('optimize');
        optimizeText = document.getElementById('optimize-text');
        optimizeFill = document.getElementById('optimize-fill');

        videoNavEl = document.getElementById('video-nav');
        prevVideoBtn = document.getElementById('prev-video-btn');
        nextVideoBtn = document.getElementById('next-video-btn');

        const fileParam = getUrlParam('file');
        const path = getUrlParam('path');
        if (!fileParam && !path) {
            showError('缺少路径参数');
            setTimeout(goBack, 1500);
            return;
        }

        if (fileParam) {
            // 单文件模式：只把同目录视频作为导航范围，按文件名排序后定位到所点文件。
            singleMode = true;
            const dir = getDirName(fileParam);
            const data = await EAPI.get(`/everything/api/videos?path=${encodeURIComponent(dir)}`);
            if (data.success && data.videos) {
                videoList = data.videos.filter(v => getDirName(v.abs_path) === dir);
                videoList.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true }));
                currentIndex = videoList.findIndex(v => v.abs_path === fileParam || v.name === getBaseName(fileParam));
            }
            if (currentIndex < 0) {
                // 该文件不在扫描结果里（如扩展名不在后端白名单）时，至少仍能播它自己。
                videoList = [{ name: getBaseName(fileParam) || fileParam, abs_path: fileParam }];
                currentIndex = 0;
            }
        } else {
            const data = await EAPI.get(`/everything/api/videos?path=${encodeURIComponent(path)}`);
            if (!data.success || !data.videos || data.videos.length === 0) {
                showError(data.error || '该目录及其子目录中没有视频文件');
                setTimeout(goBack, 1500);
                return;
            }
            videoList = data.videos;
            currentIndex = 0;
        }
        bindEvents();
        playVideo();
        updateProgress();

        hintHideTimer = setTimeout(() => {
            document.body.classList.add('hints-hidden');
        }, 5000);
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function showOptimize() {
        if (!optimizeEl) return;
        loadingEl.style.display = 'none';
        optimizeEl.classList.remove('hidden');
        updateOptimize(0);
    }

    function updateOptimize(percent) {
        if (!optimizeEl || optimizeEl.classList.contains('hidden')) return;
        const value = Math.max(0, Math.min(100, Math.round(percent || 0)));
        optimizeFill.style.width = value + '%';
        optimizeText.textContent = value > 0
            ? `正在生成优化播放副本 ${value}%`
            : '正在生成优化播放副本...';
    }

    function hideOptimize() {
        if (!optimizeEl) return;
        optimizeEl.classList.add('hidden');
        loadingEl.style.display = 'block';
    }

    // 先查缓存副本是否就绪，不启动任何转码：命中就播副本，否则先播原文件。
    // 真正的转码只在 playVideo() 检测到「一直无法开始播放」后，
    // 由 optimizeStalledVideo() 带 start=1 显式请求。
    async function pickPlaybackUrl(item, token) {
        const enc = encodeURIComponent(item.abs_path);
        const originUrl = `/everything/api/view?path=${enc}`;
        const streamUrl = `/everything/api/stream_view?path=${enc}`;
        const prepareUrl = `/everything/api/stream_prepare?path=${enc}`;
        try {
            const info = await EAPI.get(prepareUrl);
            if (token !== playToken) return null;
            if (info && info.state === 'ready') {
                return { url: streamUrl, optimized: true };
            }
        } catch (_) {
            // 查询失败不影响播放，直接走原文件。
        }
        return { url: originUrl, optimized: false };
    }

    function clearPlayStartWatch() {
        if (!playStartWatch) return;
        clearTimeout(playStartWatch.timer);
        player.removeEventListener('canplay', playStartWatch.onReady);
        player.removeEventListener('playing', playStartWatch.onReady);
        player.removeEventListener('error', playStartWatch.onError);
        playStartWatch = null;
    }

    // 监听「能否开始播放」：canplay / playing 任一触发即认为正常并清掉检测；
    // 超时或 error 才判定卡住，交给 onStuck 决定是否启动转码。
    function watchPlayStart(token, onStuck) {
        clearPlayStartWatch();
        const watch = { timer: null, onReady: null, onError: null };
        const finish = (stuck) => {
            if (playStartWatch !== watch) return;
            clearPlayStartWatch();
            if (stuck && token === playToken) onStuck();
        };
        watch.onReady = () => finish(false);
        watch.onError = () => finish(true);
        watch.timer = setTimeout(() => finish(true), PLAY_START_TIMEOUT_MS);
        playStartWatch = watch;
        player.addEventListener('canplay', watch.onReady);
        player.addEventListener('playing', watch.onReady);
        player.addEventListener('error', watch.onError);
    }

    function startPlaybackWithFallback() {
        const playPromise = player.play();
        if (playPromise) playPromise.catch(() => {
            // 非静音自动播放被浏览器拦截时，降级为静音再试一次，先保证出画面。
            // muted 是持久状态，必须记住「这次是被迫静音的」，
            // 否则视频会永久无声 —— 由 restoreSoundIfMuted() 在用户点按时恢复。
            player.muted = true;
            mutedByFallback = true;
            const retry = player.play();
            if (retry) retry.catch(() => showToast('点击画面播放'));
        });
    }

    // 原视频确实卡住才走到这里：显式请求服务端启动 faststart 副本，
    // 期间显示进度；任何异常都回退原文件，绝不因为优化失败而看不到画面。
    async function optimizeStalledVideo(item, token) {
        const enc = encodeURIComponent(item.abs_path);
        const streamUrl = `/everything/api/stream_view?path=${enc}`;
        const prepareUrl = `/everything/api/stream_prepare?path=${enc}&start=1`;
        const deadline = Date.now() + 300000;
        showOptimize();
        updateOptimize(0);
        while (Date.now() < deadline) {
            if (token !== playToken) return;
            let info = null;
            try {
                info = await EAPI.get(prepareUrl);
            } catch (_) {
                hideOptimize();
                showToast('按原文件播放');
                return;
            }
            if (token !== playToken) return;

            const state = info && info.state;
            if (state === 'ready') {
                hideOptimize();
                // 切到副本重播：URL 稳定，命中浏览器缓存；静音状态沿用当前值。
                player.src = streamUrl;
                player.load();
                startPlaybackWithFallback();
                return;
            }
            if (state === 'generating') {
                updateOptimize(info.progress || 0);
                await sleep(600);
                continue;
            }
            hideOptimize();
            if (state === 'missing') {
                showError('文件不存在');
            } else if (state && state !== 'not_started') {
                showToast('按原文件播放');
            }
            return;
        }
        hideOptimize();
        showToast('优化超时，按原文件播放');
    }

    async function playVideo() {
        const token = ++playToken;
        clearPlayStartWatch();
        hideVideoNav();
        const item = videoList[currentIndex];
        document.getElementById('video-title').textContent = item.name;
        infoEl.textContent = `${item.name} (${currentIndex + 1} / ${videoList.length})`;
        infoEl.classList.remove('hidden');
        if (optimizeEl) optimizeEl.classList.add('hidden');
        isScrubbing = false;
        if (progressBar) progressBar.classList.remove('scrubbing');
        loadingEl.style.display = 'block';
        if (progressFill) progressFill.style.width = '0%';

        const picked = await pickPlaybackUrl(item, token);
        // 等待期间用户已切到别的视频，丢弃本次结果。
        if (!picked || token !== playToken) return;

        // 直接替换 src：媒体元素会自动中止上一个视频尚未下载完的请求，
        // 不必先 removeAttribute('src')（那会触发一次空源错误）。
        // URL 保持稳定，不加时间戳随机参数——后端已下发 ETag 与可缓存的
        // Cache-Control，稳定 URL 才能命中浏览器缓存，回看时秒开。
        player.src = picked.url;
        player.load();
        startPlaybackWithFallback();

        // 只有「先播原文件」且是 mp4 家族时才检测卡住；副本本来就是优化过的，
        // 若仍卡说明不是 moov 问题，再 remux 也无益。
        if (!picked.optimized && FASTSTART_EXT_RE.test(item.name)) {
            watchPlayStart(token, () => optimizeStalledVideo(item, token));
        }
    }

    // 用户第一次点按（有效手势）后恢复声音。
    // 浏览器只允许在用户手势之后带声播放，所以这里既解除静音、
    // 也顺带补一次播放（以防之前两次 play() 都被拦下、画面还没起来）。
    function restoreSoundIfMuted() {
        if (!mutedByFallback) return;
        mutedByFallback = false;
        player.muted = false;
        if (player.paused) player.play().catch(() => { });
    }

    function nextVideo() {
        if (videoList.length === 0) return;
        // 单文件模式到末尾就停住，不回到第一个；普通模式仍循环播放。
        if (singleMode && currentIndex >= videoList.length - 1) return;
        currentIndex = singleMode ? currentIndex + 1 : (currentIndex + 1) % videoList.length;
        playVideo();
    }

    function prevVideo() {
        if (videoList.length === 0) return;
        if (singleMode && currentIndex <= 0) return;
        currentIndex = singleMode ? currentIndex - 1 : (currentIndex - 1 + videoList.length) % videoList.length;
        playVideo();
    }

    function showVideoNav() {
        if (!singleMode || !videoNavEl) return;
        videoNavEl.classList.remove('hidden');
        prevVideoBtn.disabled = currentIndex <= 0;
        nextVideoBtn.disabled = currentIndex >= videoList.length - 1;
    }

    function hideVideoNav() {
        if (videoNavEl) videoNavEl.classList.add('hidden');
    }

    function seek(deltaSeconds) {
        if (!player.duration) return;
        const target = Math.max(0, Math.min(player.duration, player.currentTime + deltaSeconds));
        player.currentTime = target;
        showToast(`${deltaSeconds > 0 ? '+' : ''}${deltaSeconds}s`);
    }

    function formatTime(sec) {
        if (!isFinite(sec)) sec = 0;
        sec = Math.max(0, Math.floor(sec));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    function togglePlayPause() {
        // 用户主动播放/暂停是最明确的手势意图，顺便把被迫静音的声音恢复
        restoreSoundIfMuted();
        if (player.paused) {
            player.play().catch(() => {});
            showToast('播放');
        } else {
            player.pause();
            showToast('暂停');
        }
    }

    function showError(msg) {
        loadingEl.style.display = 'none';
        const err = document.getElementById('error');
        err.textContent = msg;
        err.classList.remove('hidden');
    }

    function showToast(text) {
        toastEl.textContent = text;
        toastEl.classList.add('show');
        clearTimeout(showToast._hideTimer);
        showToast._hideTimer = setTimeout(() => {
            toastEl.classList.remove('show');
        }, 900);
    }

    function goBack() {
        const from = getUrlParam('from');
        if (from) {
            window.location.href = from;
        } else if (window.history.length > 1) {
            window.history.back();
        } else {
            window.close();
        }
    }

    function bindEvents() {
        bindProgressBar();
        // 任何用户交互（点按 / 按键）都算有效手势，用于把自动播放被拦时
        // 被迫静音的视频恢复出声。用捕获阶段，覆盖手势区、进度条在内的所有区域。
        window.addEventListener('pointerdown', restoreSoundIfMuted, true);
        window.addEventListener('keydown', restoreSoundIfMuted, true);
        player.addEventListener('canplay', () => {
            loadingEl.style.display = 'none';
        });
        player.addEventListener('waiting', () => {
            loadingEl.style.display = 'block';
        });
        player.addEventListener('playing', () => {
            loadingEl.style.display = 'none';
        });
        player.addEventListener('error', () => {
            loadingEl.style.display = 'none';
            // 有开播检测时由 watchPlayStart 统一处理（可能触发 faststart 转码），
            // 这里不抢着弹 Toast，避免转码成功切源后残留错误提示。
            if (!playStartWatch) showToast('视频加载失败');
        });
        player.addEventListener('timeupdate', updateProgress);
        player.addEventListener('seeked', updateProgress);
        player.addEventListener('ended', () => {
            // 单文件模式播完才显示上一条 / 下一条，普通模式靠上下滑动切换。
            if (singleMode) showVideoNav();
        });
        if (prevVideoBtn) prevVideoBtn.addEventListener('click', prevVideo);
        if (nextVideoBtn) nextVideoBtn.addEventListener('click', nextVideo);

        document.querySelectorAll('.touch-zone').forEach(zone => {
            zone.addEventListener('pointerdown', onPointerDown);
            zone.addEventListener('pointerup', onPointerUp);
            zone.addEventListener('pointermove', onPointerMove);
            zone.addEventListener('pointercancel', onPointerCancel);
            zone.addEventListener('pointerleave', onPointerLeave);
            zone.addEventListener('click', onClick);
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowUp') prevVideo();
            if (e.key === 'ArrowDown') nextVideo();
            if (e.key === 'ArrowLeft') seek(-5);
            if (e.key === 'ArrowRight') seek(5);
            if (e.key === ' ' || e.key === 'k') {
                e.preventDefault();
                togglePlayPause();
            }
            if (e.key === 'Escape') goBack();
        });
    }

    function getZone(el) {
        return el.dataset.zone || 'center';
    }

    function onPointerDown(e) {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
       // 这里不再调用 preventDefault()：它会阻止浏览器派发 click 事件，
            // 而单击/双击判定已改为依赖原生 click 的 detail 计数。
            // 防文本选择 / 禁手势分别由 CSS 的 user-select:none 与 touch-action:none 负责。
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }

            // 记录本次点按的起点，供 click 时判定「是否算点按」使用。
       tapInfo = {
          x: e.clientX,
         y: e.clientY,
          time: Date.now(),
                zone: getZone(e.currentTarget),
                moved: false,
            };
            pointerStart = {
          x: e.clientX,
                y: e.clientY,
             time: Date.now(),
            zone: getZone(e.currentTarget),
            };
        speedStartY = e.clientY;
        speedIndex = DEFAULT_SPEED_INDEX;
        longPressActive = false;
        gestureMode = null;
        scrubOriginTime = player.currentTime || 0;

        clearTimeout(longPressTimer);
        longPressTimer = setTimeout(() => startLongPress(), LONG_PRESS_DELAY);
    }

    function onPointerMove(e) {
        if (!pointerStart) return;
        const dx = e.clientX - pointerStart.x;
        const dy = e.clientY - pointerStart.y;

        // Decide gesture direction once movement passes the drag threshold.
        if (!gestureMode && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
         gestureMode = Math.abs(dx) >= Math.abs(dy) ? 'scrub' : 'swipe';
                    // 已判定为拖动/滑动，这次 pointerup 不该再算点按
                if (tapInfo) tapInfo.moved = true;
             clearTimeout(longPressTimer);
                  longPressTimer = null;
                }

        // Horizontal drag = scrub / seek.
        if (gestureMode === 'scrub') {
            e.preventDefault();
            if (!player.duration || isNaN(player.duration)) return;
            const ratio = dx / Math.max(1, window.innerWidth);
            let target = scrubOriginTime + ratio * player.duration;
            target = Math.max(0, Math.min(player.duration, target));
            player.currentTime = target;
            showToast(`${formatTime(target)} / ${formatTime(player.duration)} (${Math.round(target / player.duration * 100)}%)`);
            return;
        }

        // Vertical swipe = switch video (handled on pointer up).
        if (gestureMode === 'swipe') {
            e.preventDefault();
            return;
        }

        if (longPressActive) {
            e.preventDefault();
            adjustSpeed(e.clientY);
            return;
        }

        // Moving before long-press fires cancels it.
        if (Math.abs(dx) > LONG_PRESS_PRE_MOVE || Math.abs(dy) > LONG_PRESS_PRE_MOVE) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
    }

    function onPointerUp(e) {
        if (!pointerStart) return;
        const dx = e.clientX - pointerStart.x;
        const dy = e.clientY - pointerStart.y;
        const dt = Date.now() - pointerStart.time;
        const zone = pointerStart.zone;

        clearTimeout(longPressTimer);
        longPressTimer = null;

        if (longPressActive) {
            endLongPress();
            pointerStart = null;
            gestureMode = null;
            return;
        }

        // Horizontal drag (scrub) consumed the gesture; no tap.
        if (gestureMode === 'scrub') {
            pointerStart = null;
            gestureMode = null;
            return;
        }

        // Vertical swipe switches videos.
        if (gestureMode === 'swipe') {
            if (Math.abs(dy) > SWIPE_THRESHOLD && Math.abs(dy) > Math.abs(dx)) {
                if (dy > 0) prevVideo();
                else nextVideo();
            }
            pointerStart = null;
            gestureMode = null;
            return;
        }

        pointerStart = null;

        // 单击/双击交给原生 click 的 detail 判定，这里不再自行计数。
        // tapInfo 保留到 click 之后再清除。
        gestureMode = null;
    }

    // 单击/双击判定：改用浏览器原生 click 的 detail 计数（1=单击，2=双击）。
    // 不再用 pointerdown/pointerup 手写 tap 配对来数次数 ——
    // setPointerCapture 的隐式释放时序会随机吞掉第二次 tap（表现为双击偶尔能成），
    // 而 detail 由浏览器自己维护，不受指针事件时序影响；
    // 附带好处是单击可以立即响应，不必再等一个双击判定窗口。
    function onClick(e) {
        if (!tapInfo) return;
        const info = tapInfo;
        tapInfo = null;
        if (info.moved || longPressActive) return;
        const dt = Date.now() - info.time;
        if (dt > TAP_MAX_DURATION) return;
        const dx = Math.abs(e.clientX - info.x);
        const dy = Math.abs(e.clientY - info.y);
        if (dx > TAP_MAX_MOVE || dy > TAP_MAX_MOVE) return;

        // 双击判定以浏览器原生 detail 为主，再用时间窗口兜底：
        // 浏览器的双击判定取决于系统「双击速度」设置，两次点击间隔一旦超过它，
        // 就会被算成 detail=1 + detail=1，退化成两次单击
        // （中央区域表现为 UI 隐藏又显示，看着像"双击没反应"）。
        const now = Date.now();
        const rapid = lastTapZone === info.zone && (now - lastTapTime) < DOUBLE_TAP_WINDOW;
        const isDouble = e.detail >= 2 || rapid;

        if (isDouble) {
            lastTapZone = '';
            lastTapTime = 0;
            handleDoubleTap(info.zone);
        } else {
            lastTapZone = info.zone;
            lastTapTime = now;
            handleSingleTap(info.zone);
        }
    }

    function onPointerCancel() {
            clearTimeout(longPressTimer);
            longPressTimer = null;
            if (longPressActive) endLongPress();
            pointerStart = null;
            tapInfo = null;
            gestureMode = null;
        }

    // 指针移出区域：只清理长按与拖动态，**绝对不能动 pointerStart**。
    // onPointerDown 里做了 setPointerCapture，浏览器会在 pointerup 之后隐式
    // 释放捕获并向该元素派发 pointerleave，而这个 pointerleave 落在哪一次
    // pointerdown 之前/之后并不保证。一旦它发生在下一次 pointerdown 之后，
    // 随后的 pointerup 里 `if (!pointerStart) return;` 就会把这次点击的 tap
    // 整个吞掉，双击因此永远拿不到第二次 tap —— 表现为双击中央毫无反应。
    function onPointerLeave() {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        if (longPressActive) endLongPress();
        }

    // 原handleTap 的手写 tap 计数已废弃：单击/双击改由 onClick 依据原生
        // click 的 detail 判定，lastTap / tapTimeout / handleTap 一并移除。
        function toggleUiOverlay() {
        document.body.classList.toggle('ui-hidden');
    }

    function updateProgress() {
        if (!progressFill) return;
        if (!player.duration || isNaN(player.duration)) {
            progressFill.style.width = '0%';
            return;
        }
        // 拖动进度条时，宽度由 seekFromBar 跟随手指，不要被播放进度覆盖
        if (isScrubbing) return;
        const percent = (player.currentTime / player.duration) * 100;
        progressFill.style.width = Math.max(0, Math.min(100, percent)) + '%';
    }

    // 按指针横坐标在进度条上的比例跳转。
    function seekFromBar(e) {
        if (!player.duration || isNaN(player.duration)) return;
        const rect = progressBar.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const target = ratio * player.duration;
        player.currentTime = target;
        if (progressFill) progressFill.style.width = (ratio * 100) + '%';
        showToast(`${formatTime(target)} / ${formatTime(player.duration)} (${Math.round(ratio * 100)}%)`);
    }

    function bindProgressBar() {
        if (!progressBar) return;

        progressBar.addEventListener('pointerdown', (e) => {
            // 时长未就绪时无法换算位置，直接忽略
            if (!player.duration || isNaN(player.duration)) return;
            e.preventDefault();
            // 捕获指针，拖到进度条之外也能继续跟随
            try { progressBar.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
            isScrubbing = true;
                        // 拖动期间关掉宽度过渡，否则 0.15s 的 transition 会让高亮明显滞后于手指
                        if (progressBar) progressBar.classList.add('scrubbing');
                                    seekFromBar(e);
                                });

        progressBar.addEventListener('pointermove', (e) => {
            if (!isScrubbing) return;
            e.preventDefault();
            seekFromBar(e);
        });

        const endScrub = () => {
                    if (!isScrubbing) return;
                    isScrubbing = false;
                    if (progressBar) progressBar.classList.remove('scrubbing');
                    updateProgress();
                };
                progressBar.addEventListener('pointerup', endScrub);
                progressBar.addEventListener('pointercancel', endScrub);
                // 兜底：setPointerCapture 失败时（异常被上面的 catch 吞掉），指针抬起位置
                // 又不在 5px 高的条上，progressBar 就永远收不到 pointerup，
                // isScrubbing 会永久卡在 true，导致 updateProgress 一直被跳过、
                // 进度条再也不跟随播放位置。这里用 window 级事件与 lostpointercapture 兜底复位。
                window.addEventListener('pointerup', endScrub);
                window.addEventListener('pointercancel', endScrub);
                progressBar.addEventListener('lostpointercapture', endScrub);
            }

    function handleSingleTap(zone) {
        // 单击按横向区域生效：左侧 -5s / 中央 隐藏显示UI / 右侧 +5s。
        // 三个区域一律延后到双击判定窗口之后再执行 —— 若随后判定为双击，
        // handleDoubleTap 会取消它。否则单击的 ±5s 会叠加到双击的 ±1min 上
        // （变成实际跳 65 秒），中央区也会先闪一下 UI 再播放/暂停。
        clearTimeout(pendingTapAction);
        pendingTapAction = setTimeout(() => {
            pendingTapAction = null;
            if (zone === 'left') seek(-5);
            else if (zone === 'right') seek(5);
            else toggleUiOverlay();
        }, DOUBLE_TAP_WINDOW);
    }

    function handleDoubleTap(zone) {
        // 双击按横向区域分工：两侧边缘 ±1min，其余区域播放/暂停。
        // 左右边缘本就是「单击 ±5s / 双击 ±1min」的快进条，
        // 若把播放/暂停也铺到那里，会和快进操作互相抢手势。
        // 同时取消被延后的那次单击动作，保证跳转量准确、画面不闪。
        clearTimeout(pendingTapAction);
        pendingTapAction = null;
        if (zone === 'left') {
            seek(-60);
            return;
        }
        if (zone === 'right') {
            seek(60);
            return;
        }
        togglePlayPause();
    }

    function startLongPress() {
        longPressActive = true;
        player.playbackRate = SPEED_LEVELS[speedIndex];
        showToast(`${SPEED_LEVELS[speedIndex]}x`);
        if (player.paused) player.play().catch(() => {});
    }

    function adjustSpeed(y) {
        const delta = speedStartY - y; // up = positive
        const steps = Math.round(delta / SPEED_STEP_PX);
        let idx = DEFAULT_SPEED_INDEX + steps;
        idx = Math.max(0, Math.min(SPEED_LEVELS.length - 1, idx));
        if (idx !== speedIndex) {
            speedIndex = idx;
            player.playbackRate = SPEED_LEVELS[idx];
            showToast(`${SPEED_LEVELS[idx]}x`);
        }
    }

    function endLongPress() {
        longPressActive = false;
        player.playbackRate = 1;
        toastEl.classList.remove('show');
    }

    window.goBack = goBack;

    init();
})();
