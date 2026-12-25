const BOOKMARKS_COLLAPSE_KEY = 'selfserver.bookmarks.collapsed';
const BOOKMARKS_VIEW_KEY = 'selfserver.bookmarks.view';
const BOOKMARKS_LIST_FOLDER_KEY = 'selfserver.bookmarks.listFolderId';

/**
 * 站点图标。服务端对未缓存的图标是「后台抓取 + 立即 404」的，所以首帧拿不到图
 * 是正常情况：隐藏图标并在稍后重试一次，届时缓存已就绪。
 */
function faviconImg(bookmark) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = bookmark.icon || ('/api/favicon?url=' + encodeURIComponent(bookmark.url));
    img.onerror = () => {
        if (img.dataset.retried) {
            img.style.visibility = 'hidden';
            return;
        }
        img.dataset.retried = '1';
        img.style.visibility = 'hidden';
        setTimeout(() => {
            img.style.visibility = '';
            // 加时间戳绕过浏览器对 404 响应的缓存
            img.src = '/api/favicon?url=' + encodeURIComponent(bookmark.url) + '&_=' + Date.now();
        }, 2500);
    };
    return img;
}

class BookmarksManager {
    constructor(app) {
        this.app = app;
        this.bookmarks = [];
        this.folders = [];
        this.editingBookmarks = false;
        this.contextMenuBookmark = null;
        this.contextMenuFolder = null;
        this.draggingBookmarkItem = null;
        this._bookmarkDragStartTime = 0;
        this.bookmarkIconPath = '';
        this.bookmarkIconDefaultUrl = '';
        this.bookmarkIconFile = null;
        this.bookmarkView = 'grid';
        this.listFolderId = null;
        this._bindEvents();
    }

    async load() {
        const data = await API.get('/api/bookmarks');
        this.bookmarks = data.bookmarks || [];
        this.folders = data.folders || [];
        try {
            this.bookmarkView = localStorage.getItem(BOOKMARKS_VIEW_KEY) === 'list' ? 'list' : 'grid';
        } catch (e) {
            this.bookmarkView = 'grid';
        }
        try {
            const savedFolder = localStorage.getItem(BOOKMARKS_LIST_FOLDER_KEY);
            if (savedFolder) this.listFolderId = parseInt(savedFolder, 10) || null;
        } catch (e) {
            this.listFolderId = null;
        }
        this._syncViewButton();
        this.render();
        this._restoreCollapseState();
    }

    mainFolderId() {
        const main = this.folders.find(f => f.is_main);
        return main ? main.id : null;
    }

    render() {
        const tree = document.getElementById('bookmarks-tree');
        const list = document.getElementById('bookmarks-list');
        if (tree) tree.hidden = this.bookmarkView === 'list';
        if (list) {
            list.hidden = this.bookmarkView !== 'list';
            // .hidden 类是 display:none !important，只改 hidden 属性移不掉它，
            // 旧版缓存的 HTML 正是写成 class="... hidden"，这里一并清掉
            list.classList.remove('hidden');
        }
        if (this.bookmarkView === 'list') {
            try {
                this.renderListView();
            } catch (err) {
                this._renderError(list, err);
            }
            return;
        }
        const container = tree;
        if (!container) return;
        try {
            container.innerHTML = '';
            const mainId = this.mainFolderId();
            if (this.editingBookmarks) {
                container.ondragover = (e) => { e.preventDefault(); };
                container.ondrop = (e) => {
                    e.preventDefault();
                    const dragged = this.draggingBookmarkItem;
                    if (!dragged) return;
                    const idx = this.getDropIndexInContainer(e, container);
                    this.reorderBookmarkItems(mainId, dragged, idx);
                };
            } else {
                container.ondragover = null;
                container.ondrop = null;
            }
            const items = this.getMixedBookmarkItems(mainId);
            items.forEach(item => {
                if (item.type === 'folder') {
                    container.appendChild(this.renderFolder(item.data, 0));
                } else {
                    container.appendChild(this.renderBookmarkItem(item.data, mainId));
                }
            });
        } catch (err) {
            // 单个书签数据异常不该让整个切换看起来毫无反应
            this._renderError(container, err);
        }
    }

    /** 渲染失败时把原因显示出来，而不是静默留一片空白。 */
    _renderError(container, err) {
        console.error('[bookmarks] render failed:', err);
        if (!container) return;
        try {
            container.innerHTML = '';
            const box = document.createElement('div');
            box.className = 'bookmark-render-error';
            box.textContent = '书签渲染出错：' + (err && err.message ? err.message : err)
                + '（详情见浏览器控制台）';
            container.appendChild(box);
        } catch (e) { /* 连提示都失败就算了 */ }
    }

    /** 取得切换按钮；HTML 若是旧版缓存则就地补一个，避免功能整体失效。 */
    _ensureViewButton() {
        let btn = document.getElementById('btn-toggle-bookmark-view');
        if (btn) return btn;
        const actions = document.querySelector('.bookmarks-actions');
        if (!actions) return null;
        btn = document.createElement('button');
        btn.id = 'btn-toggle-bookmark-view';
        btn.className = 'bookmark-view-btn';
        actions.insertBefore(btn, actions.firstChild);
        return btn;
    }

    /** 切换书签显示形态：grid=标签墙，list=浏览器书签列表。状态持久化。 */

    setBookmarkView(view) {
        this.bookmarkView = view === 'list' ? 'list' : 'grid';
        try { localStorage.setItem(BOOKMARKS_VIEW_KEY, this.bookmarkView); } catch (e) { /* ignore */ }
        this._syncViewButton();
        this.render();
    }

    /** 切换按钮显示当前所处的形态。按要求不设 title，避免长时间悬停弹出文字框。 */
    _syncViewButton() {
        const btn = document.getElementById('btn-toggle-bookmark-view');
        if (!btn) return;
        const isList = this.bookmarkView === 'list';
        btn.textContent = isList ? '▤ 列表' : '▦ 标签';
        btn.removeAttribute('title');
    }

