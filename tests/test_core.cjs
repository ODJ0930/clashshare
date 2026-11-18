const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../static/js/core.js');

function response(status, body, extra = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        status,
        ok: status >= 200 && status < 300,
        statusText: extra.statusText || '',
        redirected: Boolean(extra.redirected),
        url: extra.url || '',
        text: async () => text
    };
}

function makeApi(handler, { token = 'tok-123' } = {}) {
    const calls = [];
    let unauthorized = 0;
    const api = core.createApi({
        fetchImpl: async (url, options) => {
            calls.push({ url, options });
            return handler(url, options);
        },
        getCsrfToken: () => token,
        onUnauthorized: () => { unauthorized += 1; }
    });
    return { api, calls, unauthorizedCount: () => unauthorized };
}

test('escapeHtml escapes every HTML-significant character', () => {
    assert.equal(core.escapeHtml(`<img src=x onerror="a('b')">&\``), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;&#96;');
    assert.equal(core.escapeHtml(null), '');
    assert.equal(core.escapeHtml(42), '42');
});

test('act() encodes arguments as escaped JSON that round-trips', () => {
    const payload = `x'); alert(1);//"<>`;
    const attrs = core.act('renameNode', 7, payload, true);
    assert.match(attrs, /^data-action="renameNode" data-args="[^"<>]*"$/);
    const raw = attrs.match(/data-args="([^"]*)"/)[1]
        .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#96;/g, '`').replace(/&amp;/g, '&');
    assert.deepEqual(core.parseArgs(raw), [7, payload, true]);
    assert.throws(() => core.act('bad name()'), /非法/);
    assert.equal(core.onChange('updateRelayCount'), 'data-change="updateRelayCount"');
});

test('api sends JSON + CSRF header on non-GET only', async () => {
    const { api, calls } = makeApi(() => response(200, { success: true, id: 1 }));
    assert.deepEqual(await api('/api/x', { method: 'POST', body: { a: 1 } }), { success: true, id: 1 });
    await api('/api/x');
    const [post, get] = calls;
    assert.equal(post.options.method, 'POST');
    assert.equal(post.options.headers['X-CSRF-Token'], 'tok-123');
    assert.equal(post.options.headers['Content-Type'], 'application/json');
    assert.equal(post.options.body, '{"a":1}');
    assert.equal(post.options.credentials, 'same-origin');
    assert.equal(get.options.method, 'GET');
    assert.equal(get.options.headers['X-CSRF-Token'], undefined);
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
        await api('/api/y', { method });
        assert.equal(calls.at(-1).options.headers['X-CSRF-Token'], 'tok-123');
    }
});

test('api surfaces server messages and HTTP status text', async () => {
    let next = response(400, { success: false, message: '名称已存在' });
    const { api } = makeApi(() => next);
    await assert.rejects(api('/api/x', { method: 'POST' }), { message: '名称已存在', status: 400, code: 'http' });
    next = response(500, { error: 'boom' });
    await assert.rejects(api('/api/x'), { message: 'boom' });
    next = response(502, '', { statusText: 'Bad Gateway' });
    await assert.rejects(api('/api/x'), { message: '请求失败（HTTP 502 Bad Gateway）' });
    next = response(200, { success: false, message: '远端失败' });
    await assert.rejects(api('/api/x'), { message: '远端失败', code: 'app' });
});

test('api rejects non-JSON responses instead of crashing', async () => {
    const { api } = makeApi(() => response(200, '<html>oops</html>'));
    await assert.rejects(api('/api/x'), { code: 'parse' });
});

test('api redirects to login on 401 and on redirect to /login', async () => {
    let next = response(401, { success: false, message: '未登录' });
    const { api, unauthorizedCount } = makeApi(() => next);
    await assert.rejects(api('/api/x'), { code: 'unauthorized' });
    next = response(200, '<html>login</html>', { redirected: true, url: 'http://host/login?next=/api/x' });
    await assert.rejects(api('/api/x'), { code: 'unauthorized' });
    assert.equal(unauthorizedCount(), 2);
});

