class ResourcesManager {
    constructor(app) {
        this.app = app;
        this._bindEvents();
    }

    _bindEvents() {
        const fileInput = document.getElementById('resources-upload-input');
        const folderInput = document.getElementById('resources-folder-upload-input');
        if (fileInput) fileInput.onchange = (e) => this.handleUpload(e.target.files, false);
        if (folderInput) folderInput.onchange = (e) => this.handleUpload(e.target.files, true);
    }

    render() {
        const card = document.getElementById('resources-card');
        const grid = document.getElementById('resources-grid');
        const empty = document.getElementById('resources-empty');
        if (!card || !grid) return;
        const mounts = (this.app.user && this.app.user.mount_points) || {};
        const entries = Object.entries(mounts);
        if (entries.length === 0) {
            if (this.app.user && this.app.user.is_admin) {
                card.classList.remove('hidden');
                grid.innerHTML = '';
                empty.classList.remove('hidden');
                empty.querySelector('div:last-child').textContent = '管理员可前往后台或 GUI 配置全局挂载点';
            } else {
                card.classList.add('hidden');
            }
            return;
        }
        card.classList.remove('hidden');
        empty.classList.add('hidden');
        grid.innerHTML = entries.map(([name, path]) => {
            const shortPath = path.length > 40 ? path.slice(0, 37) + '...' : path;
            return `
                <a class="resource-card" href="/everything/browse.html?mount=${encodeURIComponent(name)}" target="_blank">
                    <div class="resource-icon">📁</div>
                    <div class="resource-name">${this.app.escapeHtml(name)}</div>
                    <div class="resource-path" title="${this.app.escapeHtml(path)}">${this.app.escapeHtml(shortPath)}</div>
                </a>
            `;
        }).join('');
    }

    _ensureUploadToast() {
        let toast = document.getElementById('upload-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'upload-toast';
            toast.className = 'upload-toast';
            toast.innerHTML = `
                <div class="upload-toast-text"></div>
                <div class="upload-toast-bar-wrap">
                    <div class="upload-toast-bar"></div>
                </div>
                <div class="upload-toast-percent">0%</div>
            `;
            document.body.appendChild(toast);
        }
        return toast;
    }

    _setUploadToast(text, percent) {
        const toast = this._ensureUploadToast();
        const textEl = toast.querySelector('.upload-toast-text');
        const bar = toast.querySelector('.upload-toast-bar');
        const pct = toast.querySelector('.upload-toast-percent');
        if (textEl) textEl.textContent = text;
        if (bar) bar.style.width = `${percent}%`;
        if (pct) pct.textContent = `${Math.round(percent)}%`;
        toast.classList.add('show');
    }

    _hideUploadToast() {
        const toast = document.getElementById('upload-toast');
        if (toast) toast.classList.remove('show');
    }

    _uploadOneFile(file, relativePath, lastModified, onProgress) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', '/everything/api/upload', true);
            xhr.withCredentials = true;
            xhr.upload.addEventListener('progress', (e) => {
                if (e.lengthComputable) {
                    onProgress(e.loaded, e.total);
                }
            });
            xhr.addEventListener('load', () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const data = JSON.parse(xhr.responseText);
                        resolve(data);
                    } catch (err) {
                        reject(new Error('解析响应失败'));
                    }
                } else {
                    reject(new Error(`上传失败 ${xhr.status}`));
                }
            });
            xhr.addEventListener('error', () => reject(new Error('网络错误')));
            xhr.addEventListener('abort', () => reject(new Error('已取消')));
            const form = new FormData();
            form.append('file', file);
            if (relativePath) {
                form.append('relative_path', relativePath);
            }
            if (lastModified) {
                form.append('last_modified_ms', String(lastModified));
            }
            xhr.send(form);
        });
    }

    async handleUpload(files, isFolderUpload) {
        if (!files || files.length === 0) return;
        const totalBytes = Array.from(files).reduce((sum, f) => sum + (f.size || 0), 0);
        let successCount = 0;
        let failCount = 0;
        let uploadedBytes = 0;
        const status = document.getElementById('resources-upload-status');

        const updateProgress = (loaded, total) => {
            const current = uploadedBytes + loaded;
            const percent = totalBytes > 0 ? (current / totalBytes) * 100 : 0;
            this._setUploadToast('上传中...', percent);
        };

        this._setUploadToast('上传中...', 0);

        for (const file of files) {
            const relativePath = isFolderUpload ? (file.webkitRelativePath || file.name) : '';
            const lastModified = file.lastModified || 0;
            try {
                await this._uploadOneFile(file, relativePath, lastModified, (loaded, total) => {
                    updateProgress(loaded, total);
                });
                successCount++;
            } catch (e) {
                failCount++;
            }
            uploadedBytes += file.size || 0;
        }

        let finalMsg;
        if (failCount === 0) {
            finalMsg = `已上传 ${successCount} 个文件`;
        } else {
            finalMsg = `成功 ${successCount}，失败 ${failCount}`;
        }
        this._setUploadToast(finalMsg, 100);
        if (status) status.textContent = finalMsg;

        setTimeout(() => {
            this._hideUploadToast();
            if (status) status.textContent = '';
        }, 1500);

        document.getElementById('resources-upload-input').value = '';
        const folderInput = document.getElementById('resources-folder-upload-input');
        if (folderInput) folderInput.value = '';
    }
}
