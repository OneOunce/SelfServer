(function() {
    'use strict';

    async function init() {
        const me = await fetchMe();
        if (!checkLogin(me)) return;

        const path = getUrlParam('path');
        if (!path) {
            showError('缺少文件路径');
            return;
        }
        const titleEl = document.getElementById('file-name');
        if (titleEl) titleEl.textContent = getFileName(path);
        const data = await EAPI.get(`/everything/api/mhtml?path=${encodeURIComponent(path)}`);
        if (!data.success || !data.html) {
            showError(data.error || '无法加载 MHTML 内容');
            return;
        }
        const iframe = document.getElementById('mhtml-frame');
        try {
            const doc = iframe.contentDocument || iframe.contentWindow.document;
            doc.open();
            doc.write(data.html);
            doc.close();
            if (document.querySelector('.header')) bindHeaderAutoHide(iframe);
        } catch (e) {
            showError('写入 iframe 失败: ' + e.message);
        }
    }

    function bindHeaderAutoHide(iframe) {
        const header = document.querySelector('.header');
        const win = iframe.contentWindow;
        let lastScrollY = 0;
        let ticking = false;
        const onScroll = () => {
            const currentScrollY = win.scrollY || win.pageYOffset || 0;
            if (!ticking) {
                window.requestAnimationFrame(() => {
                    if (currentScrollY > lastScrollY && currentScrollY > 10) {
                        header.classList.add('hidden-bar');
                    } else {
                        header.classList.remove('hidden-bar');
                    }
                    lastScrollY = currentScrollY;
                    ticking = false;
                });
                ticking = true;
            }
        };
        win.addEventListener('scroll', onScroll, { passive: true });
        win.addEventListener('touchmove', onScroll, { passive: true });
    }

    function showError(msg) {
        document.getElementById('mhtml-frame').style.display = 'none';
        const err = document.getElementById('error');
        err.textContent = msg;
        err.classList.remove('hidden');
    }

    init();
})();
