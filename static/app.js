const API = {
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
    get: (path) => API.request('GET', path),
    post: (path, body) => API.request('POST', path, body),
    put: (path, body) => API.request('PUT', path, body),
    del: (path) => API.request('DELETE', path),
};

function timestampToDatetimeLocal(ts) {
    const d = ts ? new Date(ts * 1000) : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function datetimeLocalToTimestamp(value) {
    if (!value) return null;
    return Math.floor(new Date(value).getTime() / 1000);
}

function formatPostTime(ts) {
    return new Date((ts || 0) * 1000).toLocaleString();
}


// 左侧面板的偏好（当前模块 / 展开收起 / 自动跟随）按用户隔离存储，
// key 形如 selfserver.module.autofollow.20010719，切换账号互不影响。
const MODULE_KEY = 'selfserver.module';
const MODULE_AUTO_FOLLOW_KEY = 'selfserver.module.autofollow';
const MODULE_EXPANDED_KEY = 'selfserver.module.expanded';

const app = {
    user: null,
    coverExpanded: false,
    coverNaturalHeight: 380,
    globalEditor: null,
    searchManager: null,
    bookmarksManager: null,
    postsManager: null,
    resourcesManager: null,

    async init() {
        await this.loadComponents();
        await this.initGlobalEditor();
        this.searchManager = new SearchManager(this);
        this.bookmarksManager = new BookmarksManager(this);
        this.postsManager = new PostsManager(this);
        this.postsManager.init();
        this.resourcesManager = new ResourcesManager(this);
        this.currentModule = 'moments';
        this.bindModulePicker();
        this.bindAuth();
        this.bindGuestLogin();
        this.bindMain();
        this.bindPostEditor();
        this.checkSession();
    },

    async loadComponent(id, url) {
        const el = document.getElementById(id);
        if (!el) return;
        const res = await fetch(url);
        const html = await res.text();
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');

        const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'));
        for (const link of links) {
            const href = link.getAttribute('href');
            if (!href || document.querySelector(`link[href="${href}"]`)) continue;
            const newLink = document.createElement('link');
            newLink.rel = 'stylesheet';
            newLink.href = href;
            document.head.appendChild(newLink);
        }

        const scripts = Array.from(doc.querySelectorAll('script[src]'));
        for (const script of scripts) {
            const src = script.getAttribute('src');
            if (!src || document.querySelector(`script[src="${src}"]`)) continue;
            await new Promise((resolve, reject) => {
                const newScript = document.createElement('script');
                newScript.src = src;
                newScript.onload = resolve;
                newScript.onerror = () => reject(new Error(`Failed to load ${src}`));
                document.head.appendChild(newScript);
            });
        }

        links.forEach(link => link.remove());
        scripts.forEach(script => script.remove());
        el.innerHTML = doc.body.innerHTML;
    },

    async loadComponents() {
        await Promise.all([
            this.loadComponent('search-component', '/static/components/search.html'),
            this.loadComponent('bookmarks-component', '/static/components/bookmarks.html'),
            this.loadComponent('resources-component', '/static/components/resources.html'),
            this.loadComponent('video-component', '/static/components/video.html'),
            this.loadComponent('editor-component', '/static/components/editor.html'),
            this.loadComponent('posts-component', '/static/components/posts.html'),
        ]);
    },

    bindAuth() {
        document.getElementById('tab-login').onclick = () => this.switchAuth('login');
        document.getElementById('tab-register').onclick = () => this.switchAuth('register');
        document.getElementById('login-form').onsubmit = (e) => { e.preventDefault(); this.login(); };
        document.getElementById('register-form').onsubmit = (e) => { e.preventDefault(); this.register(); };
    },

    switchAuth(mode) {
        document.getElementById('tab-login').classList.toggle('active', mode === 'login');
        document.getElementById('tab-register').classList.toggle('active', mode === 'register');
        document.getElementById('login-form').classList.toggle('hidden', mode !== 'login');
        document.getElementById('register-form').classList.toggle('hidden', mode !== 'register');
    },

    async checkSession() {
        const data = await API.get('/api/me');
        if (data.success) {
            this.user = data.user;
            if (this.user.is_guest) {
                // 游客直接跳转到资源浏览主页，不进入个人主页
                window.location.href = '/browse/';
                return;
            }
            this.showMain();
        } else {
            this.showAuth();
        }
    },

    showAuth() {
        document.getElementById('auth-view').classList.remove('hidden');
        document.getElementById('main-view').classList.add('hidden');
    },

    showMain() {
        document.getElementById('auth-view').classList.add('hidden');
        document.getElementById('main-view').classList.remove('hidden');
        document.getElementById('nav-username').textContent = this.user.username;
        document.getElementById('nav-bio').textContent = this.user.bio || '';
        this.renderAvatar('nav-avatar', 'nav-avatar-fallback', this.user.avatar, this.user.username);
        this.renderCover(this.user.cover);
        const menuAdmin = document.getElementById('menu-admin');
        if (menuAdmin) menuAdmin.classList.toggle('hidden', !this.user.is_admin);
        this.searchManager.load();
        this.bookmarksManager.load();
        this.resourcesManager.render();
        this.postsManager.load();
        // 用户身份已就绪，此时才按该账号自己的偏好恢复面板与模块
        this._applyUserModulePrefs();
    },

    /** 恢复上次停留的模块；游客与失效记录回落到「动态」。 */
    restoreModule() {
        let saved = 'moments';
        try { saved = localStorage.getItem(this._prefKey(MODULE_KEY)) || 'moments'; } catch (e) { /* 隐私模式下忽略 */ }
        const allowed = this.moduleList().some(m => m.id === saved);
        this.currentModule = '__init__';
        this.switchModule(allowed ? saved : 'moments');
        this._syncRail();
    },

    /** 登录、退出或换账号后，按该用户自己的偏好重置面板状态与当前模块。 */
    _applyUserModulePrefs() {
        this._migrateLegacyPrefs();
        this.moduleAutoFollow = this._readModuleFlag(MODULE_AUTO_FOLLOW_KEY, true);
        const savedExpanded = this._readModuleFlag(MODULE_EXPANDED_KEY, null);
        this.moduleExpanded = savedExpanded === null ? !this.moduleNarrow : savedExpanded;
        // 记录该用户是否设过展开偏好：没设过时跨越窄屏断点仍走默认形态
        this._prefExpandedSet = savedExpanded !== null;
        this._setRailCollapsed(false);
        this._setScrollHidden(false);
        this.restoreModule();
    },

    normalizeImageUrl(path) {
        if (!path) return '';
        if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('/')) return path;
        return `/data/images/${path}`;
    },

    attachmentDownloadUrl(path) {
        if (!path) return '';
        let rel = path;
        if (rel.startsWith('/data')) rel = rel.slice('/data'.length);
        if (!rel.startsWith('/')) rel = '/' + rel;
        return `/api/download?path=${encodeURIComponent(rel)}`;
    },

    renderAvatar(imgId, fallbackId, avatar, name) {
        const img = document.getElementById(imgId);
        const fallback = document.getElementById(fallbackId);
        if (avatar) {
            img.src = this.normalizeImageUrl(avatar);
            img.classList.remove('hidden');
            fallback.classList.add('hidden');
        } else {
            img.src = '';
            img.classList.add('hidden');
            fallback.classList.remove('hidden');
            fallback.textContent = (name || '?').charAt(0);
        }
    },

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    },

    async login() {
        const uid = document.getElementById('login-uid').value;
        const password = document.getElementById('login-password').value;
        const remember = document.getElementById('login-remember').checked;
        const data = await API.post('/api/login', { uid, password, remember });
        if (data.success) {
            await this.checkSession();
        } else {
            document.getElementById('login-error').textContent = data.message || '登录失败';
        }
    },

    async register() {
        const uid = document.getElementById('reg-uid').value;
        const username = document.getElementById('reg-username').value;
        const password = document.getElementById('reg-password').value;
        const password2 = document.getElementById('reg-password2').value;
        if (password !== password2) {
            document.getElementById('register-error').textContent = '两次密码不一致';
            return;
        }
        const data = await API.post('/api/register', { uid, username, password });
        if (data.success) {
            this.switchAuth('login');
        } else {
            document.getElementById('register-error').textContent = data.message || '注册失败';
        }
    },

    async bindGuestLogin() {
        try {
            const status = await API.get('/api/anonymous_status');
            if (status.success && status.enabled) {
                const wrap = document.getElementById('guest-login-wrap');
                if (wrap) wrap.style.display = 'block';
                const btn = document.getElementById('guest-login-btn');
                if (btn) {
                    btn.textContent = '匿名访问';
                    btn.onclick = () => this.anonymousLogin();
                }
            }
        } catch (e) {
            // 忽略：不显示游客入口
        }
    },

    async anonymousLogin() {
        const data = await API.post('/api/anonymous_login');
        if (data.success) {
            window.location.href = '/browse/';
        } else {
            const el = document.getElementById('login-error');
            if (el) el.textContent = data.error || data.message || '游客登录失败';
        }
    },

    async logout() {
        await API.post('/api/logout');
        // 清掉身份后，下一次读写的偏好命名空间回到 anon，避免写进上一个账号
        this.user = null;
        this.currentModule = 'moments';
        this.showAuth();
    },

    async clearCache() {
        if (!confirm('确定要清理未使用的图片和视频缓存吗？这不会影响已发布的内容和草稿。')) {
            return;
        }
        const data = await API.post('/api/clear_cache');
        if (data.success) {
            const mb = (data.freed_bytes / (1024 * 1024)).toFixed(2);
            alert(`已清理 ${data.deleted} 个未使用文件，释放 ${mb} MB`);
        } else {
            alert(data.error || data.message || '清理失败');
        }
    },

    async backupUserData() {
        const data = await API.post('/api/backup');
        if (data.success) {
            alert(`备份成功：${data.filename}`);
        } else {
            alert(data.error || data.message || '备份失败');
        }
    },

    // 点击头像：把「本机剪贴板」的文本推到服务器机器的剪贴板，
    // 之后在服务器端直接 Ctrl+V 就能粘出同一份内容。
    async copyClipboardToServer() {
        let text = '';
        try {
            if (!navigator.clipboard || !navigator.clipboard.readText) {
                throw new Error('浏览器不支持读取剪贴板');
            }
            text = await navigator.clipboard.readText();
        } catch (e) {
            // 非安全上下文（http://局域网 IP）或用户拒绝授权：退回手动粘贴
            this.openClipModal();
            return;
        }
        if (!text) {
            this.showToast('✕ 本机剪贴板是空的', 3200);
            return;
        }
        await this.pushClipboardToServer(text);
    },

    async pushClipboardToServer(text) {
        const data = await API.post('/api/clipboard', { text });
        if (data.success) {
            // 成功提示走轻提示，不需要用户再点一次「确定」
            this.showToast(`已把 ${data.chars} 个字符写入服务器剪贴板，服务器端可直接粘贴`, 2400);
            return true;
        }
        this.showToast('✕ ' + (data.error || data.message || '同步失败'), 3200);
        return false;
    },

    openClipModal() {
        const modal = document.getElementById('clip-modal');
        if (!modal) return;
        const textarea = document.getElementById('clip-text');
        textarea.value = '';
        modal.classList.remove('hidden');
        textarea.focus();
    },

    setupModalDismiss(modalOverlay, closeFn) {
        if (!modalOverlay) return;
        let modalMouseDownTarget = null;
        modalOverlay.addEventListener('mousedown', (e) => { modalMouseDownTarget = e.target; });
        modalOverlay.addEventListener('mouseup', (e) => {
            if (modalMouseDownTarget === modalOverlay && e.target === modalOverlay) {
                closeFn();
            }
            modalMouseDownTarget = null;
        });
    },

    bindEditorToggle() {
        const btn = document.getElementById('btn-toggle-editor');
        if (!btn) return;
        btn.onclick = () => {
            const body = document.getElementById('post-editor-body');
            if (!body) return;
            const collapsed = body.classList.toggle('collapsed');
            btn.textContent = collapsed ? '展开' : '收起';
        };
    },


    bindModulePicker() {
        this.moduleRail = document.getElementById('module-rail');
        this.moduleGrid = document.getElementById('module-grid');
        this.moduleCollapse = document.getElementById('module-collapse');
        this.moduleCollapseGlyph = document.getElementById('module-collapse-glyph');
        this.moduleCollapseLabel = document.getElementById('module-collapse-label');
        this.moduleMenu = document.getElementById('module-menu');
        if (!this.moduleRail || !this.moduleGrid) return;

        // 这里只给默认值；真正的偏好要等 checkSession 拿到用户后按 uid 读取，
        // 否则同一浏览器里的多个账号会共用同一份状态。
        this.moduleNarrow = window.innerWidth <= 900;
        this.moduleAutoFollow = true;
        this._prefExpandedSet = false;
        this.moduleExpanded = !this.moduleNarrow;
        this.moduleScrollTimer = null;

        this.moduleGrid.onclick = (e) => {
            const item = e.target.closest('.module-item');
            if (!item) return;
            e.preventDefault();
            this.switchModule(item.dataset.module);
            if (this.moduleNarrow) { this.moduleExpanded = false; this._syncRail(); }
        };
        this.moduleCollapse.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();   // 必须阻断：否则冒泡到 rail 的展开逻辑会把状态改回去
            // 手动操作后不再跟随滚动，除非在右键菜单里重新开启自动跟随
            this.moduleAutoFollow = false;
            this.moduleExpanded = !this.moduleExpanded;
            this._syncRail();
        };
        // 窄屏收起态下面板只剩一个圆形按钮，点它展开
        this.moduleRail.onclick = (e) => {
            if (!this.moduleNarrow || this.moduleExpanded) return;
            e.preventDefault();
            e.stopPropagation();
            this.moduleExpanded = true;
            this._syncRail();
        };
        this._bindModuleMenu();

        // 滚动显隐：宽屏收成图标条，窄屏把圆形按钮藏起来，静止后都自动恢复
        window.addEventListener('scroll', () => {
            if (this.moduleNarrow) {
                // 窄屏只有收起态（圆形按钮）参与显隐，展开的标签栏不躲
                if (this.moduleExpanded) return;
                this._setScrollHidden(true);
                clearTimeout(this.moduleScrollTimer);
                this.moduleScrollTimer = setTimeout(() => this._setScrollHidden(false), 420);
                return;
            }
            if (!this.moduleAutoFollow) return;
            this._setRailCollapsed(true);
            clearTimeout(this.moduleScrollTimer);
            this.moduleScrollTimer = setTimeout(() => {
                if (this.moduleAutoFollow && !this.moduleNarrow) this._setRailCollapsed(false);
            }, 420);
        }, { passive: true });

        // 跨越窄屏断点：只补默认形态，不动用户已有的偏好
        window.addEventListener('resize', () => {
            const narrow = window.innerWidth <= 900;
            if (narrow === this.moduleNarrow) return;
            this.moduleNarrow = narrow;
            if (!this._prefExpandedSet) this.moduleExpanded = !narrow;
            this._syncRail();
        });
    },

    /** 面板内右键菜单：接管原生右键，把「自动跟随」等开关收进菜单。 */
    _bindModuleMenu() {
        const menu = this.moduleMenu;
        if (!menu || !this.moduleRail) return;
        const check = document.getElementById('module-menu-check');
        const check2 = document.getElementById('module-menu-collapse-check');
        const text2 = document.getElementById('module-menu-collapse-text');

        this.moduleRail.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            // 用 class 切换勾选，不要塞字符 ✓（会与 CSS 画的勾叠加）
            check.classList.toggle('is-checked', this.moduleAutoFollow);
            // 以用户设定的展开状态为准；滚动临时收起成图标条时不算「收起」
            const expanded = this.moduleExpanded;
            check2.classList.toggle('is-checked', !expanded);
            text2.textContent = expanded ? '收起面板' : '展开面板';
            menu.hidden = false;
            // 贴边时向内收，避免菜单被视口裁掉
            const rect = menu.getBoundingClientRect();
            let left = e.clientX;
            let top = e.clientY;
            if (left + rect.width > window.innerWidth - 8) left = window.innerWidth - rect.width - 8;
            if (top + rect.height > window.innerHeight - 8) top = e.clientY - rect.height;
            menu.style.left = Math.max(8, left) + 'px';
            menu.style.top = Math.max(8, top) + 'px';
        };
        // 菜单内部点击不触发「点外部关闭」
        menu.onclick = (e) => e.stopPropagation();
        document.getElementById('module-menu-auto').onclick = () => {
            this.moduleAutoFollow = !this.moduleAutoFollow;
            if (this.moduleAutoFollow) this.moduleExpanded = true;
            this._setRailCollapsed(false);
            this._syncRail();
            menu.hidden = true;
        };
        document.getElementById('module-menu-collapse').onclick = () => {
            this.moduleExpanded = !this.moduleExpanded;
            this._syncRail();
            menu.hidden = true;
        };
        document.addEventListener('click', () => { menu.hidden = true; });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') menu.hidden = true;
        });
    },

    _setRailCollapsed(collapsed) {
        if (!this.moduleRail || this.moduleNarrow) return;
        this.moduleRail.classList.toggle('is-auto-collapsed', collapsed);
    },

    /** 窄屏圆形按钮随滚动显隐。 */
    _setScrollHidden(hidden) {
        if (!this.moduleRail) return;
        this.moduleRail.classList.toggle('is-scroll-hidden', hidden);
    },

    /** 偏好存储的命名空间：登录用户用 uid，未登录落到 anon。 */
    _prefScope() {
        return (this.user && this.user.uid) ? String(this.user.uid) : 'anon';
    },

    _prefKey(base) {
        return base + '.' + this._prefScope();
    },

    /** 旧版本把偏好存在全局 key 上（同浏览器多账号共用）。
        给每个账号各留一份旧值，之后读写都走带 uid 的 key。 */
    _migrateLegacyPrefs() {
        for (const base of [MODULE_KEY, MODULE_AUTO_FOLLOW_KEY, MODULE_EXPANDED_KEY]) {
            const scoped = this._prefKey(base);
            try {
                if (localStorage.getItem(scoped) !== null) continue;
                const legacy = localStorage.getItem(base);
                if (legacy !== null) localStorage.setItem(scoped, legacy);
            } catch (e) { /* 隐私模式下忽略 */ }
        }
    },

    /** 读取持久化的开关值；fallback 为 null 表示「尚未设置过」。 */
    _readModuleFlag(key, fallback) {
        try {
            const raw = localStorage.getItem(this._prefKey(key));
            if (raw === null || raw === undefined) return fallback;
            return raw === '1';
        } catch (e) {
            return fallback;
        }
    },

    _writeModuleFlag(key, value) {
        try {
            localStorage.setItem(this._prefKey(key), value ? '1' : '0');
        } catch (e) { /* 隐私模式下忽略 */ }
    },

    /** 同步导航栏的展开状态与按钮文案，并把状态持久化。 */
    _syncRail() {
        if (!this.moduleRail) return;
        const expanded = this.moduleExpanded;
        this.moduleRail.classList.toggle('is-expanded', expanded);
        this.moduleCollapseGlyph.textContent = expanded ? '‹' : '›';
        this.moduleCollapseLabel.textContent = expanded ? '收起' : '展开';
        this.moduleCollapse.title = expanded ? '收起' : '展开';
        if (this.moduleAutoFollow) this._setRailCollapsed(false);
        // 展开成标签栏时不保留隐藏态，否则底栏会凭空消失
        if (!(this.moduleNarrow && !expanded)) this._setScrollHidden(false);
        // 窄屏展开时才需要给主体留出底部空间
        const mainView = document.getElementById('main-view');
        if (mainView) mainView.classList.toggle('has-module-rail', this.moduleNarrow && expanded);
        // 所有状态变更都汇聚到这里，顺带落盘（写到当前用户自己的命名空间）
        this._writeModuleFlag(MODULE_AUTO_FOLLOW_KEY, this.moduleAutoFollow);
        this._writeModuleFlag(MODULE_EXPANDED_KEY, expanded);
    },

    moduleList() {
        // 游客只有只读权限，不显示会产生写操作的模块
        const guest = !!(this.user && this.user.is_guest);
        const list = [
            { id: 'moments', name: '动态', icon: '📝', views: ['editor-component', 'posts-component'] },
            { id: 'bookmarks', name: '书签', icon: '🔖', views: ['bookmarks-component'] },
            { id: 'resources', name: '资源', icon: '📁', views: ['resources-component'] },
            { id: 'video', name: '下载视频', icon: '⬇️', views: ['video-component'], hidden: guest },
        ];
        return list.filter(m => !m.hidden);
    },

    renderModuleGrid() {
        if (!this.moduleGrid) return;
        this.moduleGrid.innerHTML = this.moduleList().map(m => (
            '<button type="button" class="module-item' + (m.id === this.currentModule ? ' is-active' : '')
            + '" data-module="' + m.id + '" title="' + m.name + '">'
            + '<span class="module-item-icon">' + m.icon + '</span>'
            + '<span class="module-item-name">' + m.name + '</span>'
            + '</button>'
        )).join('');
    },

    switchModule(id) {
        const target = this.moduleList().find(m => m.id === id) || this.moduleList()[0];
        if (!target) return;
        const previous = this.currentModule;
        if (previous === target.id) return;
        this.currentModule = target.id;

        const active = new Set(target.views);
        document.querySelectorAll('.module-view').forEach(el => {
            el.hidden = !active.has(el.id);
        });

        // 后台模块停掉轮询与内嵌页面，前台模块才恢复
        if (window.VideoModule) {
            if (previous === 'video') window.VideoModule.deactivate();
            if (target.id === 'video') window.VideoModule.activate();
        }
        try { localStorage.setItem(this._prefKey(MODULE_KEY), target.id); } catch (e) { /* 隐私模式下忽略 */ }
        this.renderModuleGrid();
    },

    bindMain() {
        const menuAdmin = document.getElementById('menu-admin');
        if (menuAdmin) menuAdmin.onclick = (e) => { e.preventDefault(); e.stopPropagation(); window.open('/admin/', '_blank'); };
        document.getElementById('menu-settings').onclick = (e) => { e.preventDefault(); e.stopPropagation(); this.openSettings(); };
        document.getElementById('menu-clear-cache').onclick = (e) => { e.preventDefault(); e.stopPropagation(); this.clearCache(); };
        document.getElementById('menu-backup').onclick = (e) => { e.preventDefault(); e.stopPropagation(); this.backupUserData(); };
        document.getElementById('menu-logout').onclick = (e) => { e.preventDefault(); e.stopPropagation(); this.logout(); };
        const coverMenu = document.querySelector('.cover-menu');
        if (coverMenu) coverMenu.onclick = (e) => e.stopPropagation();
        document.getElementById('btn-close-settings').onclick = () => document.getElementById('settings-modal').classList.add('hidden');
        this.setupModalDismiss(document.getElementById('settings-modal'), () => document.getElementById('settings-modal').classList.add('hidden'));
        const avatarWrap = document.getElementById('nav-avatar-wrap');
        if (avatarWrap) avatarWrap.onclick = () => this.copyClipboardToServer();
        const clipModal = document.getElementById('clip-modal');
        if (clipModal) {
            const closeClip = () => clipModal.classList.add('hidden');
            document.getElementById('btn-close-clip').onclick = closeClip;
            document.getElementById('btn-send-clip').onclick = async () => {
                const text = document.getElementById('clip-text').value;
                if (!text) { this.showToast('✕ 请先在文本框里粘贴内容', 3200); return; }
                if (await this.pushClipboardToServer(text)) closeClip();
            };
            this.setupModalDismiss(clipModal, closeClip);
        }
        document.getElementById('settings-form').onsubmit = (e) => { e.preventDefault(); this.saveSettings(); };
        document.getElementById('btn-change-password').onclick = () => this.changePassword();
        document.getElementById('cover-image').onclick = (e) => {
            if (e.target.closest('.cover-menu')) return;
            this.toggleCover();
        };
        document.getElementById('cover-img').oncontextmenu = (e) => e.preventDefault();
        window.onresize = () => this._updateCoverHeight();
        document.getElementById('set-avatar').onchange = (e) => this.previewAvatar(e.target.files[0]);
        document.getElementById('set-cover').onchange = (e) => this.previewCover(e.target.files[0]);
        this.bindEditorToggle();
    },




    expandPostEditor() {
        const body = document.getElementById('post-editor-body');
        const btn = document.getElementById('btn-toggle-editor');
        if (body) body.classList.remove('collapsed');
        if (btn) btn.textContent = '收起';
    },

    collapsePostEditor() {
        const body = document.getElementById('post-editor-body');
        const btn = document.getElementById('btn-toggle-editor');
        if (body) body.classList.add('collapsed');
        if (btn) btn.textContent = '展开';
    },

    closeAllToolbarDropdowns() {
        if (this.globalEditor) this.globalEditor.closeAllToolbarDropdowns();
        if (this.inlineEditor) this.inlineEditor.closeAllToolbarDropdowns();
    },

    async initGlobalEditor() {
        const section = document.getElementById('post-editor-section');
        if (!section) return;
        if (!this.globalEditor) {
            this.globalEditor = new RichEditor(section, {
                enableDraftBackup: true,
                enableSourceMode: true,
                onUploadImage: (file) => this.uploadImage(file),
                onUploadFile: (file) => this.uploadFile(file),
                onNormalizeImageUrl: (p) => this.normalizeImageUrl(p),
                onAttachmentDownloadUrl: (p) => this.attachmentDownloadUrl(p),
                onEscapeHtml: (text) => this.escapeHtml(text),
                onShowToast: (msg) => this.showToast(msg),
            });
            await this.globalEditor.init();
        }
        window._datetimeManuallySet = { created: false, updated: false };
        const createdAtInput = document.getElementById('post-created-at');
        const updatedAtInput = document.getElementById('post-updated-at');
        if (createdAtInput) {
            createdAtInput.addEventListener('input', () => {
                window._datetimeManuallySet.created = true;
            });
        }
        if (updatedAtInput) {
            updatedAtInput.addEventListener('input', () => {
                window._datetimeManuallySet.updated = true;
            });
        }
        this.expandPostEditor();
    },

    bindPostEditor() {
        const btnPublish = document.getElementById('btn-publish');
        if (btnPublish) btnPublish.onclick = () => this.postsManager.publishOrUpdatePost();
    },





    async uploadFile(file) {
        const headers = {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
        };
        const res = await fetch('/api/upload/file', {
            method: 'POST',
            body: file,
            credentials: 'same-origin',
            headers,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || data.message || `上传失败 (${res.status})`);
        }
        return { type: data.type, path: data.path, name: data.name, size: data.size };
    },

    async uploadImage(file) {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/upload/image', {
            method: 'POST',
            body: form,
            credentials: 'same-origin',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || data.message || `上传失败 (${res.status})`);
        }
        return data.path;
    },

    showToast(message, duration = 1500) {
        let toast = document.getElementById('app-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'app-toast';
            toast.className = 'app-toast';
            document.body.appendChild(toast);
        }
        if (toast._toastTimeout) {
            clearTimeout(toast._toastTimeout);
        }
        toast.textContent = message;
        toast.classList.add('show');
        toast._toastTimeout = setTimeout(() => {
            toast.classList.remove('show');
        }, duration);
    },


    openSettings() {
        this.closeAllToolbarDropdowns();
        document.getElementById('settings-modal').classList.remove('hidden');
        document.getElementById('set-uid').value = this.user.uid;
        document.getElementById('set-username').value = this.user.username;
        document.getElementById('set-bio').value = this.user.bio || '';
        document.getElementById('set-avatar').value = '';
        document.getElementById('set-cover').value = '';
        this.renderAvatar('set-avatar-preview', 'set-avatar-fallback', this.user.avatar, this.user.username);
        const coverPreview = document.getElementById('cover-preview');
        coverPreview.src = this.user.cover ? this.normalizeImageUrl(this.user.cover) : '';
    },

    previewAvatar(file) {
        if (!file) return;
        const img = document.getElementById('set-avatar-preview');
        const fallback = document.getElementById('set-avatar-fallback');
        img.src = URL.createObjectURL(file);
        img.classList.remove('hidden');
        fallback.classList.add('hidden');
    },

    renderCover(cover) {
        const img = document.getElementById('cover-img');
        const container = document.getElementById('cover-image');
        if (cover) {
            img.src = this.normalizeImageUrl(cover);
            img.classList.remove('hidden');
            img.onload = () => this._updateCoverHeight();
        } else {
            img.src = '';
            img.classList.add('hidden');
            container.style.height = '380px';
        }
    },

    _updateCoverHeight() {
        const img = document.getElementById('cover-img');
        const container = document.getElementById('cover-image');
        if (!img.naturalWidth) return;
        const ratio = container.clientWidth / img.naturalWidth;
        this.coverNaturalHeight = Math.round(img.naturalHeight * ratio);
        const maxHeight = Math.min(window.innerWidth, container.clientWidth);
        const target = Math.max(380, Math.min(this.coverNaturalHeight, maxHeight));
        container.style.height = this.coverExpanded ? `${target}px` : '380px';
    },

    toggleCover() {
        const container = document.getElementById('cover-image');
        this.coverExpanded = !this.coverExpanded;
        container.classList.toggle('cover-expanded', this.coverExpanded);
        if (this.coverExpanded) {
            const target = Math.max(380, Math.min(this.coverNaturalHeight || 380, window.innerWidth));
            container.style.height = `${target}px`;
        } else {
            container.style.height = '380px';
        }
    },

    previewCover(file) {
        if (!file) return;
        const img = document.getElementById('cover-preview');
        img.src = URL.createObjectURL(file);
    },

    async saveSettings() {
        const uid = this.user.uid;
        const newUid = document.getElementById('set-uid').value;
        const username = document.getElementById('set-username').value;
        const bio = document.getElementById('set-bio').value;
        const payload = { username, bio };
        if (newUid !== uid) payload.new_uid = newUid;
        const data = await API.put(`/api/users/${uid}`, payload);
        if (data.success) {
            const avatarFile = document.getElementById('set-avatar').files[0];
            if (avatarFile) {
                const form = new FormData();
                form.append('file', avatarFile);
                await fetch('/api/upload/avatar', { method: 'POST', body: form, credentials: 'same-origin' });
            }
            const coverFile = document.getElementById('set-cover').files[0];
            if (coverFile) {
                const form = new FormData();
                form.append('file', coverFile);
                await fetch('/api/upload/cover', { method: 'POST', body: form, credentials: 'same-origin' });
            }
            await this.checkSession();
            document.getElementById('settings-modal').classList.add('hidden');
        } else {
            alert('保存失败');
        }
    },

    async changePassword() {
        const oldPassword = document.getElementById('set-old-password').value;
        const newPassword = document.getElementById('set-new-password').value;
        const newPassword2 = document.getElementById('set-new-password2').value;
        if (newPassword !== newPassword2) {
            alert('两次输入的新密码不一致');
            return;
        }
        if (newPassword.length < 6) {
            alert('新密码至少 6 位');
            return;
        }
        const data = await API.put(`/api/users/${this.user.uid}/password`, { old_password: oldPassword, new_password: newPassword });
        alert(data.message || (data.success ? '修改成功' : '修改失败'));
        if (data.success) {
            document.getElementById('set-old-password').value = '';
            document.getElementById('set-new-password').value = '';
            document.getElementById('set-new-password2').value = '';
            this.logout();
        }
    }
};

app.init();
