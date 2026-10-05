(function() {
    'use strict';

    let mountPoints = {};
    let currentPath = '';
    let currentMount = '';
    let currentItems = [];
    let viewMode = localStorage.getItem('everything_view_mode') || 'list';

    async function init() {
        const me = await fetchMe();
        if (!checkLogin(me)) return;
        mountPoints = me.user.mount_points || {};

        const mountParam = getUrlParam('mount');
        const pathParam = getUrlParam('path');
        currentMount = mountParam || '';
        currentPath = pathParam || mountParam || '';

        setViewMode(viewMode, false);
        bindSearch();
        bindKeyboard();
        await loadList();
    }

    async function loadList() {
        const query = currentMount ? `mount=${encodeURIComponent(currentMount)}` : `path=${encodeURIComponent(currentPath)}`;
        const data = await EAPI.get(`/everything/api/list?${query}`);
        if (!data.success) {
            alert(data.error || '加载失败');
            return;
        }
        currentItems = data.items || [];
        currentPath = data.current_path || currentPath;
        renderBreadcrumbs(data.breadcrumbs, currentMount);
        document.getElementById('path-title').textContent = currentPath || '挂载点列表';
        renderFiles();
        // 抖音模式入口始终显示，具体是否有视频由抖音页面统一判断。
        document.getElementById('douyin-btn').style.display = 'inline-block';
    }

    function renderFiles() {
        const listBody = document.getElementById('file-list-body');
        const gridView = document.getElementById('grid-view');
        const empty = document.getElementById('empty-folder');

        if (currentItems.length === 0) {
            listBody.innerHTML = '';
            gridView.innerHTML = '';
            document.getElementById('list-view').style.display = viewMode === 'list' ? 'block' : 'none';
            gridView.style.display = viewMode === 'grid' ? 'grid' : 'none';
            empty.classList.remove('hidden');
            return;
        }
        empty.classList.add('hidden');

        if (viewMode === 'list') {
            listBody.innerHTML = currentItems.map(item => buildListItemHtml(item, currentMount)).join('');
            gridView.innerHTML = '';
            gridView.style.display = 'none';
            document.getElementById('list-view').style.display = 'block';
        } else {
            listBody.innerHTML = '';
            document.getElementById('list-view').style.display = 'none';
            gridView.innerHTML = currentItems.map(item => buildGridItemHtml(item, currentMount)).join('');
            gridView.style.display = 'grid';
        }
    }

    function switchView(mode) {
        viewMode = mode;
        localStorage.setItem('everything_view_mode', mode);
        setViewMode(mode, true);
    }

    function setViewMode(mode, render) {
        document.getElementById('list-view-btn').classList.toggle('active', mode === 'list');
        document.getElementById('grid-view-btn').classList.toggle('active', mode === 'grid');
        if (render) renderFiles();
    }

    function openDouyin() {
        const from = encodeURIComponent(window.location.href);
        const url = `douyin.html?path=${encodeURIComponent(currentPath)}&from=${from}`;
        window.open(url, '_blank');
    }

    function bindSearch() {
        const input = document.getElementById('search-input');
        const clear = document.getElementById('search-clear');
        const doSearch = debounce(async () => {
            const q = input.value.trim();
            if (!q) {
                closeSearchResults();
                return;
            }
            clear.style.display = 'block';
            const data = await EAPI.get(`/everything/api/search?q=${encodeURIComponent(q)}`);
            if (data.success) {
                renderSearchResults(data.results || [], q, mountPoints);
            }
        }, 400);
        input.addEventListener('input', doSearch);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeSearchResults();
        });
        clear.onclick = () => {
            input.value = '';
            closeSearchResults();
            clear.style.display = 'none';
        };
    }

    function bindKeyboard() {
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeSearchResults();
        });
    }

    window.switchView = switchView;
    window.openDouyin = openDouyin;

    init();
})();
