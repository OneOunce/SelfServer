class SearchManager {
    constructor(app) {
        this.app = app;
        this.engines = [];
        this.selectedEngine = null;
        this.editingId = null;
        this._menuOpen = false;
        this._bindEvents();
    }

    async load() {
        const data = await API.get('/api/search_engines');
        if (!data.success) return;
        this.engines = data.engines || [];
        this.selectedEngine = this.engines.find(e => e.is_default) || this.engines[0] || null;
        this._renderEngineName();
        this._renderEngineMenu();
    }

    _getEl(id) {
        return document.getElementById(id);
    }

    _renderEngineName() {
        const el = this._getEl('search-engine-name');
        if (el && this.selectedEngine) {
            el.textContent = this.selectedEngine.name;
        }
    }

    _renderEngineMenu() {
        const list = this._getEl('search-engine-list');
        if (!list) return;
        list.innerHTML = '';
        this.engines.forEach(engine => {
            const item = document.createElement('div');
            item.className = 'search-engine-menu-item';
            if (this.selectedEngine && this.selectedEngine.id === engine.id) {
                item.classList.add('active');
            }
            item.dataset.id = engine.id;
            const label = document.createElement('span');
            label.textContent = engine.name;
            item.appendChild(label);
            if (this.selectedEngine && this.selectedEngine.id === engine.id) {
                const check = document.createElement('span');
                check.className = 'check-mark';
                check.textContent = '✓';
                item.appendChild(check);
            }
            list.appendChild(item);
        });
    }

    _bindEvents() {
        document.addEventListener('keydown', (e) => {
            const input = this._getEl('search-input');
            if (e.target === input && e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                this._doSearch();
            }
        });

        document.addEventListener('input', (e) => {
            if (e.target && e.target.id === 'search-input') {
                this._toggleClearButton(e.target.value);
            }
        });

        document.addEventListener('click', (e) => {
            const target = e.target;

            if (target.closest('#search-engine-select')) {
                e.stopPropagation();
                this._toggleEngineMenu();
                return;
            }

            if (target.closest('#search-clear')) {
                e.preventDefault();
                const input = this._getEl('search-input');
                if (input) {
                    input.value = '';
                    input.focus();
                    this._toggleClearButton('');
                }
                return;
            }

            if (target.closest('#search-submit-mobile')) {
                e.preventDefault();
                this._doSearch();
                return;
            }

            const menuItem = target.closest('.search-engine-menu-item[data-id]');
            if (menuItem) {
                e.stopPropagation();
                const id = parseInt(menuItem.dataset.id, 10);
                this._selectEngine(id);
                return;
            }

            if (target.closest('.search-engine-menu-item[data-action="manage"]')) {
                e.stopPropagation();
                this._closeEngineMenu();
                this._openModal();
                return;
            }

            if (this._menuOpen && !target.closest('#search-engine-menu')) {
                this._closeEngineMenu();
            }
        });

        document.addEventListener('click', (e) => {
            const target = e.target;

            if (target.closest('#btn-close-search-engine-modal')) {
                this._closeModal();
                return;
            }

            if (target.closest('#btn-add-search-engine')) {
                this._showForm();
                return;
            }

            if (target.closest('#btn-cancel-search-engine-form')) {
                this._hideForm();
                return;
            }

            if (target.closest('#btn-save-search-engine-form')) {
                this._saveForm();
                return;
            }

            const editBtn = target.closest('.btn-edit-engine');
            if (editBtn) {
                const id = parseInt(editBtn.dataset.id, 10);
                this._showForm(id);
                return;
            }

            const delBtn = target.closest('.btn-delete-engine');
            if (delBtn) {
                const id = parseInt(delBtn.dataset.id, 10);
                this._deleteEngine(id);
                return;
            }
        });

    }

    _toggleClearButton(value) {
        const btn = this._getEl('search-clear');
        if (btn) {
            btn.classList.toggle('hidden', !value);
        }
    }

    _toggleEngineMenu() {
        const menu = this._getEl('search-engine-menu');
        if (!menu) return;
        this._menuOpen = menu.classList.toggle('hidden');
        this._menuOpen = !this._menuOpen;
    }

    _closeEngineMenu() {
        const menu = this._getEl('search-engine-menu');
        if (menu) menu.classList.add('hidden');
        this._menuOpen = false;
    }

    async _selectEngine(id) {
        const engine = this.engines.find(e => e.id === id);
        if (!engine) return;
        this.selectedEngine = engine;
        this._renderEngineName();
        this._renderEngineMenu();
        this._closeEngineMenu();
        await API.put(`/api/search_engines/${id}`, { is_default: true });
        this.load();
    }

    _buildSearchUrl(template, query) {
        let url = template;
        url = url.replace(/{inputEncoding}/g, 'utf-8');
        url = url.replace(/{bing:cnBaseURL}/g, 'https://cn.bing.com/');
        url = url.replace(/{bing:cvid}/g, '');
        url = url.replace(/{bing:msb}/g, '');
        url = url.replace(/{google:assistedQueryStats}/g, '');
        url = url.replace('%s', encodeURIComponent(query));
        return url;
    }

    _doSearch() {
        const input = this._getEl('search-input');
        if (!input) return;
        const query = input.value.trim();
        if (!query) return;
        if (!this.selectedEngine) {
            this.app.showToast('请先选择一个搜索引擎');
            return;
        }
        const url = this._buildSearchUrl(this.selectedEngine.url_template, query);
        window.open(url, '_blank');
        input.value = '';
        input.focus();
        this._toggleClearButton('');
    }

    _openModal() {
        const modal = this._getEl('search-engine-modal');
        if (!modal) return;
        this._hideForm();
        this._renderModalList();
        modal.classList.remove('hidden');
        this.app.setupModalDismiss(modal, () => this._closeModal());
    }

    _closeModal() {
        const modal = this._getEl('search-engine-modal');
        if (modal) modal.classList.add('hidden');
        this._hideForm();
    }

    _renderModalList() {
        const container = this._getEl('search-engine-list-modal');
        if (!container) return;
        container.innerHTML = '';
        if (this.engines.length === 0) {
            container.innerHTML = '<div style="padding: 16px; text-align: center; color: #999; font-size: 14px;">暂无搜索引擎</div>';
            return;
        }
        this.engines.forEach(engine => {
            const row = document.createElement('div');
            row.className = 'search-engine-item';

            const info = document.createElement('div');
            info.className = 'search-engine-item-info';

            const name = document.createElement('div');
            name.className = 'search-engine-item-name';
            name.textContent = engine.name;
            if (engine.is_default) {
                const badge = document.createElement('span');
                badge.className = 'default-badge';
                badge.textContent = '默认';
                name.appendChild(badge);
            }

            const url = document.createElement('div');
            url.className = 'search-engine-item-url';
            url.textContent = engine.url_template;
            url.title = engine.url_template;

            info.appendChild(name);
            info.appendChild(url);

            const actions = document.createElement('div');
            actions.className = 'search-engine-item-actions';

            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'btn-icon btn-edit-engine';
            editBtn.dataset.id = engine.id;
            editBtn.textContent = '编辑';

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'btn-icon btn-delete-engine';
            delBtn.dataset.id = engine.id;
            delBtn.textContent = '删除';

            actions.appendChild(editBtn);
            actions.appendChild(delBtn);

            row.appendChild(info);
            row.appendChild(actions);
            container.appendChild(row);
        });
    }

    _showForm(id = null) {
        const form = this._getEl('search-engine-form');
        const list = this._getEl('search-engine-list-modal');
        const addBtn = this._getEl('btn-add-search-engine');
        if (form) form.classList.remove('hidden');
        if (list) list.classList.add('hidden');
        if (addBtn) addBtn.classList.add('hidden');

        this.editingId = id;
        const nameInput = this._getEl('search-engine-form-name');
        const keywordInput = this._getEl('search-engine-form-keyword');
        const urlInput = this._getEl('search-engine-form-url');
        const idInput = this._getEl('search-engine-form-id');

        if (id) {
            const engine = this.engines.find(e => e.id === id);
            if (engine) {
                idInput.value = engine.id;
                nameInput.value = engine.name;
                keywordInput.value = engine.keyword || '';
                urlInput.value = engine.url_template;
            }
        } else {
            idInput.value = '';
            nameInput.value = '';
            keywordInput.value = '';
            urlInput.value = '';
        }
        nameInput.focus();
    }

    _hideForm() {
        const form = this._getEl('search-engine-form');
        const list = this._getEl('search-engine-list-modal');
        const addBtn = this._getEl('btn-add-search-engine');
        if (form) form.classList.add('hidden');
        if (list) list.classList.remove('hidden');
        if (addBtn) addBtn.classList.remove('hidden');
        this.editingId = null;
    }

    async _saveForm() {
        const nameInput = this._getEl('search-engine-form-name');
        const keywordInput = this._getEl('search-engine-form-keyword');
        const urlInput = this._getEl('search-engine-form-url');

        const name = (nameInput.value || '').trim();
        const keyword = (keywordInput.value || '').trim();
        const urlTemplate = (urlInput.value || '').trim();

        if (!name) {
            this.app.showToast('请输入搜索引擎名称');
            return;
        }
        if (!urlTemplate) {
            this.app.showToast('请输入搜索 URL');
            return;
        }
        if (urlTemplate.indexOf('%s') === -1) {
            this.app.showToast('搜索 URL 必须包含 %s 作为查询占位符');
            return;
        }

        let data;
        if (this.editingId) {
            data = await API.put(`/api/search_engines/${this.editingId}`, {
                name,
                keyword,
                url_template: urlTemplate,
            });
        } else {
            data = await API.post('/api/search_engines', {
                name,
                keyword,
                url_template: urlTemplate,
            });
        }

        if (data.success) {
            this.app.showToast(this.editingId ? '已更新' : '已添加');
            await this.load();
            this._renderModalList();
            this._hideForm();
        } else {
            this.app.showToast(data.error || data.message || '保存失败');
        }
    }

    async _deleteEngine(id) {
        const data = await API.del(`/api/search_engines/${id}`);
        if (data.success) {
            this.app.showToast('已删除');
            await this.load();
            this._renderModalList();
        } else {
            this.app.showToast(data.error || data.message || '删除失败');
        }
    }
}
