(function() {
    'use strict';

    let imageList = [];
    let currentIndex = 0;
    let scale = 1;

    async function init() {
        const me = await fetchMe();
        if (!checkLogin(me)) return;

        const path = getUrlParam('path');
        if (!path) {
            showError('缺少文件路径');
            return;
        }
        const dirPath = getParentPath(path);
        const data = await EAPI.get(`/everything/api/images?path=${encodeURIComponent(dirPath)}`);
        if (!data.success || !data.images) {
            showError(data.error || '无法加载图片列表');
            return;
        }
        imageList = data.images;
        if (imageList.length === 0) {
            showError('该目录没有图片');
            return;
        }
        currentIndex = imageList.findIndex(img => img.path === path);
        if (currentIndex < 0) currentIndex = 0;
        showImage();
        bindEvents();
    }

    function showImage() {
        const img = document.getElementById('current-image');
        const loading = document.getElementById('loading');
        const info = document.getElementById('info');
        if (imageList.length === 0) {
            showError('没有可显示的图片');
            return;
        }
        const item = imageList[currentIndex];
        loading.style.display = 'block';
        img.style.display = 'none';
        img.onload = () => {
            loading.style.display = 'none';
            img.style.display = 'block';
        };
        img.onerror = () => {
            loading.style.display = 'none';
            showError('图片加载失败');
        };
        img.src = `/everything/api/view?path=${encodeURIComponent(item.path)}`;
        info.textContent = `${item.name} (${currentIndex + 1} / ${imageList.length})`;
        scale = 1;
        img.style.transform = `scale(${scale})`;
    }

    function showError(msg) {
        document.getElementById('loading').style.display = 'none';
        document.getElementById('current-image').style.display = 'none';
        const err = document.getElementById('error');
        err.textContent = msg;
        err.classList.remove('hidden');
    }

    function prevImage() {
        if (imageList.length === 0) return;
        currentIndex = (currentIndex - 1 + imageList.length) % imageList.length;
        showImage();
    }

    function nextImage() {
        if (imageList.length === 0) return;
        currentIndex = (currentIndex + 1) % imageList.length;
        showImage();
    }

    function closeViewer() {
        const referrer = document.referrer;
        if (referrer && referrer.indexOf(window.location.host) !== -1) {
            window.location.href = referrer;
        } else if (window.history.length > 1) {
            window.history.back();
        } else {
            window.location.href = 'index.html';
        }
    }

    function bindEvents() {
        document.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowLeft') prevImage();
            if (e.key === 'ArrowRight') nextImage();
            if (e.key === 'Escape') closeViewer();
        });
        const viewer = document.getElementById('viewer');
        let touchStartX = 0;
        viewer.addEventListener('touchstart', (e) => {
            touchStartX = e.touches[0].clientX;
        });
        viewer.addEventListener('touchend', (e) => {
            const touchEndX = e.changedTouches[0].clientX;
            const diff = touchStartX - touchEndX;
            if (Math.abs(diff) > 50) {
                if (diff > 0) nextImage();
                else prevImage();
            }
        });
        document.getElementById('current-image').addEventListener('click', () => {
            scale = scale === 1 ? 2 : 1;
            document.getElementById('current-image').style.transform = `scale(${scale})`;
        });
    }

    window.prevImage = prevImage;
    window.nextImage = nextImage;
    window.closeViewer = closeViewer;

    init();
})();