    _persistListFolder() {
        try {
            if (this.listFolderId != null) {
                localStorage.setItem(BOOKMARKS_LIST_FOLDER_KEY, String(this.listFolderId));
            } else {
                localStorage.removeItem(BOOKMARKS_LIST_FOLDER_KEY);
            }
        } catch (e) { /* ignore */ }
    }

    /** 列表视图：左栏文件夹树，右栏所选文件夹内的书签。 */
    renderListView() {
        // 容器在 JS 里兜底创建：组件 HTML 可能被浏览器缓存成旧版（没有这段结构），
        // 若只依赖 HTML 里的静态节点，缓存不一致时列表就会整块空白
        const tree = document.getElementById('bookmarks-tree');
        let list = document.getElementById('bookmarks-list');
        if (!list) {
            list = document.createElement('div');
            list.id = 'bookmarks-list';
            list.className = 'bookmarks-list';
            if (tree && tree.parentNode) tree.parentNode.insertBefore(list, tree.nextSibling);
        }
        let nav = list.querySelector('.bookmark-folder-nav');
        if (!nav) {
            nav = document.createElement('nav');
            nav.className = 'bookmark-folder-nav';
            list.appendChild(nav);
        }
        let panel = list.querySelector('.bookmark-list-panel');
        if (!panel) {
            panel = document.createElement('div');
            panel.className = 'bookmark-list-panel';
            list.appendChild(panel);
        }
        nav.innerHTML = '';
        panel.innerHTML = '';

        const mainId = this.mainFolderId();
        // 选中的文件夹失效（被删除）时回落到主文件夹
        if (!this.listFolderId || !this.folders.some(f => f.id === this.listFolderId)) {
            this.listFolderId = mainId;
        }

        const buildNav = (parentId, depth) => {
            this.folders
                .filter(f => f.parent_id === parentId && f.id !== mainId)
                .sort((a, b) => (a.display_order !== undefined ? a.display_order : a.sort_order || 0)
                    - (b.display_order !== undefined ? b.display_order : b.sort_order || 0))
                .forEach(folder => {
                    try {
                        const item = document.createElement('div');
                        item.className = 'bookmark-nav-item' + (folder.id === this.listFolderId ? ' is-active' : '');
                        item.style.paddingLeft = (10 + depth * 14) + 'px';
                        item.innerHTML = `<span class="bookmark-nav-icon">📁</span>`
                            + `<span class="bookmark-nav-name">${this.app.escapeHtml(folder.name)}</span>`;
                        item.onclick = () => {
                            this.listFolderId = folder.id;
                            this._persistListFolder();
                            this.renderListView();
                        };
                        if (this.editingBookmarks) {
                            item.draggable = true;
                            item.ondragstart = (e) => {
                                e.stopPropagation();
                                this.draggingBookmarkItem = { type: 'folder', id: folder.id, parentId: parentId };
                                item.classList.add('dragging');
                            };
                            item.ondragend = (e) => {
                                e.stopPropagation();
                                this.draggingBookmarkItem = null;
                                item.classList.remove('dragging');
                            };
                            item.ondragover = (e) => { e.preventDefault(); };
                            item.ondrop = (e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                this.handleBookmarkItemDrop(e, parentId, 'folder', folder.id, item);
                            };
                        }
                        item.oncontextmenu = (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            this.showFolderContextMenu(e, folder);
                        };
                        nav.appendChild(item);

                    } catch (err) {
                        console.warn('[bookmarks] skip folder', folder && folder.id, err);
                    }
                    buildNav(folder.id, depth + 1);
                });

        };

        // 根节点代表主文件夹（顶层书签）
        const rootItem = document.createElement('div');
        rootItem.className = 'bookmark-nav-item' + (this.listFolderId === mainId ? ' is-active' : '');
        rootItem.innerHTML = '<span class="bookmark-nav-icon">🔖</span><span class="bookmark-nav-name">书签</span>';
        rootItem.onclick = () => { this.listFolderId = mainId; this._persistListFolder(); this.renderListView(); };
        nav.appendChild(rootItem);
        buildNav(mainId, 0);

        if (this.editingBookmarks) {
            // 拖到栏内空白处 = 放到末尾
            nav.ondragover = (e) => { e.preventDefault(); };
            nav.ondrop = (e) => {
                e.preventDefault();
                const dragged = this.draggingBookmarkItem;
                if (!dragged) return;
                this.reorderBookmarkItems(mainId, dragged, this.getMixedBookmarkItems(mainId).length);
            };
            panel.ondragover = (e) => { e.preventDefault(); };
            panel.ondrop = (e) => {
                e.preventDefault();
                const dragged = this.draggingBookmarkItem;
                if (!dragged) return;
                const target = this.listFolderId;
                this.reorderBookmarkItems(target, dragged, this.getMixedBookmarkItems(target).length);
            };
        } else {
            nav.ondragover = null;
            nav.ondrop = null;
            panel.ondragover = null;
            panel.ondrop = null;
        }

        if (!this.folders.some(f => f.parent_id === mainId && f.id !== mainId)) {
            const hint = document.createElement('div');
            hint.className = 'bookmark-nav-empty';
            hint.textContent = '暂无子文件夹';
            nav.appendChild(hint);
        }

        const current = this.folders.find(f => f.id === this.listFolderId);
        const bookmarks = this.bookmarks
            .filter(b => b.folder_id === this.listFolderId)
            .sort((a, b) => (a.display_order ?? a.sort_order ?? 0) - (b.display_order ?? b.sort_order ?? 0));

        if (!bookmarks.length) {
            const empty = document.createElement('div');
            empty.className = 'bookmark-list-empty';
            empty.textContent = current ? '该文件夹下暂无书签' : '暂无书签';
            panel.appendChild(empty);
            return;
        }

        bookmarks.forEach(b => {
            try {
                panel.appendChild(this.renderListItem(b));
            } catch (err) {
                console.warn('[bookmarks] skip bookmark', b && b.id, err);
            }
        });
    }

