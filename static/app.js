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

const app = {
    user: null,
    bookmarks: [],
    posts: [],
    editingBookmarks: false,

    init() {
        this.bindAuth();
        this.bindMain();
        this.checkSession();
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
        document.getElementById('nav-avatar').src = this.user.avatar || '';
        this.loadBookmarks();
        this.loadPosts();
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

    async logout() {
        await API.post('/api/logout');
        this.showAuth();
    },

    bindMain() {
        document.getElementById('toggle-bookmarks').onclick = () => {
            document.getElementById('bookmarks-panel').classList.toggle('hidden');
        };
        document.getElementById('btn-add-bookmark').onclick = () => this.addBookmark();
        document.getElementById('btn-edit-bookmarks').onclick = () => this.toggleEditBookmarks();
        document.getElementById('btn-publish').onclick = () => this.publishPost();
        document.getElementById('menu-settings').onclick = (e) => { e.preventDefault(); this.openSettings(); };
        document.getElementById('menu-logout').onclick = (e) => { e.preventDefault(); this.logout(); };
        document.getElementById('btn-close-settings').onclick = () => document.getElementById('settings-modal').classList.add('hidden');
        document.getElementById('settings-form').onsubmit = (e) => { e.preventDefault(); this.saveSettings(); };
        document.getElementById('password-form').onsubmit = (e) => { e.preventDefault(); this.changePassword(); };
        document.getElementById('post-images').onchange = (e) => this.previewImages(e.target.files);
    },

    async loadBookmarks() {
        const data = await API.get('/api/bookmarks');
        this.bookmarks = data.bookmarks || [];
        this.renderBookmarks();
    },

    renderBookmarks() {
        const container = document.getElementById('bookmarks-list');
        container.innerHTML = '';
        this.bookmarks.forEach((b, idx) => {
            const el = document.createElement(this.editingBookmarks ? 'div' : 'a');
            el.className = 'bookmark-item';
            if (!this.editingBookmarks) {
                el.href = b.url;
                el.target = '_blank';
            } else {
                el.draggable = true;
                el.ondragstart = () => el.classList.add('dragging');
                el.ondragend = () => el.classList.remove('dragging');
                el.ondragover = (e) => { e.preventDefault(); };
                el.ondrop = (e) => { e.preventDefault(); this.swapBookmarks(idx); };
            }
            const icon = document.createElement('img');
            icon.src = b.icon || `https://www.google.com/s2/favicons?domain=${encodeURIComponent(b.url)}&sz=32`;
            icon.onerror = () => { icon.src = '/static/favicon.ico'; };
            const title = document.createElement('span');
            title.textContent = b.title;
            el.append(icon, title);
            if (this.editingBookmarks) {
                const delBtn = document.createElement('button');
                delBtn.textContent = '×';
                delBtn.onclick = () => this.deleteBookmark(b.id);
                el.append(delBtn);
            }
            container.appendChild(el);
        });
    },

    swapBookmarks(toIdx) {
        const fromEl = document.querySelector('.bookmark-item.dragging');
        if (!fromEl) return;
        const fromIdx = Array.from(fromEl.parentNode.children).indexOf(fromEl);
        const [moved] = this.bookmarks.splice(fromIdx, 1);
        this.bookmarks.splice(toIdx, 0, moved);
        this.bookmarks.forEach((b, i) => b.sort_order = i);
        this.renderBookmarks();
        API.post('/api/bookmarks/reorder', { orders: this.bookmarks.map(b => ({ id: b.id, sort_order: b.sort_order })) });
    },

    toggleEditBookmarks() {
        this.editingBookmarks = !this.editingBookmarks;
        document.getElementById('btn-edit-bookmarks').textContent = this.editingBookmarks ? '完成' : '编辑排序';
        this.renderBookmarks();
    },

    async addBookmark() {
        const title = prompt('书签名称');
        const url = prompt('网址');
        if (!title || !url) return;
        await API.post('/api/bookmarks', { title, url, category: '常用' });
        this.loadBookmarks();
    },

    async deleteBookmark(id) {
        if (!confirm('删除此书签？')) return;
        await API.del(`/api/bookmarks/${id}`);
        this.loadBookmarks();
    },

    async loadPosts() {
        const data = await API.get('/api/posts');
        this.posts = data.posts || [];
        this.renderPosts();
    },

    renderPosts() {
        const container = document.getElementById('posts-feed');
        container.innerHTML = '';
        this.posts.forEach(p => {
            const el = document.createElement('div');
            el.className = 'post';
            const time = new Date(p.created_at).toLocaleString();
            el.innerHTML = `
                <div class="post-header">
                    <img src="${this.user.avatar || ''}" alt="">
                    <div>
                        <div>${this.user.username}</div>
                        <div class="post-meta">${time}</div>
                    </div>
                </div>
                <div class="post-content">${this.escapeHtml(p.content).replace(/\n/g, '<br>')}</div>
                <div class="post-images">${(p.images || []).map(img => `<img src="${img}" alt="">`).join('')}</div>
                <div class="post-actions-bar"><button onclick="app.deletePost(${p.id})">删除</button></div>
            `;
            container.appendChild(el);
        });
    },

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    },

    async publishPost() {
        const content = document.getElementById('post-content').value;
        const files = document.getElementById('post-images').files;
        const images = [];
        for (const file of files) {
            const path = await this.uploadImage(file);
            if (path) images.push(path);
        }
        await API.post('/api/posts', { content, images });
        document.getElementById('post-content').value = '';
        document.getElementById('post-images').value = '';
        document.getElementById('post-preview').innerHTML = '';
        this.loadPosts();
    },

    async uploadImage(file) {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/upload/image', { method: 'POST', body: form, credentials: 'same-origin' });
        const data = await res.json();
        return data.success ? data.path : null;
    },

    previewImages(files) {
        const container = document.getElementById('post-preview');
        container.innerHTML = '';
        Array.from(files).forEach(file => {
            const img = document.createElement('img');
            img.src = URL.createObjectURL(file);
            container.appendChild(img);
        });
    },

    async deletePost(id) {
        if (!confirm('删除这条动态？')) return;
        await API.del(`/api/posts/${id}`);
        this.loadPosts();
    },

    openSettings() {
        document.getElementById('settings-modal').classList.remove('hidden');
        document.getElementById('set-uid').value = this.user.uid;
        document.getElementById('set-username').value = this.user.username;
        document.getElementById('set-bio').value = this.user.bio || '';
        document.getElementById('set-avatar-preview').src = this.user.avatar || '';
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
            const file = document.getElementById('set-avatar').files[0];
            if (file) {
                const form = new FormData();
                form.append('file', file);
                await fetch('/api/upload/avatar', { method: 'POST', body: form, credentials: 'same-origin' });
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
        const data = await API.put(`/api/users/${this.user.uid}/password`, { old_password: oldPassword, new_password: newPassword });
        alert(data.message || (data.success ? '修改成功' : '修改失败'));
        if (data.success) this.logout();
    }
};

app.init();
