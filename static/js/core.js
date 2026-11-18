/*
 * ClashShare 前端基础模块（无 DOM 依赖，可在 node 中测试）。
 * 浏览器中挂载为 window.ClashShareCore；node 中通过 require 使用。
 */
(function (root, factory) {
    const core = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = core;
    else root.ClashShareCore = core;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    const HTML_ESCAPES = {
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;'
    };

    /** 转义任意值用于 HTML 文本或带引号的属性值。 */
    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"'`]/g, char => HTML_ESCAPES[char]);
    }

    function argsAttr(attrName, args) {
        return args.length ? ` ${attrName}="${escapeHtml(JSON.stringify(args))}"` : '';
    }

    function assertActionName(name) {
        if (!/^[A-Za-z_$][\w$]*$/.test(String(name))) throw new Error(`非法的动作名称: ${name}`);
        return name;
    }

    /**
     * 生成事件委托用的属性字符串，替代内联 onclick。
     * 参数以 JSON 形式存放在 data-args 中，由委托器解析后原样传给处理函数。
     */
    function act(name, ...args) {
        return `data-action="${assertActionName(name)}"${argsAttr('data-args', args)}`;
    }

    function onChange(name, ...args) {
        return `data-change="${assertActionName(name)}"${argsAttr('data-change-args', args)}`;
    }

    function onInput(name, ...args) {
        return `data-input="${assertActionName(name)}"${argsAttr('data-input-args', args)}`;
    }

    function parseArgs(raw) {
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [parsed];
    }

    class ApiError extends Error {
        constructor(message, { status = 0, data = null, code = 'http', cause } = {}) {
            super(message);
            this.name = 'ApiError';
            this.status = status;
            this.data = data;
            this.code = code;
            if (cause) this.cause = cause;
        }
    }

    function isAbortError(error) {
        return Boolean(error) && (error.name === 'AbortError' || error.code === 'aborted');
    }

    function isCsrfFailure(status, data) {
        if (status !== 403) return false;
        const text = `${data?.message || ''} ${data?.error || ''}`;
        return Boolean(data?.csrf) || /csrf|页面已过期/i.test(text);
    }

    /**
     * 创建统一请求函数 api(path, {method, body, signal, headers})。
     * - 非 GET 请求自动携带 X-CSRF-Token
     * - 安全解析 JSON，非 JSON 响应抛出错误
     * - 401 调用 onUnauthorized（默认跳转登录页）
     * - !ok 或 {success:false} 抛出 ApiError(message)
     */
    function createApi({ fetchImpl, getCsrfToken = () => '', onUnauthorized = () => {} } = {}) {
        const doFetch = fetchImpl || (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);
        if (!doFetch) throw new Error('fetch 不可用');

        return async function api(path, options = {}) {
            const method = String(options.method || 'GET').toUpperCase();
            const headers = { Accept: 'application/json', ...(options.headers || {}) };
            let body = options.body;
            const isFormData = typeof root.FormData === 'function' && body instanceof root.FormData;
            if (body !== undefined && body !== null && !isFormData && typeof body !== 'string') {
                headers['Content-Type'] = 'application/json';
                body = JSON.stringify(body);
            }
            if (method !== 'GET' && method !== 'HEAD') {
                const token = getCsrfToken();
                if (token) headers['X-CSRF-Token'] = token;
            }

            let response;
            try {
                response = await doFetch(path, {
                    method,
                    headers,
                    body,
                    signal: options.signal,
                    credentials: 'same-origin'
                });
            } catch (error) {
                if (isAbortError(error)) throw error;
                throw new ApiError('网络错误，请检查连接后重试', { code: 'network', cause: error });
            }

            const redirectedToLogin = response.redirected && /\/login(?:[?#]|$)/.test(response.url || '');
            if (response.status === 401 || redirectedToLogin) {
                onUnauthorized();
                throw new ApiError('登录已过期，请重新登录', { status: 401, code: 'unauthorized' });
            }

            let text = '';
            try {
                text = typeof response.text === 'function' ? await response.text() : '';
            } catch (error) {
                if (isAbortError(error)) throw error;
                throw new ApiError('读取响应失败', { status: response.status, code: 'network', cause: error });
            }

            let data = null;
            if (text) {
                try {
                    data = JSON.parse(text);
                } catch (error) {
                    throw new ApiError(`服务器返回了无法解析的响应（HTTP ${response.status}）`, {
                        status: response.status, code: 'parse'
                    });
                }
            }

            const message = data && typeof data === 'object' ? (data.message || data.error) : '';
            if (!response.ok) {
                const csrf = isCsrfFailure(response.status, data);
                const statusText = response.statusText ? ` ${response.statusText}` : '';
                throw new ApiError(message || `请求失败（HTTP ${response.status}${statusText}）`, {
                    status: response.status, data, code: csrf ? 'csrf' : 'http'
                });
            }
            if (data && typeof data === 'object' && data.success === false) {
                throw new ApiError(message || '操作失败', { status: response.status, data, code: 'app' });
            }
            return data;
        };
    }

    /**
     * 防重复提交：执行期间禁用按钮；重复调用直接忽略（返回 undefined）。
     * 错误会继续抛给调用方处理。
     */
    async function withBusy(element, fn) {
        if (!element) return fn();
        if (element.dataset && element.dataset.busy === '1') return undefined;
        const wasDisabled = Boolean(element.disabled);
        if (element.dataset) element.dataset.busy = '1';
        element.disabled = true;
        if (element.setAttribute) element.setAttribute('aria-busy', 'true');
        try {
            return await fn();
        } finally {
            if (element.dataset) delete element.dataset.busy;
            element.disabled = wasDisabled;
            if (element.removeAttribute) element.removeAttribute('aria-busy');
        }
    }

    /**
     * 按资源键排序请求：新请求会中止同一资源的旧请求，并让旧响应失效。
     */
    function createSequencer() {
        const current = new Map();
        return {
            start(key = 'default') {
                const previous = current.get(key);
                if (previous) previous.controller.abort();
                const controller = new AbortController();
                const ticket = {
                    key,
                    signal: controller.signal,
                    controller,
                    isCurrent: () => current.get(key) === ticket
                };
                current.set(key, ticket);
                return ticket;
            },
            cancel(key) {
                const ticket = current.get(key);
                if (ticket) {
                    ticket.controller.abort();
                    current.delete(key);
                }
            },
            isCurrent(ticket) {
                return Boolean(ticket) && current.get(ticket.key) === ticket;
            }
        };
    }

    /**
     * 协调刷新：同一轮事件循环中请求的资源会合并、去重后各加载一次。
     * refresh(['nodes', 'users']) 返回本轮全部加载完成的 Promise。
     */
    function createRefresher(loaders, { aliases = {} } = {}) {
        let pending = new Set();
        let scheduled = null;
        return function refresh(keys) {
            (Array.isArray(keys) ? keys : [keys]).forEach(key => {
                const resolved = aliases[key] || key;
                if (!loaders[resolved]) throw new Error(`未知的刷新资源: ${key}`);
                pending.add(resolved);
            });
            if (!scheduled) {
                scheduled = Promise.resolve().then(async () => {
                    const batch = [...pending];
                    pending = new Set();
                    scheduled = null;
                    await Promise.allSettled(batch.map(key => loaders[key]()));
                });
            }
            return scheduled;
        };
    }

    /**
     * 轮询器：使用 setTimeout 链，任务执行期间不会重叠；
     * isActive() 为 false（如页面隐藏、标签页未激活）时停止。
     */
    function createPoller({ task, interval, isActive = () => true, setTimer, clearTimer }) {
        const schedule = setTimer || ((fn, ms) => setTimeout(fn, ms));
        const cancel = clearTimer || (id => clearTimeout(id));
        let timer = null;
        let running = false;
        let inFlight = null;

        function clear() {
            if (timer !== null) {
                cancel(timer);
                timer = null;
            }
        }

        function queue() {
            clear();
            if (running) timer = schedule(tick, interval);
        }

        function tick() {
            timer = null;
            if (!running) return Promise.resolve();
            if (!isActive()) {
                stop();
                return Promise.resolve();
            }
            if (inFlight) return inFlight;
            inFlight = Promise.resolve()
                .then(task)
                .catch(() => {})
                .finally(() => {
                    inFlight = null;
                    queue();
                });
            return inFlight;
        }

        function start(immediate = true) {
            if (running) return;
            running = true;
            if (immediate) tick();
            else queue();
        }

        function stop() {
            running = false;
            clear();
        }

        return {
            start,
            stop,
            sync(immediate = true) {
                if (isActive()) start(immediate);
                else stop();
            },
            isRunning: () => running,
            isBusy: () => Boolean(inFlight)
        };
    }

    return {
        escapeHtml,
        act,
        onChange,
        onInput,
        parseArgs,
        ApiError,
        isAbortError,
        createApi,
        withBusy,
        createSequencer,
        createRefresher,
        createPoller
    };
});