    /** 列表视图的单行书签，样式与标签墙不同但行为一致（含排序模式下的拖拽）。 */
    renderListItem(bookmark) {
        const el = document.createElement('a');
        el.className = 'bookmark-list-item';
        el.href = bookmark.url;
        el.target = '_blank';
        el.dataset.bookmarkId = bookmark.id;

        const icon = faviconImg(bookmark);
        const name = document.createElement('span');
        name.className = 'bookmark-list-name';
        name.textContent = bookmark.title;
        const url = document.createElement('span');
        url.className = 'bookmark-list-url';
        url.textContent = bookmark.url;
        el.append(icon, name, url);

        if (this.editingBookmarks) {
            const folderId = this.listFolderId;
            el.draggable = true;
            el.ondragstart = (e) => {
                e.stopPropagation();
                this.draggingBookmarkItem = { type: 'bookmark', id: bookmark.id, parentId: folderId };
                el.classList.add('dragging');
            };
            el.ondragend = (e) => {
                e.stopPropagation();
                this.draggingBookmarkItem = null;
                el.classList.remove('dragging');
            };
            el.ondragover = (e) => { e.preventDefault(); };
            el.ondrop = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.handleBookmarkItemDrop(e, folderId, 'bookmark', bookmark.id, el);
            };
        }

