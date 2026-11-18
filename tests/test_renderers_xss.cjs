/*
 * 渲染函数 XSS 回归测试：所有来自后端/用户输入的字段都注入恶意内容，
 * 断言输出中不会出现可执行的标签或事件属性，且数据仍可通过 data-args 原样取回。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../static/js/renderers.js');
const { parseArgs } = require('../static/js/core.js');

const EVIL = `"><img src=x onerror="alert(1)"><script>alert('x')</script>'\`); alert(2);//`;

function decodeAttr(value) {
    return value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>').replace(/&#96;/g, '`').replace(/&amp;/g, '&');
}

function assertInert(html) {
    assert.doesNotMatch(html, /<img\b/i, '出现未转义的 <img>');
    assert.doesNotMatch(html, /<script\b/i, '出现未转义的 <script>');
    const tags = html.match(/<[a-z][^>]*>/gi) || [];
    for (const tag of tags) {
        const withoutValues = tag.replace(/="[^"]*"/g, '=""');
        const names = [...withoutValues.matchAll(/\s([\w-]+)(?==|[\s>])/g)].map(match => match[1].toLowerCase());
        assert.ok(!names.some(name => name.startsWith('on')), `出现事件属性: ${tag}`);
        assert.ok(!names.includes('style'), `出现内联样式: ${tag}`);
        // 每个属性值都必须是闭合良好的双引号字符串
        const stripped = tag.replace(/\s[\w-]+="[^"]*"/g, '').replace(/\s[\w-]+(?=[\s>])/g, '');
        assert.match(stripped, /^<[a-z][\w-]*\s*\/?>$/i, `属性未正确闭合: ${tag}`);
    }
}

function actionArgs(html) {
    return [...html.matchAll(/data-action="(\w+)"(?: data-args="([^"]*)")?/g)]
        .map(match => ({ action: match[1], args: parseArgs(match[2] ? decodeAttr(match[2]) : '') }));
}

const evilNode = {
    id: 5, name: EVIL, original_name: `${EVIL}-orig`, protocol: EVIL, subscription_name: EVIL,
    user_names: [EVIL, 'ok'], order: 3, dialer_proxy: EVIL, chain: [EVIL, 'B']
};

test('subscription rows escape names and user badges', () => {
    const html = R.subscriptionRow({ id: 1, name: EVIL, user_names: [EVIL], node_count: EVIL, created_at: EVIL, enabled: false });
    assertInert(html);
    assert.ok(html.includes('停用'));
    const toggle = actionArgs(html).find(item => item.action === 'toggleSubscriptionEnabled');
    assert.deepEqual(toggle.args, [1, true]);
});

test('subscriptions default to enabled when the field is absent', () => {
    const html = R.subscriptionRow({ id: 2, name: 'n', user_names: [] });
    assert.ok(html.includes('badge-success'));
    assert.deepEqual(actionArgs(html).find(item => item.action === 'toggleSubscriptionEnabled').args, [2, false]);
});

test('node rows escape every field and never inline JS', () => {
    const html = R.nodeRow(evilNode);
    assertInert(html);
    assert.ok(html.includes('原: '));
    assert.ok(html.includes('class="node-drag-handle"'));
    assert.ok(actionArgs(html).some(item => item.action === 'renameNode' && item.args[0] === 5));
});

test('relay rows escape the proxy chain', () => {
    const html = R.relayRow(evilNode, R.describeChain(evilNode));
    assertInert(html);
    assert.ok(html.includes('&lt;img'));
});

test('describeChain prefers node.chain and falls back to detail config', () => {
    assert.equal(R.describeChain({ name: 'C', chain: ['A', 'B', 'C'] }), 'A → B → C');
    assert.equal(R.describeChain({ name: 'C', chain: { proxies: ['A', 'C'] } }), 'A → C');
    assert.equal(R.describeChain({ name: 'C', chain: { 'dialer-proxy': 'A' } }), 'A → C');
    assert.equal(R.describeChain({ name: 'C', chain: { config: { 'dialer-proxy': 'A', name: 'C' } } }), 'A → C');
    assert.equal(R.describeChain({ name: 'C' }, { proxies: ['X', 'Y'] }), 'X → Y');
    assert.equal(R.describeChain({ name: 'C', dialer_proxy: 'F' }, null), 'F → C');
    assert.equal(R.describeChain({ name: 'C' }, null), '-');
});

test('user rows escape names, remarks and links, and keep copy targets intact', () => {
    const user = {
        id: 9, username: EVIL, remark: EVIL, template_name: EVIL, subscription_count: 1, node_count: 2,
        direct_node_count: 1, traffic_limit: 0, traffic_used: 0, enabled: true,
        custom_slug: EVIL, custom_slug_enabled: true, subscription_token: 'tok'
    };
    const html = R.userRows(user, { origin: 'https://panel.example', expanded: true });
    assertInert(html);
    const copies = actionArgs(html).filter(item => item.action === 'copyToClipboard').map(item => item.args[0]);
    assert.equal(copies.length, 2);
    assert.ok(copies[0].startsWith('https://panel.example/sub/user/'));
    assert.ok(!copies[0].includes('<'), '订阅链接中的 token 必须做 URL 编码');
});

test('template rows escape name and description', () => {
    assertInert(R.templateRow({ id: 3, name: EVIL, description: EVIL, usage_count: 0, created_at: EVIL, is_default: false }));
});

test('selection items escape titles/meta and use labels instead of click handlers', () => {
    const html = R.nodeSelectionItem(evilNode, { checked: true, inputClass: 'relay-front-checkbox', changeAction: 'updateRelayCount', idPrefix: 'relay-front' });
    assertInert(html);
    assert.match(html, /^\s*<label class="node-item" for="relay-front-5">/);
    assert.ok(html.includes('data-change="updateRelayCount"'));
});

test('node rows render a local flag image only for recognised countries', () => {
    const html = R.nodeRow({ id: 1, name: '🇭🇰 香港 01', protocol: 'vless', order: 0 });
    assert.match(html, /<img class="flag" src="\/static\/img\/flags\/hk\.svg"/);
    assert.ok(html.includes('title="🇭🇰 香港 01"'), '完整名称保留在 title 中');
    assert.doesNotMatch(R.nodeRow(evilNode), /<img\b/i);
});

test('row action buttons are labelled icon buttons', () => {
    const html = R.nodeRow({ id: 2, name: 'n', protocol: 'ss', order: 0 });
    const buttons = html.match(/<button[^>]*class="btn-icon[^"]*"[^>]*>/g) || [];
    assert.ok(buttons.length >= 4);
    for (const tag of buttons) {
        assert.match(tag, /aria-label="[^"]+"/);
        assert.match(tag, /title="[^"]+"/);
    }
});

test('overview renderers escape names and hosts', () => {
    assertInert(R.overviewProtocols([{ protocol: EVIL }, { protocol: 'ss' }]));
    const users = [{ username: EVIL, traffic_used: 95, traffic_limit: 100 }, { username: 'ok', traffic_used: 1, traffic_limit: 0 }];
    const traffic = R.overviewTraffic(users);
    assertInert(traffic);
    assert.ok(traffic.includes('meter--danger'));
    assert.ok(!traffic.includes('>ok<'), '不限流量的用户不出现在列表中');
    assertInert(R.overviewXui([{ id: 1, name: EVIL, public_host: EVIL, configured: true }], { 1: { loaded: true, online: false } }));
});

test('userBadges falls back when no users are assigned', () => {
    assert.match(R.userBadges([]), /未分配/);
    assertInert(R.userBadges([EVIL]));
});
