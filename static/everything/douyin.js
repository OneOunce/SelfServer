(function() {
    'use strict';

    const TAP_MAX_MOVE = 14;
    const TAP_MAX_DURATION = 260;
    const DOUBLE_TAP_GAP = 320;
    const LONG_PRESS_DELAY = 500;
    const LONG_PRESS_PRE_MOVE = 22;
    const SWIPE_THRESHOLD = 50;
    const DRAG_THRESHOLD = 10;
    const SPEED_STEP_PX = 60;
    const SPEED_LEVELS = [0.5, 0.75, 1.5, 2, 2.5, 3, 3.5, 4];
    const DEFAULT_SPEED_INDEX = SPEED_LEVELS.indexOf(2);
    // 顶部 / 底部点击切换视频的纵向占比阈值
    const TAP_JUMP_TOP = 0.3;
    const TAP_JUMP_BOTTOM = 0.7;

    let videoList = [];
    let currentIndex = 0;
    let player;
    let loadingEl;
    let infoEl;
    let toastEl;
    let progressFill;

    let pointerStart = null;
    let longPressTimer = null;
    let longPressActive = false;
    let speedIndex = DEFAULT_SPEED_INDEX;
    let speedStartY = 0;
    let hintHideTimer = null;
    let gestureMode = null;       // null | 'scrub' | 'swipe'
    let scrubOriginTime = 0;

    let lastTap = { time: 0, zone: '' };
    let tapTimeout = null;

    async function init() {
        const me = await fetchMe();
        if (!checkLogin(me)) return;

        player = document.getElementById('video-player');
        loadingEl = document.getElementById('loading');
        infoEl = document.getElementById('info');
        toastEl = document.getElementById('douyin-toast');
        progressFill = document.getElementById('progress-fill');

        const path = getUrlParam('path');
        if (!path) {
            showError('缺少路径参数');
            setTimeout(goBack, 1500);
            return;
        }
        const data = await EAPI.get(`/everything/api/videos?path=${encodeURIComponent(path)}`);
        if (!data.success || !data.videos || data.videos.length === 0) {
            showError(data.error || '该目录及其子目录中没有视频文件');
            setTimeout(goBack, 1500);
            return;
        }
        videoList = data.videos;
        currentIndex = 0;
        bindEvents();
        playVideo();
        updateProgress();

        hintHideTimer = setTimeout(() => {
            document.body.classList.add('hints-hidden');
        }, 5000);
    }

    function playVideo() {
        const item = videoList[currentIndex];
        document.getElementById('video-title').textContent = item.name;
        infoEl.textContent = `${item.name} (${currentIndex + 1} / ${videoList.length})`;
        infoEl.classList.remove('hidden');
        loadingEl.style.display = 'block';
        if (progressFill) progressFill.style.width = '0%';

        // Add a small cache-busting query to avoid stale range responses when switching quickly.
        player.src = `/everything/api/view?path=${encodeURIComponent(item.abs_path)}&_t=${Date.now()}`;
        player.load();
        const playPromise = player.play();
        if (playPromise) playPromise.catch(() => {});
    }

    function nextVideo() {
        if (videoList.length === 0) return;
        currentIndex = (currentIndex + 1) % videoList.length;
        playVideo();
    }

    function prevVideo() {
        if (videoList.length === 0) return;
        currentIndex = (currentIndex - 1 + videoList.length) % videoList.length;
        playVideo();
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
            showToast('视频加载失败');
        });
        player.addEventListener('timeupdate', updateProgress);

        document.querySelectorAll('.touch-zone').forEach(zone => {
            zone.addEventListener('pointerdown', onPointerDown);
            zone.addEventListener('pointerup', onPointerUp);
            zone.addEventListener('pointermove', onPointerMove);
            zone.addEventListener('pointercancel', onPointerCancel);
            zone.addEventListener('pointerleave', onPointerCancel);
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
        e.preventDefault();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }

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
                if (dy > 0) nextVideo();
                else prevVideo();
            }
            pointerStart = null;
            gestureMode = null;
            return;
        }

        pointerStart = null;

        // Tap detection (no significant movement).
        if (dt < TAP_MAX_DURATION && Math.abs(dx) < TAP_MAX_MOVE && Math.abs(dy) < TAP_MAX_MOVE) {
            handleTap(zone, e.clientY);
            return;
        }
    }

    function onPointerCancel() {
        clearTimeout(longPressTimer);
        longPressTimer = null;
        if (longPressActive) endLongPress();
        pointerStart = null;
        gestureMode = null;
    }

    function handleTap(zone, y) {
        const now = Date.now();
        if (tapTimeout) {
            clearTimeout(tapTimeout);
            tapTimeout = null;
            if (now - lastTap.time < DOUBLE_TAP_GAP && lastTap.zone === zone) {
                handleDoubleTap(zone);
                lastTap = { time: 0, zone: '' };
                return;
            }
        }
        lastTap = { time: now, zone: zone };
        tapTimeout = setTimeout(() => {
            tapTimeout = null;
            handleSingleTap(zone, y);
        }, DOUBLE_TAP_GAP);
    }

    function toggleUiOverlay() {
        document.body.classList.toggle('ui-hidden');
    }

    function updateProgress() {
        if (!progressFill) return;
        if (!player.duration || isNaN(player.duration)) {
            progressFill.style.width = '0%';
            return;
        }
        const percent = (player.currentTime / player.duration) * 100;
        progressFill.style.width = Math.max(0, Math.min(100, percent)) + '%';
    }

    function handleSingleTap(zone, y) {
        // 顶部 / 底部点击直接切换视频，中间区域走区域原有动作
        const ratio = (typeof y === 'number') ? y / Math.max(1, window.innerHeight) : 0.5;
        if (ratio < TAP_JUMP_TOP) { prevVideo(); return; }
        if (ratio > TAP_JUMP_BOTTOM) { nextVideo(); return; }

        if (zone === 'left') seek(-5);
        else if (zone === 'right') seek(5);
        else toggleUiOverlay();
    }

    function handleDoubleTap(zone) {
        if (zone === 'left') seek(-60);
        else if (zone === 'right') seek(60);
        else if (zone === 'center') togglePlayPause();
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