        el.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.showBookmarkContextMenu(e, bookmark);
        };
        return el;
    }

    getMixedBookmarkItems(parentId) {
        const folders = this.folders
            .filter(f => f.parent_id === parentId && !f.is_main)
            .map(f => ({ type: 'folder', id: f.id, order: f.display_order !== undefined ? f.display_order : f.sort_order, data: f }));
        const bookmarks = this.bookmarks
            .filter(b => b.folder_id === parentId)
            .map(b => ({ type: 'bookmark', id: b.id, order: b.display_order !== undefined ? b.display_order : b.sort_order, data: b }));
        return [...folders, ...bookmarks].sort((a, b) => a.order - b.order);
    }

    applyBookmarkItemOrder(parentId, items) {
        items.forEach((item, i) => {
            if (item.type === 'folder') {
                const f = this.folders.find(x => x.id === item.id);
                if (f) {
                    f.display_order = i;
                    f.sort_order = i;
                    f.parent_id = parentId;
                }
            } else {
                const b = this.bookmarks.find(x => x.id === item.id);
                if (b) {
                    b.display_order = i;
                    b.sort_order = i;
                    b.folder_id = parentId;
                }
            }
        });
    }

    getBookmarkItemData(type, id) {
        if (type === 'bookmark') return this.bookmarks.find(b => b.id === id);
        if (type === 'folder') return this.folders.find(f => f.id === id);
        return null;
    }

    isFolderDescendant(folderId, ancestorId) {
        if (folderId === ancestorId) return true;
        const folder = this.folders.find(f => f.id === folderId);
        if (!folder || folder.parent_id === null || folder.parent_id === undefined) return false;
        return this.isFolderDescendant(folder.parent_id, ancestorId);
    }

    reorderBookmarkItems(parentId, dragged, insertIdx) {
        // Prevent moving a folder into itself or one of its descendants.
        if (dragged.type === 'folder' && this.isFolderDescendant(parentId, dragged.id)) return;

        let items = this.getMixedBookmarkItems(parentId);
        const fromIdx = items.findIndex(i => i.type === dragged.type && i.id === dragged.id);
        let moved;
        if (fromIdx >= 0) {
            [moved] = items.splice(fromIdx, 1);
            if (insertIdx > fromIdx) insertIdx--;
        } else {
            const data = this.getBookmarkItemData(dragged.type, dragged.id);
            if (!data) return;
            moved = { type: dragged.type, id: dragged.id, order: 0, data };
        }

        insertIdx = Math.max(0, Math.min(insertIdx, items.length));
        items.splice(insertIdx, 0, moved);
        items.forEach((item, i) => { item.order = i; });
        this.applyBookmarkItemOrder(parentId, items);
        this.render();
        API.post('/api/bookmark_items/reorder', {
            items: items.map(item => ({ id: item.id, type: item.type, parent_id: parentId, sort_order: item.order })),
        });
    }

    getDropPosition(e, targetEl) {
        const rect = targetEl.getBoundingClientRect();
        const horizontal = targetEl.classList.contains('bookmark-item');
        const ratio = horizontal
            ? (e.clientX - rect.left) / rect.width
            : (e.clientY - rect.top) / rect.height;
        return ratio < 0.5 ? 'before' : 'after';
    }

    handleBookmarkItemDrop(e, parentId, targetType, targetId, targetEl) {
        const dragged = this.draggingBookmarkItem;
        if (!dragged) return;
        if (dragged.type === targetType && dragged.id === targetId) return;
        const items = this.getMixedBookmarkItems(parentId);
        const toIdx = items.findIndex(i => i.type === targetType && i.id === targetId);
        if (toIdx < 0) return;
        const position = this.getDropPosition(e, targetEl);
        const insertIdx = position === 'after' ? toIdx + 1 : toIdx;
        this.reorderBookmarkItems(parentId, dragged, insertIdx);
    }

    getDropIndexInContainer(e, container) {
        const children = Array.from(container.children).filter(child =>
            child.classList.contains('bookmark-item') || child.classList.contains('bookmark-folder')
        );
        if (children.length === 0) return 0;
        for (let i = 0; i < children.length; i++) {
            const rect = children[i].getBoundingClientRect();
            if (e.clientY < rect.top) return i;
            if (e.clientY <= rect.bottom && e.clientX < rect.left + rect.width / 2) return i;
        }
        return children.length;
    }

    collapseFolderWithoutRender(folder, wrapper) {
        folder.expanded = false;
        const toggle = wrapper.querySelector('.folder-toggle');
        if (toggle) toggle.textContent = '▶';
        const body = wrapper.querySelector('.bookmark-folder-body');
        if (body) body.classList.add('hidden');
        API.put(`/api/bookmark_folders/${folder.id}`, { expanded: false });
    }

    renderFolder(folder, depth) {
        const wrapper = document.createElement('div');
        wrapper.className = 'bookmark-folder';
        wrapper.dataset.folderId = folder.id;
        wrapper.dataset.itemType = 'folder';
        wrapper.dataset.parentId = folder.parent_id;
        wrapper.style.paddingLeft = `${depth * 16}px`;

        const header = document.createElement('div');
        header.className = 'bookmark-folder-header';
        header.innerHTML = `<span class="folder-toggle">${folder.expanded ? '▼' : '▶'}</span><span class="folder-name">${this.app.escapeHtml(folder.name)}</span>`;
        header.onclick = (e) => {
            if (Date.now() - (this._bookmarkDragStartTime || 0) < 300) return;
            const clickedHeader = e.target.closest('.bookmark-folder-header');
            if (clickedHeader !== header) return;
            this.toggleFolder(folder.id);
        };
        header.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.showFolderContextMenu(e, folder);
        };

        const body = document.createElement('div');
        body.className = 'bookmark-folder-body';
        if (!folder.expanded) body.classList.add('hidden');

        if (this.editingBookmarks) {
            wrapper.draggable = true;
            header.style.cursor = 'move';
            wrapper.ondragstart = (e) => {
                e.stopPropagation();
                this._bookmarkDragStartTime = Date.now();
                this.draggingBookmarkItem = { type: 'folder', id: folder.id, parentId: folder.parent_id };
                wrapper.classList.add('dragging');
                if (folder.expanded) {
                    this.collapseFolderWithoutRender(folder, wrapper);
                }
            };
            wrapper.ondragend = (e) => {
                e.stopPropagation();
                this.draggingBookmarkItem = null;
                wrapper.classList.remove('dragging');
            };
            header.ondragover = (e) => { e.preventDefault(); };
            header.ondrop = (e) => {
                e.preventDefault();
                e.stopPropagation();
                const dragged = this.draggingBookmarkItem;
                if (!dragged) return;
                this.reorderBookmarkItems(folder.id, dragged, 0);
            };
            wrapper.ondragover = (e) => { e.preventDefault(); };
            wrapper.ondrop = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.handleBookmarkItemDrop(e, folder.parent_id, 'folder', folder.id, wrapper);
            };
            body.ondragover = (e) => { e.preventDefault(); };
            body.ondrop = (e) => {
                e.preventDefault();
                e.stopPropagation();
                const dragged = this.draggingBookmarkItem;
                if (!dragged) return;
                const idx = this.getDropIndexInContainer(e, body);
                this.reorderBookmarkItems(folder.id, dragged, idx);
            };
        }

        const childItems = this.getMixedBookmarkItems(folder.id);
        childItems.forEach(item => {
            if (item.type === 'folder') {
                body.appendChild(this.renderFolder(item.data, depth + 1));
            } else {
                body.appendChild(this.renderBookmarkItem(item.data, folder.id));
            }
        });

        wrapper.appendChild(header);
        wrapper.appendChild(body);
        return wrapper;
    }

    renderBookmarkItem(bookmark, folderId) {
        const el = document.createElement(this.editingBookmarks ? 'div' : 'a');
        el.className = 'bookmark-item';
        el.dataset.bookmarkId = bookmark.id;
        el.dataset.itemType = 'bookmark';
        el.dataset.parentId = folderId;
        if (!this.editingBookmarks) {
            el.href = bookmark.url;
            el.target = '_blank';
        } else {
            el.draggable = true;
            el.ondragstart = (e) => {
                e.stopPropagation();
                this.draggingBookmarkItem = { type: 'bookmark', id: bookmark.id, parentId: folderId };
                el.classList.add('dragging');
            };
            el.ondragend = (e) => {
                e.stopPropagation();
                this.draggingBookmarkItem = null;
                el.classList.remove('dragging');
            };
            el.ondragover = (e) => { e.preventDefault(); };
            el.ondrop = (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.handleBookmarkItemDrop(e, folderId, 'bookmark', bookmark.id, el);
            };
        }
        const icon = faviconImg(bookmark);
        const title = document.createElement('span');
        title.textContent = bookmark.title;
        el.append(icon, title);
        if (this.editingBookmarks) {
            const delBtn = document.createElement('button');
            delBtn.className = 'bookmark-delete-btn';
            delBtn.textContent = '×';
            delBtn.onclick = (e) => { e.stopPropagation(); this.deleteBookmark(bookmark.id); };
            el.append(delBtn);
        }
        el.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.showBookmarkContextMenu(e, bookmark);
        };
        return el;
    }

    _restoreCollapseState() {
        let collapsed = false;
        try {
            collapsed = localStorage.getItem(BOOKMARKS_COLLAPSE_KEY) === '1';
        } catch (e) {
            collapsed = false;
        }
        const card = document.querySelector('.bookmarks-card');
        const toggle = document.querySelector('.bookmarks-collapse-toggle');
        if (card) card.classList.toggle('collapsed', collapsed);
        if (toggle) {
            toggle.textContent = collapsed ? '▸' : '▾';
            toggle.title = collapsed ? '点击展开全部书签' : '点击收起全部书签';
        }
    }

    toggleBookmarksCollapse() {
        const card = document.querySelector('.bookmarks-card');
        if (!card) return;
        const collapsed = card.classList.toggle('collapsed');
        const toggle = document.querySelector('.bookmarks-collapse-toggle');
        if (toggle) {
            toggle.textContent = collapsed ? '▸' : '▾';
            toggle.title = collapsed ? '点击展开全部书签' : '点击收起全部书签';
        }
        try {
            localStorage.setItem(BOOKMARKS_COLLAPSE_KEY, collapsed ? '1' : '0');
        } catch (e) { /* ignore */ }
    }

    async toggleFolder(folderId) {
        const folder = this.folders.find(f => f.id === folderId);
        if (!folder) return;
        folder.expanded = !folder.expanded;
        this.render();
        await API.put(`/api/bookmark_folders/${folderId}`, { expanded: folder.expanded });
    }

    showBookmarkContextMenu(e, bookmark) {
        this.contextMenuBookmark = bookmark;
        this.contextMenuFolder = null;
        document.getElementById('bookmark-context-menu').classList.add('hidden');
        document.getElementById('folder-context-menu').classList.add('hidden');
        this.showContextMenu(e, 'bookmark-context-menu');
    }

    showFolderContextMenu(e, folder) {
        this.contextMenuFolder = folder;
        this.contextMenuBookmark = null;
        document.getElementById('bookmark-context-menu').classList.add('hidden');
        document.getElementById('folder-context-menu').classList.add('hidden');
        const menu = document.getElementById('folder-context-menu');
        const toggleItem = menu.querySelector('[data-action="toggle-expand"]');
        toggleItem.textContent = folder.expanded ? '默认收起' : '默认展开';
        this.showContextMenu(e, 'folder-context-menu');
    }

    showContextMenu(e, menuId) {
        const menu = document.getElementById(menuId);
        menu.classList.remove('hidden');
        const rect = menu.getBoundingClientRect();
        const x = Math.max(8, Math.min(e.clientX, window.innerWidth - rect.width - 8));
        const y = Math.max(8, Math.min(e.clientY, window.innerHeight - rect.height - 8));
        menu.style.left = `${x}px`;
        menu.style.top = `${y}px`;
    }

    async moveBookmarkToFolder(folderId) {
        const item = this.draggingBookmarkItem;
        if (!item || item.type !== 'bookmark' || item.parentId === folderId) return;
        await API.put(`/api/bookmarks/${item.id}`, { folder_id: folderId });
        this.load();
    }

    async pinBookmark(bookmark, position) {
        const items = this.bookmarks
            .filter(b => b.folder_id === bookmark.folder_id)
            .sort((a, b) => (a.display_order !== undefined ? a.display_order : a.sort_order) - (b.display_order !== undefined ? b.display_order : b.sort_order));
        const idx = items.findIndex(b => b.id === bookmark.id);
        if (idx < 0) return;
        const [moved] = items.splice(idx, 1);
        if (position === 'top') {
            items.unshift(moved);
        } else {
            items.push(moved);
        }
        items.forEach((b, i) => { b.sort_order = i; b.display_order = i; });
        await API.post('/api/bookmark_items/reorder', {
            items: items.map((b, i) => ({ id: b.id, type: 'bookmark', parent_id: b.folder_id, sort_order: i })),
        });
        this.load();
    }

    setEditBookmarks(enabled) {
        this.editingBookmarks = !!enabled;
        const btn = document.getElementById('btn-edit-bookmarks');
        if (btn) btn.textContent = this.editingBookmarks ? '完成' : '= 排序';
        this.render();
    }

    toggleEditBookmarks() {
        this.setEditBookmarks(!this.editingBookmarks);
    }

    /** 右键菜单「排序整理」：进入排序模式；已在排序模式时保持当前状态。 */
    enterSortMode() {
        if (this.editingBookmarks) return;
        this.setEditBookmarks(true);
        this.app.showToast('已进入排序整理模式，拖拽可调整顺序');
    }

    bindBookmarkImport() {
        const oneClickModal = document.getElementById('bookmark-import-modal');
        const htmlModal = document.getElementById('bookmark-html-import-modal');
        const openBtn = document.getElementById('btn-import-bookmarks');
        const menu = document.getElementById('bookmark-import-menu');
        const oneClickTextarea = document.getElementById('import-bookmark-urls');
        const htmlTextarea = document.getElementById('html-import-content');
        const folderSelect = document.getElementById('import-bookmark-folder');
        if (!openBtn) return;

        const closeMenu = () => {
            if (menu) menu.classList.add('hidden');
        };

        openBtn.onclick = (e) => {
            e.stopPropagation();
            menu.classList.toggle('hidden');
        };

        if (menu) {
            menu.querySelectorAll('.import-menu-item').forEach(item => {
                item.onclick = () => {
                    closeMenu();
                    const action = item.dataset.action;
                    if (action === 'one-click') {
                        this.app.closeAllToolbarDropdowns();
                        oneClickTextarea.value = '';
                        this.populateFolderSelect(folderSelect);
                        oneClickModal.classList.remove('hidden');
                        oneClickTextarea.focus();
                    } else if (action === 'html') {
                        this.app.closeAllToolbarDropdowns();
                        htmlTextarea.value = '';
                        htmlModal.classList.remove('hidden');
                        htmlTextarea.focus();
                    }
                };
            });
            document.addEventListener('click', (e) => {
                if (!openBtn.contains(e.target) && !menu.contains(e.target)) {
                    closeMenu();
                }
            });
        }

        const closeOneClick = document.getElementById('btn-close-import');
        const cancelOneClick = document.getElementById('btn-cancel-import');
        const confirmOneClick = document.getElementById('btn-confirm-import');
        if (closeOneClick) closeOneClick.onclick = () => this.closeBookmarkImportModal();
        if (cancelOneClick) cancelOneClick.onclick = () => this.closeBookmarkImportModal();
        if (confirmOneClick) confirmOneClick.onclick = () => this.importBookmarks();
        if (oneClickModal) {
            this.app.setupModalDismiss(oneClickModal, () => this.closeBookmarkImportModal());
        }

        const closeHtml = document.getElementById('btn-close-html-import');
        const cancelHtml = document.getElementById('btn-cancel-html-import');
        const confirmHtml = document.getElementById('btn-confirm-html-import');
        if (closeHtml) closeHtml.onclick = () => this.closeBookmarkHtmlImportModal();
        if (cancelHtml) cancelHtml.onclick = () => this.closeBookmarkHtmlImportModal();
        if (confirmHtml) confirmHtml.onclick = () => this.importHtmlBookmarks();
        if (htmlModal) {
            this.app.setupModalDismiss(htmlModal, () => this.closeBookmarkHtmlImportModal());
        }
    }

    closeBookmarkImportModal() {
        const modal = document.getElementById('bookmark-import-modal');
        if (modal) modal.classList.add('hidden');
    }

    closeBookmarkHtmlImportModal() {
        const modal = document.getElementById('bookmark-html-import-modal');
        if (modal) modal.classList.add('hidden');
    }

    async importHtmlBookmarks() {
        const textarea = document.getElementById('html-import-content');
        if (!textarea) return;
        const html = textarea.value.trim();
        if (!html) {
            alert('请输入 HTML 书签内容');
            return;
        }
        const data = await API.post('/api/bookmarks/import_html', { html });
        if (data.success) {
            textarea.value = '';
            this.closeBookmarkHtmlImportModal();
            this.load();
            alert(`导入完成，成功 ${(data.created || []).length} 条，失败 ${(data.failed || []).length} 条`);
        } else {
            alert(data.message || data.error || '导入失败');
        }
    }

    async importBookmarks() {
        const textarea = document.getElementById('import-bookmark-urls');
        const folderSelect = document.getElementById('import-bookmark-folder');
        const progressWrap = document.getElementById('import-progress');
        const progressBar = document.getElementById('import-progress-bar');
        const progressText = document.getElementById('import-progress-text');
        if (!textarea) return;
        const urls = textarea.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (urls.length === 0) {
            alert('请输入至少一个网址');
            return;
        }
        const folderId = folderSelect ? folderSelect.value : '';
        if (progressWrap) progressWrap.classList.remove('hidden');
        if (progressBar) {
            progressBar.value = 0;
            progressBar.max = 100;
        }
        if (progressText) progressText.textContent = '正在导入 0/' + urls.length + '...';

        const batchSize = 3;
        const createdAll = [];
        const failedAll = [];
        for (let i = 0; i < urls.length; i += batchSize) {
            const batch = urls.slice(i, i + batchSize);
            const completed = Math.min(i + batchSize, urls.length);
            if (progressBar) progressBar.value = (completed / urls.length) * 100;
            if (progressText) progressText.textContent = `正在导入 ${completed}/${urls.length}...`;
            const payload = { urls: batch };
            if (folderId) payload.folder_id = parseInt(folderId, 10);
            const data = await API.post('/api/bookmarks/import', payload);
            if (data.success) {
                createdAll.push(...(data.created || []));
                failedAll.push(...(data.failed || []));
            } else {
                batch.forEach(url => failedAll.push({ url, reason: data.error || data.message || '导入失败' }));
            }
        }

        if (progressWrap) progressWrap.classList.add('hidden');
        textarea.value = '';
        this.closeBookmarkImportModal();
        this.load();
        alert(`导入完成，成功 ${createdAll.length} 条，失败 ${failedAll.length} 条`);
    }

    populateFolderSelect(selectEl, selectedFolderId = null) {
        if (!selectEl) return;
        selectEl.innerHTML = '';
        const mainId = this.mainFolderId();
        const mainOpt = document.createElement('option');
        mainOpt.value = mainId || '';
        mainOpt.textContent = '主文件夹';
        selectEl.appendChild(mainOpt);

        const rootFolders = this.folders.filter(f => f.parent_id === mainId && !f.is_main).sort((a, b) => a.sort_order - b.sort_order);
        const addOptions = (folders, prefix) => {
            folders.forEach(f => {
                const opt = document.createElement('option');
                opt.value = f.id;
                opt.textContent = prefix + f.name;
                selectEl.appendChild(opt);
                const children = this.folders.filter(child => child.parent_id === f.id && !child.is_main).sort((a, b) => a.sort_order - b.sort_order);
                addOptions(children, prefix + '　');
            });
        };
        addOptions(rootFolders, '　');

        if (selectedFolderId !== null && selectedFolderId !== undefined) {
            selectEl.value = selectedFolderId;
        } else if (mainId) {
            selectEl.value = mainId;
        }
    }

    openBookmarkModal(bookmark = null) {
        this.app.closeAllToolbarDropdowns();
        const modal = document.getElementById('bookmark-modal');
        const titleEl = document.getElementById('bookmark-modal-title');
        const idEl = document.getElementById('bookmark-id');
        const titleInput = document.getElementById('bookmark-title');
        const urlInput = document.getElementById('bookmark-url');
        const folderSelect = document.getElementById('bookmark-folder-id');
        const saveBtn = document.getElementById('btn-save-bookmark');
        if (!modal) return;

        this.bookmarkIconFile = null;
        this.bookmarkIconDefaultUrl = '';
        const fileInput = document.getElementById('bookmark-icon-file');
        if (fileInput) fileInput.value = '';

        this.populateFolderSelect(folderSelect, bookmark ? bookmark.folder_id : null);

        if (bookmark) {
            titleEl.textContent = '编辑网站';
            idEl.value = bookmark.id;
            titleInput.value = bookmark.title;
            urlInput.value = bookmark.url;
            this.bookmarkIconPath = bookmark.icon || '';
            this.bookmarkIconDefaultUrl = bookmark.icon ? '' : `/api/favicon?url=${encodeURIComponent(bookmark.url)}`;
            saveBtn.textContent = '保存';
        } else {
            titleEl.textContent = '添加网站';
            idEl.value = '';
            titleInput.value = '';
            urlInput.value = '';
            this.bookmarkIconPath = '';
            saveBtn.textContent = '添加';
        }
        this.renderBookmarkIconPreview();
        modal.classList.remove('hidden');
    }

    closeBookmarkModal() {
        const modal = document.getElementById('bookmark-modal');
        if (modal) modal.classList.add('hidden');
        this.bookmarkIconFile = null;
        this.bookmarkIconPath = '';
        this.bookmarkIconDefaultUrl = '';
        this.contextMenuBookmark = null;
        this.contextMenuFolder = null;
    }

    renderBookmarkIconPreview() {
        const img = document.getElementById('bookmark-icon-preview');
        const fallback = document.getElementById('bookmark-icon-fallback');
        if (!img || !fallback) return;
        let src = '';
        if (this.bookmarkIconFile) {
            src = URL.createObjectURL(this.bookmarkIconFile);
        } else if (this.bookmarkIconPath) {
            src = this.app.normalizeImageUrl(this.bookmarkIconPath);
        } else if (this.bookmarkIconDefaultUrl) {
            src = this.bookmarkIconDefaultUrl;
        }
        if (src) {
            img.src = src;
            img.classList.remove('hidden');
            fallback.classList.add('hidden');
        } else {
            img.src = '';
            img.classList.add('hidden');
            fallback.classList.remove('hidden');
        }
    }

    async uploadBookmarkIcon(file) {
        const form = new FormData();
        form.append('file', file);
        const res = await fetch('/api/upload/image', { method: 'POST', body: form, credentials: 'same-origin' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            throw new Error(data.error || data.message || '上传失败');
        }
        return data.path;
    }

    async saveBookmark(e) {
        e.preventDefault();
        const id = document.getElementById('bookmark-id').value;
        const title = document.getElementById('bookmark-title').value.trim();
        const url = document.getElementById('bookmark-url').value.trim();
        let folderId = document.getElementById('bookmark-folder-id').value;
        if (!url) return;

        let icon = this.bookmarkIconPath;
        if (this.bookmarkIconFile) {
            try {
                icon = await this.uploadBookmarkIcon(this.bookmarkIconFile);
            } catch (err) {
                alert('图标上传失败：' + err.message);
                return;
            }
        } else if (!icon && url) {
            // 不预热图标：服务端在保存后会自行后台抓取，这里等待只会拖慢保存。
            // 列表首次渲染拿不到图是正常的，faviconImg 会稍后重试。
            icon = `/api/favicon?url=${encodeURIComponent(url)}`;
        }

        const payload = { title, url, icon };
        if (!folderId) folderId = this.mainFolderId() || '';
        if (folderId) payload.folder_id = parseInt(folderId, 10);

        if (id) {
            await API.put(`/api/bookmarks/${id}`, payload);
            this.closeBookmarkModal();
            this.app.showToast('书签保存成功');
            this.load();
        } else {
            this.closeBookmarkModal();
            this.app.showToast('正在添加书签...', 30000);
            try {
                await API.post('/api/bookmarks', payload);
                this.app.showToast('书签添加成功');
                this.load();
            } catch (err) {
                this.app.showToast('书签添加失败');
            }
        }
    }

    async deleteBookmark(id) {
        await API.del(`/api/bookmarks/${id}`);
        this.load();
    }

    bindBookmarkModal() {
        const form = document.getElementById('bookmark-form');
        const closeBtn = document.getElementById('btn-close-bookmark');
        const cancelBtn = document.getElementById('btn-cancel-bookmark');
        const modal = document.getElementById('bookmark-modal');
        const previewWrap = document.querySelector('.bookmark-icon-preview-wrap');
        const fileInput = document.getElementById('bookmark-icon-file');
        const clearBtn = document.getElementById('btn-clear-bookmark-icon');

        if (form) form.onsubmit = (e) => this.saveBookmark(e);
        if (closeBtn) closeBtn.onclick = () => this.closeBookmarkModal();
        if (cancelBtn) cancelBtn.onclick = () => this.closeBookmarkModal();
        if (modal) this.app.setupModalDismiss(modal, () => this.closeBookmarkModal());
        if (previewWrap) previewWrap.onclick = () => { if (fileInput) fileInput.click(); };
        if (fileInput) {
            fileInput.onchange = (e) => {
                this.bookmarkIconFile = e.target.files[0] || null;
                this.renderBookmarkIconPreview();
            };
        }
        if (clearBtn) {
            clearBtn.onclick = () => {
                this.bookmarkIconFile = null;
                this.bookmarkIconPath = '';
                this.bookmarkIconDefaultUrl = '';
                if (fileInput) fileInput.value = '';
                this.renderBookmarkIconPreview();
            };
        }
    }

    bindContextMenu() {
        const bookmarkMenu = document.getElementById('bookmark-context-menu');
        const folderMenu = document.getElementById('folder-context-menu');
        if (!bookmarkMenu || !folderMenu) return;

        bookmarkMenu.oncontextmenu = (e) => e.preventDefault();
        folderMenu.oncontextmenu = (e) => e.preventDefault();

        const closeMenus = (e) => {
            if (!bookmarkMenu.contains(e.target)) bookmarkMenu.classList.add('hidden');
            if (!folderMenu.contains(e.target)) folderMenu.classList.add('hidden');
        };
        document.addEventListener('click', closeMenus);
        document.addEventListener('contextmenu', closeMenus);

        bookmarkMenu.querySelectorAll('.context-menu-item').forEach(item => {
            item.onclick = () => {
                const action = item.dataset.action;
                const b = this.contextMenuBookmark;
                bookmarkMenu.classList.add('hidden');
                if (!b) return;
                if (action === 'copy') {
                    navigator.clipboard.writeText(b.url)
                        .then(() => this.app.showToast('链接已复制'))
                        .catch(() => alert('复制失败，请手动复制'));
                } else if (action === 'edit') {
                    this.openBookmarkModal(b);
                } else if (action === 'refresh-icon') {
                    this.refreshBookmarkIcon(b);
                } else if (action === 'pin-top') {
                    this.pinBookmark(b, 'top');
                } else if (action === 'pin-bottom') {
                    this.pinBookmark(b, 'bottom');
                } else if (action === 'sort-organize') {
                    this.enterSortMode();
                } else if (action === 'delete') {
                    this.deleteBookmark(b.id);
                }
            };
        });

        folderMenu.querySelectorAll('.context-menu-item').forEach(item => {
            item.onclick = () => {
                const action = item.dataset.action;
                const f = this.contextMenuFolder;
                folderMenu.classList.add('hidden');
                if (!f) return;
                if (action === 'toggle-expand') {
                    this.toggleFolder(f.id);
                } else if (action === 'rename') {
                    this.openFolderModal(f);
                } else if (action === 'delete') {
                    this.deleteFolder(f.id);
                }
            };
        });
    }

    bindFolderModal() {
        const form = document.getElementById('folder-form');
        const closeBtn = document.getElementById('btn-close-folder');
        const cancelBtn = document.getElementById('btn-cancel-folder');
        const modal = document.getElementById('folder-modal');
        if (form) form.onsubmit = (e) => this.saveFolder(e);
        if (closeBtn) closeBtn.onclick = () => this.closeFolderModal();
        if (cancelBtn) cancelBtn.onclick = () => this.closeFolderModal();
        if (modal) this.app.setupModalDismiss(modal, () => this.closeFolderModal());
    }

    openFolderModal(folder = null, parentId = null) {
        this.app.closeAllToolbarDropdowns();
        const modal = document.getElementById('folder-modal');
        const titleEl = document.getElementById('folder-modal-title');
        const idEl = document.getElementById('folder-id');
        const parentSelect = document.getElementById('folder-parent-id');
        const nameInput = document.getElementById('folder-name');
        const saveBtn = document.getElementById('btn-save-folder');
        if (!modal) return;

        const excludeIds = new Set();
        if (folder) {
            const collectDescendants = (pid) => {
                this.folders.filter(f => f.parent_id === pid && !f.is_main).forEach(f => {
                    excludeIds.add(f.id);
                    collectDescendants(f.id);
                });
            };
            excludeIds.add(folder.id);
            collectDescendants(folder.id);
        }

        parentSelect.innerHTML = '';
        const mainId = this.mainFolderId();
        const mainOpt = document.createElement('option');
        mainOpt.value = mainId || '';
        mainOpt.textContent = '主文件夹';
        parentSelect.appendChild(mainOpt);

        const rootFolders = this.folders.filter(f => f.parent_id === mainId && !f.is_main).sort((a, b) => a.sort_order - b.sort_order);
        const addOptions = (folders, prefix) => {
            folders.forEach(f => {
                if (excludeIds.has(f.id)) return;
                const opt = document.createElement('option');
                opt.value = f.id;
                opt.textContent = prefix + f.name;
                parentSelect.appendChild(opt);
                const children = this.folders.filter(child => child.parent_id === f.id && !child.is_main).sort((a, b) => a.sort_order - b.sort_order);
                addOptions(children, prefix + '　');
            });
        };
        addOptions(rootFolders, '　');

        if (folder) {
            titleEl.textContent = '编辑文件夹';
            idEl.value = folder.id;
            parentSelect.value = folder.parent_id || mainId || '';
            nameInput.value = folder.name;
            saveBtn.textContent = '保存';
        } else {
            titleEl.textContent = '新建文件夹';
            idEl.value = '';
            parentSelect.value = parentId || mainId || '';
            nameInput.value = '';
            saveBtn.textContent = '新建';
        }
        modal.classList.remove('hidden');
    }

    closeFolderModal() {
        const modal = document.getElementById('folder-modal');
        if (modal) modal.classList.add('hidden');
        this.contextMenuFolder = null;
    }

    async saveFolder(e) {
        e.preventDefault();
        const id = document.getElementById('folder-id').value;
        const name = document.getElementById('folder-name').value.trim();
        const parentId = document.getElementById('folder-parent-id').value;
        if (!name) return;

        const payload = { name };
        if (parentId) payload.parent_id = parseInt(parentId, 10);

        if (id) {
            await API.put(`/api/bookmark_folders/${id}`, payload);
        } else {
            await API.post('/api/bookmark_folders', payload);
        }
        this.closeFolderModal();
        this.load();
    }

    async deleteFolder(id) {
        await API.del(`/api/bookmark_folders/${id}`);
        this.load();
    }

    async refreshBookmarkIcon(bookmark) {
        if (!bookmark || !bookmark.url) return;
        this.app.showToast('正在刷新图标...');
        // wait=1：用户主动点的，等待抓取真的完成（服务端会忽略失败冷却）
        await fetch(`/api/favicon?url=${encodeURIComponent(bookmark.url)}&wait=1`,
                    { credentials: 'same-origin' }).catch(() => {});
        this.render();
        this.app.showToast('图标已刷新');
    }

    async refreshAllIcons() {
        if (!this.bookmarks || this.bookmarks.length === 0) return;
        this.app.showToast('正在批量刷新图标...');
        // 不逐个等待：串行下来每个站点都可能耗掉整个超时预算，几十个书签要等很久。
        // 改为并发触发后台抓取，稍后重渲染，图标会陆续到位。
        const urls = this.bookmarks.filter(b => b.url).map(b => b.url);
        urls.forEach(url => {
            fetch(`/api/favicon?url=${encodeURIComponent(url)}&wait=1`,
                  { credentials: 'same-origin' }).catch(() => {});
        });
        this.app.showToast('已开始后台刷新图标，稍后自动显示');
        setTimeout(() => this.render(), 3000);
    }

    _bindEvents() {
        const addBookmarkBtn = document.getElementById('btn-add-bookmark');
        const addFolderBtn = document.getElementById('btn-add-folder');
        const editBookmarksBtn = document.getElementById('btn-edit-bookmarks');
        if (addBookmarkBtn) addBookmarkBtn.onclick = () => this.openBookmarkModal();
        if (addFolderBtn) addFolderBtn.onclick = () => this.openFolderModal();
        if (editBookmarksBtn) editBookmarksBtn.onclick = () => this.toggleEditBookmarks();

        const viewBtn = this._ensureViewButton();
        if (viewBtn) viewBtn.onclick = () => this.setBookmarkView(this.bookmarkView === 'list' ? 'grid' : 'list');

        const bookmarksTitle = document.querySelector('.bookmarks-title');
        if (bookmarksTitle) {
            bookmarksTitle.style.cursor = 'pointer';
            bookmarksTitle.title = '点击刷新所有书签图标';
            bookmarksTitle.onclick = () => this.refreshAllIcons();
        }

        const toolbar = document.querySelector('.bookmarks-toolbar');
        if (toolbar) {
            toolbar.addEventListener('click', (e) => {
                if (e.target.closest('.bookmarks-title') || e.target.closest('.bookmarks-actions')) return;
                this.toggleBookmarksCollapse();
            });
        }

        this.bindBookmarkImport();
        this.bindBookmarkModal();
        this.bindFolderModal();
        this.bindContextMenu();
    }
}
