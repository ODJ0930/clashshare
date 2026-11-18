/*
 * 冒烟测试：在最小化的假 DOM 中按模板顺序加载全部脚本，验证
 * - 初始化不抛错（无未定义引用），首次加载每个资源只请求一次
 * - 事件委托可以触发已注册动作，非 GET 请求携带 CSRF 头（以登出为例）
 * - 订阅启用开关通过 PUT 发送 enabled
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPTS = ['core.js', 'ui.js', 'renderers.js', 'node-sort.js', 'node-country.js', 'dashboard.js'];

function createEnvironment(responses) {
    class Node {}
    class FakeElement extends Node {
        constructor(tagName = 'div', id = '') {
            super();
            this.tagName = tagName.toUpperCase();
            this.id = id;
            this.nodeType = 1;
            this.dataset = {};
            this.attributes = {};
            this.children = [];
            this.listeners = {};
            this.textContent = '';
            this.innerHTML = '';
            this.value = '';
            this.checked = false;
            this.disabled = false;
            this.hidden = false;
            this.files = [];
            const classes = new Set();
            this.classList = {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                toggle: (name, force) => {
                    const on = force === undefined ? !classes.has(name) : Boolean(force);
                    if (on) classes.add(name); else classes.delete(name);
                    return on;
                },
                contains: name => classes.has(name)
            };
            this.style = { setProperty() {} };
        }
        setAttribute(name, value) { this.attributes[name] = String(value); }
        getAttribute(name) { return this.attributes[name] ?? null; }
        removeAttribute(name) { delete this.attributes[name]; }
        hasAttribute(name) { return name in this.attributes; }
        addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
        append(...nodes) { this.children.push(...nodes); }
        appendChild(node) { this.children.push(node); return node; }
        replaceChildren(...nodes) { this.children = nodes; }
        insertBefore(node) { this.children.push(node); return node; }
        remove() {}
        add() {}
        focus() {}
        select() {}
        contains() { return false; }
        matches() { return false; }
        closest(selector) {
            if (selector.includes('[data-action') && this.dataset.action) return this;
            if (selector === 'table' && this.table) return this.table;
            return null;
        }
        querySelector() { return null; }
        querySelectorAll() { return []; }
    }

    const byId = new Map();
    const bySelector = new Map();
    const documentListeners = {};
    const getById = id => {
        if (!byId.has(id)) byId.set(id, new FakeElement('div', id));
        return byId.get(id);
    };
    const body = new FakeElement('body');
    const document = {
        readyState: 'complete',
        body,
        title: '',
        activeElement: body,
        getElementById: getById,
        createElement: tag => new FakeElement(tag),
        createTextNode: text => Object.assign(new FakeElement('#text'), { textContent: text, nodeType: 3 }),
        createTreeWalker: () => ({ nextNode: () => null }),
        contains: () => true,
        addEventListener(name, fn) { (documentListeners[name] ||= []).push(fn); },
        querySelector(selector) {
            if (selector === 'meta[name="csrf-token"]') return { getAttribute: () => 'csrf-test-token' };
            if (!bySelector.has(selector)) {
                const element = new FakeElement('tbody');
                element.table = new FakeElement('table');
                bySelector.set(selector, element);
            }
            return bySelector.get(selector);
        },
        querySelectorAll: () => [],
        execCommand: () => false
    };

    const calls = [];
    const location = { hash: '', origin: 'http://panel.test', pathname: '/dashboard', href: 'http://panel.test/dashboard', reload() {} };
    const context = {
        console,
        document,
        location,
        navigator: {},
        Node,
        Option: class { constructor(text, value) { this.text = text; this.value = value; } },
        Event: class { constructor(type) { this.type = type; } },
        CSS: { escape: value => String(value) },
        URLSearchParams,
        AbortController,
        setTimeout,
        clearTimeout,
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        addEventListener() {},
        isSecureContext: false,
        fetch: async (url, options = {}) => {
            calls.push({ url, options });
            const key = `${options.method || 'GET'} ${url.split('?')[0]}`;
            const body = key in responses ? responses[key] : {};
            return { status: 200, ok: true, statusText: 'OK', redirected: false, url, text: async () => JSON.stringify(body) };
        }
    };
    context.window = context;
    context.globalThis = context;
    vm.createContext(context);
    for (const name of SCRIPTS) {
        const code = fs.readFileSync(path.join(__dirname, '..', 'static', 'js', name), 'utf8');
        vm.runInContext(code, context, { filename: name });
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    const click = element => documentListeners.click.forEach(fn => fn({ target: element, preventDefault() {} }));
    return { context, calls, settle, click, FakeElement, location };
}

const RESPONSES = {
    'GET /api/stats': { subscriptions: 1, nodes: 2, users: 3, templates: 4 },
    'GET /api/subscriptions': [{ id: 1, name: '<b>sub</b>', user_names: [], node_count: 0 }],
    'GET /api/nodes': [{ id: 1, name: 'n1', protocol: 'ss', order: 0 }],
    'GET /api/users': [],
    'GET /api/templates': [],
    'GET /api/admin/profile': { username: 'root', created_at: '2026-01-01' },
    'GET /api/xui/backends': { backends: [] },
    'POST /logout': { success: true },
    'PUT /api/subscriptions/7': { success: true }
};

test('dashboard initialises and loads each resource exactly once', async () => {
    const env = createEnvironment(RESPONSES);
    await env.settle();
    const urls = env.calls.map(call => `${call.options.method} ${call.url}`).sort();
    assert.deepEqual(urls, [
        'GET /api/admin/profile',
        'GET /api/nodes',
        'GET /api/stats',
        'GET /api/subscriptions',
        'GET /api/templates',
        'GET /api/users',
        'GET /api/xui/backends'
    ]);
    assert.equal(env.context.document.getElementById('stat-users').textContent, '3');
    assert.equal(env.context.document.getElementById('account-created').textContent, '2026-01-01');
    assert.equal(typeof env.context.loadNodes, 'undefined', '业务函数不再挂到 window 上');
});

test('logout button POSTs with the CSRF header via event delegation', async () => {
    const env = createEnvironment(RESPONSES);
    await env.settle();
    const button = new env.FakeElement('button');
    button.dataset.action = 'logout';
    env.click(button);
    await env.settle();
    const logout = env.calls.find(call => call.url === '/logout');
    assert.ok(logout, '应调用 /logout');
    assert.equal(logout.options.method, 'POST');
    assert.equal(logout.options.headers['X-CSRF-Token'], 'csrf-test-token');
    assert.equal(env.location.href, '/login');
});

test('subscription enable toggle PUTs the enabled flag', async () => {
    const env = createEnvironment(RESPONSES);
    await env.settle();
    const button = new env.FakeElement('button');
    button.dataset.action = 'toggleSubscriptionEnabled';
    button.dataset.args = JSON.stringify([7, false]);
    env.click(button);
    await env.settle();
    const put = env.calls.find(call => call.url === '/api/subscriptions/7');
    assert.equal(put.options.method, 'PUT');
    assert.deepEqual(JSON.parse(put.options.body), { enabled: false });
    assert.equal(put.options.headers['X-CSRF-Token'], 'csrf-test-token');
    assert.equal(env.calls.filter(call => call.url === '/api/subscriptions').length, 2, '保存后只刷新一次分组列表');
});
