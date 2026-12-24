/** Common utilities for EverythingServer pages. */

const EAPI = {
    async request(method, path, body) {
        const opts = { method, headers: {}, credentials: 'same-origin' };
        if (body) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(path, opts);
        const data = await res.json().catch(() => ({}));
        data._status = res.status;
        return data;
    },
    get: (path) => EAPI.request('GET', path),
    post: (path, body) => EAPI.request('POST', path, body),
    put: (path, body) => EAPI.request('PUT', path, body),
    del: (path) => EAPI.request('DELETE', path),
};

function getUrlParam(name) {
    const params = new URLSearchParams(window.location.search);
    return params.get(name);
}

function setUrlParam(name, value) {
    const url = new URL(window.location.href);
    if (value === null || value === '') {
        url.searchParams.delete(name);
    } else {
        url.searchParams.set(name, value);
    }
    return url.toString();
}

function formatSize(sizeStr) {
    if (typeof sizeStr === 'number') {
        if (sizeStr === 0) return '0 Bytes';
        const units = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(sizeStr) / Math.log(1024));
        return (sizeStr / Math.pow(1024, i)).toFixed(2) + ' ' + units[Math.min(i, units.length - 1)];
    }
    return sizeStr || '-';
}

function getFileIcon(item) {
    if (item.is_dir) return '📁';
    const ext = (item.name.split('.').pop() || '').toLowerCase();
    const map = {
        jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', bmp: '🖼️', webp: '🖼️', ico: '🖼️',
        mp4: '🎬', webm: '🎬', ogg: '🎬', ogv: '🎬', mkv: '🎬', mov: '🎬', avi: '🎬', ts: '🎬',
        mp3: '🎵', wav: '🎵', flac: '🎵', aac: '🎵',
        pdf: '📄', txt: '📝', md: '📝', doc: '📄', docx: '📄', xls: '📊', xlsx: '📊', ppt: '📊', pptx: '📊',
        zip: '📦', rar: '📦', '7z': '📦', tar: '📦', gz: '📦',
        mht: '📑', mhtml: '📑',
        html: '🌐', htm: '🌐', js: '📜', css: '🎨', py: '🐍', json: '📋', xml: '📋',
    };
    return map[ext] || '📄';
}

function isImage(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'ico', 'svg'].includes(ext);
}

function isVideo(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return ['mp4', 'webm', 'ogg', 'ogv', 'mkv', 'mov', 'avi', 'ts', 'm4v', '3gp'].includes(ext);
}

function isAudio(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma'].includes(ext);
}

function isText(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return ['txt', 'md', 'html', 'htm', 'css', 'js', 'py', 'json', 'xml', 'log', 'ini', 'conf', 'yml', 'yaml'].includes(ext);
}

function isMhtml(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return ['mht', 'mhtml'].includes(ext);
}

function isPdf(name) {
    return (name.split('.').pop() || '').toLowerCase() === 'pdf';
}

function _normalizePathSeparators(path) {
    // Normalize mixed Windows/Unix separators to forward slashes
    // so path splitting works regardless of the separator used.
    return path.replace(/\\/g, '/');
}

function getParentPath(path) {
    if (!path) return '';
    const normalized = _normalizePathSeparators(path);
    const idx = normalized.lastIndexOf('/');
    if (idx <= 0) return '';
    return normalized.substring(0, idx);
}

function getFileName(path) {
    if (!path) return '';
    const normalized = _normalizePathSeparators(path);
    return normalized.split('/').pop();
}

function getMountFromPath(path, mountPoints) {
    if (!path || !mountPoints) return null;
    for (const [name, base] of Object.entries(mountPoints)) {
        const normPath = path.replace(/\\/g, '/');
        const normBase = base.replace(/\\/g, '/');
        if (normPath === normBase || normPath.startsWith(normBase + '/')) {
            return name;
        }
    }
    return null;
}

function buildFileHref(item, currentMount) {
    if (item.is_dir) {
        return `browse.html?path=${encodeURIComponent(item.path)}`;
    }
    const name = item.name;
    const path = encodeURIComponent(item.path);
    if (isImage(name)) {
        return `image_viewer.html?path=${path}`;
    }
    if (isVideo(name)) {
        // 视频统一进抖音模式播放器：带 file 参数表示只播该文件，
        // 播完再显示同目录的上一条 / 下一条按钮。
        const from = encodeURIComponent(window.location.href);
        return `douyin.html?file=${path}&from=${from}`;
    }
    if (isAudio(name) || isPdf(name) || isText(name)) {
        return `/everything/api/view?path=${path}`;
    }
    if (isMhtml(name)) {
        return `mhtml_viewer.html?path=${path}`;
    }
    return `/everything/api/download?path=${path}`;
}

