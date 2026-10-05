class PostsManager {
    constructor(app) {
        this.app = app;
        this.posts = [];
        this.columns = [];
        this.currentColumnId = null;
        this.currentPage = 1;
        this.postsLoadMode = localStorage.getItem('posts_load_mode') || 'page';
        this.isLoadingPosts = false;
        this.hasMorePosts = true;
        this.postsTotal = 0;
        this.postsPerPage = 10;
        this.editingPostId = null;
        this.inlineEditingPostId = null;
        this.draggingPostId = null;
        this.draggingColumnId = null;
        this.contextMenuPost = null;
        this.contextMenuColumn = null;
        this.inlineEditor = null;
        this._inlineEditorOriginalContent = undefined;
        this.postCollapseStates = this._loadPostCollapseStates();
        this.sessionPostCollapseStates = {};
    }

    init() {
        this.bindAddColumnButton();
        this.bindColumnTabsScroll();
        this.bindColumnTabsDragDrop();
        this.bindPostDragDrop();
        this.bindLoadModeSwitch();
        this.bindPostsFeedScroll();
        this.bindPostContextMenu();
        this.bindColumnContextMenu();
        this.updateLoadModeButtons();
    }

    _loadPostCollapseStates() {
        try {
            const raw = localStorage.getItem('post_collapse_states');
            return raw ? JSON.parse(raw) : {};
        } catch (e) {
            return {};
        }
    }

    _savePostCollapseStates() {
        try {
            localStorage.setItem('post_collapse_states', JSON.stringify(this.postCollapseStates));
        } catch (e) {
            // Ignore storage errors.
        }
    }

    _getPostCollapsed(postId) {
        const key = String(postId);
        // Resolve once per page session so repeated renders stay consistent.
        if (key in this.sessionPostCollapseStates) {
            return this.sessionPostCollapseStates[key];
        }
        const state = this.postCollapseStates[key];
        let collapsed;
        if (!state) {
            // Brand new post: expand by default and mark as seen (not explicit).
            this.postCollapseStates[key] = { explicit: false, collapsed: false };
            this._savePostCollapseStates();
            collapsed = false;
        } else if (state.explicit) {
            collapsed = !!state.collapsed;
        } else {
            // Seen before but user never adjusted: default to collapsed on re-enter.
            collapsed = true;
        }
        this.sessionPostCollapseStates[key] = collapsed;
        return collapsed;
    }

    _setPostCollapsed(postId, collapsed) {
        const key = String(postId);
        this.sessionPostCollapseStates[key] = !!collapsed;
        this.postCollapseStates[key] = { explicit: true, collapsed: !!collapsed };
        this._savePostCollapseStates();
    }

    bindAddColumnButton() {
        const btn = document.getElementById('btn-add-column');
        if (btn) btn.onclick = () => this.createColumn();
    }

    async load(columnId = null, page = 1, append = false) {
        if (this.isLoadingPosts) return;
        this.isLoadingPosts = true;
        this.renderLoadControls();
        try {
            if (!this.columns || this.columns.length === 0) {
                const colData = await API.get('/api/post_columns');
                this.columns = colData.columns || [];
            }
            let cid = columnId !== undefined && columnId !== null ? columnId : this.currentColumnId;
            if (cid === undefined || cid === null) {
                const def = this.columns.find(c => c.is_default);
                cid = def ? def.id : (this.columns[0] ? this.columns[0].id : null);
                if (cid) this.currentColumnId = cid;
            }
            const params = new URLSearchParams();
            params.set('page', page);
            params.set('per_page', 10);
            if (cid !== undefined && cid !== null) params.set('column_id', cid);
            const data = await API.get(`/api/posts?${params.toString()}`);
            this.columns = data.columns || this.columns;
            if (columnId !== undefined && columnId !== null) {
                this.currentColumnId = columnId;
            }
            this.posts = append ? [...this.posts, ...(data.posts || [])] : (data.posts || []);
            this.hasMorePosts = data.has_more !== false;
            this.postsTotal = data.total || 0;
            this.postsPerPage = data.per_page || 10;
            this.currentPage = page;
            this.renderColumnTabs();
            this.renderColumnSelect();
            this.renderPosts();
            if (!this.editingPostId) {
                window._datetimeManuallySet = { created: false, updated: false };
                const nowLocal = timestampToDatetimeLocal(Math.floor(Date.now() / 1000));
                const createdAt = document.getElementById('post-created-at');
                const updatedAt = document.getElementById('post-updated-at');
                if (createdAt) createdAt.value = nowLocal;
                if (updatedAt) updatedAt.value = nowLocal;
            }
        } finally {
            this.isLoadingPosts = false;
            this.renderLoadControls();
        }
    }

    render() {
        this.renderColumnTabs();
        this.renderColumnSelect();
        this.renderPosts();
        this.renderLoadControls();
    }

    renderColumnTabs() {
        const container = document.getElementById('post-columns-list');
        if (!container) return;
        container.innerHTML = '';
        this.columns.forEach(col => {
            const tab = document.createElement('div');
            tab.className = 'post-column-tab';
            tab.textContent = col.name;
            tab.dataset.columnId = col.id;
            tab.draggable = true;
            if (col.id === this.currentColumnId || (!this.currentColumnId && col.is_default)) {
                tab.classList.add('active');
            }
            tab.onclick = () => this.switchColumn(col.id);
            tab.oncontextmenu = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showColumnContextMenu(e, col);
            };
            tab.ondragstart = (e) => this.handleColumnDragStart(e, col.id);
            tab.ondragend = () => this.handleColumnDragEnd();
            container.appendChild(tab);
        });
    }

    handleColumnDragStart(e, id) {
        this.draggingColumnId = id;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(id));
        const tab = document.querySelector(`.post-column-tab[data-column-id="${id}"]`);
        if (tab) tab.classList.add('dragging');
    }

    handleColumnDragEnd() {
        this.draggingColumnId = null;
        document.querySelectorAll('.post-column-tab.dragging').forEach(el => el.classList.remove('dragging'));
    }

    getColumnDragAfterElement(container, x) {
        const draggableElements = [...container.querySelectorAll('.post-column-tab:not(.dragging)')];
        return draggableElements.reduce((closest, child) => {
            const box = child.getBoundingClientRect();
            const offset = x - box.left - box.width / 2;
            if (offset < 0 && offset > closest.offset) {
                return { offset: offset, element: child };
            }
            return closest;
        }, { offset: Number.NEGATIVE_INFINITY }).element;
    }

    bindColumnTabsScroll() {
        const container = document.getElementById('post-columns-list');
        if (!container) return;
        let isDown = false;
        let startX = 0;
        let scrollLeft = 0;
        container.addEventListener('mousedown', (e) => {
            isDown = true;
            container.classList.add('dragging');
            startX = e.pageX - container.offsetLeft;
            scrollLeft = container.scrollLeft;
        });
        container.addEventListener('mouseleave', () => {
            isDown = false;
            container.classList.remove('dragging');
        });
        container.addEventListener('mouseup', () => {
            isDown = false;
            container.classList.remove('dragging');
        });
        container.addEventListener('mousemove', (e) => {
            if (!isDown) return;
            e.preventDefault();
            const x = e.pageX - container.offsetLeft;
            const walk = (x - startX) * 1.5;
            container.scrollLeft = scrollLeft - walk;
        });
    }

    bindColumnTabsDragDrop() {
        const container = document.getElementById('post-columns-list');
        if (!container) return;
        container.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const dragging = document.querySelector('.post-column-tab.dragging');
            if (!dragging) return;
            const afterElement = this.getColumnDragAfterElement(container, e.clientX);
            if (afterElement == null) {
                container.appendChild(dragging);
            } else {
                container.insertBefore(dragging, afterElement);
            }
        });
        container.addEventListener('drop', async (e) => {
            e.preventDefault();
            const draggingId = this.draggingColumnId;
            if (!draggingId) return;
            const ids = Array.from(container.querySelectorAll('.post-column-tab')).map(tab => Number(tab.dataset.columnId));
            const data = await API.post('/api/post_columns/reorder', { column_ids: ids });
            if (data.success) {
                this.columns.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
                this.renderColumnTabs();
            } else {
                alert(data.message || '排序失败');
                this.load(this.currentColumnId);
            }
        });
    }

    renderColumnSelect() {
        const select = document.getElementById('post-column-id');
        if (!select) return;
        select.innerHTML = '';
        this.columns.forEach(col => {
            const opt = document.createElement('option');
            opt.value = col.id;
            opt.textContent = col.name;
            select.appendChild(opt);
        });
        if (this.currentColumnId) {
            select.value = this.currentColumnId;
        } else {
            const def = this.columns.find(c => c.is_default);
            if (def) select.value = def.id;
        }
    }

    switchColumn(columnId) {
        this.currentColumnId = columnId;
        this.currentPage = 1;
        this.load(columnId, 1, false);
    }

    async createColumn() {
        const name = prompt('请输入专栏名称');
        if (!name || !name.trim()) return;
        const data = await API.post('/api/post_columns', { name: name.trim() });
        if (data.success) {
            this.currentColumnId = data.id || this.currentColumnId;
            this.load(this.currentColumnId);
        } else {
            alert(data.message || '创建专栏失败');
        }
    }

    async renameColumn(column) {
        const name = prompt('请输入新名称', column.name);
        if (!name || !name.trim() || name.trim() === column.name) return;
        const data = await API.put(`/api/post_columns/${column.id}`, { name: name.trim() });
        if (data.success) {
            this.load(this.currentColumnId);
        } else {
            alert(data.message || '重命名失败');
        }
    }

    async deleteColumn(column) {
        const data = await API.del(`/api/post_columns/${column.id}`);
        if (data.success) {
            if (this.currentColumnId === column.id) {
                const def = this.columns.find(c => c.is_default && c.id !== column.id);
                this.currentColumnId = def ? def.id : null;
            }
            this.load(this.currentColumnId);
        } else {
            alert(data.message || '删除失败');
        }
    }

    renderPosts() {
        const container = document.getElementById('posts-feed');
        const emptyState = document.getElementById('posts-empty-state');
        if (!container) return;
        container.innerHTML = '';
        if (emptyState) container.appendChild(emptyState);
        if (this.posts.length === 0) {
            if (emptyState) emptyState.style.display = '';
            return;
        }
        if (emptyState) emptyState.style.display = 'none';
        this.posts.forEach(p => {
            const el = document.createElement('div');
            el.className = 'post';
            el.dataset.postId = p.id;
            const collapsed = this._getPostCollapsed(p.id);
            const time = formatPostTime(p.created_at);
            const updateTime = p.updated_at && p.updated_at !== p.created_at
                ? ` · <span class="post-update-time">更新于 ${formatPostTime(p.updated_at)}</span>`
                : '';
            const user = this.app.user || {};
            const avatarHtml = user.avatar
                ? `<img src="${this.app.normalizeImageUrl(user.avatar)}" alt="">`
                : `<div class="avatar-fallback">${(user.username || '?').charAt(0)}</div>`;
            const textOnly = (p.content || '').replace(/<[^>]+>/g, '').trim();
            const hasText = !!textOnly;
            const hasInlineMedia = !hasText && /<(?:img|video|audio|iframe)\b|class=["'](?:media-wrapper|attachment-card)/i.test(p.content || '');
            el.innerHTML = `
                <span class="post-drag-handle" draggable="true">☰</span>
                <div class="post-header">
                    <div class="avatar-wrap">${avatarHtml}</div>
                    <div class="post-header-main">
                        <div class="post-username">${user.username || ''}</div>
                        <div class="post-meta"><span class="post-time">${time}</span>${updateTime}</div>
                    </div>
                </div>
                <div class="post-body ${collapsed ? 'collapsed' : ''} ${hasText ? '' : 'no-text'} ${hasInlineMedia ? 'has-inline-media' : ''}">
                    <div class="post-content">${p.content || ''}</div>
                    <div class="post-attachments">${this.renderAttachments(p)}</div>
                    <div class="post-actions-bar">
                        <button type="button" class="btn-edit-post">编辑</button>
                        <button type="button" class="btn-delete-post">删除</button>
                    </div>
                    <button type="button" class="btn-toggle-post" data-post-id="${p.id}">${collapsed ? '展开 v' : '收缩 ^'}</button>
                </div>
            `;
            const handle = el.querySelector('.post-drag-handle');
            handle.draggable = true;
            handle.ondragstart = (e) => {
                e.stopPropagation();
                this.handlePostDragStart(e, p.id);
            };
            handle.ondragend = () => this.handlePostDragEnd();
            handle.oncontextmenu = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showPostContextMenu(e, p);
            };
            el.querySelector('.btn-edit-post').onclick = () => this.editPost(p.id);
            el.querySelector('.btn-delete-post').onclick = () => this.deletePost(p.id);
            el.querySelector('.btn-toggle-post').onclick = (e) => {
                e.stopPropagation();
                this.togglePostCollapse(p.id);
            };
            container.appendChild(el);
        });
    }

    togglePostCollapse(postId) {
        const el = document.querySelector(`.post[data-post-id="${postId}"]`);
        if (!el) return;
        const body = el.querySelector('.post-body');
        const btn = el.querySelector('.btn-toggle-post');
        if (!body || !btn) return;
        const collapsed = !body.classList.contains('collapsed');
        body.classList.toggle('collapsed', collapsed);
        btn.textContent = collapsed ? '展开 v' : '收缩 ^';
        this._setPostCollapsed(postId, collapsed);
    }

    renderLoadControls() {
        const container = document.getElementById('posts-load-controls');
        if (!container) return;
        container.innerHTML = '';
        if (this.isLoadingPosts) {
            const loading = document.createElement('span');
            loading.className = 'load-info';
            loading.textContent = '加载中...';
            container.appendChild(loading);
            return;
        }
        if (this.postsLoadMode === 'page') {
            const prev = document.createElement('button');
            prev.type = 'button';
            prev.textContent = '上一页';
            prev.disabled = this.currentPage <= 1;
            prev.onclick = () => this.load(this.currentColumnId, this.currentPage - 1, false);
            const info = document.createElement('span');
            info.className = 'load-info';
            const perPage = this.postsPerPage || 10;
            const totalPages = Math.max(1, Math.ceil((this.postsTotal || 0) / perPage));
            info.textContent = `第 ${this.currentPage} 页，共 ${totalPages} 页`;
            const next = document.createElement('button');
            next.type = 'button';
            next.textContent = '下一页';
            next.disabled = this.currentPage >= totalPages;
            next.onclick = () => this.load(this.currentColumnId, this.currentPage + 1, false);
            container.append(prev, info, next);
        } else if (this.postsLoadMode === 'click') {
            if (this.hasMorePosts) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.textContent = '加载更多';
                btn.onclick = () => this.load(this.currentColumnId, this.currentPage + 1, true);
                container.appendChild(btn);
            } else if (this.posts.length) {
                const info = document.createElement('span');
                info.className = 'load-info';
                info.textContent = '没有更多了';
                container.appendChild(info);
            }
        } else if (this.postsLoadMode === 'auto') {
            if (!this.hasMorePosts && this.posts.length) {
                const info = document.createElement('span');
                info.className = 'load-info';
                info.textContent = '没有更多了';
                container.appendChild(info);
            }
        }
    }

    bindLoadModeSwitch() {
        const header = document.querySelector('.post-section-header');
        if (!header) return;
        header.addEventListener('click', (e) => {
            const btn = e.target.closest('.load-mode-btn');
            if (!btn) return;
            const mode = btn.dataset.mode;
            if (!mode || mode === this.postsLoadMode) return;
            this.postsLoadMode = mode;
            localStorage.setItem('posts_load_mode', mode);
            this.updateLoadModeButtons();
            this.currentPage = 1;
            this.load(this.currentColumnId, 1, false);
        });
    }

    updateLoadModeButtons() {
        document.querySelectorAll('.load-mode-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.mode === this.postsLoadMode);
        });
    }

    bindPostsFeedScroll() {
        const feed = document.getElementById('posts-feed');
        if (feed) {
            feed.addEventListener('scroll', () => {
                if (this.postsLoadMode !== 'auto' || this.isLoadingPosts || !this.hasMorePosts) return;
                if (feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 40) {
                    this.load(this.currentColumnId, this.currentPage + 1, true);
                }
            });
        }
        // Also handle page-level scrolling on desktop where the whole document scrolls.
        window.addEventListener('scroll', () => {
            if (this.postsLoadMode !== 'auto' || this.isLoadingPosts || !this.hasMorePosts) return;
            const scrollBottom = window.innerHeight + window.scrollY;
            const threshold = document.documentElement.scrollHeight - 40;
            if (scrollBottom >= threshold) {
                this.load(this.currentColumnId, this.currentPage + 1, true);
            }
        });
    }

    refreshPostsAfterEdit() {
        if (this.postsLoadMode === 'page') {
            this.load(this.currentColumnId, this.currentPage, false);
        } else {
            this.currentPage = 1;
            this.load(this.currentColumnId, 1, false);
        }
    }

    renderAttachments(post) {
        const items = [];
        (post.images || []).forEach(img => {
            items.push({ type: 'image', path: img, name: '' });
        });
        (post.attachments || []).forEach(a => {
            items.push(a);
        });
        if (items.length === 0) return '';

        const images = items.filter(a => a.type === 'image');
        const videos = items.filter(a => a.type === 'video');
        const files = items.filter(a => a.type === 'file');

        let html = '';
        if (images.length) {
            html += `<div class="post-images">${images.map(a => `<img src="${this.app.normalizeImageUrl(a.path)}" alt="">`).join('')}</div>`;
        }
        if (videos.length) {
            html += `<div class="post-videos">${videos.map(a => `<video src="${this.app.normalizeImageUrl(a.path)}" controls preload="metadata"></video>`).join('')}</div>`;
        }
        if (files.length) {
            html += `<div class="post-files">${files.map(a => `<a class="file-link" href="${this.app.attachmentDownloadUrl(a.path)}" target="_blank" download>📎 ${this.app.escapeHtml(a.name || '文件')}</a>`).join('')}</div>`;
        }
        return html;
    }

    async publishOrUpdatePost() {
        if (!this.app.globalEditor) return;
        if (this.app.globalEditor.isEmpty()) {
            this.app.showToast('内容不能为空', 1500);
            return;
        }
        if (this.editingPostId) {
            await this.updatePost();
        } else {
            await this.publishPost();
        }
    }

    async publishPost() {
        if (!this.app.globalEditor) return;
        const content = this.app.globalEditor.getCleanContent();
        const columnId = document.getElementById('post-column-id').value;
        const nowTs = Math.floor(Date.now() / 1000);
        const createdAt = window._datetimeManuallySet && window._datetimeManuallySet.created
            ? datetimeLocalToTimestamp(document.getElementById('post-created-at').value)
            : nowTs;
        const updatedAt = window._datetimeManuallySet && window._datetimeManuallySet.updated
            ? datetimeLocalToTimestamp(document.getElementById('post-updated-at').value)
            : nowTs;
        const payload = { content, attachments: [] };
        if (columnId) payload.column_id = parseInt(columnId, 10);
        if (createdAt !== null) payload.created_at = createdAt;
        if (updatedAt !== null) payload.updated_at = updatedAt;
        await API.post('/api/posts', payload);
        this.resetPostEditor();
        this.refreshPostsAfterEdit();
        this.app.showToast('发布成功');
    }

    async updatePost() {
        const id = this.editingPostId;
        if (!id || !this.app.globalEditor) return;
        const content = this.app.globalEditor.getCleanContent();
        const columnId = document.getElementById('post-column-id').value;
        const nowTs = Math.floor(Date.now() / 1000);
        const createdAt = window._datetimeManuallySet && window._datetimeManuallySet.created
            ? datetimeLocalToTimestamp(document.getElementById('post-created-at').value)
            : nowTs;
        const updatedAt = window._datetimeManuallySet && window._datetimeManuallySet.updated
            ? datetimeLocalToTimestamp(document.getElementById('post-updated-at').value)
            : nowTs;
        const payload = { content, attachments: [] };
        if (columnId) payload.column_id = parseInt(columnId, 10);
        if (createdAt !== null) payload.created_at = createdAt;
        if (updatedAt !== null) payload.updated_at = updatedAt;
        await API.put(`/api/posts/${id}`, payload);
        this.resetPostEditor();
        this.refreshPostsAfterEdit();
        this.app.showToast('保存成功');
    }

    editPost(id) {
        this.editPostInline(id);
    }

    async editPostInline(id) {
        const post = this.posts.find(p => p.id === id);
        if (!post) return;
        if (this.inlineEditingPostId && this.inlineEditingPostId !== id) {
            this.closeInlineEditor(false);
        }
        this.inlineEditingPostId = id;
        const el = document.querySelector(`.post[data-post-id="${id}"]`);
        if (!el) return;
        // Expand if currently collapsed so the inline editor is visible.
        const body = el.querySelector('.post-body');
        if (body && body.classList.contains('collapsed')) {
            this.togglePostCollapse(id);
        }
        const contentEl = el.querySelector('.post-content');
        if (!contentEl) return;
        this._inlineEditorOriginalContent = contentEl.innerHTML;
        contentEl.innerHTML = '';

        const wrapper = document.createElement('div');
        wrapper.className = 'post-inline-editor-wrapper';
        const mountEl = document.createElement('div');
        mountEl.dataset.ref = 'rich-editor-mount';
        wrapper.appendChild(mountEl);
        const actions = document.createElement('div');
        actions.className = 'post-inline-editor-actions';
        actions.innerHTML = `<button type="button" class="btn-save-inline btn-primary">保存</button><button type="button" class="btn-cancel-inline">取消</button>`;
        wrapper.appendChild(actions);
        contentEl.appendChild(wrapper);

        this.inlineEditor = new RichEditor(wrapper, {
            placeholder: '编辑内容...',
            enableDraftBackup: false,
            enableSourceMode: false,
            onUploadImage: (file) => this.app.uploadImage(file),
            onUploadFile: (file) => this.app.uploadFile(file),
            onNormalizeImageUrl: (p) => this.app.normalizeImageUrl(p),
            onAttachmentDownloadUrl: (p) => this.app.attachmentDownloadUrl(p),
            onEscapeHtml: (text) => this.app.escapeHtml(text),
            onShowToast: (msg) => this.app.showToast(msg),
        });
        await this.inlineEditor.init();
        this.inlineEditor.setContent(post.content || '');

        actions.querySelector('.btn-save-inline').onclick = () => this.saveInlineEditor();
        actions.querySelector('.btn-cancel-inline').onclick = () => this.closeInlineEditor(false);

        this.inlineEditor.focus();
    }

    async saveInlineEditor() {
        const id = this.inlineEditingPostId;
        if (!id || !this.inlineEditor) return;
        const content = this.inlineEditor.getCleanContent();
        const post = this.posts.find(p => p.id === id);
        const payload = { content, attachments: [] };
        if (post && post.column_id) payload.column_id = post.column_id;
        await API.put(`/api/posts/${id}`, payload);
        this.closeInlineEditor(true);
        this.app.showToast('保存成功');
    }

    closeInlineEditor(saved) {
        const id = this.inlineEditingPostId;
        this.inlineEditingPostId = null;
        if (this.inlineEditor) {
            this.inlineEditor.destroy();
            this.inlineEditor = null;
        }
        if (!id) return;
        const el = document.querySelector(`.post[data-post-id="${id}"]`);
        if (!el) return;
        const contentEl = el.querySelector('.post-content');
        if (!contentEl) return;
        if (!saved && this._inlineEditorOriginalContent !== undefined) {
            contentEl.innerHTML = this._inlineEditorOriginalContent;
        } else {
            this.refreshPostsAfterEdit();
        }
        this._inlineEditorOriginalContent = undefined;
    }

    resetPostEditor() {
        this.editingPostId = null;
        if (this.app.globalEditor) {
            this.app.globalEditor.setContent('');
            if (this.app.globalEditor.sourceMode) this.app.globalEditor.toggleEditorSourceMode();
            this.app.globalEditor.clearDraft();
        }
        window._datetimeManuallySet = { created: false, updated: false };
        const postPreview = document.getElementById('post-preview');
        if (postPreview) postPreview.innerHTML = '';
        const btnPublish = document.getElementById('btn-publish');
        if (btnPublish) btnPublish.textContent = '发布';
        const nowLocal = timestampToDatetimeLocal(Math.floor(Date.now() / 1000));
        const createdAt = document.getElementById('post-created-at');
        const updatedAt = document.getElementById('post-updated-at');
        if (createdAt) createdAt.value = nowLocal;
        if (updatedAt) updatedAt.value = nowLocal;
        this.renderColumnSelect();
    }

    handlePostDragStart(e, id) {
        this.draggingPostId = id;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(id));
        const el = document.querySelector(`.post[data-post-id="${id}"]`);
        if (el) {
            el.classList.add('dragging');
            if (e.dataTransfer.setDragImage) {
                const img = new Image();
                img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
                try {
                    e.dataTransfer.setDragImage(img, 0, 0);
                } catch (err) {}
            }
        }
    }

    handlePostDragEnd() {
        this.draggingPostId = null;
        document.querySelectorAll('.post.dragging').forEach(el => el.classList.remove('dragging'));
    }

    bindPostDragDrop() {
        const container = document.getElementById('posts-feed');
        if (!container) return;
        let indicator = null;

        const getIndicator = () => {
            if (!indicator) {
                indicator = document.createElement('div');
                indicator.className = 'post-drop-indicator';
            }
            return indicator;
        };

        container.addEventListener('dragover', (e) => {
            if (!this.draggingPostId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';

            const posts = Array.from(container.querySelectorAll('.post'));
            if (!posts.length) return;

            let target = null;
            let after = false;
            for (const post of posts) {
                const rect = post.getBoundingClientRect();
                if (e.clientY < rect.top + rect.height / 2) {
                    target = post;
                    after = false;
                    break;
                }
                target = post;
                after = true;
            }
            if (!target) return;
            const ind = getIndicator();
            if (after) {
                target.after(ind);
            } else {
                target.before(ind);
            }
        });

        container.addEventListener('dragleave', (e) => {
            if (!container.contains(e.relatedTarget)) {
                const ind = getIndicator();
                if (ind.parentNode) ind.remove();
            }
        });

        container.addEventListener('drop', async (e) => {
            e.preventDefault();
            const ind = getIndicator();
            let targetPost = null;
            let position = 'before';
            if (ind && ind.parentNode) {
                targetPost = ind.previousElementSibling;
                position = 'after';
                if (!targetPost || !targetPost.classList.contains('post')) {
                    targetPost = ind.nextElementSibling;
                    position = 'before';
                }
                ind.remove();
            }

            const rawSourceId = e.dataTransfer.getData('text/plain');
            const sourceId = rawSourceId ? (parseInt(rawSourceId, 10) || this.draggingPostId) : this.draggingPostId;
            if (!sourceId || !targetPost) return;
            const targetId = parseInt(targetPost.dataset.postId, 10);
            if (sourceId === targetId) return;

            const source = this.posts.find(p => p.id === sourceId);
            const target = this.posts.find(p => p.id === targetId);
            if (!source || !target) return;
            if (source.pin_status !== 'none' || target.pin_status !== 'none') return;

            const data = await API.put(`/api/posts/${sourceId}/order`, { target_id: targetId, position });
            if (!data.success) {
                alert(data.message || data.error || '排序保存失败');
                this.load(this.currentColumnId);
                return;
            }
            const sourceIndex = this.posts.findIndex(p => p.id === sourceId);
            const targetIndex = this.posts.findIndex(p => p.id === targetId);
            if (sourceIndex >= 0 && targetIndex >= 0) {
                const [moved] = this.posts.splice(sourceIndex, 1);
                const insertIndex = position === 'after'
                    ? (sourceIndex < targetIndex ? targetIndex : targetIndex + 1)
                    : (sourceIndex < targetIndex ? targetIndex - 1 : targetIndex);
                this.posts.splice(insertIndex, 0, moved);
            }
            this.renderPosts();
        });

        container.addEventListener('dragend', () => {
            const ind = getIndicator();
            if (ind && ind.parentNode) ind.remove();
        });
    }

    bindPostContextMenu() {
        const menu = document.getElementById('post-handle-context-menu');
        if (!menu) return;
        menu.oncontextmenu = (e) => e.preventDefault();
        menu.querySelectorAll('.context-menu-item').forEach(item => {
            item.onclick = () => {
                const action = item.dataset.action;
                const p = this.contextMenuPost;
                menu.classList.add('hidden');
                if (!p) return;
                if (action === 'pin-none' || action === 'unpin') {
                    this.pinPost(p.id, 'none');
                } else if (action === 'pin-top') {
                    this.pinPost(p.id, 'top');
                } else if (action === 'pin-bottom') {
                    this.pinPost(p.id, 'bottom');
                }
            };
        });
    }

    bindColumnContextMenu() {
        const menu = document.getElementById('column-context-menu');
        if (!menu) return;
        menu.oncontextmenu = (e) => e.preventDefault();
        menu.querySelectorAll('.context-menu-item').forEach(item => {
            item.onclick = () => {
                const action = item.dataset.action;
                const col = this.contextMenuColumn;
                menu.classList.add('hidden');
                if (!col) return;
                if (action === 'rename') {
                    this.renameColumn(col);
                } else if (action === 'delete') {
                    this.deleteColumn(col);
                }
            };
        });
    }

    showPostContextMenu(e, post) {
        this.contextMenuPost = post;
        this.contextMenuColumn = null;
        document.getElementById('column-context-menu').classList.add('hidden');
        this.app.showContextMenu(e, 'post-handle-context-menu');
    }

    showColumnContextMenu(e, column) {
        this.contextMenuColumn = column;
        this.contextMenuPost = null;
        document.getElementById('post-handle-context-menu').classList.add('hidden');
        this.app.showContextMenu(e, 'column-context-menu');
    }

    async pinPost(id, pinStatus) {
        await API.put(`/api/posts/${id}/pin`, { pin_status: pinStatus });
        this.refreshPostsAfterEdit();
    }

    async deletePost(id) {
        if (!confirm('删除这条动态？')) return;
        await API.del(`/api/posts/${id}`);
        this.refreshPostsAfterEdit();
    }
}
