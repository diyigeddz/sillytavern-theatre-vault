(() => {
    'use strict';

    const EXTENSION_ID = 'theatre-vault';
    const DB_NAME = 'sillytavern-theatre-vault';
    const DB_VERSION = 1;
    const STORE_NAME = 'scenes';
    const FALLBACK_KEY = 'sillytavern-theatre-vault-fallback';
    const TAG_COLOR_KEY = 'sillytavern-theatre-vault-tag-colors';
    const MOBILE_POSITION_KEY = 'sillytavern-theatre-vault-mobile-position';
    const PAGE_SIZE = 60;
    const MAX_BATCH_DRAFTS = 50;
    const MOBILE_TARGET_ROWS = 5;
    const MOBILE_FALLBACK_ROWS = 4;
    const CLOSE_ANIMATION_MS = 220;
    const INSERT_FEEDBACK_MS = 520;
    const DRAG_HOLD_MS = 180;
    const DRAG_START_DISTANCE = 3;
    const MOBILE_EDGE_GAP = 10;

    const DRAFT_PREFIX = DB_NAME + '-draft-v1:';
    const RESUME_KEY = DRAFT_PREFIX + 'resume';
    let mode = 'quick';
    let savedCount = 0;
    let saving = false;
    let loading = false;
    let lastDeleted = null;
    let oldestFirst = false;
    let draftError = false;
    let dbPromise;
    let useFallbackStorage = false;
    let items = [];
    let categories = [];
    const selectedTags = new Set();
    let editingId = null;
    let editorDrafts = [];
    let expandedId = null;
    let visibleLimit = PAGE_SIZE;
    let searchTimer = null;
    let lastLauncherActivation = 0;
    let overlayCloseTimer = null;
    let pendingInsertTimer = null;
    let mobileFitFrame = null;
    let compactRowOuterHeight = 73;
    let mobilePosition = readMobilePosition();
    let sheetDrag = null;
    let ui = {};
    const searchCache = new Map();
    const tagHueMap = readTagHueMap();

    function readMobilePosition() {
        try {
            const value = JSON.parse(localStorage.getItem(MOBILE_POSITION_KEY) || 'null');
            if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return null;
            return {
                x: Math.min(1, Math.max(0, value.x)),
                y: Math.min(1, Math.max(0, value.y)),
            };
        } catch {
            return null;
        }
    }

    function saveMobilePosition() {
        try {
            if (mobilePosition) localStorage.setItem(MOBILE_POSITION_KEY, JSON.stringify(mobilePosition));
            else localStorage.removeItem(MOBILE_POSITION_KEY);
        } catch {
            // Position persistence is optional when browser storage is unavailable.
        }
    }

    function readTagHueMap() {
        try {
            const parsed = JSON.parse(localStorage.getItem(TAG_COLOR_KEY) || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }

    function textHash(text) {
        let hash = 2166136261;
        for (const char of String(text)) {
            hash ^= char.codePointAt(0);
            hash = Math.imul(hash, 16777619);
        }
        return Math.abs(hash >>> 0);
    }

    function hueDistance(left, right) {
        const distance = Math.abs(left - right) % 360;
        return Math.min(distance, 360 - distance);
    }

    function getTagHue(category) {
        const key = category || '未分类';
        const stored = Number(tagHueMap[key]);
        if (Number.isFinite(stored)) return stored;

        const used = Object.values(tagHueMap).map(Number).filter(Number.isFinite);
        const base = textHash(key) % 360;
        let hue = base;
        for (let attempt = 0; attempt < 12; attempt += 1) {
            const candidate = (base + attempt * 47) % 360;
            if (used.every(value => hueDistance(candidate, value) >= 26)) {
                hue = candidate;
                break;
            }
        }
        tagHueMap[key] = hue;
        try {
            localStorage.setItem(TAG_COLOR_KEY, JSON.stringify(tagHueMap));
        } catch {
            // The colors remain stable for the current page even if storage is unavailable.
        }
        return hue;
    }

    function applyTagColor(element, category) {
        element.style.setProperty('--tv-tag-h', String(getTagHue(category)));
    }

    function normalizeTags(value, legacyCategory = '') {
        const source = Array.isArray(value) && value.length
            ? value
            : String((Array.isArray(value) ? legacyCategory : value) || legacyCategory || '')
                .split(/[，,、;；\n]+/);
        const tags = [];
        const seen = new Set();
        for (const raw of source) {
            const tag = Array.from(String(raw || '').trim()).slice(0, 32).join('');
            const key = tag.toLocaleLowerCase('zh-CN');
            if (!tag || seen.has(key)) continue;
            tags.push(tag);
            seen.add(key);
            if (tags.length >= 12) break;
        }
        return tags.length ? tags : ['未分类'];
    }

    function getItemTags(item) {
        return normalizeTags(item?.tags, item?.category || '未分类');
    }

    function tagsInputValue(item) {
        const tags = getItemTags(item);
        return tags.length === 1 && tags[0] === '未分类' ? '' : tags.join('，');
    }

    const tagKey = tag => tag.trim().toLocaleLowerCase('zh-CN');

    function parseLabels(value) {
        const distinct = new Map();
        for (const part of value.split(/[，,、;；\r\n]+/)) {
            const tag = part.trim();
            if (tag && !distinct.has(tagKey(tag))) distinct.set(tagKey(tag), tag);
        }
        return [...distinct.values()];
    }

    function invalidLabels(tags) {
        if (tags.length > 12) return '每篇最多 12 个标签';
        if (tags.some(t => Array.from(t).length > 32)) return '每个标签最多 32 个字';
        return '';
    }

    // Use a real button per option. A native datalist replaces the entire
    // value on Android and its popup can obscure the content field.
    function labelOptions(container, labels, selected, change) {
        container.replaceChildren();
        for (const tag of labels) {
            const button = makeButton(tag, tag, 'tv-tag-choice');
            button.setAttribute('aria-pressed', String(selected(tag)));
            button.addEventListener('click', () => {
                change(tag);
                button.setAttribute('aria-pressed', String(selected(tag)));
            });
            container.appendChild(button);
        }
        if (!labels.length) container.appendChild(createElement('span', 'tv-tag-empty', '还没有标签'));
    }

    function buildTagEditor(draft, onChange) {
        const root = createElement('div', 'tv-tag-editor');
        const picked = createElement('div', 'tv-tag-strip');
        const entry = createElement('div', 'tv-tag-entry');
        const input = createElement('input', 'tv-input');
        input.placeholder = '输入标签，逗号或回车添加';
        input.setAttribute('aria-label', '输入标签，可留空');
        input.autocomplete = 'off';
        input.enterKeyHint = 'done';
        const choose = makeButton('选标签 ▾', '选择已有标签', 'tv-button tv-muted');
        const options = createElement('div', 'tv-tag-strip tv-tag-choices');
        options.hidden = true;
        choose.setAttribute('aria-expanded', 'false');
        entry.append(input, choose);
        root.append(entry, options, picked);

        let tags = parseLabels(draft.category);
        const has = tag => tags.some(t => tagKey(t) === tagKey(tag));
        const combined = () => parseLabels([...tags, input.value].join('，'));

        function sync() {
            // Preserve unfinished typing on save, on close and on a tab reload.
            draft.category = combined().join('，');
            onChange();
        }

        function paint() {
            picked.replaceChildren();
            picked.hidden = tags.length === 0;
            for (const tag of tags) {
                const chip = makeButton(tag + ' ×', '移除标签 ' + tag, 'tv-tag-choice tv-tag-picked');
                chip.addEventListener('click', () => toggle(tag));
                picked.appendChild(chip);
            }
            for (const b of options.querySelectorAll('.tv-tag-choice')) {
                b.setAttribute('aria-pressed', String(has(b.textContent)));
            }
        }

        function commit(next, removing = false) {
            const error = invalidLabels(next);
            if (error && !removing) {
                toast(error, 'error');
                return;
            }
            tags = next;
            input.value = '';
            paint();
            sync();
        }

        function toggle(tag) {
            const next = combined();
            if (has(tag)) commit(next.filter(t => tagKey(t) !== tagKey(tag)), true);
            else commit(parseLabels([...next, tag].join('，')));
        }

        choose.addEventListener('click', () => {
            options.hidden = !options.hidden;
            choose.setAttribute('aria-expanded', String(!options.hidden));
            choose.textContent = options.hidden ? '选标签 ▾' : '收起 ▴';
            if (options.hidden) return;
            const known = new Map(categories.filter(t => t !== '未分类').map(t => [tagKey(t), t]));
            for (const entry of editorDrafts) {
                for (const t of parseLabels(entry.category)) {
                    if (!known.has(tagKey(t))) known.set(tagKey(t), t);
                }
            }
            labelOptions(options, [...known.values()], has, toggle);
            requestAnimationFrame(() => options.scrollIntoView({ block: 'nearest' }));
        });
        input.addEventListener('input', event => {
            if (!event.isComposing && /[，,、;；]\s*$/.test(input.value) && !invalidLabels(combined())) {
                commit(combined());
            } else sync();
        });
        input.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            commit(combined());
        });
        paint();
        return { root, input };
    }

    function makeId() {
        if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
        return `tv-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }

    function openDatabase() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            if (!globalThis.indexedDB) {
                reject(new Error('IndexedDB is unavailable'));
                return;
            }
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            const timer = setTimeout(() => reject(new Error('IndexedDB timed out')), 2200);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                    store.createIndex('updatedAt', 'updatedAt');
                    store.createIndex('category', 'category');
                }
            };
            request.onsuccess = () => {
                clearTimeout(timer);
                resolve(request.result);
            };
            request.onerror = () => {
                clearTimeout(timer);
                reject(request.error);
            };
            request.onblocked = () => {
                clearTimeout(timer);
                reject(new Error('IndexedDB is blocked'));
            };
        });
        return dbPromise;
    }

    function readFallbackItems() {
        // Do not overwrite an unreadable backup with an empty list on the next write.
        const parsed = JSON.parse(localStorage.getItem(FALLBACK_KEY) || '[]');
        if (!Array.isArray(parsed)) throw new Error('Invalid fallback storage');
        return parsed;
    }

    function writeFallbackItems(nextItems) {
        localStorage.setItem(FALLBACK_KEY, JSON.stringify(nextItems));
    }

    async function getAllItems() {
        if (useFallbackStorage) return readFallbackItems();
        try {
            const db = await openDatabase();
            return await new Promise((resolve, reject) => {
                const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll();
                request.onsuccess = () => resolve(request.result || []);
                request.onerror = () => reject(request.error);
            });
        } catch (error) {
            useFallbackStorage = true;
            console.warn(`[${EXTENSION_ID}] IndexedDB unavailable, using localStorage`, error);
            return readFallbackItems();
        }
    }

    // Once a store has been selected on open, a failed write must not silently
    // switch to a different database. Clear the editor only after commit.
    async function commitChanges(write) {
        const db = await openDatabase();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
            try {
                write(tx.objectStore(STORE_NAME));
            } catch (error) {
                tx.abort();
                reject(error);
            }
        });
    }

    async function putItem(item) {
        await putItems([item]);
    }

    async function putItems(nextItems, insertOnly = false) {
        if (!nextItems.length) return;
        if (useFallbackStorage) {
            const stored = new Map(readFallbackItems().map(item => [item.id, item]));
            for (const item of nextItems) {
                if (insertOnly && stored.has(item.id)) throw new Error('Duplicate scene ID');
                stored.set(item.id, item);
            }
            writeFallbackItems([...stored.values()]);
            return;
        }
        await commitChanges(store => {
            for (const item of nextItems) {
                if (insertOnly) store.add(item);
                else store.put(item);
            }
        });
    }

    async function removeItem(id) {
        if (useFallbackStorage) {
            writeFallbackItems(readFallbackItems().filter(item => item.id !== id));
            return;
        }
        await commitChanges(store => store.delete(id));
    }

    function formatDate(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        return new Intl.DateTimeFormat('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        }).format(date);
    }

    function createElement(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    }

    function makeButton(text, label, className, type = 'button') {
        const button = createElement('button', className, text);
        button.type = type;
        button.title = label;
        button.setAttribute('aria-label', label);
        return button;
    }

    function toast(message, kind = 'ok') {
        const node = createElement('div', `tv-toast tv-toast-${kind}`, message);
        node.setAttribute('role', 'status');
        node.style.pointerEvents = 'none';
        const host = ui.overlay?.open ? ui.overlay : document.body;
        host.querySelector('.tv-toast')?.remove();
        host.appendChild(node);
        requestAnimationFrame(() => node.classList.add('is-visible'));
        setTimeout(() => {
            node.classList.remove('is-visible');
            setTimeout(() => node.remove(), 220);
        }, 1800);
    }

    function buildUi() {
        if (document.querySelector('#tv-overlay')) return;

        const overlay = createElement('dialog', 'tv-overlay');
        overlay.id = 'tv-overlay';
        overlay.setAttribute('aria-hidden', 'true');

        const sheet = createElement('section', 'tv-sheet');
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-label', '小剧场仓库');

        const handle = createElement('div', 'tv-drag-handle');
        handle.tabIndex = 0;
        handle.setAttribute('role', 'button');
        handle.setAttribute('aria-label', '按住拖动窗口，连续轻点两次恢复居中');
        handle.title = '按住拖动，轻点两次恢复居中';
        const header = createElement('header', 'tv-header');
        const titleWrap = createElement('div', 'tv-title-wrap');
        const title = createElement('h2', 'tv-title', '小剧场仓库');
        const count = createElement('span', 'tv-count', '0 篇');
        titleWrap.append(title, count);

        const headerActions = createElement('div', 'tv-header-actions');
        const addButton = makeButton('＋', '新建小剧场', 'tv-icon-button tv-primary-icon');
        const menuWrap = createElement('div', 'tv-menu-wrap');
        const menuButton = makeButton('⋯', '更多操作', 'tv-icon-button tv-more-button');
        const menu = createElement('div', 'tv-menu');
        menu.hidden = true;
        const importButton = makeButton('导入备份', '导入备份', 'tv-menu-item');
        const exportButton = makeButton('导出备份', '导出全部小剧场', 'tv-menu-item');
        const resetPositionButton = makeButton('恢复窗口居中', '恢复悬浮窗默认位置', 'tv-menu-item');
        const batchButton = makeButton('批量新增', '批量新增', 'tv-menu-item');
        const discardButton = makeButton('放弃草稿', '清除当前草稿', 'tv-menu-item');
        const undoButton = makeButton('撤销上次删除', '撤销上次删除', 'tv-menu-item');
        const orderButton = makeButton('最早收录优先', '切换收录顺序', 'tv-menu-item');
        menu.append(batchButton, undoButton, discardButton, orderButton, importButton, exportButton, resetPositionButton);
        menuWrap.append(menuButton, menu);
        const closeButton = makeButton('×', '关闭', 'tv-icon-button');
        headerActions.append(addButton, menuWrap, closeButton);
        header.append(titleWrap, headerActions);

        const tools = createElement('div', 'tv-tools');
        const search = document.createElement('input');
        search.className = 'tv-search';
        search.type = 'search';
        search.placeholder = '搜索名称或正文…';
        search.setAttribute('aria-label', '搜索小剧场');
        const categoryFilter = makeButton('全部 ▾', '按标签筛选', 'tv-category-filter');
        const filterBox = createElement('div', 'tv-filter-box');
        filterBox.id = 'tv-filter-box';
        filterBox.hidden = true;
        categoryFilter.setAttribute('aria-expanded', 'false');
        categoryFilter.setAttribute('aria-controls', filterBox.id);
        const filterTags = createElement('div', 'tv-tag-strip tv-tag-choices');
        const filterActions = createElement('div', 'tv-filter-actions');
        const clearTags = makeButton('清空', '清空标签筛选', 'tv-button tv-muted');
        const finishTags = makeButton('完成', '收起标签筛选', 'tv-button tv-muted');
        filterActions.append(createElement('span', '', '同时包含所选标签'), clearTags, finishTags);
        filterBox.append(filterTags, filterActions);
        const statusFilter = document.createElement('select');
        statusFilter.className = 'tv-status-filter';
        statusFilter.setAttribute('aria-label', '按游玩状态筛选');
        statusFilter.append(
            new Option('状态', ''),
            new Option('没玩', 'unplayed'),
            new Option('玩过', 'played'),
            new Option('收藏', 'favorite'),
        );
        tools.append(search, categoryFilter, statusFilter, filterBox);

        const main = createElement('main', 'tv-main');
        // The tools row disappears in the editor. Keep the scroll area in the flexible track.
        main.style.gridRow = '4';
        const list = createElement('div', 'tv-list');

        const editor = createElement('form', 'tv-editor');
        editor.hidden = true;
        const editorTitle = createElement('div', 'tv-editor-title', '新建小剧场');
        const draftList = createElement('div', 'tv-draft-list');
        const editorActions = createElement('div', 'tv-editor-actions');
        const cancelEdit = makeButton('返回', '保留草稿并返回', 'tv-button tv-muted');
        const addDraft = makeButton('＋ 再加一篇', '继续添加小剧场', 'tv-button tv-add-draft', 'button');
        const saveEdit = makeButton('保存全部', '保存小剧场', 'tv-button tv-accent', 'submit');
        const saveExit = makeButton('保存并退出', '保存并退出', 'tv-button tv-muted');
        editorActions.append(cancelEdit, addDraft, saveExit, saveEdit);
        editor.append(editorTitle, draftList, editorActions);

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.json,application/json';
        fileInput.hidden = true;

        main.append(list, editor);
        sheet.append(handle, header, tools, main, fileInput);
        overlay.appendChild(sheet);
        document.body.appendChild(overlay);

        ui = {
            overlay,
            sheet,
            handle,
            count,
            addButton,
            tools,
            search,
            categoryFilter,
            statusFilter,
            filterBox,
            filterTags,
            menu,
            main,
            list,
            editor,
            editorTitle,
            draftList,
            addDraft,
            saveEdit,
            saveExit,
            batchButton,
            fileInput,
        };

        closeButton.addEventListener('click', closeVault);
        overlay.addEventListener('cancel', event => {
            event.preventDefault();
            if (!menu.hidden) menu.hidden = true;
            else if (!filterBox.hidden) setFilterOpen(false);
            else if (!editor.hidden) cancelEditor();
            else closeVault();
        });
        overlay.addEventListener('click', event => {
            if (event.target === overlay) closeVault();
        });
        sheet.addEventListener('click', event => {
            event.stopPropagation();
            if (!event.target.closest('.tv-menu-wrap')) menu.hidden = true;
        });
        addButton.addEventListener('click', () => openEditor());
        menuButton.addEventListener('click', event => {
            event.stopPropagation();
            if (saving || loading || pendingInsertTimer) return;
            if (!filterBox.hidden) setFilterOpen(false);
            batchButton.hidden = importButton.hidden = orderButton.hidden = !editor.hidden;
            undoButton.hidden = !editor.hidden || !lastDeleted;
            discardButton.hidden = editor.hidden;
            menu.hidden = !menu.hidden;
        });
        batchButton.addEventListener('click', () => {
            menu.hidden = true;
            openEditor(null, 'batch');
        });
        undoButton.addEventListener('click', () => {
            menu.hidden = true;
            void undoDelete();
        });
        discardButton.addEventListener('click', () => {
            menu.hidden = true;
            if (!saving && window.confirm('放弃本次未保存的内容？已入库的小剧场不会被删除。')) {
                forgetDraft();
                clearEditor();
                showView('list');
            }
        });
        orderButton.addEventListener('click', () => {
            menu.hidden = true;
            oldestFirst = !oldestFirst;
            orderButton.textContent = oldestFirst ? '最近更新优先' : '最早收录优先';
            visibleLimit = PAGE_SIZE;
            renderList();
            list.scrollTop = 0;
        });
        saveExit.addEventListener('click', event => void saveEditor(event, false));
        importButton.addEventListener('click', () => {
            menu.hidden = true;
            fileInput.click();
        });
        exportButton.addEventListener('click', () => {
            menu.hidden = true;
            exportBackup();
        });
        resetPositionButton.addEventListener('click', () => {
            menu.hidden = true;
            resetMobilePosition();
        });
        fileInput.addEventListener('change', importBackup);
        cancelEdit.addEventListener('click', cancelEditor);
        addDraft.addEventListener('click', addEditorDraft);
        editor.addEventListener('submit', event => void saveEditor(event, mode === 'quick'));
        search.addEventListener('input', () => {
            visibleLimit = PAGE_SIZE;
            clearTimeout(searchTimer);
            searchTimer = setTimeout(renderList, 160);
        });
        categoryFilter.addEventListener('click', () => setFilterOpen(filterBox.hidden));
        finishTags.addEventListener('click', () => setFilterOpen(false));
        clearTags.addEventListener('click', () => {
            selectedTags.clear();
            refreshCategories();
            applyFilters();
        });
        statusFilter.addEventListener('change', applyFilters);
        setupMobileSheetDrag(handle);
        const refitForViewport = () => {
            if (!ui.list?.hidden) scheduleMobileSheetFit();
            else requestAnimationFrame(applyMobilePosition);
        };
        window.addEventListener('resize', refitForViewport, { passive: true });
        globalThis.visualViewport?.addEventListener('resize', refitForViewport, { passive: true });
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || !overlay.classList.contains('is-open')) return;
            event.preventDefault();
            if (!menu.hidden) menu.hidden = true;
            else if (!filterBox.hidden) setFilterOpen(false);
            else if (!editor.hidden) cancelEditor();
            else closeVault();
        });
    }

    function ensureLauncher() {
        if (document.querySelector('#tv-launcher')) return true;
        const sendButton = document.querySelector('#send_but');
        const sendForm = document.querySelector('#send_form');
        if (!sendButton && !sendForm) return false;

        const launcher = makeButton('🎭', '打开小剧场仓库', 'tv-launcher');
        launcher.id = 'tv-launcher';
        if (sendButton?.parentElement) sendButton.parentElement.insertBefore(launcher, sendButton);
        else sendForm.appendChild(launcher);
        return true;
    }

    function eventCameFromLauncher(event) {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        if (path.some(node => node?.id === 'tv-launcher')) return true;
        return event.target instanceof Element && Boolean(event.target.closest('#tv-launcher'));
    }

    function handleLauncherActivation(event) {
        if (!eventCameFromLauncher(event) || loading || ui.overlay?.open) return;
        const now = Date.now();
        if (now - lastLauncherActivation < 350) return;
        lastLauncherActivation = now;
        event.preventDefault();
        event.stopPropagation();
        void openVault();
    }

    function setVaultOpen(open) {
        if (!ui.overlay || !ui.sheet) return;
        clearTimeout(overlayCloseTimer);
        if (open) {
            if (!ui.overlay.open) {
                try {
                    ui.overlay.showModal();
                } catch (error) {
                    console.warn(`[${EXTENSION_ID}] showModal fallback`, error);
                    ui.overlay.setAttribute('open', '');
                }
            }
            ui.overlay.classList.add('is-open');
            ui.overlay.setAttribute('aria-hidden', 'false');
            ui.sheet.style.opacity = '1';
            ui.sheet.style.removeProperty('transform');
            requestAnimationFrame(applyMobilePosition);
        } else {
            ui.overlay.classList.remove('is-open');
            ui.overlay.setAttribute('aria-hidden', 'true');
            ui.sheet.style.removeProperty('opacity');
            ui.sheet.style.removeProperty('transform');
            overlayCloseTimer = setTimeout(() => {
                if (!ui.overlay.classList.contains('is-open') && ui.overlay.open) ui.overlay.close();
            }, CLOSE_ANIMATION_MS);
        }
    }

    async function openVault() {
        buildUi();
        showView('list');
        setVaultOpen(true);
        loading = true;
        ui.addButton.disabled = true;
        ui.count.textContent = '读取中…';
        try {
            items = await getAllItems();
            rebuildSearchCache();
        } catch (error) {
            console.error(`[${EXTENSION_ID}]`, error);
            toast('仓库读取失败，请稍后重试', 'error');
        }
        loading = false;
        ui.addButton.disabled = false;
        refreshCategories();
        renderList();
        if (ui.overlay.classList.contains('is-open')) resumeEditor();
    }

    function closeVault() {
        if (!ui.overlay || saving) return;
        if (!ui.editor.hidden && !leaveEditor()) return;
        ui.menu.hidden = true;
        showView('list');
        setVaultOpen(false);
    }

    function showView(view) {
        if (!ui.list) return;
        ui.menu.hidden = true;
        ui.addButton.hidden = view === 'editor';
        // The add button's display:grid can override the native hidden attribute.
        if (ui.addButton.hidden) ui.addButton.style.display = 'none';
        else ui.addButton.style.removeProperty('display');
        if (!ui.filterBox.hidden) setFilterOpen(false);
        ui.tools.hidden = view !== 'list';
        ui.list.hidden = view !== 'list';
        ui.editor.hidden = view !== 'editor';
        if (view === 'list') renderList();
    }

    function draftKey() {
        return DRAFT_PREFIX + (editingId ? 'edit:' + editingId : mode);
    }

    function draftHasText(draft) {
        return Boolean(draft.title.trim() || draft.content.trim() || draft.category.trim());
    }

    function headingOf(content) {
        const first = content.trimStart().split(/\r?\n/, 1)[0];
        return first.match(/^#{1,6}[ \t]+(.+)$/)?.[1].replace(/[ \t]+#+$/, '').trim().slice(0, 120) || '';
    }

    function rememberEditor(active) {
        try {
            if (active) sessionStorage.setItem(RESUME_KEY, JSON.stringify({ mode, editingId }));
            else sessionStorage.removeItem(RESUME_KEY);
        } catch {
            // Manual recovery through the same entry remains possible.
        }
    }

    function resumeEditor() {
        let state;
        try {
            state = JSON.parse(sessionStorage.getItem(RESUME_KEY));
        } catch { return; }
        if (!state) return;
        rememberEditor(false);
        const item = state.editingId && items.find(row => row.id === state.editingId);
        if (state.editingId && !item) return;
        openEditor(item || null, state.mode, false);
    }

    function forgetDraft() {
        try {
            localStorage.removeItem(draftKey());
        } catch {
            toast('浏览器无法清除暂存，请留意旧草稿', 'error');
        }
        rememberEditor(false);
    }

    function readDrafts() {
        try {
            const saved = JSON.parse(localStorage.getItem(draftKey()));
            if (!Array.isArray(saved) || saved.length === 0 ||
                saved.length > (mode === 'batch' ? MAX_BATCH_DRAFTS : 1)) return null;
            if (!saved.every(d => d && ['key', 'title', 'content', 'category']
                .every(k => typeof d[k] === 'string'))) return null;
            // A tab may have been killed after commit but before draft cleanup.
            const pending = saved.filter(d => !items.some(x =>
                x.id === (editingId || d.key) && x.content === d.content &&
                x.title === (d.title.trim() || '未命名小剧场') &&
                tagsInputValue(x) === tagsInputValue({ tags: normalizeTags(d.category) })));
            if (pending.some(draftHasText)) {
                // A new draft must never replace an existing item after a stale tab reloads.
                for (const draft of pending) {
                    if (!editingId && items.some(item => item.id === draft.key)) draft.key = makeId();
                }
                return pending;
            }
            forgetDraft();
        } catch { /* Storage is optional. A failed write is surfaced below. */ }
        return null;
    }

    // Synchronous on input, including paste. The mobile tab may disappear
    // before a debounced timer or a pagehide callback gets a chance to run.
    function persistDrafts() {
        if (!editorDrafts.length) return true;
        const original = editingId && items.find(item => item.id === editingId);
        const first = editorDrafts[0];
        const unchanged = original && original.title === first.title &&
            original.content === first.content && tagsInputValue(original) === first.category;
        try {
            if (!unchanged && editorDrafts.some(draftHasText)) {
                localStorage.setItem(draftKey(), JSON.stringify(editorDrafts));
            } else {
                localStorage.removeItem(draftKey());
            }
            draftError = false;
            return true;
        } catch {
            if (!draftError) toast('草稿暂存失败，请先保存再切屏', 'error');
            draftError = true;
            return false;
        } finally {
            updateEditorTitle();
        }
    }

    function updateEditorTitle() {
        const label = editingId ? '编辑小剧场' : mode === 'batch'
            ? '批量新建小剧场' : '连续收录 · 本次已存 ' + savedCount + ' 篇';
        ui.editorTitle.textContent = label + (draftError ? ' · 暂存失败' : '');
    }

    function openEditor(item = null, nextMode = 'quick', focus = true) {
        if (saving || loading || pendingInsertTimer || !ui.editor.hidden) return;
        editingId = item?.id || null;
        mode = item ? 'edit' : nextMode === 'batch' ? 'batch' : 'quick';
        savedCount = 0;
        draftError = false;
        const recovered = readDrafts();
        editorDrafts = recovered || [makeEditorDraft(item)];
        const active = editorDrafts.find(d => d.expanded) || editorDrafts[0];
        active.expanded = true;
        ui.addDraft.hidden = mode !== 'batch';
        ui.saveExit.hidden = mode !== 'quick';
        updateEditorTitle();
        showView('editor');
        rememberEditor(true);
        renderEditorDrafts(focus ? active.key : null);
        if (recovered) toast('已恢复未保存的草稿');
    }

    function makeEditorDraft(item = null) {
        return {
            key: makeId(),
            manualTitle: Boolean(item),
            title: item?.title || '',
            category: item ? tagsInputValue(item) : '',
            content: item?.content || '',
            expanded: true,
        };
    }

    function validEditorDrafts() {
        return editorDrafts.filter(draft => draft.content.trim());
    }

    function updateEditorSaveLabel() {
        if (mode === 'quick') {
            ui.saveEdit.textContent = '保存并继续';
            ui.saveEdit.setAttribute('aria-label', '保存并继续');
            return;
        }
        if (editingId) {
            ui.saveEdit.textContent = '保存';
            ui.saveEdit.setAttribute('aria-label', '保存小剧场');
            return;
        }
        const count = validEditorDrafts().length;
        ui.saveEdit.textContent = count ? `保存全部（${count}）` : '保存全部';
        ui.saveEdit.setAttribute('aria-label', count ? `保存全部 ${count} 篇小剧场` : '保存全部小剧场');
    }

    function draftSummaryTitle(draft, index) {
        return draft.title.trim() || `第 ${index + 1} 篇`;
    }

    function draftSummaryMeta(draft) {
        const content = draft.content.trim();
        const tags = normalizeTags(draft.category);
        const tagSummary = `${tags[0]}${tags.length > 1 ? ` +${tags.length - 1}` : ''}`;
        if (!content) return draft.category.trim() ? `${tagSummary} · 等待正文` : '空白，保存时会跳过';
        return `${tagSummary} · ${content.length} 字`;
    }

    function renderEditorDrafts(focusKey = null) {
        ui.draftList.replaceChildren();
        editorDrafts.forEach((draft, index) => {
            const card = createElement('section', `tv-draft-card${draft.expanded ? ' is-expanded' : ''}${draft.content.trim() ? ' is-ready' : ''}`);
            if (mode !== 'batch') card.classList.add('is-single-edit');
            card.dataset.draftKey = draft.key;
            const header = createElement('div', 'tv-draft-header');
            const toggle = makeButton('', `打开第 ${index + 1} 篇`, 'tv-draft-toggle');
            toggle.setAttribute('aria-expanded', String(draft.expanded));
            const summary = createElement('span', 'tv-draft-summary');
            const summaryTitle = createElement('span', 'tv-draft-summary-title', draftSummaryTitle(draft, index));
            const summaryMeta = createElement('span', 'tv-draft-summary-meta', draftSummaryMeta(draft));
            const chevron = createElement('span', 'tv-draft-chevron', '⌄');
            summary.append(summaryTitle, summaryMeta);
            toggle.append(summary, chevron);
            const remove = makeButton('×', `删除第 ${index + 1} 个输入框`, 'tv-draft-remove');
            remove.hidden = mode !== 'batch';
            header.append(toggle, remove);

            const body = createElement('div', 'tv-draft-body');
            body.hidden = !draft.expanded;
            const nameInput = document.createElement('input');
            nameInput.className = 'tv-input';
            nameInput.placeholder = '标题可留空，自动识别首行 # 标题';
            nameInput.maxLength = 120;
            nameInput.value = draft.title;
            const tagEditor = buildTagEditor(draft, () => refreshSummary());
            const contentInput = document.createElement('textarea');
            contentInput.className = 'tv-content-input';
            contentInput.placeholder = '点这里，从输入法的剪贴板粘贴…';
            contentInput.value = draft.content;
            body.append(nameInput, tagEditor.root, contentInput);
            if (mode === 'batch') card.appendChild(header);
            card.appendChild(body);
            ui.draftList.appendChild(card);

            const refreshSummary = () => {
                const ready = Boolean(draft.content.trim());
                card.classList.toggle('is-ready', ready);
                summaryTitle.textContent = draftSummaryTitle(draft, index);
                summaryMeta.textContent = draftSummaryMeta(draft);
                updateEditorSaveLabel();
                persistDrafts();
            };
            nameInput.addEventListener('input', () => {
                draft.manualTitle = true;
                draft.title = nameInput.value;
                refreshSummary();
            });
            nameInput.addEventListener('keydown', event => {
                if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                tagEditor.input.focus();
            });
            contentInput.addEventListener('input', () => {
                draft.content = contentInput.value;
                if (!draft.manualTitle) {
                    draft.title = headingOf(draft.content);
                    nameInput.value = draft.title;
                }
                refreshSummary();
            });
            toggle.addEventListener('click', () => {
                const shouldExpand = !draft.expanded;
                for (const entry of editorDrafts) entry.expanded = false;
                draft.expanded = shouldExpand;
                persistDrafts();
                renderEditorDrafts(shouldExpand ? draft.key : null);
            });
            remove.addEventListener('click', () => removeEditorDraft(draft.key));
        });
        updateEditorSaveLabel();

        if (focusKey) {
            const card = [...ui.draftList.querySelectorAll('.tv-draft-card')]
                .find(node => node.dataset.draftKey === focusKey);
            const input = card?.querySelector('.tv-content-input');
            // Focus synchronously while the tap is still active so mobile keyboards open reliably.
            try {
                input?.focus({ preventScroll: true });
            } catch {
                input?.focus();
            }
            requestAnimationFrame(() => {
                card?.scrollIntoView({ block: 'nearest' });
            });
        }
    }

    function addEditorDraft() {
        if (mode !== 'batch' || saving) return;
        if (editorDrafts.length >= MAX_BATCH_DRAFTS) {
            toast(`一次最多添加 ${MAX_BATCH_DRAFTS} 个输入框`, 'info');
            return;
        }
        for (const draft of editorDrafts) draft.expanded = false;
        const draft = makeEditorDraft();
        editorDrafts.push(draft);
        persistDrafts();
        renderEditorDrafts(draft.key);
    }

    function removeEditorDraft(key) {
        const index = editorDrafts.findIndex(draft => draft.key === key);
        if (index < 0 || saving) return;
        if (draftHasText(editorDrafts[index]) && !window.confirm('移除这一篇未保存的草稿？')) return;
        editorDrafts.splice(index, 1);
        if (!editorDrafts.length) editorDrafts.push(makeEditorDraft());
        if (!editorDrafts.some(draft => draft.expanded)) {
            editorDrafts[Math.min(index, editorDrafts.length - 1)].expanded = true;
        }
        const active = editorDrafts.find(draft => draft.expanded);
        persistDrafts();
        renderEditorDrafts(active?.key || null);
    }

    function clearEditor() {
        editingId = null;
        editorDrafts = [];
        ui.draftList?.replaceChildren();
        rememberEditor(false);
    }

    function leaveEditor() {
        if (saving) return false;
        if (editorDrafts.some(draftHasText) && !persistDrafts() &&
            !window.confirm('暂存失败，离开会丢失未保存的修改。仍要离开吗？')) return false;
        clearEditor();
        return true;
    }

    function cancelEditor() {
        if (leaveEditor()) showView('list');
    }

    // A normalized edit distance of at most 10%. Compare Unicode code points
    // (including emoji), not UTF-16 halves. The original content stays untouched.
    function comparableBody(content) {
        const original = content.trim();
        const body = original.replace(/^#{1,6}[ \t]+[^\r\n]*\r?\n/, '').trim() || original;
        return body.normalize('NFKC').replace(/\s+/g, '');
    }

    function similarBody(left, right) {
        const maxEdits = Math.floor(Math.max(left.length, right.length) / 10);
        if (!maxEdits || Math.abs(left.length - right.length) > maxEdits) return false;

        let start = 0;
        let m = left.length;
        let n = right.length;
        while (start < m && start < n && left[start] === right[start]) start++;
        while (start < m && start < n && left[m - 1] === right[n - 1]) { m--; n--; }
        m -= start;
        n -= start;
        if (Math.max(m, n) <= maxEdits) return true;

        // Banded Levenshtein: paths outside this diagonal strip already exceed
        // the threshold. Keep two rows and stop as soon as no path can qualify.
        let prev = new Uint32Array(n + 1);
        let curr = new Uint32Array(n + 1);
        const over = maxEdits + 1;
        for (let j = 0; j <= Math.min(n, maxEdits + 1); j++) prev[j] = j;
        for (let i = 1; i <= m; i++) {
            const lo = Math.max(1, i - maxEdits);
            const hi = Math.min(n, i + maxEdits);
            curr[lo - 1] = lo === 1 ? i : over;
            if (hi < n) curr[hi + 1] = over;
            let best = curr[lo - 1];
            for (let j = lo; j <= hi; j++) {
                const cost = left[start + i - 1] === right[start + j - 1] ? 0 : 1;
                curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
                best = Math.min(best, curr[j]);
            }
            if (best > maxEdits) return false;
            const swap = prev;
            prev = curr;
            curr = swap;
        }
        return prev[n] <= maxEdits;
    }

    function duplicateChecker(existing) {
        const seen = new Map();
        function add(item, seed = false) {
            const body = comparableBody(item.content);
            if (seen.has(body)) return seen.get(body).item;
            const chars = Array.from(body);
            if (!seed) {
                for (const previous of seen.values()) {
                    if (similarBody(chars, previous.chars)) return previous.item;
                }
            }
            seen.set(body, { item, chars });
            return null;
        }
        for (const item of existing) add(item, true);
        return add;
    }

    async function saveEditor(event, keepOpen = false) {
        event.preventDefault();
        if (saving || ui.editor.hidden) return;
        const valid = validEditorDrafts();
        if (!valid.length) {
            toast('还没有可以保存的正文呀', 'error');
            const first = editorDrafts[0];
            if (first) {
                for (const draft of editorDrafts) draft.expanded = draft === first;
                renderEditorDrafts(first.key);
            }
            return;
        }

        const old = editingId ? items.find(item => item.id === editingId) : null;
        if (editingId && !old) {
            toast('原篇目不存在，未保存修改', 'error');
            return;
        }
        const check = duplicateChecker(items.filter(x => x.id !== editingId));
        const repeated = [];
        for (const draft of valid) {
            const error = invalidLabels(parseLabels(draft.category));
            if (error) {
                for (const entry of editorDrafts) entry.expanded = entry === draft;
                renderEditorDrafts();
                toast(error, 'error');
                return;
            }
            const match = check(draft);
            if (match) repeated.push(match.title || '未命名小剧场');
        }
        if (repeated.length) {
            const names = repeated.slice(0, 3).join('、');
            if (!window.confirm(`发现 ${repeated.length} 篇正文相似度达到 90%，与「${names}」等篇目相似。仍要保存全部吗？取消会保留草稿。`)) return;
        }

        const baseTime = Date.now();
        const nextItems = valid.map((draft, index) => {
            const now = new Date(baseTime - index).toISOString();
            const tags = normalizeTags(draft.category);
            return {
                ...old,
                id: old?.id || draft.key,
                title: draft.title.trim() || '未命名小剧场',
                category: tags[0],
                tags,
                content: draft.content,
                played: old?.played === true,
                playedAt: old?.playedAt || null,
                createdAt: old?.createdAt || now,
                updatedAt: now,
            };
        });
        const skipped = editorDrafts.length - valid.length;
        saving = true;
        ui.menu.hidden = true;
        ui.editor.inert = true;
        ui.saveExit.disabled = ui.saveEdit.disabled = true;
        ui.saveEdit.textContent = '保存中…';
        try {
            await putItems(nextItems, !old);
        } catch (error) {
            console.error('[' + EXTENSION_ID + ']', error);
            toast('保存失败，原文仍在，请重试', 'error');
            return;
        } finally {
            saving = false;
            ui.editor.inert = false;
            ui.saveExit.disabled = ui.saveEdit.disabled = false;
            updateEditorSaveLabel();
        }

        const changed = new Set(nextItems.map(item => item.id));
        items = [...nextItems, ...items.filter(item => !changed.has(item.id))];
        rebuildSearchCache();
        refreshCategories();
        forgetDraft();
        draftError = false;
        if (keepOpen && mode === 'quick') {
            savedCount++;
            ui.count.textContent = items.length + ' 篇';
            const blank = makeEditorDraft();
            editorDrafts = [blank];
            updateEditorTitle();
            rememberEditor(true);
            renderEditorDrafts(blank.key);
            ui.editor.scrollTop = 0;
            toast('已收录，可以继续粘贴');
            return;
        }

        clearEditor();
        expandedId = old ? old.id : null;
        showView('list');
        requestAnimationFrame(() => {
            [...ui.list.querySelectorAll('.tv-row')]
                .find(row => row.dataset.id === nextItems[0].id)
                ?.scrollIntoView({ block: 'nearest' });
        });
        toast(old ? '修改已保存' : '已保存 ' + nextItems.length + ' 篇' +
            (skipped ? '，跳过 ' + skipped + ' 个空白' : ''));
    }

    function rebuildSearchCache() {
        searchCache.clear();
        for (const item of items) {
            searchCache.set(item.id, `${item.title}\n${getItemTags(item).join('\n')}\n${item.content}`.toLocaleLowerCase('zh-CN'));
        }
    }

    function setFilterOpen(open) {
        ui.filterBox.hidden = !open;
        ui.categoryFilter.setAttribute('aria-expanded', String(open));
        scheduleMobileSheetFit();
    }

    function updateFilterLabel() {
        const labels = categories.filter(t => selectedTags.has(tagKey(t)));
        ui.categoryFilter.textContent = labels.length > 1 ? '标签 · ' + labels.length : (labels[0] || '全部') + ' ▾';
        const title = labels.length ? '同时包含 ' + labels.join('、') : '按标签筛选';
        ui.categoryFilter.title = title;
        ui.categoryFilter.setAttribute('aria-label', title);
    }

    function applyFilters() {
        updateFilterLabel();
        visibleLimit = PAGE_SIZE;
        ui.list.scrollTop = 0;
        renderList();
    }

    function refreshCategories() {
        const known = new Map();
        for (const item of items) {
            for (const tag of getItemTags(item)) {
                if (!known.has(tagKey(tag))) known.set(tagKey(tag), tag);
            }
        }
        categories = [...known.values()].sort((a, b) => a.localeCompare(b, 'zh-CN'));
        for (const key of selectedTags) {
            if (!known.has(key)) selectedTags.delete(key);
        }
        updateFilterLabel();
        labelOptions(ui.filterTags, categories, tag => selectedTags.has(tagKey(tag)), tag => {
            const key = tagKey(tag);
            if (selectedTags.has(key)) selectedTags.delete(key);
            else selectedTags.add(key);
            applyFilters();
        });
    }

    function filteredItems() {
        const terms = ui.search.value.trim().toLocaleLowerCase('zh-CN').split(/\s+/);
        const required = [...selectedTags];
        const status = ui.statusFilter.value;
        return items
            .filter(item => {
                if (!required.length) return true;
                const keys = getItemTags(item).map(tagKey);
                return required.every(tag => keys.includes(tag));
            })
            .filter(item => status === 'favorite' ? item.favorite :
                !status || (status === 'played') === (item.played === true))
            .filter(item => terms.every(term => searchCache.get(item.id)?.includes(term)))
            .sort((a, b) => oldestFirst
                ? String(a.createdAt).localeCompare(String(b.createdAt))
                : String(b.updatedAt).localeCompare(String(a.updatedAt)));
    }

    function renderList() {
        if (!ui.list) return;
        const matches = filteredItems();
        const visible = matches.slice(0, visibleLimit);
        ui.count.textContent = matches.length === items.length
            ? `${items.length} 篇`
            : `${matches.length} / ${items.length} 篇`;
        ui.list.replaceChildren();

        if (!matches.length) {
            const empty = createElement('div', 'tv-empty');
            const face = createElement('div', 'tv-empty-face', '🎭');
            const text = createElement('div', 'tv-empty-text', items.length ? '没有找到匹配的小剧场' : '仓库还是空的，先放一篇进来吧');
            empty.append(face, text);
            ui.list.appendChild(empty);
            scheduleMobileSheetFit();
            return;
        }

        for (const item of visible) ui.list.appendChild(buildRow(item));
        if (visible.length < matches.length) {
            const more = makeButton(`再显示 ${Math.min(PAGE_SIZE, matches.length - visible.length)} 篇`, '继续加载', 'tv-load-more');
            more.addEventListener('click', () => {
                visibleLimit += PAGE_SIZE;
                renderList();
            });
            ui.list.appendChild(more);
        }
        scheduleMobileSheetFit();
    }

    function scheduleMobileSheetFit() {
        cancelAnimationFrame(mobileFitFrame);
        mobileFitFrame = requestAnimationFrame(() => {
            mobileFitFrame = null;
            fitMobileSheetToRows();
        });
    }

    function cssPixels(value) {
        const number = Number.parseFloat(value);
        return Number.isFinite(number) ? number : 0;
    }

    function mobileViewportSize() {
        return {
            width: globalThis.visualViewport?.width || globalThis.innerWidth || 0,
            height: globalThis.visualViewport?.height || globalThis.innerHeight || 0,
        };
    }

    function mobileOffsetLimits() {
        const viewport = mobileViewportSize();
        const rect = ui.sheet?.getBoundingClientRect();
        if (!rect || !viewport.width || !viewport.height) return { x: 0, y: 0 };
        return {
            x: Math.max(0, (viewport.width - rect.width) / 2 - MOBILE_EDGE_GAP),
            y: Math.max(0, (viewport.height - rect.height) / 2 - MOBILE_EDGE_GAP),
        };
    }

    function clampMobileOffset(x, y) {
        const limits = mobileOffsetLimits();
        return {
            x: Math.min(limits.x, Math.max(-limits.x, x)),
            y: Math.min(limits.y, Math.max(-limits.y, y)),
        };
    }

    function setMobileOffset(x, y) {
        const offset = clampMobileOffset(x, y);
        ui.sheet.style.setProperty('--tv-mobile-offset-x', `${Math.round(offset.x)}px`);
        ui.sheet.style.setProperty('--tv-mobile-offset-y', `${Math.round(offset.y)}px`);
        return offset;
    }

    function currentMobileOffset() {
        const style = getComputedStyle(ui.sheet);
        return {
            x: cssPixels(style.getPropertyValue('--tv-mobile-offset-x')),
            y: cssPixels(style.getPropertyValue('--tv-mobile-offset-y')),
        };
    }

    function applyMobilePosition() {
        if (!ui.sheet || sheetDrag?.active) return;
        const mobileLayout = globalThis.matchMedia?.('(max-width: 767px)');
        if (!mobileLayout?.matches) {
            ui.sheet.style.removeProperty('--tv-mobile-offset-x');
            ui.sheet.style.removeProperty('--tv-mobile-offset-y');
            return;
        }
        if (!mobilePosition) {
            setMobileOffset(0, 0);
            return;
        }
        const viewport = mobileViewportSize();
        setMobileOffset(
            (mobilePosition.x - 0.5) * viewport.width,
            (mobilePosition.y - 0.5) * viewport.height,
        );
    }

    function rememberCurrentMobilePosition() {
        const viewport = mobileViewportSize();
        const offset = currentMobileOffset();
        if (!viewport.width || !viewport.height) return;
        mobilePosition = {
            x: Math.min(1, Math.max(0, 0.5 + offset.x / viewport.width)),
            y: Math.min(1, Math.max(0, 0.5 + offset.y / viewport.height)),
        };
        saveMobilePosition();
    }

    function resetMobilePosition() {
        mobilePosition = null;
        saveMobilePosition();
        setMobileOffset(0, 0);
        toast('已恢复居中', 'info');
    }

    function setupMobileSheetDrag(handle) {
        let holdTimer = null;
        let lastTapAt = 0;

        const clearHold = () => {
            clearTimeout(holdTimer);
            holdTimer = null;
        };

        const activateDrag = pointerId => {
            if (!sheetDrag || sheetDrag.pointerId !== pointerId || sheetDrag.active) return;
            sheetDrag.active = true;
            ui.sheet.classList.add('is-positioning');
            handle.classList.add('is-dragging');
            globalThis.navigator?.vibrate?.(18);
        };

        const finishDrag = event => {
            clearHold();
            if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
            const wasActive = sheetDrag.active;
            sheetDrag = null;
            ui.sheet.classList.remove('is-positioning');
            handle.classList.remove('is-dragging');
            if (wasActive) {
                rememberCurrentMobilePosition();
                toast('位置已固定', 'info');
                event.preventDefault();
                lastTapAt = 0;
            } else {
                const now = Date.now();
                if (now - lastTapAt < 360) {
                    lastTapAt = 0;
                    resetMobilePosition();
                } else {
                    lastTapAt = now;
                }
            }
        };

        handle.addEventListener('pointerdown', event => {
            if (event.button !== undefined && event.button !== 0) return;
            if (!globalThis.matchMedia?.('(max-width: 767px)')?.matches) return;
            clearHold();
            const startOffset = currentMobileOffset();
            sheetDrag = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                offsetX: startOffset.x,
                offsetY: startOffset.y,
                active: false,
            };
            holdTimer = setTimeout(() => activateDrag(event.pointerId), DRAG_HOLD_MS);
        });

        document.addEventListener('pointermove', event => {
            if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
            const deltaX = event.clientX - sheetDrag.startX;
            const deltaY = event.clientY - sheetDrag.startY;
            if (!sheetDrag.active && Math.hypot(deltaX, deltaY) >= DRAG_START_DISTANCE) {
                clearHold();
                activateDrag(event.pointerId);
            }
            if (!sheetDrag.active) return;
            setMobileOffset(sheetDrag.offsetX + deltaX, sheetDrag.offsetY + deltaY);
            event.preventDefault();
        }, { passive: false, capture: true });

        document.addEventListener('pointerup', finishDrag, { capture: true });
        document.addEventListener('pointercancel', finishDrag, { capture: true });
        handle.addEventListener('contextmenu', event => event.preventDefault());
        handle.addEventListener('keydown', event => {
            if (event.key !== 'Home' && event.key !== 'Enter') return;
            event.preventDefault();
            resetMobilePosition();
        });
    }

    function fitMobileSheetToRows() {
        if (!ui.sheet || !ui.main || !ui.list) return;
        const mobileLayout = globalThis.matchMedia?.('(max-width: 767px)');
        if (!mobileLayout?.matches) {
            ui.sheet.style.removeProperty('--tv-mobile-sheet-height');
            delete ui.sheet.dataset.visibleRows;
            return;
        }
        if (ui.list.hidden) return;

        const compactRows = [...ui.list.querySelectorAll('.tv-row:not(.is-expanded)')].slice(0, MOBILE_TARGET_ROWS);
        if (compactRows.length) {
            const heights = compactRows
                .map(row => {
                    const style = getComputedStyle(row);
                    return row.getBoundingClientRect().height
                        + cssPixels(style.marginTop)
                        + cssPixels(style.marginBottom);
                })
                .filter(height => height > 40)
                .sort((left, right) => left - right);
            if (heights.length) compactRowOuterHeight = heights[Math.floor(heights.length / 2)];
        }

        const sheetRect = ui.sheet.getBoundingClientRect();
        const mainRect = ui.main.getBoundingClientRect();
        if (!sheetRect.height || !mainRect.height) return;

        const mainStyle = getComputedStyle(ui.main);
        const listStyle = getComputedStyle(ui.list);
        const fixedHeight = sheetRect.height - mainRect.height;
        const listStart = cssPixels(mainStyle.borderTopWidth)
            + cssPixels(mainStyle.borderBottomWidth)
            + cssPixels(listStyle.paddingTop);
        const chromeHeight = fixedHeight + listStart;
        const viewportHeight = globalThis.visualViewport?.height || globalThis.innerHeight || sheetRect.height;
        const availableHeight = Math.max(0, viewportHeight - 24);
        const fiveRowHeight = chromeHeight + compactRowOuterHeight * MOBILE_TARGET_ROWS;
        const visibleRows = fiveRowHeight <= availableHeight + 1
            ? MOBILE_TARGET_ROWS
            : MOBILE_FALLBACK_ROWS;
        const targetHeight = Math.min(
            availableHeight,
            Math.ceil(chromeHeight + compactRowOuterHeight * visibleRows),
        );

        ui.sheet.style.setProperty('--tv-mobile-sheet-height', `${targetHeight}px`);
        ui.sheet.dataset.visibleRows = String(visibleRows);
        applyMobilePosition();
    }

    // These transformations affect the reading view only. Editing, insertion,
    // backup and search always use the full original content.
    function displayBody(item) {
        const text = item.content;
        const first = text.trimStart().match(/^([^\r\n]+)\r?\n([\s\S]*)$/);
        if (!first || !first[2].trim()) return text;
        const title = first[1].replace(/^#{1,6}\s*/, '').replace(/\s+#+$/, '').trim();
        return title === item.title.trim() ? first[2].trimStart() : text;
    }

    function previewOf(content) {
        // Remove only leading boilerplate, never sentences in the middle of a scene.
        let text = content.trimStart().replace(/^#{1,6}[ \t]+[^\r\n]*\r?\n/, '');
        const prefix = /^(?:暂停(?:当前|现在的)?(?:正文|主线|剧情|故事|对话|角色扮演){1,3}|(?:现在|请|接下来)?(?:为我|给我)?(?:生成|撰写|写|创作|输出)(?:一[篇个段则])?(?:独立于正文的?|不计入正文(?:剧情)?的?|独立的?)?(?:番外(?:故事|篇)?(?:小剧场)?|小剧场)|(?:进入|开启)\s*(?:if\s*线|小剧场)|(?:不允许|禁止|请勿|不要)(?:输出|生成)[^。！？\n]{0,70}(?:任何内容|其他内容|额外内容)|在这个番外里)[，。！：、,.!:;；\s]*/i;
        for (let i = 0; i < 12; i++) {
            const before = text;
            text = text.replace(/^\s*>\s*(?:比较)?适合[^\n]{0,80}\n/, '')
                .replace(/^[\s>`$]+/, '').replace(prefix, '');
            if (before === text) break;
        }
        return Array.from(text.slice(0, 600).replace(/\s+/g, ' ').trim()).slice(0, 180).join('');
    }

    function buildRow(item) {
        const row = createElement('article', 'tv-row');
        row.dataset.id = item.id;
        row.classList.add(item.played === true ? 'is-played-item' : 'is-unplayed-item');
        const isExpanded = expandedId === item.id;
        if (isExpanded) row.classList.add('is-expanded');
        const open = makeButton('', `查看 ${item.title}`, 'tv-row-main');
        open.setAttribute('aria-expanded', String(isExpanded));
        const heading = createElement('span', 'tv-row-heading');
        const name = createElement('span', 'tv-row-name', item.title);
        const meta = createElement('span', 'tv-row-meta');
        const tags = getItemTags(item);
        const category = createElement('span', 'tv-row-category', tags[0]);
        applyTagColor(category, tags[0]);
        const tagMore = tags.length > 1
            ? createElement('span', 'tv-row-tag-more', `+${tags.length - 1}`)
            : null;
        if (tagMore) {
            tagMore.title = tags.slice(1).join('、');
            meta.classList.add('has-more-tags');
        }
        const playState = createElement(
            'span',
            `tv-row-play-state ${item.played === true ? 'is-played' : 'is-unplayed'}`,
            item.played === true ? '✓ 已玩' : '○ 未玩',
        );
        const details = createElement('span', 'tv-row-details', `${formatDate(item.updatedAt)} · ${item.content.length} 字`);
        meta.append(category);
        if (tagMore) meta.append(tagMore);
        meta.append(playState, details);
        const displayed = displayBody(item);
        const preview = createElement('span', 'tv-row-preview', previewOf(displayed));
        heading.append(name, meta, preview);
        const chevron = createElement('span', 'tv-row-chevron', '⌄');
        open.append(heading, chevron);
        const insert = makeButton('插入', `将 ${item.title} 插入输入框`, 'tv-row-insert');

        const body = createElement('div', 'tv-row-body');
        body.hidden = !isExpanded;
        const allTags = createElement('div', 'tv-row-all-tags');
        if (tags.length <= 1) allTags.hidden = true;
        for (const tag of tags) {
            const tagNode = createElement('span', 'tv-row-full-tag', tag);
            applyTagColor(tagNode, tag);
            allTags.appendChild(tagNode);
        }
        const content = createElement('pre', 'tv-row-content', displayed);
        const actions = createElement('div', 'tv-row-body-actions');
        const togglePlayed = makeButton(
            item.played === true ? '改回没玩过' : '标记为玩过',
            item.played === true ? '将这个小剧场改回没玩过' : '将这个小剧场标记为玩过',
            `tv-button tv-played-toggle${item.played === true ? ' is-played' : ''}`,
        );
        const edit = makeButton('编辑', '编辑小剧场', 'tv-button tv-muted');
        const remove = makeButton('删除', '删除小剧场', 'tv-button tv-danger');
        const favorite = makeButton(item.favorite ? '★' : '☆', item.favorite ? '取消收藏' : '收藏', 'tv-button tv-muted');
        favorite.setAttribute('aria-pressed', String(Boolean(item.favorite)));
        actions.append(togglePlayed, favorite, edit, remove);
        body.append(allTags, content, actions);

        row.append(open, insert, body);
        open.addEventListener('click', () => toggleExpandedRow(row, item.id));
        insert.addEventListener('click', () => insertIntoPrompt(item.content, insert, item.title));
        togglePlayed.addEventListener('click', () => void toggleState(item, row, 'played'));
        favorite.addEventListener('click', () => void toggleState(item, row, 'favorite'));
        edit.addEventListener('click', () => openEditor(item));
        remove.addEventListener('click', () => void deleteScene(item));
        return row;
    }

    async function toggleState(item, row, field) {
        if (saving || loading || pendingInsertTimer) return;
        saving = true;
        const played = item.played !== true;
        const listScrollTop = ui.list?.scrollTop || 0;
        const rowTop = row?.getBoundingClientRect().top ?? null;
        const contentScrollTop = row?.querySelector('.tv-row-content')?.scrollTop || 0;
        try {
            const updated = field === 'favorite'
                ? { ...item, favorite: !item.favorite }
                : { ...item, played, playedAt: played ? new Date().toISOString() : null };
            await putItem(updated);
            Object.assign(item, updated);
            renderList();
            const nextRow = [...ui.list.querySelectorAll('.tv-row')]
                .find(candidate => candidate.dataset.id === item.id);
            if (nextRow && rowTop !== null) {
                // Re-rendering should not move the card the user just acted on.
                ui.list.scrollTop += nextRow.getBoundingClientRect().top - rowTop;
                const nextContent = nextRow.querySelector('.tv-row-content');
                if (nextContent) nextContent.scrollTop = contentScrollTop;
            } else {
                // The card can disappear under a status filter; keep the list itself in place.
                ui.list.scrollTop = listScrollTop;
            }
            toast(field === 'favorite' ? (item.favorite ? '已收藏' : '已取消收藏')
                : (played ? '已经标记为玩过' : '已经改回没玩过'));
        } catch (error) {
            console.error(`[${EXTENSION_ID}]`, error);
            toast('状态保存失败', 'error');
        } finally {
            saving = false;
        }
    }

    function setRowExpanded(row, expanded) {
        row.classList.toggle('is-expanded', expanded);
        const button = row.querySelector('.tv-row-main');
        const body = row.querySelector('.tv-row-body');
        button?.setAttribute('aria-expanded', String(expanded));
        if (body) body.hidden = !expanded;
    }

    function toggleExpandedRow(row, id) {
        const shouldExpand = !row.classList.contains('is-expanded');
        const previous = ui.list.querySelector('.tv-row.is-expanded');
        if (previous && previous !== row) setRowExpanded(previous, false);
        setRowExpanded(row, shouldExpand);
        expandedId = shouldExpand ? id : null;

        if (shouldExpand) {
            requestAnimationFrame(() => row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
        }
    }

    function insertIntoPrompt(content, button, title) {
        if (pendingInsertTimer || saving || loading) return;
        const textarea = document.querySelector('#send_textarea')
            || document.querySelector('#send_form textarea')
            || document.querySelector('textarea[name="prompt"]');
        if (!textarea) {
            toast('没有找到酒馆输入框', 'error');
            return;
        }

        const current = textarea.value || '';
        const start = Number.isInteger(textarea.selectionStart) ? textarea.selectionStart : current.length;
        const end = Number.isInteger(textarea.selectionEnd) ? textarea.selectionEnd : start;
        const before = current.slice(0, start);
        const after = current.slice(end);
        const leftGap = before && !before.endsWith('\n') ? '\n\n' : '';
        const rightGap = after && !after.startsWith('\n') ? '\n\n' : '';
        textarea.value = `${before}${leftGap}${content}${rightGap}${after}`;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        const caret = before.length + leftGap.length + content.length;
        textarea.setSelectionRange?.(caret, caret);

        // A companion can match this local hint to the exact text when sent.
        // Do not change the prompt or include the vault record in the event.
        if (title?.trim() && title.trim() !== '未命名小剧场') {
            textarea.dispatchEvent(new CustomEvent('theatre-vault:inserted', {
                bubbles: true,
                detail: { title: title.trim() },
            }));
        }

        if (button) {
            button.disabled = true;
            button.classList.add('is-success');
            button.textContent = '已插入 ✓';
        }
        toast('已经放进输入框啦');
        pendingInsertTimer = setTimeout(() => {
            pendingInsertTimer = null;
            closeVault();
            setTimeout(() => textarea.focus(), CLOSE_ANIMATION_MS);
        }, INSERT_FEEDBACK_MS);
    }

    async function deleteScene(item) {
        if (saving || loading || pendingInsertTimer || !window.confirm(`确定删除“${item.title}”及其编辑草稿吗？`)) return;
        saving = true;
        try {
            await removeItem(item.id);
            lastDeleted = item;
            items = items.filter(entry => entry.id !== item.id);
            rebuildSearchCache();
            if (expandedId === item.id) expandedId = null;
            refreshCategories();
            showView('list');
            try {
                localStorage.removeItem(DRAFT_PREFIX + 'edit:' + item.id);
                toast('已删除，可在 ⋯ 中撤销');
            } catch {
                toast('已删除，编辑草稿未能清除', 'error');
            }
        } catch (error) {
            console.error(`[${EXTENSION_ID}]`, error);
            toast('删除失败', 'error');
        } finally {
            saving = false;
        }
    }

    async function undoDelete() {
        if (saving || !lastDeleted || !ui.editor.hidden) return;
        saving = true;
        try {
            const restored = lastDeleted;
            if (items.some(item => item.id === restored.id)) {
                toast('已有同编号篇目，未覆盖', 'error');
                return;
            }
            await putItems([restored], true);
            items.push(restored);
            lastDeleted = null;
            rebuildSearchCache();
            refreshCategories();
            renderList();
            toast('已撤销删除');
        } catch (error) {
            console.error(error);
            toast('恢复失败，请重试', 'error');
        } finally {
            saving = false;
        }
    }

    function exportBackup() {
        const payload = {
            type: 'sillytavern-theatre-vault',
            version: 2,
            exportedAt: new Date().toISOString(),
            items: items.map(item => {
                const tags = getItemTags(item);
                return { ...item, category: tags[0], tags };
            }),
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
        const link = document.createElement('a');
        const date = new Date().toISOString().slice(0, 10);
        link.href = URL.createObjectURL(blob);
        link.download = `小剧场仓库备份_${date}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        toast(`已导出 ${items.length} 篇`);
    }

    async function importBackup(event) {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file || saving || !ui.editor.hidden) return;
        saving = true;
        try {
            const parsed = JSON.parse(await file.text());
            const incoming = Array.isArray(parsed) ? parsed : parsed.items;
            if (!Array.isArray(incoming)) throw new Error('Invalid backup');
            const incomingItems = [];
            const check = duplicateChecker(items);
            const usedIds = new Set(items.map(item => item.id));
            let duplicates = 0;
            let processed = 0;
            for (const raw of incoming) {
                // Give the mobile UI a chance to repaint during a large restore.
                if (++processed % 20 === 0) await new Promise(resolve => setTimeout(resolve, 0));
                if (!raw || typeof raw.content !== 'string' || !raw.content.trim()) continue;
                if (check(raw)) {
                    duplicates++;
                    continue;
                }
                // A different scene can share an ID with an older backup.
                // Give it a new ID instead of overwriting the current copy.
                const id = typeof raw.id === 'string' && raw.id && !usedIds.has(raw.id) ? raw.id : makeId();
                usedIds.add(id);
                const now = new Date().toISOString();
                const tags = normalizeTags(raw.tags, raw.category || '未分类');
                incomingItems.push({
                    id,
                    title: String(raw.title || '未命名小剧场').slice(0, 120),
                    category: tags[0],
                    tags,
                    content: raw.content,
                    favorite: raw.favorite === true,
                    played: raw.played === true,
                    playedAt: raw.played === true && raw.playedAt ? raw.playedAt : null,
                    createdAt: raw.createdAt || now,
                    updatedAt: raw.updatedAt || now,
                });
            }
            await putItems(incomingItems, true);
            const byId = new Map(items.map(item => [item.id, item]));
            for (const item of incomingItems) byId.set(item.id, item);
            items = [...byId.values()];
            rebuildSearchCache();
            refreshCategories();
            visibleLimit = PAGE_SIZE;
            showView('list');
            const invalid = incoming.length - incomingItems.length - duplicates;
            toast(`导入 ${incomingItems.length} 篇，跳过 ${duplicates} 篇相似` + (invalid ? `、${invalid} 篇无效` : ''));
        } catch (error) {
            console.error(`[${EXTENSION_ID}]`, error);
            toast('导入失败，请检查备份文件和浏览器存储空间', 'error');
        } finally {
            saving = false;
        }
    }

    function initialize() {
        buildUi();
        document.addEventListener('click', handleLauncherActivation, true);
        if (!ensureLauncher()) {
            const observer = new MutationObserver(() => {
                if (ensureLauncher()) observer.disconnect();
            });
            observer.observe(document.body, { childList: true, subtree: true });
            setTimeout(() => observer.disconnect(), 30000);
        }
        console.info(`[${EXTENSION_ID}] ready v0.7.2`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    } else {
        initialize();
    }
})();
