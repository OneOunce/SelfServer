const LIST_PRESETS = {
    'bullet': { prefix: '● ', suffix: '', isOrdered: false },
    'circle': { prefix: '○ ', suffix: '', isOrdered: false },
    'square': { prefix: '■ ', suffix: '', isOrdered: false },
    'hollow-square': { prefix: '□ ', suffix: '', isOrdered: false },
    'cn-dot': { prefix: '', suffix: '、', isOrdered: true, format: 'chinese' },
    'cn-paren': { prefix: '（', suffix: '）', isOrdered: true, format: 'chinese' },
    'num-dot': { prefix: '', suffix: '.', isOrdered: true, format: 'number' },
    'num-paren-cn': { prefix: '（', suffix: '）', isOrdered: true, format: 'number' },
    'circled': { prefix: '', suffix: '', isOrdered: true, format: 'circled' },
    'num-half-paren': { prefix: '', suffix: '）', isOrdered: true, format: 'number' },
    'upper-alpha': { prefix: '', suffix: '.', isOrdered: true, format: 'upper-alpha' },
    'lower-alpha': { prefix: '', suffix: '.', isOrdered: true, format: 'lower-alpha' }
};

function formatListIndex(index, format) {
    switch (format) {
        case 'number': return String(index);
        case 'upper-alpha': return String.fromCharCode(64 + index);
        case 'lower-alpha': return String.fromCharCode(96 + index);
        case 'chinese': return numberToChinese(index);
        case 'circled': return getCircledNumber(index);
        default: return String(index);
    }
}

function numberToChinese(num) {
    const cn = ['零','一','二','三','四','五','六','七','八','九','十'];
    if (num <= 10) return cn[num];
    if (num < 20) return '十' + (num % 10 === 0 ? '' : cn[num % 10]);
    if (num < 100) {
        const tens = Math.floor(num / 10);
        const ones = num % 10;
        return cn[tens] + '十' + (ones === 0 ? '' : cn[ones]);
    }
    return String(num);
}