test('api flags CSRF failures', async () => {
    const { api } = makeApi(() => response(403, { success: false, message: '页面已过期，请刷新后重试' }));
    await assert.rejects(api('/api/x', { method: 'POST' }), { code: 'csrf', message: '页面已过期，请刷新后重试' });
});

test('api reports network errors but passes aborts through', async () => {
    let mode = 'network';
    const { api } = makeApi(() => {
        if (mode === 'network') throw new TypeError('Failed to fetch');
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
    });
    await assert.rejects(api('/api/x'), { code: 'network' });
    mode = 'abort';
    await assert.rejects(api('/api/x'), error => core.isAbortError(error));
});

test('withBusy prevents double submission and restores the button', async () => {
    const button = { disabled: false, dataset: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
    let release;
    let runs = 0;
    const first = core.withBusy(button, () => { runs += 1; return new Promise(resolve => { release = resolve; }); });
    assert.equal(button.disabled, true);
    assert.equal(button.attrs['aria-busy'], 'true');
    assert.equal(await core.withBusy(button, () => { runs += 1; }), undefined);
    assert.equal(runs, 1);
    release('done');
    assert.equal(await first, 'done');
    assert.equal(button.disabled, false);
    assert.equal(button.dataset.busy, undefined);
    await assert.rejects(core.withBusy(button, () => { throw new Error('x'); }), /x/);
    assert.equal(button.disabled, false);
});

test('sequencer aborts superseded requests and marks them stale', () => {
    const seq = core.createSequencer();
    const first = seq.start('nodes');
    const other = seq.start('users');
    const second = seq.start('nodes');
    assert.equal(first.signal.aborted, true);
    assert.equal(first.isCurrent(), false);
    assert.equal(second.isCurrent(), true);
    assert.equal(other.isCurrent(), true);
    seq.cancel('users');
    assert.equal(other.signal.aborted, true);
});

test('a late response cannot overwrite newer data when guarded by the sequencer', async () => {
    const seq = core.createSequencer();
    let rendered = null;
    const resolvers = [];
    async function load() {
        const ticket = seq.start('nodes');
        const data = await new Promise(resolve => resolvers.push(resolve));
        if (ticket.isCurrent()) rendered = data;
    }
    const slow = load();
    const fast = load();
    resolvers[1]('new');
    await fast;
    resolvers[0]('old');
    await slow;
    assert.equal(rendered, 'new');
});

test('refresher merges and dedupes reloads requested in the same tick', async () => {
    const counts = { nodes: 0, users: 0, stats: 0 };
    const refresh = core.createRefresher({
        nodes: async () => { counts.nodes += 1; },
        users: async () => { counts.users += 1; },
        stats: async () => { counts.stats += 1; }
    }, { aliases: { relay: 'nodes' } });
    const a = refresh(['nodes', 'users']);
    const b = refresh(['users', 'stats', 'relay']);
    assert.equal(a, b);
    await a;
    assert.deepEqual(counts, { nodes: 1, users: 1, stats: 1 });
    await refresh(['nodes']);
    assert.equal(counts.nodes, 2);
    assert.throws(() => refresh(['unknown']), /未知/);
});

test('poller never overlaps runs and stops while inactive', async () => {
    const timers = [];
    let active = true;
    let runs = 0;
    let release;
    const poller = core.createPoller({
        task: () => { runs += 1; return new Promise(resolve => { release = resolve; }); },
        interval: 15000,
        isActive: () => active,
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimer: () => {}
    });
    poller.start(true);
    await Promise.resolve();
    assert.equal(runs, 1);
    assert.equal(poller.isBusy(), true);
    poller.start(true); // 已在运行，不会重复
    poller.sync(true);
    await Promise.resolve();
    assert.equal(runs, 1);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 15000);
    active = false;
    await timers[0].fn();
    assert.equal(runs, 1, '页面隐藏时不轮询');
    assert.equal(poller.isRunning(), false);
    active = true;
    poller.sync(false);
    assert.equal(poller.isRunning(), true);
    assert.equal(runs, 1);
});
