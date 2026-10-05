(function() {
    'use strict';

    let mountPoints = {};

    async function init() {
        const me = await fetchMe();
        if (!checkLogin(me)) return;
        mountPoints = me.user.mount_points || {};
        renderMounts();
        bindSearch();
    }

    function renderMounts() {
        const grid = document.getElementById('mount-grid');
        const empty = document.getElementById('empty-state');
        const section = document.getElementById('mounts-section');
        const entries = Object.entries(mountPoints);
        if (entries.length === 0) {
            section.classList.add('hidden');
            empty.classList.remove('hidden');
            return;
        }
        section.classList.remove('hidden');
        empty.classList.add('hidden');
        grid.innerHTML = entries.map(([name, path]) => `
            <a class="mount-card" href="browse.html?mount=${encodeURIComponent(name)}">
                <div class="mount-icon">📁</div>
                <div class="mount-name">${escapeHtml(name)}</div>
                <div class="mount-path">${escapeHtml(path)}</div>
            </a>
        `).join('');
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
        input.addEventListener('input', () => {
            clear.style.display = input.value ? 'block' : 'none';
            doSearch();
        });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeSearchResults();
        });
        clear.onclick = () => {
            input.value = '';
            closeSearchResults();
            clear.style.display = 'none';
        };
    }

    init();
})();
