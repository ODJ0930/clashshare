/*
 * ClashShare 浏览器 UI 基础设施：统一请求实例、toast、对话框、模态框管理、
 * 事件委托（替代内联 on* 属性）以及列表加载/错误/空状态。
 * 挂载为 window.ClashShareUI，依赖 window.ClashShareCore。
 */
(function () {
    'use strict';

    const core = window.ClashShareCore;
    const { withBusy, parseArgs, isAbortError } = core;

    // ------------------------------------------------------------------ 请求

    function csrfToken() {
        return document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
    }

    const api = core.createApi({
        getCsrfToken: csrfToken,
        onUnauthorized: () => {
            if (!/\/login(?:[?#]|$)/.test(location.pathname)) location.href = '/login';
        }
    });

    // ------------------------------------------------------------------ 工具

    function el(tag, props = {}, children = []) {
        const node = document.createElement(tag);
        Object.entries(props).forEach(([key, value]) => {
            if (value === undefined || value === null || value === false) return;
            if (key === 'className') node.className = value;
            else if (key === 'text') node.textContent = value;
            else if (key === 'style') Object.assign(node.style, value);
            else if (key === 'dataset') Object.assign(node.dataset, value);
            else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
            else if (!key.includes('-') && key in node) node[key] = value;
            else node.setAttribute(key, value === true ? '' : value);
        });
        (Array.isArray(children) ? children : [children]).forEach(child => {
            if (child === null || child === undefined || child === false) return;
            node.append(child instanceof Node ? child : document.createTextNode(String(child)));
        });
        return node;
    }

    /** 显示/隐藏元素：只切换 hidden 属性（全局样式 [hidden] { display: none !important } 保证生效）。 */
    function setVisible(node, visible) {
        if (!node) return;
        node.hidden = !visible;
    }

    /** 静态图标（renderers.js 加载后可用；之前调用返回空字符串）。 */
    function iconHtml(name) {
        return window.ClashShareRenderers?.icon(name) || '';
    }

    let uidCounter = 0;
    function uid(prefix = 'cs') {
        uidCounter += 1;
        return `${prefix}-${uidCounter}`;
    }

    /** 将 .form-group 中未关联的 <label> 与组内第一个控件关联（for/id）。 */
    function linkLabels(rootNode = document) {
        rootNode.querySelectorAll('.form-group').forEach(group => {
            const label = group.querySelector(':scope > label');
            if (!label || label.htmlFor || label.querySelector('input, select, textarea')) return;
            const control = group.querySelector('input:not([type="hidden"]), select, textarea');
            if (!control || label.contains(control)) return;
            if (!control.id) control.id = uid('field');
            label.htmlFor = control.id;
        });
    }

    function focusKey(node) {
        if (!node || node.nodeType !== 1) return null;
        if (node.id) return `#${node.id}`;
        if (node.dataset?.action) return `action:${node.dataset.action}|${node.dataset.args || ''}`;
        return null;
    }

    /** 替换容器内容，并在焦点位于其中时把焦点还原到等价元素上。 */
    function setHtmlPreservingFocus(container, html) {
        const active = document.activeElement;
        const key = active && container.contains(active) ? focusKey(active) : null;
        container.innerHTML = html;
        if (!key) return;
        const next = Array.from(container.querySelectorAll('[id], [data-action]')).find(node => focusKey(node) === key);
        if (next) next.focus({ preventScroll: true });
    }

    // ------------------------------------------------------------------ toast

    let toastRegion = null;

    function ensureToastRegion() {
        if (toastRegion && document.body.contains(toastRegion)) return toastRegion;
        toastRegion = el('div', { className: 'toast-region', 'aria-live': 'polite' });
        document.body.append(toastRegion);
        return toastRegion;
    }

    /**
     * 显示 toast。type: success | error | warning | info。
     * action: { label, onClick } 可选操作按钮。
     */
    function toast(message, type = 'info', { action, duration } = {}) {
        const region = ensureToastRegion();
        const isError = type === 'error';
        const kind = ['success', 'error', 'warning', 'info'].includes(type) ? type : 'info';
        const item = el('div', {
            className: `toast toast-${kind}`,
            role: isError || kind === 'warning' ? 'alert' : 'status'
        });
        const glyph = el('span', { className: 'toast-icon', 'aria-hidden': 'true' });
        glyph.innerHTML = iconHtml({ success: 'circle-check', error: 'circle-x', warning: 'triangle-alert', info: 'info' }[kind]);
        const text = el('span', { className: 'toast-message', text: String(message || '') });
        item.append(glyph, text);
        if (action) {
            item.append(el('button', {
                type: 'button', className: 'btn btn-secondary btn-xs toast-action', text: action.label,
                onclick: () => { action.onClick(); dismiss(); }
            }));
        }
        const closeButton = el('button', {
            type: 'button', className: 'toast-close', 'aria-label': '关闭提示', title: '关闭提示'
        });
        closeButton.innerHTML = iconHtml('x') || '×';
        item.append(closeButton);
        let timer = null;
        function dismiss() {
            clearTimeout(timer);
            item.remove();
        }
        closeButton.addEventListener('click', dismiss);
        region.append(item);
        const ttl = duration ?? (action ? 0 : (isError ? 8000 : 4000));
        if (ttl > 0) timer = setTimeout(dismiss, ttl);
        return dismiss;
    }

    const notify = {
        success: (message, options) => toast(message, 'success', options),
        error: (message, options) => toast(message, 'error', options),
        warning: (message, options) => toast(message, 'warning', options),
        info: (message, options) => toast(message, 'info', options)
    };

    /** 校验类提示：显示警告 toast，返回 undefined 便于 `return warn(...)`。 */
    function warn(message) {
        notify.warning(message);
        return undefined;
    }

    /** 统一错误上报：忽略中止和已跳转登录的错误；CSRF 失效时提供刷新按钮。 */
    function reportError(error, prefix = '') {
        if (!error || isAbortError(error) || error.code === 'unauthorized') return;
        if (error.code === 'csrf') {
            notify.error(error.message || '页面已过期，请刷新后重试', {
                action: { label: '刷新页面', onClick: () => location.reload() }
            });
            return;
        }
        const message = error.message || String(error);
        notify.error(prefix ? `${prefix}：${message}` : message);
        if (!(error instanceof core.ApiError)) console.error(error);
    }

    /** 若响应中带有 warning 字段则以 toast 显示。 */
    function showResponseWarning(data) {
        if (data && data.warning) notify.warning(String(data.warning));
    }

    // ------------------------------------------------------------------ 模态框

    const modalStack = [];
    let lastTrigger = null;
    const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    function resolveModal(target) {
        if (!target) return null;
        if (typeof target === 'string') return document.getElementById(target);
        return target.closest ? target.closest('.modal') : null;
    }

    function syncInert() {
        const top = modalStack[modalStack.length - 1];
        document.querySelectorAll('body > :not(.modal):not(.toast-region):not(script)').forEach(node => {
            node.inert = Boolean(top);
        });
        modalStack.forEach(modal => { modal.inert = modal !== top; });
    }

    function focusInitial(modal) {
        const content = modal.querySelector('.modal-content') || modal;
        const preferred = content.querySelector('[autofocus], .modal-body input:not([type="hidden"]):not([disabled]), .modal-body select, .modal-body textarea');
        const target = preferred || content.querySelector(FOCUSABLE) || content;
        if (target === content && !content.hasAttribute('tabindex')) content.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
    }

    function openModal(target) {
        const modal = resolveModal(target);
        if (!modal) return null;
        if (!modalStack.includes(modal)) {
            const active = document.activeElement;
            modal._restoreFocus = active && active !== document.body ? active : lastTrigger;
            modalStack.push(modal);
        }
        delete modal.dataset.dirty;
        modal.classList.add('is-open');
        modal.setAttribute('aria-hidden', 'false');
        syncInert();
        linkLabels(modal);
        focusInitial(modal);
        return modal;
    }

    function closeModal(target) {
        const modal = resolveModal(target);
        if (!modal) return;
        const index = modalStack.indexOf(modal);
        if (index !== -1) modalStack.splice(index, 1);
        modal.classList.remove('is-open');
        modal.setAttribute('aria-hidden', 'true');
        modal.inert = false;
        delete modal.dataset.dirty;
        syncInert();
        const restore = modal._restoreFocus;
        modal._restoreFocus = null;
        restoreFocus(restore);
        if (typeof modal._onClose === 'function') modal._onClose();
    }

    /** 关闭弹窗后把焦点还给触发元素；若触发按钮仍处于忙碌（禁用）状态则稍后重试。 */
    function restoreFocus(target, attempts = 40) {
        if (!target || !document.contains(target) || typeof target.focus !== 'function') return;
        const top = modalStack[modalStack.length - 1];
        if (top && !top.contains(target)) return;
        if (target.disabled && attempts > 0) {
            setTimeout(() => restoreFocus(target, attempts - 1), 50);
            return;
        }
        target.focus({ preventScroll: true });
    }

    function isModalDirty(modal) {
        return modal?.dataset.dirty === '1';
    }

    /** 弹窗内的修改已保存（但弹窗保持打开）时调用，避免关闭时误报未保存。 */
    function markModalClean(target) {
        const modal = resolveModal(target);
        if (modal) delete modal.dataset.dirty;
    }

    /** 关闭请求（遮罩、Esc、关闭/取消按钮）：存在未保存的修改时先确认。 */
    async function requestCloseModal(target) {
        const modal = resolveModal(target);
        if (!modal) return false;
        if (modal.dataset.transient === '1') {
            if (typeof modal._cancel === 'function') modal._cancel();
            else closeModal(modal);
            return true;
        }
        if (isModalDirty(modal)) {
            const ok = await confirmDialog({
                title: '放弃未保存的修改？',
                message: '当前窗口中有尚未保存的内容，关闭后这些修改将丢失。',
                confirmText: '放弃修改',
                cancelText: '继续编辑',
                danger: true
            });
            if (!ok) return false;
        }
        closeModal(modal);
        return true;
    }

    function topModal() {
        return modalStack[modalStack.length - 1] || null;
    }

    let backdropPointerTarget = null;
    document.addEventListener('mousedown', event => { backdropPointerTarget = event.target; }, true);
    document.addEventListener('click', event => {
        const modal = topModal();
        if (modal && event.target === modal && backdropPointerTarget === modal) {
            requestCloseModal(modal);
        }
    });

    document.addEventListener('keydown', event => {
        const modal = topModal();
        if (!modal) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            requestCloseModal(modal);
            return;
        }
        if (event.key !== 'Tab') return;
        const focusables = Array.from(modal.querySelectorAll(FOCUSABLE))
            .filter(node => node.offsetParent !== null || node === document.activeElement);
        if (!focusables.length) {
            event.preventDefault();
            return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
            event.preventDefault();
            first.focus();
        }
    });

    function markDirty(event) {
        const modal = event.target.closest?.('.modal');
        if (modal && modalStack.includes(modal) && modal.dataset.transient !== '1'
            && !event.target.closest('[data-dirty-ignore]')) {
            modal.dataset.dirty = '1';
        }
    }
    document.addEventListener('input', markDirty, true);
    document.addEventListener('change', markDirty, true);

    // ------------------------------------------------------------------ 对话框

    function buildDialog({ title, message, role = 'dialog', body, confirmText, cancelText, danger }) {
        const titleId = uid('dialog-title');
        const messageId = uid('dialog-message');
        const confirmButton = el('button', {
            type: 'button', className: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: confirmText || '确定'
        });
        const cancelButton = cancelText === null ? null : el('button', {
            type: 'button', className: 'btn btn-secondary', text: cancelText || '取消'
        });
        const closeButton = el('button', { type: 'button', className: 'btn-icon modal-close', 'aria-label': '关闭', title: '关闭' });
        closeButton.innerHTML = iconHtml('x') || '×';
        const content = el('div', {
            className: 'modal-content ui-dialog-content', role, 'aria-modal': 'true', 'aria-labelledby': titleId,
            'aria-describedby': message ? messageId : null
        }, [
            el('div', { className: 'modal-header' }, [el('h2', { id: titleId, text: title || '提示' }), closeButton]),
            el('div', { className: 'modal-body' }, [
                message ? el('p', { id: messageId, className: 'ui-dialog-message', text: message }) : null,
                body || null
            ]),
            el('div', { className: 'modal-footer' }, [cancelButton, confirmButton])
        ]);
        const modal = el('div', { className: 'modal ui-dialog', dataset: { transient: '1' } }, [content]);
        return { modal, confirmButton, cancelButton, closeButton };
    }

    function runDialog(parts, { getValue = () => true, cancelValue = false, validate } = {}) {
        const { modal, confirmButton, cancelButton, closeButton } = parts;
        return new Promise(resolve => {
            let settled = false;
            function finish(value) {
                if (settled) return;
                settled = true;
                closeModal(modal);
                modal.remove();
                resolve(value);
            }
            modal._cancel = () => finish(cancelValue);
            confirmButton.addEventListener('click', () => {
                const value = getValue();
                if (validate) {
                    const error = validate(value);
                    if (error) {
                        warn(error);
                        return;
                    }
                }
                finish(value);
            });
            cancelButton?.addEventListener('click', () => finish(cancelValue));
            closeButton.addEventListener('click', () => finish(cancelValue));
            document.body.append(modal);
            openModal(modal);
            if (!modal.querySelector('.modal-body input, .modal-body textarea')) confirmButton.focus();
        });
    }

    /** Promise 版确认框，替代浏览器原生确认框。 */
    function confirmDialog({ title = '请确认', message = '', confirmText = '确定', cancelText = '取消', danger = false } = {}) {
        return runDialog(buildDialog({ title, message, role: 'alertdialog', confirmText, cancelText, danger }));
    }

    /** Promise 版输入框，替代浏览器原生输入框。取消返回 null。 */
    function promptDialog({ title = '请输入', message = '', label = '', value = '', type = 'text', placeholder = '', confirmText = '确定', validate, min, max } = {}) {
        const inputId = uid('dialog-input');
        const input = el('input', { id: inputId, type, value: String(value ?? ''), placeholder, min, max });
        const group = el('div', { className: 'form-group' }, [
            label ? el('label', { htmlFor: inputId, text: label }) : null,
            input
        ]);
        const parts = buildDialog({ title, message, body: group, confirmText });
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                parts.confirmButton.click();
            }
        });
        const promise = runDialog(parts, { getValue: () => input.value, cancelValue: null, validate });
        input.select();
        return promise;
    }

    /** 显示一段可复制文本（剪贴板不可用时的降级方案）。 */
    function showTextDialog({ title = '复制内容', message = '', text = '' } = {}) {
        const areaId = uid('dialog-text');
        const area = el('textarea', { id: areaId, readOnly: true, rows: 4, value: text, className: 'ui-dialog-text' });
        const group = el('div', { className: 'form-group' }, [el('label', { htmlFor: areaId, text: '内容' }), area]);
        const promise = runDialog(buildDialog({ title, message, body: group, confirmText: '关闭', cancelText: null }));
        area.focus();
        area.select();
        return promise;
    }

    // ------------------------------------------------------------------ 事件委托

    const actions = Object.create(null);

    function registerActions(map) {
        Object.entries(map).forEach(([name, handler]) => {
            if (typeof handler !== 'function') throw new Error(`动作 ${name} 不是函数`);
            actions[name] = handler;
        });
    }

    function dispatch(element, kind, event) {
        const name = element.dataset[kind];
        const handler = actions[name];
        if (!handler) {
            console.warn(`未注册的动作: ${name}`);
            return;
        }
        let args;
        try {
            args = parseArgs(element.dataset[kind === 'action' ? 'args' : `${kind}Args`]);
        } catch (error) {
            console.error('动作参数解析失败', error);
            return;
        }
        const context = { el: element, event };
        lastTrigger = element;
        const run = () => handler.apply(context, args);
        const promise = kind === 'action' && element.tagName === 'BUTTON'
            ? withBusy(element, run)
            : Promise.resolve().then(run);
        promise.catch(error => reportError(error));
    }

    document.addEventListener('click', event => {
        const closer = event.target.closest('[data-modal-close]');
        if (closer) {
            event.preventDefault();
            requestCloseModal(closer);
            return;
        }
        const element = event.target.closest('[data-action], [data-action-boundary]');
        if (!element || !element.dataset.action) return;
        if (element.disabled || element.getAttribute('aria-disabled') === 'true') return;
        if (element.tagName === 'A') event.preventDefault();
        dispatch(element, 'action', event);
    });

    document.addEventListener('change', event => {
        const element = event.target.closest('[data-change]');
        if (element) dispatch(element, 'change', event);
    });

    document.addEventListener('input', event => {
        const element = event.target.closest('[data-input]');
        if (element) dispatch(element, 'input', event);
    });

    // ------------------------------------------------------------------ 溢出菜单（details.menu）

    function closeMenus(except = null) {
        document.querySelectorAll('details.menu[open]').forEach(menu => {
            if (menu !== except) menu.removeAttribute('open');
        });
    }

    /** 菜单面板使用 fixed 定位，避免被表格容器的 overflow 裁剪。 */
    function positionMenu(menu) {
        const trigger = menu.querySelector('summary');
        const panel = menu.querySelector('.menu-panel');
        if (!trigger || !panel) return;
        const rect = trigger.getBoundingClientRect();
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
        const below = rect.bottom + 4;
        const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 4) : below;
        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
    }

    document.addEventListener('toggle', event => {
        const menu = event.target;
        if (!menu?.matches?.('details.menu') || !menu.open) return;
        closeMenus(menu);
        positionMenu(menu);
        menu.querySelector('.menu-item')?.focus({ preventScroll: true });
    }, true);

    document.addEventListener('click', event => {
        const menu = event.target.closest?.('details.menu');
        if (!menu) closeMenus();
        else if (event.target.closest('.menu-item')) menu.removeAttribute('open');
    });

    document.addEventListener('keydown', event => {
        const menu = document.activeElement?.closest?.('details.menu[open]');
        if (!menu) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            menu.removeAttribute('open');
            menu.querySelector('summary')?.focus();
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const items = Array.from(menu.querySelectorAll('.menu-item'));
            if (!items.length) return;
            event.preventDefault();
            const index = items.indexOf(document.activeElement);
            const next = event.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
            items[next].focus();
        }
    }, true);

    window.addEventListener('resize', () => closeMenus());
    window.addEventListener('scroll', event => {
        if (!event.target?.closest?.('.menu-panel')) closeMenus();
    }, true);

    // ------------------------------------------------------------------ 列表状态

    const STATE_TEXT = { loading: '加载中…', error: '加载失败', empty: '暂无数据' };

    function stateBlock(kind, { message, retry, className = 'empty-state' } = {}) {
        const block = el('div', {
            className: `${className} list-state list-state--${kind}`,
            role: kind === 'error' ? 'alert' : 'status'
        });
        const glyph = el('span', { className: kind === 'loading' ? 'spinner' : 'list-state-icon', 'aria-hidden': 'true' });
        if (kind !== 'loading') glyph.innerHTML = iconHtml(kind === 'error' ? 'circle-alert' : 'inbox');
        block.append(glyph, el('span', { className: 'list-state-message', text: message || STATE_TEXT[kind] }));
        if (kind === 'error' && typeof retry === 'function') {
            const button = el('button', { type: 'button', className: 'btn btn-secondary btn-small list-state-retry', text: '重试' });
            button.addEventListener('click', () => withBusy(button, retry).catch(reportError));
            block.append(button);
        }
        return block;
    }

    /** 在 tbody 中显示加载/错误/空状态（单行跨列）。 */
    function tableState(tbody, kind, { colspan = 1, message, retry } = {}) {
        if (!tbody) return;
        const cell = el('td', { colSpan: colspan }, [stateBlock(kind, { message, retry })]);
        const row = el('tr', { className: `list-state-row list-state-row--${kind}` }, [cell]);
        tbody.replaceChildren(row);
        const table = tbody.closest('table');
        if (table) {
            if (kind === 'loading') table.setAttribute('aria-busy', 'true');
            else table.removeAttribute('aria-busy');
        }
    }

    /** 在普通容器中显示加载/错误/空状态。 */
    function containerState(container, kind, { message, retry, className = 'empty-state' } = {}) {
        if (!container) return;
        container.replaceChildren(stateBlock(kind, { message, retry, className }));
    }

    // ------------------------------------------------------------------ 剪贴板

    async function copyText(text, { successMessage = '已复制到剪贴板', title = '复制链接' } = {}) {
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                notify.success(successMessage);
                return true;
            }
        } catch (error) {
            // 继续降级
        }
        try {
            const area = el('textarea', { value: text, readOnly: true, className: 'clipboard-proxy', 'aria-hidden': 'true', tabIndex: -1 });
            document.body.append(area);
            area.select();
            const copied = document.execCommand('copy');
            area.remove();
            if (copied) {
                notify.success(successMessage);
                return true;
            }
        } catch (error) {
            // 继续降级
        }
        await showTextDialog({ title, message: '浏览器不允许自动复制，请手动复制以下内容。', text });
        return false;
    }

    window.ClashShareUI = {
        api,
        csrfToken,
        el,
        uid,
        setVisible,
        linkLabels,
        setHtmlPreservingFocus,
        toast,
        notify,
        warn,
        reportError,
        showResponseWarning,
        openModal,
        closeModal,
        requestCloseModal,
        isModalDirty,
        markModalClean,
        confirmDialog,
        promptDialog,
        showTextDialog,
        registerActions,
        tableState,
        containerState,
        copyText
    };
})();