function buildListItemHtml(item, currentMount) {
    const href = buildFileHref(item, currentMount);
    const icon = getFileIcon(item);
    const target = item.is_dir || isImage(item.name) ? '_self' : '_blank';
    return `
        <tr>
            <td><span class="file-icon">${icon}</span><a href="${href}" target="${target}">${escapeHtml(item.name)}</a></td>
            <td>${formatSize(item.size)}</td>
            <td>${escapeHtml(item.modified)}</td>
            <td><a class="action-link" href="/everything/api/download?path=${encodeURIComponent(item.path)}" target="_blank">下载</a></td>
        </tr>
    `;
}

function buildGridItemHtml(item, currentMount) {
    const href = buildFileHref(item, currentMount);
    const icon = getFileIcon(item);
    const target = item.is_dir || isImage(item.name) ? '_self' : '_blank';
    let thumbnail = `<div class="grid-icon">${icon}</div>`;
    if (isImage(item.name)) {
        thumbnail = `<div class="grid-icon"><img src="/everything/api/view?path=${encodeURIComponent(item.path)}" alt="${escapeHtml(item.name)}" loading="lazy"></div>`;
    } else if (isVideo(item.name)) {
        thumbnail = `<div class="grid-icon"><video src="/everything/api/view?path=${encodeURIComponent(item.path)}" preload="metadata"></video><span class="play-badge">▶</span></div>`;
    }
    return `
        <div class="grid-item">
            <a href="${href}" target="${target}" class="grid-card">
                ${thumbnail}
                <div class="grid-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
                <div class="grid-meta">${formatSize(item.size)} · ${escapeHtml(item.modified)}</div>
            </a>
            <a class="grid-download" href="/everything/api/download?path=${encodeURIComponent(item.path)}" target="_blank" title="下载" onclick="event.stopPropagation();">⬇</a>
        </div>
    `;
}

function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text).replace(/[&<>"']/g, (m) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

function debounce(fn, ms) {
    let t;
    return function(...args) {
        clearTimeout(t);
        t = setTimeout(() => fn.apply(this, args), ms);
    };
}

async function fetchMe() {
    return await EAPI.get('/api/me');
}

function checkLogin(data) {
    if (!data || !data.success || !data.user) {
        window.location.href = '/';
        return false;
    }
    return true;
}

function renderBreadcrumbs(breadcrumbs, currentMount) {
    const el = document.getElementById('breadcrumbs');
    if (!el) return;
    if (!breadcrumbs || breadcrumbs.length === 0) {
        el.innerHTML = `<a href="index.html">资源</a>`;
        return;
    }
    const parts = breadcrumbs.map(([label, query], idx) => {
        const text = escapeHtml(label);
        if (idx === breadcrumbs.length - 1) {
            return `<span class="bc-current">${text}</span>`;
        }
        const href = query ? `browse.html${query}` : 'index.html';
        return `<a href="${href}">${text}</a>`;
    });
    el.innerHTML = `<a href="index.html">资源</a><span class="bc-sep">›</span>` + parts.join('<span class="bc-sep">›</span>');
}

function renderSearchResults(results, query, mountPoints) {
    const container = document.getElementById('search-results');
    const content = document.getElementById('search-results-content');
    const count = document.getElementById('search-count');
    if (!container || !content) return;
    if (!results || results.length === 0) {
        content.innerHTML = '<div class="search-empty">未找到匹配结果</div>';
    } else {
        content.innerHTML = results.map(item => {
            const icon = getFileIcon(item);
            const href = buildFileHref(item);
            const target = item.is_dir || isImage(item.name) ? '_self' : '_blank';
            const mountName = getMountFromPath(item.path, mountPoints) || '';
            return `
                <a class="search-result" href="${href}" target="${target}">
                    <span class="search-icon">${icon}</span>
                    <span class="search-info">
                        <span class="search-name">${escapeHtml(item.name)}</span>
                        <span class="search-path">${mountName ? '[' + escapeHtml(mountName) + '] ' : ''}${escapeHtml(item.path)}</span>
                    </span>
                    <span class="search-meta">${formatSize(item.size)}</span>
                </a>
            `;
        }).join('');
    }
    if (count) count.textContent = `${results.length} 个结果`;
    container.classList.add('active');
}

function closeSearchResults() {
    const container = document.getElementById('search-results');
    const input = document.getElementById('search-input');
    const clear = document.getElementById('search-clear');
    if (container) container.classList.remove('active');
    if (input) input.value = '';
    if (clear) clear.style.display = 'none';
}

function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (d > 0) return `${d}天 ${h}小时 ${m}分`;
    if (h > 0) return `${h}小时 ${m}分 ${s}秒`;
    return `${m}分 ${s}秒`;
}

function formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    const units = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(2) + ' ' + units[Math.min(i, units.length - 1)];
}

function formatTime(ts) {
    if (!ts) return '-';
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}
