/** Common utilities for SelfServer admin pages. */

const AAPI = {
    async request(method, path, body) {
        const opts = { method, headers: {}, credentials: 'same-origin' };
        if (body !== undefined && body !== null) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(path, opts);
        if (res.status === 401 || res.status === 403) {
            window.location.href = '/';
            return { success: false };
        }
        const data = await res.json().catch(() => ({}));
        data._status = res.status;
        return data;
    },
    get: (path) => AAPI.request('GET', path),
    post: (path, body) => AAPI.request('POST', path, body),
    put: (path, body) => AAPI.request('PUT', path, body),
    del: (path) => AAPI.request('DELETE', path),
};

async function checkAdmin() {
    const data = await AAPI.get('/api/me');
    if (!data.success || !data.user || !data.user.is_admin) {
        window.location.href = '/';
        return false;
    }
    return true;
}

function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text).replace(/[&<>"']/g, (m) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

function formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    const units = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(2) + ' ' + units[Math.min(i, units.length - 1)];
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

function formatTime(ts) {
    if (!ts) return '-';
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}

function getUrlParam(name) {
    return new URLSearchParams(window.location.search).get(name);
}

function setNavActive(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('active');
}

function renderAdminNav() {
    const nav = document.getElementById('admin-nav');
    if (!nav) return;
    nav.innerHTML = `
        <a id="nav-overview" href="index.html">总览</a>
        <a id="nav-users" href="users.html">用户管理</a>
        <a id="nav-database" href="database.html">数据库管理</a>
        <a href="/">返回主页</a>
    `;
}