function chineseToNumber(str) {
    const cn = {'零':0,'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10};
    if (!str) return 0;
    if (str.length === 1) return cn[str] || 0;
    if (str.length === 2 && str[0] === '十') return 10 + (cn[str[1]] || 0);
    if (str.length === 2) return (cn[str[0]] || 0) * 10 + (cn[str[1]] || 0);
    if (str.length === 3 && str[1] === '十') return (cn[str[0]] || 0) * 10 + (cn[str[2]] || 0);
    return parseInt(str, 10) || 0;
}

function getCircledNumber(num) {
    const circled = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩','⑪','⑫','⑬','⑭','⑮','⑯','⑰','⑱','⑲','⑳'];
    if (num >= 1 && num <= 20) return circled[num - 1];
    return '(' + num + ')';
}

function parseListIndex(value, format) {
    switch (format) {
        case 'number': return parseInt(value, 10) || 0;
        case 'upper-alpha': return value.charCodeAt(0) - 64;
        case 'lower-alpha': return value.charCodeAt(0) - 96;
        case 'chinese': return chineseToNumber(value);
        case 'circled': {
            const circled = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩','⑪','⑫','⑬','⑭','⑮','⑯','⑰','⑱','⑲','⑳'];
            const idx = circled.indexOf(value);
            return idx >= 0 ? idx + 1 : (parseInt(value, 10) || 0);
        }
        default: return parseInt(value, 10) || 0;
    }
}

function buildListPrefix(preset, index) {
    if (!preset.isOrdered) return preset.prefix;
    return preset.prefix + formatListIndex(index, preset.format) + preset.suffix;
}

function matchListPrefix(text) {
    const patterns = {
        'bullet': /^● /,
        'circle': /^○ /,
        'square': /^■ /,
        'hollow-square': /^□ /,
        'cn-dot': /^([一二三四五六七八九十百零]+)、/,
        'cn-paren': /^（([一二三四五六七八九十百零]+)）/,
        'num-dot': /^(\d+)\./,
        'num-paren-cn': /^（(\d+)）/,
        'circled': /^([①-⑳])/,
        'num-half-paren': /^(\d+)）/,
        'upper-alpha': /^([A-Z])\./,
        'lower-alpha': /^([a-z])\./
    };
    for (const [type, regex] of Object.entries(patterns)) {
        const m = text.match(regex);
        if (m) {
            const value = m[1] || m[0];
            const preset = LIST_PRESETS[type];
            const index = parseListIndex(value, preset && preset.format ? preset.format : 'number');
            return { type, index, fullPrefix: m[0], prefixLength: m[0].length };
        }
    }
    return null;
}

class RichEditor {
    static _templatePromise = null;
    static _templateHtml = null;

    static async loadTemplate() {
        if (RichEditor._templateHtml) return RichEditor._templateHtml;
        if (!RichEditor._templatePromise) {
            RichEditor._templatePromise = fetch('/static/components/editor.html')
                .then(r => r.text())
                .then(html => {
                    const parser = new DOMParser();
                    const doc = parser.parseFromString(html, 'text/html');
                    const tpl = doc.getElementById('rich-editor-template');
                    RichEditor._templateHtml = tpl ? tpl.innerHTML : '';
                    return RichEditor._templateHtml;
                });
        }
        return RichEditor._templatePromise;
    }

    constructor(container, options = {}) {
        this.container = container;
        this.options = Object.assign({
            placeholder: '分享点什么...',
            enableDraftBackup: false,
            onUploadImage: null,
            onUploadFile: null,
            onNormalizeImageUrl: (p) => p,
            onAttachmentDownloadUrl: (p) => p,
            onEscapeHtml: (text) => text,
            onShowToast: null,
        }, options);
        this.sourceMode = false;
        this.draftTimer = null;
        this.contextMenuMedia = null;
        this._dropdownScrollY = undefined;
        this.refs = {};
        this._handlers = [];
        this._initialized = false;
        this.mountEl = null;
        this._editorHeight = null;
    }

    async init() {
        if (this._initialized) return this;
        const tpl = await RichEditor.loadTemplate();
        this.mountEl = this.container.querySelector('[data-ref="rich-editor-mount"]') || this.container;
        this.mountEl.innerHTML = tpl;
        this.container.querySelectorAll('[data-ref]').forEach(el => {
            const name = el.dataset.ref;
            if (!this.refs[name]) this.refs[name] = el;
        });
        const content = this.refs.content;
        if (content && this.options.placeholder) {
            content.setAttribute('placeholder', this.options.placeholder);
        }
        this.bindToolbar();
        this.bindAttachmentInput();
        this.bindEditor();
        this.bindAnnotationModal();
        this.bindMediaContextMenu();
        this.bindMediaResize();
        this.bindEditorResize();
        this.bindMediaDragDrop();
        this.bindToolbarDropdowns();
        this.ensureEditorParagraphs();
        this.restoreEditorHeight();
        this.autoResizeEditor();
        if (this.options.enableDraftBackup) {
            this.restoreDraft();
        }
        this._initialized = true;
        return this;
    }

    $ref(name) { return this.refs[name] || this.container.querySelector(`[data-ref="${name}"]`); }
    $$ref(name) { return Array.from(this.container.querySelectorAll(`[data-ref="${name}"]`)); }

    _on(target, event, handler, options) {
        target.addEventListener(event, handler, options);
        this._handlers.push({ target, event, handler, options });
    }

    _offAll() {
        this._handlers.forEach(({ target, event, handler, options }) => {
            target.removeEventListener(event, handler, options);
        });
        this._handlers = [];
    }

    bindToolbar() {
        const toolbar = this.refs.toolbar;
        if (!toolbar) return;
        this._on(toolbar, 'wheel', (e) => {
            if (document.body.classList.contains('dropdown-open')) {
                e.preventDefault();
                return;
            }
            if (e.deltaY === 0) return;
            e.preventDefault();
            toolbar.scrollLeft += e.deltaY;
        }, { passive: false });
        toolbar.querySelectorAll('.toolbar-dropdown-menu').forEach(menu => {
            this._on(menu, 'wheel', (e) => e.stopPropagation());
        });
        toolbar.querySelectorAll('button[data-command]').forEach(btn => {
            if (btn.closest('.toolbar-dropdown-menu')) return;
            this._on(btn, 'click', () => {
                this.execEditorCommand(btn.dataset.command, btn.dataset.value || null);
            });
        });
        toolbar.querySelectorAll('.toolbar-dropdown-menu [data-command]').forEach(btn => {
            this._on(btn, 'click', () => {
                this.execEditorCommand(btn.dataset.command, btn.dataset.value || null);
                this.closeAllToolbarDropdowns();
            });
        });
        toolbar.querySelectorAll('.toolbar-dropdown-menu [data-list-type]').forEach(btn => {
            this._on(btn, 'click', () => {
                this.applyList(btn.dataset.listType);
                this.closeAllToolbarDropdowns();
            });
        });
        toolbar.querySelectorAll('.toolbar-dropdown-menu [data-attach-type]').forEach(btn => {
            this._on(btn, 'click', () => {
                this.openAttachmentPicker(btn.dataset.attachType);
                this.closeAllToolbarDropdowns();
            });
        });
        toolbar.querySelectorAll('.emoji-dropdown-menu .emoji-item').forEach(btn => {
            this._on(btn, 'click', (e) => {
                e.stopPropagation();
                this.insertTextAtCursor(btn.textContent);
                this.closeAllToolbarDropdowns();
            });
        });
        if (this.refs['btn-insert-image']) {
            this._on(this.refs['btn-insert-image'], 'click', () => this.openMediaPicker('image'));
        }
        if (this.refs['btn-insert-video']) {
            this._on(this.refs['btn-insert-video'], 'click', () => this.openMediaPicker('video'));
        }
        if (this.refs['btn-clear-editor']) {
            this._on(this.refs['btn-clear-editor'], 'click', () => this.clearEditorContent());
        }
        if (this.options.enableDraftBackup && this.refs['btn-draft-backup']) {
            this._on(this.refs['btn-draft-backup'], 'click', () => this.backupDraft());
        }
    }

    bindAttachmentInput() {
        const input = this.refs['file-input'];
        if (!input) return;
        this._on(input, 'change', (e) => this.handleAttachmentUpload(e.target.files));
    }

    bindToolbarDropdowns() {
        const toolbar = this.refs.toolbar;
        if (!toolbar) return;
        this._on(toolbar, 'click', (e) => {
            const btn = e.target.closest('.editor-toolbar-btn[data-dropdown]');
            if (!btn) return;
            e.preventDefault();
            e.stopPropagation();
            this.toggleToolbarDropdown(btn.dataset.dropdown);
        });
        const docClick = (e) => {
            if (!e.target.closest('.post-editor-toolbar')) {
                this.closeAllToolbarDropdowns();
            }
        };
        this._on(document, 'click', docClick);
        this._on(document, 'touchmove', (e) => {
            if (document.body.classList.contains('dropdown-open') && !e.target.closest('.toolbar-dropdown-menu')) {
                e.preventDefault();
            }
        }, { passive: false });
        this._on(window, 'resize', () => this.closeAllToolbarDropdowns());
        this._on(window, 'scroll', () => this.closeAllToolbarDropdowns(), { passive: true });
        this._on(toolbar, 'scroll', () => this.closeAllToolbarDropdowns(), { passive: true });
    }

    toggleToolbarDropdown(menuName) {
        const menu = this.container.querySelector(`[data-menu="${menuName}"]`);
        const btn = this.container.querySelector(`[data-dropdown="${menuName}"]`);
        if (!menu) return;
        const isOpen = menu.style.display === 'block';
        this.closeAllToolbarDropdowns();
        if (isOpen) return;
        this._dropdownScrollY = window.scrollY;
        document.body.classList.add('dropdown-open');
        if (btn) {
            const rect = btn.getBoundingClientRect();
            const viewportWidth = window.innerWidth;
            const menuWidth = menu.classList.contains('emoji-dropdown-menu') ? 180 : 120;
            let left = rect.left;
            if (left + menuWidth > viewportWidth - 8) {
                left = Math.max(8, viewportWidth - menuWidth - 8);
            }
            menu.style.position = 'fixed';
            menu.style.top = (rect.bottom + 4) + 'px';
            menu.style.left = left + 'px';
        }
        menu.style.display = 'block';
    }

    closeAllToolbarDropdowns() {
        this.container.querySelectorAll('.toolbar-dropdown-menu').forEach(menu => {
            menu.style.display = 'none';
        });
        if (document.body.classList.contains('dropdown-open')) {
            document.body.classList.remove('dropdown-open');
            if (this._dropdownScrollY !== undefined) {
                window.scrollTo({ top: this._dropdownScrollY, behavior: 'instant' });
                this._dropdownScrollY = undefined;
            }
        }
    }

    bindEditor() {
        const editor = this.refs.content;
        const source = this.refs.source;
        if (!editor) return;

        this._on(editor, 'paste', (e) => this.handleEditorPaste(e));
        this._on(editor, 'input', () => this.autoResizeEditor());
        this._on(editor, 'keydown', (e) => this.onEditorKeyDown(e));
        if (source) {
            this._on(source, 'input', () => this.autoResizeEditor());
        }

        if (this.options.enableDraftBackup) {
            this._on(editor, 'input', () => {
                clearTimeout(this.draftTimer);
                this.draftTimer = setTimeout(() => {
                    this.syncSourceToEditor();
                    this.saveDraft(editor.innerHTML);
                }, 3000);
            });
        }

        this._on(editor, 'click', (e) => this.onEditorClick(e));

        const docKey = (e) => this.onDocumentKeyDown(e);
        this._on(document, 'keydown', docKey);

        this._on(editor, 'load', (e) => {
            if (e.target.closest && e.target.closest('.media-wrapper')) this.autoResizeEditor();
        }, true);
        this._on(editor, 'loadedmetadata', (e) => {
            if (e.target.closest && e.target.closest('.media-wrapper')) this.autoResizeEditor();
        }, true);
        this._on(editor, 'error', (e) => {
            if (e.target.closest && e.target.closest('.media-wrapper')) this.autoResizeEditor();
        }, true);

        this._on(editor, 'contextmenu', (e) => {
            const wrapper = e.target.closest('.media-wrapper');
            if (!wrapper) return;
            e.preventDefault();
            e.stopPropagation();
            this.showMediaContextMenu(e, wrapper);
        });

        if (this.options.enableSourceMode && this.refs['btn-toggle-source']) {
            this._on(this.refs['btn-toggle-source'], 'click', () => this.toggleEditorSourceMode());
        }

        const globalClick = (e) => {
            if (!e.target.closest('.post-content-editor') || !this.container.contains(e.target.closest('.post-content-editor'))) {
                editor.querySelectorAll('.media-wrapper.selected').forEach(el => el.classList.remove('selected'));
            }
        };
        this._on(document, 'click', globalClick);
    }

    onEditorKeyDown(e) {
        const editor = this.refs.content;
        if (e.key !== 'Enter') return;
        if (this.sourceMode) return;
        const active = document.activeElement;
        const selectedMedia = active && active.classList && active.classList.contains('media-wrapper')
            ? active
            : editor.querySelector('.media-wrapper.selected');
        if (selectedMedia) {
            e.preventDefault();
            const p = document.createElement('p');
            p.innerHTML = '<br>';
            selectedMedia.before(p);
            const range = document.createRange();
            const sel = window.getSelection();
            range.setStart(p, 0);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            return;
        }
        const lineInfo = this.getCurrentLineInfo();
        const matched = matchListPrefix(lineInfo.text);
        if (!matched) return;
        e.preventDefault();
        const preset = LIST_PRESETS[matched.type];
        const nextPrefix = buildListPrefix(preset, matched.index + 1);
        this.insertNewLine(nextPrefix);
    }

    onEditorClick(e) {
        const editor = this.refs.content;
        const delBtn = e.target.closest('.media-delete-btn');
        if (delBtn) {
            e.preventDefault();
            e.stopPropagation();
            const wrapper = delBtn.closest('.media-wrapper');
            if (wrapper) {
                wrapper.remove();
                this.ensureEditorParagraphs();
            }
            return;
        }
        const hrWrapper = e.target.closest('.hr-wrapper');
        editor.querySelectorAll('.hr-wrapper.hr-selected').forEach(el => {
            if (el !== hrWrapper) el.classList.remove('hr-selected');
        });
        if (hrWrapper) hrWrapper.classList.add('hr-selected');
        const mediaWrapper = e.target.closest('.media-wrapper');
        editor.querySelectorAll('.media-wrapper.selected').forEach(el => {
            if (el !== mediaWrapper) el.classList.remove('selected');
        });
        if (mediaWrapper) {
            mediaWrapper.classList.add('selected');
            mediaWrapper.focus();
        }
    }

    onDocumentKeyDown(e) {
        const editor = this.refs.content;
        if (e.key !== 'Delete' && e.key !== 'Backspace') return;
        const active = document.activeElement;
        const selectedHr = active && active.classList && active.classList.contains('hr-wrapper')
            ? active
            : editor.querySelector('.hr-wrapper.hr-selected');
        if (selectedHr) {
            e.preventDefault();
            selectedHr.remove();
            return;
        }
        const selectedMedia = active && active.classList && active.classList.contains('media-wrapper')
            ? active
            : editor.querySelector('.media-wrapper.selected');
        if (!selectedMedia) return;
        e.preventDefault();
        if (e.key === 'Delete') {
            selectedMedia.remove();
            this.ensureEditorParagraphs();
        } else if (e.key === 'Backspace') {
            const deleted = this.deleteCharBeforeMedia(selectedMedia);
            if (deleted) {
                selectedMedia.classList.add('selected');
                selectedMedia.focus();
            }
        }
    }

    findLastTextNode(el) {
        let node = el;
        while (node.lastChild) {
            const last = node.lastChild;
            if (last.nodeType === Node.TEXT_NODE && last.textContent.length > 0) {
                return { node: last, offset: last.textContent.length - 1 };
            }
            if (last.nodeType === Node.ELEMENT_NODE) {
                if (last.tagName === 'BR') return { node: last, isElement: true };
                if (last.classList && last.classList.contains('media-wrapper')) return null;
                node = last;
            } else {
                node = last;
            }
        }
        if (node.nodeType === Node.TEXT_NODE && node.textContent.length > 0) {
            return { node, offset: node.textContent.length - 1 };
        }
        return null;
    }

    findPreviousDeletable(target) {
        const editor = this.refs.content;
        if (!target || target === editor) return null;
        let prev = target.previousSibling;
        while (prev) {
            if (prev.nodeType === Node.TEXT_NODE) {
                if (prev.textContent.length > 0) {
                    return { node: prev, offset: prev.textContent.length - 1 };
                }
                const empty = prev;
                prev = prev.previousSibling;
                empty.remove();
                continue;
            }
            if (prev.nodeType === Node.ELEMENT_NODE) {
                if (prev.tagName === 'BR') return { node: prev, isElement: true };
                if (prev.classList && prev.classList.contains('media-wrapper')) return null;
                const deepest = this.findLastTextNode(prev);
                if (deepest) return deepest;
                const empty = prev;
                prev = prev.previousSibling;
                empty.remove();
                continue;
            }
            prev = prev.previousSibling;
        }
        if (target.parentNode && target.parentNode !== editor) {
            return this.findPreviousDeletable(target.parentNode);
        }
        return null;
    }

    deleteCharBeforeMedia(wrapper) {
        const pos = this.findPreviousDeletable(wrapper);
        if (!pos) return false;
        if (pos.isElement) {
            pos.node.remove();
        } else {
            const text = pos.node.textContent;
            if (pos.offset === 0 && text.length === 1) {
                pos.node.remove();
            } else {
                pos.node.textContent = text.slice(0, pos.offset) + text.slice(pos.offset + 1);
            }
        }
        this.ensureEditorParagraphs();
        return true;
    }

    execEditorCommand(command, value) {
        if (command === 'insertAnnotation') {
            this.openAnnotationModal();
            return;
        }
        if (this.sourceMode) {
            if (command === 'createLink') {
                const url = prompt('请输入链接地址', 'https://');
                if (url) this.insertHtmlAtCursorSource(`<a href="${this.options.onEscapeHtml(url)}">${this.options.onEscapeHtml(url)}</a>`);
            }
            return;
        }
        const editor = this.refs.content;
        editor.focus();
        switch (command) {
            case 'removeFormatAll':
                this.execRemoveFormatAll();
                break;
            case 'toggleQuote':
                this.execToggleQuote();
                break;
            case 'toggleCode':
                this.execToggleCode();
                break;
            case 'formatBlock':
                this.execFormatBlock(value);
                break;
            case 'createLink': {
                const url = prompt('请输入链接地址', 'https://');
                if (url) document.execCommand('createLink', false, url);
                break;
            }
            case 'insertHorizontalRule':
                this.execInsertHorizontalRule();
                break;
            case 'justifyLeft':
            case 'justifyCenter':
            case 'justifyRight': {
                let wrapper = editor.querySelector('.media-wrapper.selected');
                if (!wrapper) {
                    const sel = window.getSelection();
                    if (sel.rangeCount) {
                        let node = sel.getRangeAt(0).commonAncestorContainer;
                        if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
                        wrapper = node && node.closest('.media-wrapper');
                    }
                }
                if (wrapper) {
                    wrapper.classList.remove('align-left', 'align-center', 'align-right');
                    if (command === 'justifyLeft') {
                        wrapper.classList.add('align-left');
                        wrapper.style.marginLeft = '0';
                        wrapper.style.marginRight = 'auto';
                    } else if (command === 'justifyCenter') {
                        wrapper.classList.add('align-center');
                        wrapper.style.marginLeft = 'auto';
                        wrapper.style.marginRight = 'auto';
                    } else {
                        wrapper.classList.add('align-right');
                        wrapper.style.marginLeft = 'auto';
                        wrapper.style.marginRight = '0';
                    }
                    wrapper.style.display = 'block';
                    wrapper.style.width = 'fit-content';
                    wrapper.style.maxWidth = '100%';
                } else {
                    document.execCommand(command, false, null);
                }
                break;
            }
            case 'applyFontSize':
                this.applyFontSize(value);
                break;
            case 'applyFontFamily':
                this.applyFontFamily(value);
                break;
            default:
                document.execCommand(command, false, value);
        }
    }

    applyFontSize(px) {
        px = parseInt(px, 10);
        if (!px) return;
        this.wrapSelectionInline('fontSize', `${px}px`);
    }

    applyFontFamily(font) {
        if (font === '') return;
        this.wrapSelectionInline('fontFamily', font);
    }

    wrapSelectionInline(styleProp, styleValue) {
        if (this.sourceMode) {
            const source = this.refs.source;
            const start = source.selectionStart || 0;
            const end = source.selectionEnd || 0;
            if (start === end) return;
            const selected = source.value.substring(start, end);
            let cssValue = styleValue;
            if (styleProp === 'fontFamily') cssValue = `'${styleValue}'`;
            const wrapper = `<span style="${styleProp}:${cssValue}">${selected}</span>`;
            source.value = source.value.slice(0, start) + wrapper + source.value.slice(end);
            source.selectionStart = source.selectionEnd = start + wrapper.length;
            source.focus();
            return;
        }
        const editor = this.refs.content;
        editor.focus();
        const sel = window.getSelection();
        if (!sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (range.collapsed) return;
        const fragment = range.extractContents();
        const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        let node;
        while ((node = walker.nextNode()) !== null) {
            textNodes.push(node);
        }
        textNodes.forEach(textNode => {
            if (!textNode.textContent) return;
            const span = document.createElement('span');
            span.style[styleProp] = styleValue;
            textNode.parentNode.replaceChild(span, textNode);
            span.appendChild(textNode);
        });
        range.insertNode(fragment);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    getCurrentBlock() {
        const sel = window.getSelection();
        if (!sel.rangeCount) return null;
        let node = sel.getRangeAt(0).commonAncestorContainer;
        if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
        const editor = this.refs.content;
        while (node && node !== editor) {
            if (/^(P|DIV|H[1-6]|BLOCKQUOTE|PRE|LI|UL|OL)$/i.test(node.tagName)) return node;
            node = node.parentElement;
        }
        return null;
    }

    selectNodeContents(node) {
        const range = document.createRange();
        const sel = window.getSelection();
        range.selectNodeContents(node);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    convertBlockToParagraph(block) {
        const editor = this.refs.content;
        if (!block || block === editor) return;
        const p = document.createElement('p');
        p.textContent = block.textContent;
        block.parentNode.replaceChild(p, block);
        this.selectNodeContents(p);
    }

    execFormatBlock(tag) {
        tag = (tag || '').toUpperCase();
        if (!tag) return;
        const editor = this.refs.content;
        editor.focus();
        if (tag === 'P') {
            document.execCommand('formatBlock', false, 'P');
            return;
        }
        const headings = ['H1', 'H2', 'H3'];
        if (headings.includes(tag)) {
            const block = this.getCurrentBlock();
            if (block && block.tagName === tag) {
                document.execCommand('formatBlock', false, 'P');
                return;
            }
            document.execCommand('formatBlock', false, 'P');
            document.execCommand('formatBlock', false, tag);
            return;
        }
        const block = this.getCurrentBlock();
        if (block) {
            const special = block.closest('pre') || block.closest('blockquote') || /^H[1-6]$/i.test(block.tagName);
            if (special) {
                this.convertBlockToParagraph(block.closest('pre') || block.closest('blockquote') || block);
            }
        }
        document.execCommand('formatBlock', false, tag);
    }

    execToggleQuote() {
        const editor = this.refs.content;
        editor.focus();
        const block = this.getCurrentBlock();
        if (block && block.closest('blockquote')) {
            this.convertBlockToParagraph(block.closest('blockquote'));
            return;
        }
        if (block) {
            const special = block.closest('pre') || /^H[1-6]$/i.test(block.tagName);
            if (special) this.convertBlockToParagraph(block.closest('pre') || block);
        }
        document.execCommand('formatBlock', false, 'BLOCKQUOTE');
    }

    execToggleCode() {
        const editor = this.refs.content;
        editor.focus();
        const block = this.getCurrentBlock();
        const pre = block && block.closest('pre');
        if (pre) {
            this.convertBlockToParagraph(pre);
            return;
        }
        if (block) {
            const special = block.closest('blockquote') || /^H[1-6]$/i.test(block.tagName);
            if (special) this.convertBlockToParagraph(block.closest('blockquote') || block);
        }
        let cur = this.getCurrentBlock();
        if (!cur) {
            document.execCommand('formatBlock', false, 'P');
            cur = this.getCurrentBlock();
        }
        if (cur) {
            const preEl = document.createElement('pre');
            const code = document.createElement('code');
            code.textContent = cur.textContent;
            preEl.appendChild(code);
            cur.parentNode.replaceChild(preEl, cur);
            this.selectNodeContents(preEl);
        } else {
            this.insertHtmlAtCursor('<pre><code></code></pre>');
        }
    }

    execRemoveFormatAll() {
        const sel = window.getSelection();
        if (!sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (range.collapsed) return;
        const editor = this.refs.content;
        editor.focus();
        const elements = [];
        const walker = document.createTreeWalker(
            editor,
            NodeFilter.SHOW_ELEMENT,
            {
                acceptNode: (node) => {
                    if (node === editor) return NodeFilter.FILTER_SKIP;
                    return range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
                }
            }
        );
        let node;
        while ((node = walker.nextNode()) !== null) {
            elements.push(node);
        }
        elements.reverse().forEach(el => {
            if (el.classList && (
                el.classList.contains('hr-wrapper') ||
                el.classList.contains('media-wrapper') ||
                el.classList.contains('attachment-card')
            )) {
                return;
            }
            const tag = el.tagName.toLowerCase();
            if (['h1', 'h2', 'h3', 'blockquote', 'pre'].includes(tag)) {
                const p = document.createElement('p');
                p.textContent = el.textContent;
                el.parentNode.replaceChild(p, el);
            } else if (tag === 'ul' || tag === 'ol') {
                const frag = document.createDocumentFragment();
                Array.from(el.children).forEach(li => {
                    const p = document.createElement('p');
                    p.textContent = li.textContent;
                    frag.appendChild(p);
                });
                el.parentNode.replaceChild(frag, el);
            } else if (
                ['b', 'strong', 'i', 'em', 'u', 'strike', 's', 'font'].includes(tag) ||
                (tag === 'span' && el.getAttribute('style'))
            ) {
                while (el.firstChild) {
                    el.parentNode.insertBefore(el.firstChild, el);
                }
                el.parentNode.removeChild(el);
            }
        });
        this.ensureEditorParagraphs();
    }

    execInsertHorizontalRule() {
        const editor = this.refs.content;
        editor.focus();
        const wrapper = document.createElement('div');
        wrapper.className = 'hr-wrapper';
        wrapper.contentEditable = 'false';
        wrapper.tabIndex = 0;
        const hr = document.createElement('hr');
        hr.contentEditable = 'false';
        wrapper.appendChild(hr);
        const p = document.createElement('p');
        p.innerHTML = '<br>';
        const sel = window.getSelection();
        if (!sel.rangeCount) {
            editor.appendChild(wrapper);
            editor.appendChild(p);
            this.selectNodeContents(p);
            return;
        }
        const range = sel.getRangeAt(0);
        let anchor = range.commonAncestorContainer;
        if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentElement;
        const closestWrapper = anchor && anchor.closest('.hr-wrapper');
        if (closestWrapper) {
            closestWrapper.after(wrapper);
        } else {
            range.deleteContents();
            range.insertNode(wrapper);
        }
        wrapper.after(p);
        const newRange = document.createRange();
        newRange.setStart(p, 0);
        newRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(newRange);
    }

    getCurrentList() {
        const block = this.getCurrentBlock();
        if (!block) return null;
        const ul = block.closest('ul');
        if (ul) return { list: ul, type: 'ul', style: ul.style.listStyleType };
        const ol = block.closest('ol');
        if (ol) return { list: ol, type: 'ol', style: '' };
        return null;
    }

    applyList(type) {
        const editor = this.refs.content;
        const preset = LIST_PRESETS[type];
        if (!preset) return;
        this.ensureBlockContainer();
        editor.focus();
        let lineInfo = this.getCurrentLineInfo();
        let lineNode = lineInfo.node;
        if (lineNode && lineNode.nodeType === Node.TEXT_NODE) lineNode = lineNode.parentElement;
        while (lineNode && lineNode !== editor && !/^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE)$/i.test(lineNode.tagName)) {
            lineNode = lineNode.parentElement;
        }
        if (!lineNode || lineNode === editor) {
            lineNode = editor.firstChild;
        }
        const prefix = buildListPrefix(preset, 1);
        this.insertTextAtLineStart(lineNode, prefix);
    }

    ensureBlockContainer() {
        const editor = this.refs.content;
        const html = editor.innerHTML.trim();
        if (!editor.firstChild || html === '' || html === '<br>') {
            editor.innerHTML = '';
            const p = document.createElement('p');
            const br = document.createElement('br');
            p.appendChild(br);
            editor.appendChild(p);
        }
    }

    getCurrentLineInfo() {
        const editor = this.refs.content;
        this.ensureBlockContainer();
        const sel = window.getSelection();
        if (!sel.rangeCount) {
            const node = editor.firstChild;
            return { node, text: node.textContent || '', offset: 0 };
        }
        const range = sel.getRangeAt(0);
        let node = range.commonAncestorContainer;
        if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
        while (node && node !== editor && !/^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE)$/i.test(node.tagName)) {
            node = node.parentElement;
        }
        if (!node || node === editor) {
            let anchor = range.startContainer;
            if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentElement;
            node = anchor;
            while (node && node !== editor && !/^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE)$/i.test(node.tagName)) {
                node = node.parentElement;
            }
        }
        if (!node || node === editor) {
            const first = editor.firstChild;
            return { node: first, text: first.textContent || '', offset: 0 };
        }
        let offset = 0;
        const calcOffset = (n, target, start) => {
            if (n === target) return { found: true, offset: start };
            if (n.nodeType === Node.TEXT_NODE) return { found: false, offset: start + (n.textContent || '').length };
            let current = start;
            for (let i = 0; i < n.childNodes.length; i++) {
                const res = calcOffset(n.childNodes[i], target, current);
                if (res.found) return res;
                current = res.offset;
            }
            return { found: false, offset: current };
        };
        const res = calcOffset(node, range.startContainer, 0);
        offset = res.offset + range.startOffset;
        return { node, text: node.textContent || '', offset };
    }

    getTextOffsetInNode(node, range) {
        if (!range || !node.contains(range.startContainer)) return 0;
        if (range.startContainer === node) {
            let offset = 0;
            for (let i = 0; i < range.startOffset && i < node.childNodes.length; i++) {
                offset += (node.childNodes[i].textContent || '').length;
            }
            return offset;
        }
        const calcOffset = (n, target, start) => {
            if (n === target) return { found: true, offset: start };
            if (n.nodeType === Node.TEXT_NODE) return { found: false, offset: start + (n.textContent || '').length };
            let current = start;
            for (let i = 0; i < n.childNodes.length; i++) {
                const res = calcOffset(n.childNodes[i], target, current);
                if (res.found) return res;
                current = res.offset;
            }
            return { found: false, offset: current };
        };
        const res = calcOffset(node, range.startContainer, 0);
        return res.offset + range.startOffset;
    }

    insertTextAtLineStart(node, prefix) {
        if (!node) return;
        const sel = window.getSelection();
        const originalRange = sel.rangeCount ? sel.getRangeAt(0) : null;
        const originalOffset = this.getTextOffsetInNode(node, originalRange);
        const prefixNode = document.createTextNode(prefix);
        if (node.firstChild) {
            node.insertBefore(prefixNode, node.firstChild);
        } else {
            node.appendChild(prefixNode);
        }
        const targetOffset = originalOffset + prefix.length;
        const range = document.createRange();
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let currentOffset = 0;
        let found = false;
        while (walker.nextNode()) {
            const textNode = walker.currentNode;
            const len = textNode.length;
            if (currentOffset + len >= targetOffset) {
                range.setStart(textNode, targetOffset - currentOffset);
                found = true;
                break;
            }
            currentOffset += len;
        }
        if (!found) {
            range.setStartAfter(prefixNode);
        }
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    removeListPrefixFromLine(lineInfo) {
        if (!lineInfo || !lineInfo.node) return;
        const text = lineInfo.text;
        const matched = matchListPrefix(text);
        if (!matched) return;
        let remaining = matched.prefixLength;
        const removeFromStart = (n) => {
            if (remaining <= 0) return;
            if (n.nodeType === Node.TEXT_NODE) {
                const len = n.textContent.length;
                if (len <= remaining) {
                    remaining -= len;
                    n.remove();
                } else {
                    n.textContent = n.textContent.slice(remaining);
                    remaining = 0;
                }
                return;
            }
            while (n.firstChild && remaining > 0) {
                removeFromStart(n.firstChild);
            }
        };
        removeFromStart(lineInfo.node);
    }

    insertNewLine(prefix = '') {
        const editor = this.refs.content;
        const sel = window.getSelection();
        if (!sel.rangeCount) {
            this.insertTextAtCursor('\n' + prefix);
            return;
        }
        const range = sel.getRangeAt(0);
        let node = range.startContainer;
        if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
        while (node && node !== editor && !/^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE)$/i.test(node.tagName)) {
            node = node.parentElement;
        }
        if (!node || node === editor) {
            this.insertTextAtCursor('\n' + prefix);
            return;
        }
        range.deleteContents();
        const newNode = document.createElement(node.tagName || 'p');
        if (prefix) {
            newNode.innerHTML = prefix + '<br>';
        } else {
            newNode.innerHTML = '<br>';
        }
        node.after(newNode);
        const newRange = document.createRange();
        if (prefix) {
            const firstText = newNode.firstChild;
            if (firstText && firstText.nodeType === Node.TEXT_NODE) {
                newRange.setStart(firstText, prefix.length);
            } else {
                newRange.setStart(newNode, 1);
            }
        } else {
            newRange.setStart(newNode, 0);
        }
        newRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(newRange);
    }

    bindAnnotationModal() {
        const modal = this.refs['annotation-modal'];
        if (!modal) return;
        if (this.refs['btn-close-annotation']) {
            this._on(this.refs['btn-close-annotation'], 'click', () => this.closeAnnotationModal());
        }
        if (this.refs['btn-cancel-annotation']) {
            this._on(this.refs['btn-cancel-annotation'], 'click', () => this.closeAnnotationModal());
        }
        if (this.refs['btn-insert-annotation']) {
            this._on(this.refs['btn-insert-annotation'], 'click', () => this.insertAnnotation());
        }
        this._setupModalDismiss(modal, () => this.closeAnnotationModal());
    }

    _setupModalDismiss(modalOverlay, closeFn) {
        if (!modalOverlay) return;
        let modalMouseDownTarget = null;
        this._on(modalOverlay, 'mousedown', (e) => { modalMouseDownTarget = e.target; });
        this._on(modalOverlay, 'mouseup', (e) => {
            if (modalMouseDownTarget === modalOverlay && e.target === modalOverlay) {
                closeFn();
            }
            modalMouseDownTarget = null;
        });
    }

    openAnnotationModal() {
        this.closeAllToolbarDropdowns();
        const modal = this.refs['annotation-modal'];
        if (!modal) return;
        if (this.refs['annotation-text']) this.refs['annotation-text'].value = '';
        if (this.refs['annotation-link']) this.refs['annotation-link'].value = '';
        modal.classList.remove('hidden');
        if (this.refs['annotation-text']) this.refs['annotation-text'].focus();
    }

    closeAnnotationModal() {
        const modal = this.refs['annotation-modal'];
        if (modal) modal.classList.add('hidden');
    }

    insertAnnotation() {
        const textEl = this.refs['annotation-text'];
        const linkEl = this.refs['annotation-link'];
        const text = textEl ? textEl.value.trim() : '';
        if (!text) return;
        const link = linkEl ? linkEl.value.trim() : '';
        const editor = this.refs.content;
        const source = this.refs.source;

        const count = this.sourceMode
            ? (((source.value.match(/class="annotation-ref"/g) || []).length + 1))
            : (editor.querySelectorAll('.annotation-ref').length + 1);

        const noteAttr = this.options.onEscapeHtml(text);
        const linkAttr = link ? ` data-link="${this.options.onEscapeHtml(link)}"` : '';
        const supHtml = `<sup class="annotation-ref" data-note="${noteAttr}"${linkAttr} id="annotation-ref-${count}">[${count}]</sup>`;
        const footnoteLinkHtml = link ? ` <a href="${this.options.onEscapeHtml(link)}" target="_blank">${this.options.onEscapeHtml(link)}</a>` : '';
        const noteHtml = `<p id="annotation-note-${count}"><sup class="annotation-num">[${count}]</sup> ${this.options.onEscapeHtml(text)}${footnoteLinkHtml}</p>`;

        if (this.sourceMode) {
            this.insertHtmlAtCursorSource(supHtml);
            const containerStart = source.value.indexOf('<div class="annotation-footnotes">');
            if (containerStart >= 0) {
                const insertPos = source.value.lastIndexOf('</div>');
                if (insertPos > containerStart) {
                    source.value = source.value.slice(0, insertPos) + noteHtml + source.value.slice(insertPos);
                } else {
                    source.value += '\n' + `<div class="annotation-footnotes">${noteHtml}</div>`;
                }
            } else {
                source.value += '\n' + `<div class="annotation-footnotes">${noteHtml}</div>`;
            }
        } else {
            editor.focus();
            const sel = window.getSelection();
            const range = sel.rangeCount ? sel.getRangeAt(0) : null;

            const sup = document.createElement('sup');
            sup.className = 'annotation-ref';
            sup.id = `annotation-ref-${count}`;
            sup.dataset.note = text;
            if (link) sup.dataset.link = link;
            sup.textContent = `[${count}]`;

            if (range) {
                range.deleteContents();
                range.insertNode(sup);
                range.setStartAfter(sup);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
            } else {
                editor.appendChild(sup);
            }

            let footnotes = editor.querySelector('.annotation-footnotes');
            if (!footnotes) {
                footnotes = document.createElement('div');
                footnotes.className = 'annotation-footnotes';
                editor.appendChild(footnotes);
            }
            const p = document.createElement('p');
            p.id = `annotation-note-${count}`;
            p.innerHTML = `<sup class="annotation-num">[${count}]</sup> ${this.options.onEscapeHtml(text)}${footnoteLinkHtml}`;
            footnotes.appendChild(p);
        }
        this.closeAnnotationModal();
    }

    toggleEditorSourceMode() {
        if (!this.options.enableSourceMode) return;
        const editor = this.refs.content;
        const source = this.refs.source;
        const btn = this.refs['btn-toggle-source'];
        const label = btn ? btn.querySelector('span') : null;
        if (this.sourceMode) {
            editor.innerHTML = source.value;
            this.rehydrateMediaWrappers();
            this.bindMediaResize();
            editor.classList.remove('hidden');
            source.classList.add('hidden');
            if (label) label.textContent = 'HTML';
            this.sourceMode = false;
            editor.focus();
        } else {
            source.value = editor.innerHTML;
            source.classList.remove('hidden');
            editor.classList.add('hidden');
            if (label) label.textContent = '可视化';
            this.sourceMode = true;
            source.focus();
        }
        this.autoResizeEditor();
    }

    syncSourceToEditor() {
        if (this.sourceMode) {
            this.refs.content.innerHTML = this.refs.source.value;
        }
    }

    insertHtmlAtCursor(html) {
        const editor = this.refs.content;
        editor.focus();
        if (document.queryCommandSupported('insertHTML')) {
            document.execCommand('insertHTML', false, html);
        } else {
            const sel = window.getSelection();
            if (!sel.rangeCount) return;
            const range = sel.getRangeAt(0);
            const fragment = range.createContextualFragment(html);
            range.deleteContents();
            range.insertNode(fragment);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
        }
    }

    insertHtmlAtCursorSource(html) {
        const source = this.refs.source;
        const start = source.selectionStart || 0;
        const end = source.selectionEnd || 0;
        const before = source.value.substring(0, start);
        const after = source.value.substring(end);
        source.value = before + html + after;
        source.selectionStart = source.selectionEnd = start + html.length;
        source.focus();
    }

    insertTextAtCursor(text) {
        if (this.sourceMode) {
            const source = this.refs.source;
            const start = source.selectionStart || 0;
            const end = source.selectionEnd || 0;
            const before = source.value.substring(0, start);
            const after = source.value.substring(end);
            source.value = before + text + after;
            source.selectionStart = source.selectionEnd = start + text.length;
            source.focus();
            return;
        }
        const editor = this.refs.content;
        editor.focus();
        const sel = window.getSelection();
        if (!sel.rangeCount) {
            editor.textContent += text;
            return;
        }
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = document.createTextNode(text);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    async handleEditorPaste(e) {
        const items = Array.from((e.clipboardData || e.originalEvent.clipboardData).items);
        const imageItems = items.filter(item => item.kind === 'file' && item.type.startsWith('image/'));
        if (imageItems.length) {
            e.preventDefault();
            const fragments = [];
            for (const item of imageItems) {
                const file = item.getAsFile();
                try {
                    const path = await this.options.onUploadImage(file);
                    if (path) {
                        const url = this.options.onEscapeHtml(this.options.onNormalizeImageUrl(path));
                        fragments.push(`<div class="media-wrapper wrap-float-left" contenteditable="false" tabindex="0" draggable="true" data-wrap="left"><img src="${url}" class="editor-media-img" alt=""><button class="media-delete-btn" type="button" title="删除">×</button></div>`);
                    }
                } catch (err) {
                    alert('图片上传失败：' + err.message);
                }
            }
            if (fragments.length) {
                this.insertHtmlAtCursor(fragments.join(''));
            }
            this.autoResizeEditor();
        }
    }

    openAttachmentPicker(type) {
        const input = this.refs['file-input'];
        input.value = '';
        input.dataset.uploadMode = 'attachment';
        input.dataset.attachType = type;
        if (type === 'image') input.accept = 'image/*';
        else if (type === 'video') input.accept = 'video/*';
        else input.accept = '*/*';
        input.click();
    }

    openMediaPicker(type) {
        const input = this.refs['file-input'];
        input.value = '';
        input.dataset.uploadMode = 'media';
        input.dataset.attachType = type;
        if (type === 'image') input.accept = 'image/*';
        else if (type === 'video') input.accept = 'video/*';
        else input.accept = '*/*';
        input.click();
    }

    async handleAttachmentUpload(files) {
        const input = this.refs['file-input'];
        const mode = input.dataset.uploadMode || 'attachment';
        const type = input.dataset.attachType || 'file';
        const fragments = [];
        for (const file of Array.from(files)) {
            try {
                if (mode === 'media') {
                    if (type === 'image') {
                        const path = await this.options.onUploadImage(file);
                        const url = this.options.onEscapeHtml(this.options.onNormalizeImageUrl(path));
                        fragments.push(`<div class="media-wrapper wrap-float-left" contenteditable="false" tabindex="0" draggable="true" data-wrap="left"><img src="${url}" class="editor-media-img" alt=""><button class="media-delete-btn" type="button" title="删除">×</button></div>`);
                    } else if (type === 'video') {
                        const info = await this.options.onUploadFile(file);
                        const url = this.options.onEscapeHtml(this.options.onNormalizeImageUrl(info.path));
                        fragments.push(`<div class="media-wrapper wrap-float-left" contenteditable="false" tabindex="0" draggable="true" data-wrap="left"><video src="${url}" class="editor-media-video" controls preload="metadata"></video><button class="media-delete-btn" type="button" title="删除">×</button></div>`);
                    }
                } else {
                    const info = await this.options.onUploadFile(file);
                    const name = this.options.onEscapeHtml(info.name || file.name || '文件');
                    const url = this.options.onEscapeHtml(this.options.onNormalizeImageUrl(info.path));
                    const downloadUrl = this.options.onAttachmentDownloadUrl(info.path);
                    let cardHtml = '';
                    if (type === 'image') {
                        cardHtml = `<div class="attachment-card" contenteditable="false" data-filename="${name}" data-url="${url}" data-type="image"><div class="attachment-thumb"><img src="${url}" alt="${name}" class="attachment-thumb-img"></div><div class="attachment-info"><div class="attachment-name">${name}</div><div class="attachment-meta">图片 · 点击查看/下载</div></div><a class="attachment-download-btn" href="${downloadUrl}" download target="_blank">下载</a></div>`;
                    } else if (type === 'video') {
                        cardHtml = `<div class="attachment-card" contenteditable="false" data-filename="${name}" data-url="${url}" data-type="video"><div class="attachment-thumb"><video src="${url}" class="attachment-thumb-video"></video></div><div class="attachment-info"><div class="attachment-name">${name}</div><div class="attachment-meta">视频 · 点击查看/下载</div></div><a class="attachment-download-btn" href="${downloadUrl}" download target="_blank">下载</a></div>`;
                    } else {
                        cardHtml = `<div class="attachment-card" contenteditable="false" data-filename="${name}" data-url="${url}" data-type="file"><div class="attachment-thumb"><span class="attachment-file-icon">📄</span></div><div class="attachment-info"><div class="attachment-name">${name}</div><div class="attachment-meta">文件 · 点击下载</div></div><a class="attachment-download-btn" href="${downloadUrl}" download target="_blank">下载</a></div>`;
                    }
                    fragments.push(`<p class="attachment-paragraph"><br></p>${cardHtml}<p class="attachment-paragraph"><br></p>`);
                }
            } catch (err) {
                alert('上传失败：' + err.message);
            }
        }
        if (fragments.length) {
            const html = fragments.join('');
            if (this.sourceMode) {
                this.insertHtmlAtCursorSource(html);
            } else {
                this.insertHtmlAtCursor(html);
            }
        }
        input.value = '';
        this.autoResizeEditor();
    }

    bindMediaResize() {
        const editor = this.refs.content;
        if (!editor) return;
        if (editor._mediaResizeDblClick) {
            editor.removeEventListener('dblclick', editor._mediaResizeDblClick);
        }
        if (editor._mediaResizeDocumentClick) {
            document.removeEventListener('click', editor._mediaResizeDocumentClick);
        }
        editor._mediaResizeDblClick = (e) => {
            const wrapper = e.target.closest('.media-wrapper');
            if (!wrapper || wrapper.classList.contains('resizing')) return;
            e.preventDefault();
            e.stopPropagation();
            this.enterMediaResize(wrapper);
        };
        editor._mediaResizeDocumentClick = (e) => {
            const resizing = editor.querySelector('.media-wrapper.resizing');
            if (!resizing) return;
            if (e.target.closest('.media-wrapper') === resizing) return;
            this.exitMediaResize(resizing);
        };
        this._on(editor, 'dblclick', editor._mediaResizeDblClick);
        this._on(document, 'click', editor._mediaResizeDocumentClick);
    }

    bindEditorResize() {
        const handle = this.$ref('resize-handle');
        const editor = this.refs.content;
        const source = this.refs.source;
        if (!handle || (!editor && !source)) return;

        let startY = 0;
        let startH = 0;
        let target = null;

        const onDown = (e) => {
            e.preventDefault();
            target = (editor && !editor.classList.contains('hidden')) ? editor
                  : (source && !source.classList.contains('hidden')) ? source : null;
            if (!target) return;
            startY = e.clientY;
            startH = target.getBoundingClientRect().height;
            if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
            handle.classList.add('dragging');
        };
        const onMove = (e) => {
            if (!target) return;
            const delta = e.clientY - startY;
            const newH = Math.max(120, startH + delta);
            this._editorHeight = newH;
            target.style.minHeight = newH + 'px';
            target.style.height = newH + 'px';
        };
        const onUp = (e) => {
            if (!target) return;
            if (handle.releasePointerCapture) {
                try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
            }
            handle.classList.remove('dragging');
            try { localStorage.setItem('rich_editor_height', String(this._editorHeight || '')); } catch (_) {}
            target = null;
        };
        const onDblClick = () => {
            this._editorHeight = null;
            try { localStorage.removeItem('rich_editor_height'); } catch (_) {}
            this.autoResizeEditor();
        };

        this._on(handle, 'pointerdown', onDown);
        this._on(handle, 'pointermove', onMove);
        this._on(handle, 'pointerup', onUp);
        this._on(handle, 'pointercancel', onUp);
        this._on(handle, 'dblclick', onDblClick);
    }

    enterMediaResize(wrapper) {
        wrapper.classList.add('resizing');
        wrapper.setAttribute('draggable', 'false');
        const corners = ['tl', 'tr', 'bl', 'br'];
        corners.forEach(corner => {
            const handle = document.createElement('div');
            handle.className = `resize-handle corner-${corner}`;
            handle.dataset.corner = corner;
            handle.onmousedown = (e) => this.onMediaResizeHandleDown(e, wrapper, handle);
            wrapper.appendChild(handle);
        });
    }

    exitMediaResize(wrapper) {
        wrapper.classList.remove('resizing');
        wrapper.setAttribute('draggable', 'true');
        wrapper.querySelectorAll('.resize-handle').forEach(h => h.remove());
    }

    getMediaCurrentSize(media, wrapper) {
        let w = 0, h = 0;
        const styleW = parseInt(media.style.width, 10);
        const styleH = parseInt(media.style.height, 10);
        const attrW = parseInt(media.getAttribute('width'), 10);
        const attrH = parseInt(media.getAttribute('height'), 10);
        if (styleW && styleH) {
            w = styleW;
            h = styleH;
        } else if (attrW && attrH) {
            w = attrW;
            h = attrH;
        } else if (media.tagName === 'IMG' && media.naturalWidth && media.naturalHeight) {
            w = media.naturalWidth;
            h = media.naturalHeight;
        } else if (media.tagName === 'VIDEO' && media.videoWidth && media.videoHeight) {
            w = media.videoWidth;
            h = media.videoHeight;
        }
        if (!w || !h) {
            w = media.clientWidth || wrapper.offsetWidth || 1;
            h = media.clientHeight || wrapper.offsetHeight || 1;
        }
        return { w, h };
    }

    getMediaRatio(media, wrapper) {
        const { w, h } = this.getMediaCurrentSize(media, wrapper);
        return w / h;
    }

    onMediaResizeHandleDown(e, wrapper, handle) {
        e.preventDefault();
        e.stopPropagation();
        const media = wrapper.querySelector('img, video');
        if (!media) return;
        const { w: startW, h: startH } = this.getMediaCurrentSize(media, wrapper);
        const ratio = startW / startH;
        const startX = e.clientX;
        const startY = e.clientY;
        const corner = handle.dataset.corner || 'br';
        const signX = corner.includes('r') ? 1 : -1;
        const signY = corner.includes('b') ? 1 : -1;
        const editor = this.refs.content;
        const maxW = editor ? editor.clientWidth : window.innerWidth;
        const maxH = 320;

        const onMove = (ev) => {
            ev.preventDefault();
            const deltaX = (ev.clientX - startX) * signX;
            const deltaY = (ev.clientY - startY) * signY;
            let newW = Math.max(80, Math.min(maxW, Math.round(startW + deltaX)));
            let newH = Math.max(80, Math.min(maxH, Math.round(startH + deltaY)));
            if (newW / newH > ratio) {
                newW = Math.round(newH * ratio);
            } else {
                newH = Math.round(newW / ratio);
            }
            if (newW < 80) {
                newW = 80;
                newH = Math.round(newW / ratio);
            }
            media.style.width = `${newW}px`;
            media.style.height = `${newH}px`;
            media.setAttribute('width', newW);
            media.setAttribute('height', newH);
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    }

    bindMediaDragDrop() {
        const editor = this.refs.content;
        if (!editor) return;
        let draggedMedia = null;
        let indicator = null;
        const getIndicator = () => {
            if (!indicator) {
                indicator = document.createElement('div');
                indicator.className = 'media-drop-indicator';
            }
            return indicator;
        };
        this._on(editor, 'dragstart', (e) => {
            const media = e.target.closest('.media-wrapper');
            if (!media) return;
            draggedMedia = media;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', 'media-wrapper');
        });
        this._on(editor, 'dragover', (e) => {
            if (!draggedMedia) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            let target = e.target.closest('.media-wrapper, p, div, blockquote, pre, li, h1, h2, h3, h4, h5, h6');
            if (!target || target === editor) {
                target = editor.lastElementChild;
                if (!target) return;
            }
            if (target === draggedMedia) return;
            const rect = target.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            const ind = getIndicator();
            if (after) {
                target.after(ind);
            } else {
                target.before(ind);
            }
        });
        this._on(editor, 'drop', (e) => {
            if (!draggedMedia) return;
            e.preventDefault();
            const ind = getIndicator();
            if (ind && ind.parentNode) {
                ind.before(draggedMedia);
                ind.remove();
            }
            draggedMedia = null;
        });
        this._on(editor, 'dragend', () => {
            if (indicator && indicator.parentNode) indicator.remove();
            draggedMedia = null;
        });
    }

    bindMediaContextMenu() {
        const menu = this.refs['media-context-menu'];
        if (!menu) return;
        this._on(menu, 'contextmenu', (e) => e.preventDefault());
        menu.querySelectorAll('[data-action]').forEach(item => {
            this._on(item, 'click', (e) => {
                e.stopPropagation();
                if (item.classList.contains('has-submenu')) return;
                const action = item.dataset.action;
                const value = item.dataset.value || '';
                const wrapper = this.contextMenuMedia;
                menu.classList.add('hidden');
                if (!wrapper) return;
                if (action === 'wrap') this.applyMediaWrap(wrapper, value);
                else if (action === 'crop') this.applyMediaCrop(wrapper, value);
                else if (action === 'format') this.applyMediaFormat(wrapper, value);
                else if (action === 'delete') {
                    wrapper.remove();
                    this.ensureEditorParagraphs();
                    this.autoResizeEditor();
                }
            });
        });
        const closeMenu = (e) => {
            if (!menu.contains(e.target)) menu.classList.add('hidden');
        };
        this._on(document, 'click', closeMenu);
        this._on(document, 'contextmenu', closeMenu);
    }

    showMediaContextMenu(e, wrapper) {
        this.contextMenuMedia = wrapper;
        const editor = this.refs.content;
        editor.querySelectorAll('.media-wrapper.selected').forEach(el => {
            if (el !== wrapper) el.classList.remove('selected');
        });
        wrapper.classList.add('selected');
        const menu = this.refs['media-context-menu'];
        menu.classList.remove('hidden');
        const rect = menu.getBoundingClientRect();
        const x = Math.max(8, Math.min(e.clientX, window.innerWidth - rect.width - 8));
        const y = Math.max(8, Math.min(e.clientY, window.innerHeight - rect.height - 8));
        menu.style.left = `${x}px`;
        menu.style.top = `${y}px`;
    }

    applyMediaWrap(wrapper, value) {
        wrapper.classList.remove('wrap-inline', 'wrap-block', 'wrap-float-left', 'wrap-float-right', 'wrap-center');
        wrapper.setAttribute('data-wrap', value);
        const classMap = {
            inline: 'wrap-inline',
            block: 'wrap-block',
            left: 'wrap-float-left',
            right: 'wrap-float-right',
            center: 'wrap-center',
        };
        wrapper.classList.add(classMap[value] || 'wrap-float-left');
        this.autoResizeEditor();
    }

    clearMediaDisplayRatio(wrapper) {
        const media = wrapper.querySelector('img, video');
        if (!media) return;
        media.style.aspectRatio = '';
        media.style.objectFit = '';
        media.style.objectPosition = '';
        wrapper.classList.remove('media-formatted', 'media-cropped');
    }

    applyMediaCrop(wrapper, ratio) {
        const media = wrapper.querySelector('img, video');
        if (!media) return;
        if (!ratio) {
            this.clearMediaDisplayRatio(wrapper);
            media.style.width = '';
            media.style.height = '';
        } else {
            this.clearMediaDisplayRatio(wrapper);
            media.style.width = '100%';
            media.style.height = 'auto';
            media.style.aspectRatio = ratio;
            media.style.objectFit = 'cover';
            media.style.objectPosition = 'center';
            wrapper.classList.add('media-cropped');
        }
        this.autoResizeEditor();
    }

    applyMediaFormat(wrapper, ratio) {
        const media = wrapper.querySelector('img, video');
        if (!media) return;
        if (!ratio) {
            this.clearMediaDisplayRatio(wrapper);
            media.style.width = '';
            media.style.height = '';
        } else {
            this.clearMediaDisplayRatio(wrapper);
            media.style.width = '100%';
            media.style.height = 'auto';
            media.style.aspectRatio = ratio;
            media.style.objectFit = 'contain';
            wrapper.classList.add('media-formatted');
        }
        this.autoResizeEditor();
    }

    ensureEditorParagraphs() {
        const editor = this.refs.content;
        if (!editor.innerHTML.trim() || editor.innerHTML.trim() === '<br>') {
            editor.innerHTML = '<p><br></p>';
        }
    }

    rehydrateMediaWrappers() {
        const editor = this.refs.content;
        editor.querySelectorAll('.media-wrapper').forEach(wrapper => {
            wrapper.setAttribute('contenteditable', 'false');
            wrapper.setAttribute('tabindex', '0');
            wrapper.setAttribute('draggable', 'true');
            if (!wrapper.querySelector('.media-delete-btn')) {
                const btn = document.createElement('button');
                btn.className = 'media-delete-btn';
                btn.type = 'button';
                btn.title = '删除';
                btn.textContent = '×';
                wrapper.appendChild(btn);
            }
            const wrapClasses = ['wrap-inline', 'wrap-block', 'wrap-float-left', 'wrap-float-right', 'wrap-center'];
            if (!wrapClasses.some(cls => wrapper.classList.contains(cls))) {
                wrapper.classList.add('wrap-float-left');
                wrapper.setAttribute('data-wrap', 'left');
            }
            const media = wrapper.querySelector('img, video');
            if (media) {
                const attrW = media.getAttribute('width');
                const attrH = media.getAttribute('height');
                if (attrW && attrH && !media.style.width && !media.style.height) {
                    media.style.width = `${attrW}px`;
                    media.style.height = `${attrH}px`;
                }
            }
        });
    }

    restoreEditorHeight() {
        const isInline = this.container && this.container.closest && this.container.closest('.post-inline-editor-wrapper');
        if (isInline) return;
        try {
            const raw = localStorage.getItem('rich_editor_height');
            if (!raw) return;
            const n = parseInt(raw, 10);
            if (Number.isFinite(n) && n >= 120) this._editorHeight = n;
        } catch (_) {}
    }

    _getEditorMinHeight() {
        const el = this.refs.content || this.refs.source;
        if (!el) return 620;
        const raw = getComputedStyle(el).getPropertyValue('--editor-min-height');
        const n = parseInt(raw, 10);
        return Number.isFinite(n) && n > 0 ? n : 620;
    }

    autoResizeEditor() {
        const editor = this.refs.content;
        const source = this.refs.source;
        const isInline = this.container && this.container.closest && this.container.closest('.post-inline-editor-wrapper');
        const minH = isInline ? 120 : this._getEditorMinHeight();
        const floor = this._editorHeight || 0;
        if (editor && !editor.classList.contains('hidden')) {
            if (floor > 0) {
                editor.style.minHeight = floor + 'px';
                editor.style.height = floor + 'px';
            } else {
                editor.style.minHeight = '';
                editor.style.height = 'auto';
                editor.style.height = Math.max(minH, editor.scrollHeight) + 'px';
            }
        }
        if (source && !source.classList.contains('hidden')) {
            if (floor > 0) {
                source.style.minHeight = floor + 'px';
                source.style.height = floor + 'px';
            } else {
                source.style.minHeight = '';
                source.style.height = 'auto';
                source.style.height = Math.max(minH, source.scrollHeight) + 'px';
            }
        }
    }

    _hasUserContent(html) {
        if (!html) return false;
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        const text = (tmp.textContent || '').replace(/\u00A0/g, ' ').trim();
        if (text) return true;
        return !!tmp.querySelector('img, video, audio, iframe, hr, table, blockquote, ul, ol, a');
    }

    saveDraft(content) {
        if (!content || !this._hasUserContent(content)) {
            this.clearDraft();
            return;
        }
        localStorage.setItem('post_draft_content', content);
        localStorage.setItem('post_draft_time', Date.now().toString());
    }

    clearDraft() {
        localStorage.removeItem('post_draft_content');
        localStorage.removeItem('post_draft_time');
    }

    backupDraft() {
        this.syncSourceToEditor();
        const html = this.refs.content.innerHTML;
        if (this._hasUserContent(html)) {
            this.saveDraft(html);
            if (this.options.onShowToast) this.options.onShowToast('草稿已备份');
        } else {
            this.clearDraft();
            if (this.options.onShowToast) this.options.onShowToast('没有可备份的内容');
        }
    }

    clearEditorContent() {
        if (!confirm('确定要清空编辑框内容吗？此操作不可撤销。')) return;
        this.setContent('');
        if (this.options.onShowToast) this.options.onShowToast('已清空编辑框');
    }

    restoreDraft() {
        const draft = localStorage.getItem('post_draft_content');
        if (!draft) return;
        const editor = this.refs.content;
        const current = editor.innerHTML.trim();
        const isEmpty = !current || current === '<br>' || current === '<p><br></p>' || current === '<p></p>';
        if (!isEmpty) return;
        editor.innerHTML = draft;
        const source = this.refs.source;
        if (source) source.value = draft;
        this.rehydrateMediaWrappers();
        this.bindMediaResize();
        if (this.options.onShowToast) this.options.onShowToast('已恢复草稿');
    }

    setContent(html) {
        this.refs.content.innerHTML = html || '';
        this.refs.source.value = html || '';
        this.rehydrateMediaWrappers();
        this.bindMediaResize();
        this.ensureEditorParagraphs();
        this.autoResizeEditor();
    }

    getContent() {
        return this.sourceMode ? this.refs.source.value : this.refs.content.innerHTML;
    }

    getCleanContent() {
        this.syncSourceToEditor();
        const editor = this.refs.content;
        editor.querySelectorAll('.media-delete-btn').forEach(btn => btn.remove());
        editor.querySelectorAll('.media-wrapper').forEach(wrapper => {
            wrapper.classList.remove('selected', 'resizing');
            wrapper.querySelectorAll('.resize-handle').forEach(h => h.remove());
            wrapper.removeAttribute('tabindex');
            wrapper.removeAttribute('draggable');
        });
        return editor.innerHTML;
    }

    isEmpty() {
        const editor = this.refs.content;
        const temp = document.createElement('div');
        temp.innerHTML = editor.innerHTML;
        const text = temp.textContent.trim();
        const hasMedia = !!temp.querySelector('.media-wrapper, img, video');
        const hasAttachment = !!temp.querySelector('.attachment-card');
        return !text && !hasMedia && !hasAttachment;
    }

    focus() {
        if (this.sourceMode) {
            this.refs.source.focus();
        } else {
            this.refs.content.focus();
        }
    }

    destroy() {
        clearTimeout(this.draftTimer);
        this._offAll();
        if (this.mountEl) this.mountEl.innerHTML = '';
        this.refs = {};
        this._initialized = false;
    }
}
