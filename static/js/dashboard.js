/*
 * ClashShare 管理面板业务逻辑。
 * 依赖：core.js（ClashShareCore）、ui.js（ClashShareUI）、renderers.js、node-sort.js。
 * 所有交互通过 data-action / data-change / data-input 事件委托注册，不暴露全局函数。
 */
(function () {
'use strict';

const {
    escapeHtml, act, onChange, createSequencer, createRefresher, createPoller, isAbortError
} = window.ClashShareCore;
const {
    api, setVisible, linkLabels, setHtmlPreservingFocus, notify, warn, reportError, showResponseWarning,
    openModal, closeModal, markModalClean, confirmDialog, promptDialog, registerActions, tableState, containerState, copyText
} = window.ClashShareUI;
const R = window.ClashShareRenderers;
const { formatBytes, truncateUrl } = R;
const esc = escapeHtml;
const $ = id => document.getElementById(id);

// ============ 状态（按领域分组） ============

const subState = { items: [], loaded: false, manageId: null };
const nodeState = {
    items: [], loaded: false, orderSaving: false, reloadPending: false,
    editId: null, editProtocol: null, sortable: null
};
const userState = {
    items: [], loaded: false, currentId: null, currentName: '', editId: null,
    expanded: new Set(), createMode: 'existing', quickAdvancedOpen: false, quickAutoPort: 0,
    xui: { clients: [], backends: [], inbounds: [], selectedBackendId: null }
};
const templateState = { items: [], loaded: false, editId: null, importContent: '' };
const xuiState = {
    backends: [], loaded: false, currentBackendId: null, statuses: {},
    inboundGroups: {}, clientGroups: {}, expanded: new Set(), editors: {},
    modalMode: 'create', editingBackendId: null, draftTested: false, statusInFlight: null,
    editInboundId: null, editInboundBackendId: null, editClientEmail: null, editClientBackendId: null
};

const seq = createSequencer();
const XUI_STATUS_REFRESH_MS = 15000;

// ============ 3x-ui 入站编辑器常量 ============

const XUI_INBOUND_PROTOCOL_OPTIONS = [
    { value: 'vless', label: 'VLESS' },
    { value: 'vmess', label: 'VMess' },
    { value: 'trojan', label: 'Trojan' },
    { value: 'shadowsocks', label: 'Shadowsocks' },
    { value: 'wireguard', label: 'WireGuard' },
    { value: 'hysteria2', label: 'Hysteria2' },
    { value: 'http', label: 'HTTP' },
    { value: 'socks', label: 'SOCKS / Mixed' },
    { value: 'dokodemo-door', label: 'Dokodemo-door / Tunnel' },
    { value: 'tun', label: 'TUN' }
];

const XUI_INBOUND_NETWORK_OPTIONS = [
    { value: 'tcp', label: 'RAW' },
    { value: 'kcp', label: 'mKCP' },
    { value: 'ws', label: 'WebSocket' },
    { value: 'grpc', label: 'gRPC' },
    { value: 'httpupgrade', label: 'HTTPUpgrade' },
    { value: 'xhttp', label: 'XHTTP' }
];

const XUI_INBOUND_SECURITY_OPTIONS = [
    { value: 'none', label: '无' },
    { value: 'tls', label: 'TLS' },
    { value: 'xtls', label: 'XTLS' },
    { value: 'reality', label: 'Reality' }
];

const XUI_VMESS_SECURITY_VALUES = new Set(['none', 'tls']);
const XUI_VLESS_SECURITY_VALUES = new Set(['none', 'tls', 'reality']);

const XUI_TLS_FINGERPRINT_OPTIONS = [
    { value: 'chrome', label: 'chrome' },
    { value: 'firefox', label: 'firefox' },
    { value: 'safari', label: 'safari' },
    { value: 'ios', label: 'ios' },
    { value: 'android', label: 'android' },
    { value: 'edge', label: 'edge' },
    { value: '360', label: '360' },
    { value: 'qq', label: 'qq' },
    { value: 'random', label: 'random' },
    { value: 'randomized', label: 'randomized' }
];

const XUI_REALITY_TARGET_PRESETS = [
    'www.amd.com:443',
    'www.intel.com:443',
    'www.microsoft.com:443',
    'www.apple.com:443',
    'www.cloudflare.com:443'
];

const XUI_INBOUND_TABS = [
    { value: 'base', label: '基础配置' },
    { value: 'protocol', label: '协议' },
    { value: 'transport', label: '传输' },
    { value: 'security', label: '安全' },
    { value: 'sniffing', label: '嗅探' },
    { value: 'advanced', label: '高级配置' }
];

const USER_QUICK_INBOUND_PREFIX = 'userQuick';
const USER_XUI_SUBSCRIPTION_PROTOCOLS = new Set(['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2']);
const USER_XUI_SUBSCRIPTION_NETWORKS = new Set(['tcp', 'ws', 'grpc', 'httpupgrade', 'xhttp']);


// ============ 通用工具 ============

function tbodyOf(tableId) {
    return document.querySelector(`#${tableId} tbody`);
}

/** 渲染列表行；为空时显示空状态（不依赖 CSS 的 tbody:empty）。 */
function renderRows(tbody, items, rowRenderer, { colspan, empty }) {
    if (!tbody) return;
    tbody.closest('table')?.removeAttribute('aria-busy');
    if (!items.length) {
        tableState(tbody, 'empty', { colspan, message: empty });
        return;
    }
    tbody.innerHTML = items.map(item => rowRenderer(item)).join('');
}

/**
 * 加载列表资源：首次加载显示加载中，失败时显示带“重试”的错误状态；
 * 已有数据时刷新失败只提示，不清空列表。请求按资源键排序，迟到的响应会被丢弃。
 */
async function loadResource({ key, url, state, tbody, colspan, apply }) {
    const ticket = seq.start(key);
    if (!state.loaded && tbody) tableState(tbody, 'loading', { colspan });
    try {
        const data = await api(url, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        state.loaded = true;
        await apply(data, ticket);
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        if (!state.loaded && tbody) {
            tableState(tbody, 'error', {
                colspan, message: `加载失败：${error.message}`, retry: () => refresh([key])
            });
        } else {
            reportError(error, '刷新失败');
        }
    }
}

function fillSubscriptionSelect(selectId) {
    const select = $(selectId);
    if (!select) return;
    select.replaceChildren(new Option('不归属任何分组', ''));
    subState.items.forEach(sub => select.add(new Option(sub.name, sub.id)));
}

function setSessionUsername(username) {
    document.querySelectorAll('[data-session-username]').forEach(node => { node.textContent = username; });
}

/** 删除失败（如远端客户端无法删除）时，询问是否仅删除本地记录并以 force=1 重试。 */
async function deleteWithForceFallback(url, label) {
    try {
        showResponseWarning(await api(url, { method: 'DELETE' }));
        return true;
    } catch (error) {
        if (isAbortError(error) || ['unauthorized', 'csrf', 'network'].includes(error.code)) throw error;
        const forceLocal = await confirmDialog({
            title: `${label}失败`,
            message: `${error.message}\n\n如果远端 3x-ui 客户端已不存在或无法连接，可以仅删除本系统中的本地记录。`,
            confirmText: '仅删除本地记录',
            cancelText: '取消',
            danger: true
        });
        if (!forceLocal) return false;
        const separator = url.includes('?') ? '&' : '?';
        showResponseWarning(await api(`${url}${separator}force=1`, { method: 'DELETE' }));
        return true;
    }
}

// ============ 标签页与刷新协调 ============

const TAB_IDS = Array.from(document.querySelectorAll('.nav-item[data-tab]')).map(item => item.dataset.tab);

function tabFromHash() {
    let name = '';
    try {
        name = decodeURIComponent(location.hash.replace(/^#/, ''));
    } catch (error) {
        name = '';
    }
    return TAB_IDS.includes(name) ? name : 'overview';
}

function activateTab(tabName) {
    let label = '';
    document.querySelectorAll('.nav-item[data-tab]').forEach(item => {
        const active = item.dataset.tab === tabName;
        item.classList.toggle('active', active);
        if (active) {
            item.setAttribute('aria-current', 'page');
            label = (item.querySelector('.nav-label')?.textContent || item.textContent).trim();
        } else {
            item.removeAttribute('aria-current');
        }
    });
    document.querySelectorAll('.tab-content').forEach(tab => {
        tab.classList.toggle('active', tab.id === `${tabName}-tab`);
    });
    document.querySelectorAll('[data-tab-actions]').forEach(group => {
        group.hidden = group.dataset.tabActions !== tabName;
    });
    const breadcrumb = $('breadcrumbCurrent');
    if (breadcrumb) breadcrumb.textContent = label;
    document.title = `${label || '管理面板'} - ClashShare`;
    closeNavDrawer();
    if (tabName === 'xui') loadXuiDashboard().catch(reportError);
    else xuiPoller.sync(false);
    if (tabName === 'overview') refreshOverviewXuiStatus();
}

// ============ 布局：侧栏折叠（≥1024px）与抽屉导航（<768px） ============

const SIDEBAR_STORAGE_KEY = 'clashshare.sidebarCollapsed';

function applySidebarCollapsed(collapsed) {
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    document.querySelectorAll('[data-action="toggleSidebar"]').forEach(button => {
        button.setAttribute('aria-pressed', String(collapsed));
        button.title = collapsed ? '展开侧栏' : '收起侧栏';
        const text = button.querySelector('.nav-label');
        if (text) text.textContent = collapsed ? '展开侧栏' : '收起侧栏';
    });
}

function toggleSidebar() {
    const collapsed = !document.body.classList.contains('sidebar-collapsed');
    applySidebarCollapsed(collapsed);
    try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
    } catch (error) {
        // 存储不可用时只影响本次会话
    }
}

function restoreSidebarState() {
    let collapsed = false;
    try {
        collapsed = localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch (error) {
        collapsed = false;
    }
    applySidebarCollapsed(collapsed);
}

function setNavDrawer(open) {
    const isOpen = document.body.classList.contains('nav-open');
    if (isOpen === open) return;
    document.body.classList.toggle('nav-open', open);
    document.querySelectorAll('[data-action="openNavDrawer"]').forEach(button => {
        button.setAttribute('aria-expanded', String(open));
    });
    if (open) document.querySelector('#sidebar .nav-item.active')?.focus({ preventScroll: true });
    else if (document.activeElement?.closest?.('#sidebar')) document.querySelector('[data-action="openNavDrawer"]')?.focus({ preventScroll: true });
}

function openNavDrawer() {
    setNavDrawer(true);
}

function closeNavDrawer() {
    setNavDrawer(false);
}

// ============ 概览（基于已加载的数据，无额外接口） ============

function setStatMeta(id, text) {
    const node = $(id);
    if (node) node.textContent = text;
}

function renderOverview() {
    const nodes = nodeState.items;
    const users = userState.items;
    const subs = subState.items;
    if (nodeState.loaded) {
        const protocols = new Set(nodes.map(node => String(node.protocol || '').toLowerCase())).size;
        const relays = nodes.filter(node => node.protocol === 'relay' || node.dialer_proxy).length;
        setStatMeta('stat-nodes-meta', `${protocols} 种协议${relays ? ` · ${relays} 个链式` : ''}`);
        const container = $('overview-protocols');
        if (container) container.innerHTML = R.overviewProtocols(nodes);
    }
    if (userState.loaded) {
        const enabled = users.filter(user => user.enabled).length;
        setStatMeta('stat-users-meta', `${enabled} 启用 · ${users.length - enabled} 停用`);
        const container = $('overview-traffic');
        if (container) container.innerHTML = R.overviewTraffic(users);
    }
    if (subState.loaded) {
        const enabled = subs.filter(sub => sub.enabled !== false).length;
        setStatMeta('stat-subscriptions-meta', `${enabled} 启用 · ${subs.length - enabled} 停用`);
    }
    if (templateState.loaded) {
        const fallback = templateState.items.find(template => template.is_default);
        setStatMeta('stat-templates-meta', fallback ? `默认：${fallback.name}` : '未设置默认模板');
    }
    if (xuiState.loaded) {
        const container = $('overview-xui');
        if (container) container.innerHTML = R.overviewXui(xuiState.backends, xuiState.statuses);
    }
}

/** 概览页可见时检测一次已配置后端的在线状态（复用现有状态接口与进行中的请求）。 */
function refreshOverviewXuiStatus() {
    if (!xuiState.loaded || !xuiState.backends.some(backend => backend.configured)) return;
    const stale = xuiState.backends.some(backend => backend.configured && !xuiState.statuses[backend.id]?.loaded);
    if (!stale) return;
    refreshXuiStatuses().then(renderOverview).catch(error => { if (!isAbortError(error)) reportError(error); });
}

const refresh = createRefresher({
    stats: () => loadStats(),
    subscriptions: () => loadSubscriptions(),
    nodes: () => loadNodes(),
    users: () => loadUsers(),
    templates: () => loadTemplates()
}, { aliases: { relay: 'nodes' } });

function refreshAfterNodeChange() {
    return refresh(['nodes', 'subscriptions', 'users', 'stats']);
}

// ============ 统计信息 ============

async function loadStats() {
    const ticket = seq.start('stats');
    try {
        const stats = await api('/api/stats', { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        $('stat-subscriptions').textContent = String(stats.subscriptions ?? 0);
        $('stat-nodes').textContent = String(stats.nodes ?? 0);
        $('stat-users').textContent = String(stats.users ?? 0);
        $('stat-templates').textContent = String(stats.templates ?? 0);
        renderOverview();
    } catch (error) {
        if (!isAbortError(error)) reportError(error, '加载统计信息失败');
    }
}

// ============ 订阅管理 ============

function loadSubscriptions() {
    const tbody = tbodyOf('subscriptions-table');
    return loadResource({
        key: 'subscriptions', url: '/api/subscriptions', state: subState, tbody, colspan: 6,
        apply: data => {
            subState.items = Array.isArray(data) ? data : [];
            renderRows(tbody, subState.items, R.subscriptionRow, {
                colspan: 6, empty: '暂无分组，点击右上角“创建分组”添加'
            });
            renderOverview();
        }
    });
}

function showAddSubscriptionModal() {
    $('subName').value = '';
    openModal('addSubscriptionModal');
}

async function addSubscription() {
    const name = $('subName').value.trim();
    if (!name) return warn('请填写分组名称');
    await api('/api/subscriptions', { method: 'POST', body: { name } });
    closeModal('addSubscriptionModal');
    notify.success('分组已创建');
    refresh(['subscriptions', 'stats']);
}

async function deleteSubscription(id) {
    const ok = await confirmDialog({
        title: '删除分组', message: '确定要删除此订阅分组吗？此操作不可恢复。', confirmText: '删除', danger: true
    });
    if (!ok) return;
    showResponseWarning(await api(`/api/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' }));
    notify.success('分组已删除');
    refreshAfterNodeChange();
}

async function toggleSubscriptionEnabled(id, enabled) {
    await api(`/api/subscriptions/${encodeURIComponent(id)}`, { method: 'PUT', body: { enabled: Boolean(enabled) } });
    notify.success(enabled ? '分组已启用' : '分组已停用');
    refresh(['subscriptions']);
}

async function rotateSubscriptionLink(resource, id) {
    if (!['users', 'subscriptions'].includes(resource)) return;
    const ok = await confirmDialog({
        title: '更换订阅链接',
        message: '要更换订阅链接并撤销所有旧链接吗？客户端需要更新订阅地址。',
        confirmText: '更换链接',
        danger: true
    });
    if (!ok) return;
    const data = await api(`/api/${resource}/${encodeURIComponent(id)}/regenerate-token`, { method: 'POST' });
    if (resource === 'users') {
        notify.success('订阅链接已更换');
        refresh(['users']);
    } else {
        await copyText(`${location.origin}/sub/subscription/${encodeURIComponent(data.token || '')}`, {
            successMessage: '订阅链接已更换，新链接已复制到剪贴板'
        });
        refresh(['subscriptions']);
    }
}

async function showManageSubscriptionNodesModal(subscriptionId) {
    const sub = subState.items.find(item => Number(item.id) === Number(subscriptionId));
    subState.manageId = Number(subscriptionId);
    $('manageSubscriptionName').textContent = sub ? sub.name : '';
    const container = $('subscriptionNodeSelection');
    containerState(container, 'loading', { message: '正在加载分组节点…' });
    openModal('manageSubscriptionNodesModal');

    const ticket = seq.start('subscription-nodes');
    try {
        const subscriptionNodes = await api(`/api/subscriptions/${encodeURIComponent(subscriptionId)}/nodes`, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        const selected = new Set((subscriptionNodes || []).map(node => Number(node.id)));
        if (!nodeState.items.length) {
            containerState(container, 'empty', { message: '暂无节点，请先在节点管理中添加节点' });
            return;
        }
        container.innerHTML = nodeState.items.map(node => R.nodeSelectionItem(node, {
            checked: selected.has(Number(node.id)), idPrefix: 'sub-node'
        })).join('');
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        containerState(container, 'error', {
            message: `加载失败：${error.message}`, retry: () => showManageSubscriptionNodesModal(subscriptionId)
        });
    }
}

async function saveSubscriptionNodes() {
    const nodeIds = Array.from(document.querySelectorAll('#subscriptionNodeSelection input[type="checkbox"]:checked'))
        .map(checkbox => Number(checkbox.value));
    await api(`/api/subscriptions/${encodeURIComponent(subState.manageId)}/nodes`, {
        method: 'POST', body: { node_ids: nodeIds }
    });
    closeModal('manageSubscriptionNodesModal');
    notify.success('分组节点已保存');
    refresh(['subscriptions', 'nodes', 'users']);
}

// ============ 节点管理 ============

function nodesTbody() {
    return tbodyOf('nodes-table');
}

function relayTbody() {
    return tbodyOf('relay-nodes-table');
}

function nodeReloadBlocked() {
    return nodeState.orderSaving || Boolean(nodeState.sortable?.isDragging());
}

async function loadNodes() {
    if (nodeReloadBlocked()) {
        nodeState.reloadPending = true;
        return;
    }
    const ticket = seq.start('nodes');
    if (!nodeState.loaded) {
        tableState(nodesTbody(), 'loading', { colspan: 7 });
        tableState(relayTbody(), 'loading', { colspan: 5 });
    }
    try {
        const nodes = await api('/api/nodes', { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        if (nodeReloadBlocked()) {
            nodeState.reloadPending = true;
            return;
        }
        nodeState.items = Array.isArray(nodes) ? nodes : [];
        nodeState.loaded = true;
        renderNodes();
        await renderRelayNodes(ticket);
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        if (!nodeState.loaded) {
            const retry = () => refresh(['nodes']);
            tableState(nodesTbody(), 'error', { colspan: 7, message: `加载节点失败：${error.message}`, retry });
            tableState(relayTbody(), 'error', { colspan: 5, message: `加载链式节点失败：${error.message}`, retry });
        } else {
            reportError(error, '刷新节点失败');
        }
    }
}

function renderNodes() {
    const tbody = nodesTbody();
    renderRows(tbody, nodeState.items, R.nodeRow, {
        colspan: 7, empty: '暂无节点，点击右上角添加、导入或手动创建节点'
    });
    $('selectAllNodes').checked = false;
    updateBatchDeleteButton();
    renderOverview();
}

function showAddNodeModal() {
    fillSubscriptionSelect('nodeSubscription');
    $('nodeName').value = '';
    $('nodeUrl').value = '';
    openModal('addNodeModal');
}

function showBatchImportModal() {
    fillSubscriptionSelect('importSubscription');
    $('importUrl').value = '';
    openModal('batchImportModal');
}

async function addNode() {
    const name = $('nodeName').value.trim();
    const url = $('nodeUrl').value.trim();
    const subscription_id = $('nodeSubscription').value || null;
    if (!url) return warn('请输入节点配置');
    await api('/api/nodes', { method: 'POST', body: { name, url, subscription_id } });
    closeModal('addNodeModal');
    notify.success('节点添加成功');
    refreshAfterNodeChange();
}

async function batchImportNodes() {
    const url = $('importUrl').value.trim();
    const subscription_id = $('importSubscription').value || null;
    if (!url) return warn('请输入订阅链接');
    const ok = await confirmDialog({ title: '批量导入节点', message: '确定要从此链接导入节点吗？', confirmText: '开始导入' });
    if (!ok) return;
    const data = await api('/api/nodes/batch-import', { method: 'POST', body: { url, subscription_id } });
    closeModal('batchImportModal');
    notify.success(data?.message || '节点导入完成');
    refreshAfterNodeChange();
}

async function exportNode(id) {
    const data = await api(`/api/nodes/${encodeURIComponent(id)}/export`);
    await copyText(data.url, {
        title: '节点分享链接',
        successMessage: '节点分享链接已复制，可直接粘贴到 v2rayN / v2rayNG 等客户端导入'
    });
}

async function renameNode(id) {
    const node = nodeState.items.find(item => Number(item.id) === Number(id));
    const currentName = node ? node.name : '';
    const newName = await promptDialog({
        title: '重命名节点', label: '新名称', value: currentName, confirmText: '保存',
        validate: value => (value.trim() ? '' : '名称不能为空')
    });
    if (newName === null || newName.trim() === currentName) return;
    await api(`/api/nodes/${encodeURIComponent(id)}`, { method: 'PUT', body: { name: newName.trim() } });
    notify.success('节点已重命名');
    refresh(['nodes']);
}

async function deleteNode(id) {
    const ok = await confirmDialog({ title: '删除节点', message: '确定要删除此节点吗？', confirmText: '删除', danger: true });
    if (!ok) return;
    showResponseWarning(await api(`/api/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }));
    notify.success('节点已删除');
    refreshAfterNodeChange();
}

// ============ 批量删除节点 ============

function toggleAllNodeSelection() {
    const checked = $('selectAllNodes').checked;
    document.querySelectorAll('#nodes-table .node-checkbox').forEach(checkbox => { checkbox.checked = checked; });
    updateBatchDeleteButton();
}

function updateBatchDeleteButton() {
    const checked = document.querySelectorAll('#nodes-table .node-checkbox:checked').length;
    const total = document.querySelectorAll('#nodes-table .node-checkbox').length;
    const button = $('batchDeleteBtn');
    setVisible(button, checked > 0);
    const label = button?.querySelector('.btn-text');
    if (checked > 0 && label) label.textContent = `批量删除 (${checked})`;
    const selectAll = $('selectAllNodes');
    selectAll.checked = total > 0 && checked === total;
    selectAll.indeterminate = checked > 0 && checked < total;
}

async function batchDeleteNodes() {
    const nodeIds = Array.from(document.querySelectorAll('#nodes-table .node-checkbox:checked'))
        .map(checkbox => Number(checkbox.value));
    if (!nodeIds.length) return warn('请先选择要删除的节点');
    const ok = await confirmDialog({
        title: '批量删除节点',
        message: `确定要删除选中的 ${nodeIds.length} 个节点吗？此操作不可恢复。`,
        confirmText: '删除',
        danger: true
    });
    if (!ok) return;
    const data = await api('/api/nodes/batch-delete', { method: 'POST', body: { node_ids: nodeIds } });
    showResponseWarning(data);
    notify.success(data?.message || '节点已删除');
    refreshAfterNodeChange();
}

// ============ 节点排序（二维拖拽 + 键盘） ============

function setNodeOrderStatus(message) {
    const status = $('nodeOrderStatus');
    if (status) status.textContent = message;
}

function setupNodeSorting() {
    nodeState.sortable = window.ClashShareNodeSort.createSortable({
        container: nodesTbody(),
        itemSelector: 'tr[data-node-id]',
        handleSelector: '.node-drag-handle',
        getId: row => Number(row.dataset.nodeId),
        isLocked: () => nodeState.orderSaving,
        onStatus: setNodeOrderStatus,
        onCommit: saveNodeOrder
    });
}

async function saveNodeOrder(nodeIds) {
    nodeState.orderSaving = true;
    const table = $('nodes-table');
    table.setAttribute('aria-busy', 'true');
    setNodeOrderStatus('正在保存排序…');
    let reloadFromServer = false;
    try {
        await api('/api/nodes/reorder', { method: 'PUT', body: { node_ids: nodeIds } });
        const nodesById = new Map(nodeState.items.map(node => [Number(node.id), node]));
        nodeState.items = nodeIds.map((id, order) => ({ ...nodesById.get(id), order }));
        nodesTbody().querySelectorAll('tr[data-node-id]').forEach((row, order) => {
            const badge = row.querySelector('.order-badge');
            if (!badge) return;
            badge.textContent = String(order);
            badge.setAttribute('aria-label', `排序 ${order}，点击移动到指定位置`);
        });
        setNodeOrderStatus('排序已保存');
    } catch (error) {
        reloadFromServer = true;
        setNodeOrderStatus('保存失败，已从服务器重新加载顺序');
        reportError(error, '保存排序失败');
    } finally {
        nodeState.orderSaving = false;
        table.removeAttribute('aria-busy');
        if (reloadFromServer || nodeState.reloadPending) {
            nodeState.reloadPending = false;
            refresh(['nodes']);
        }
    }
}

async function moveNodeToPosition(nodeId) {
    if (nodeState.orderSaving) return warn('正在保存排序，请稍候');
    const ids = nodeState.items.map(node => Number(node.id));
    const index = ids.indexOf(Number(nodeId));
    if (index === -1) return;
    const node = nodeState.items[index];
    const value = await promptDialog({
        title: '移动节点',
        message: `将「${node.name}」移动到第几位？（1 - ${ids.length}）`,
        label: '目标位置',
        type: 'number',
        value: index + 1,
        min: 1,
        max: ids.length,
        confirmText: '移动',
        validate: text => {
            const position = Number(text);
            return Number.isInteger(position) && position >= 1 && position <= ids.length
                ? '' : `请输入 1 到 ${ids.length} 之间的整数`;
        }
    });
    if (value === null) return;
    await nodeState.sortable.moveTo(Number(nodeId), Number(value) - 1);
}

// ============ 用户管理 ============

function loadUsers() {
    const tbody = tbodyOf('users-table');
    return loadResource({
        key: 'users', url: '/api/users', state: userState, tbody, colspan: 9,
        apply: users => {
            userState.items = Array.isArray(users) ? users : [];
            const existingIds = new Set(userState.items.map(user => Number(user.id)));
            Array.from(userState.expanded).forEach(id => {
                if (!existingIds.has(id)) userState.expanded.delete(id);
            });
            renderRows(tbody, userState.items, user => R.userRows(user, {
                origin: location.origin,
                expanded: userState.expanded.has(Number(user.id))
            }), { colspan: 9, empty: '暂无用户，点击右上角“添加用户”创建' });
            userState.expanded.forEach(id => loadUserOwnedNodes(id));
            renderOverview();
        }
    });
}

function findUser(userId) {
    return userState.items.find(user => Number(user.id) === Number(userId)) || null;
}

function toggleUserOwnedNodes(userId) {
    const id = Number(userId);
    const detailRow = $(`user-node-detail-${id}`);
    if (!detailRow) return;
    const expanded = !userState.expanded.has(id);
    if (expanded) userState.expanded.add(id);
    else userState.expanded.delete(id);
    setVisible(detailRow, expanded);
    const button = document.querySelector(`[data-user-node-toggle="${id}"]`);
    if (button) {
        button.classList.toggle('expanded', expanded);
        button.setAttribute('aria-expanded', String(expanded));
        button.setAttribute('aria-label', expanded ? '收起节点' : '展开节点');
    }
    if (expanded) loadUserOwnedNodes(id);
    else seq.cancel(`owned-${id}`);
}

function renderUserOwnedNodes(userId, clients) {
    const panel = $(`user-node-detail-panel-${userId}`);
    if (!panel) return;
    if (!clients.length) {
        containerState(panel, 'empty', { message: '当前用户还没有 3x-ui 节点', className: 'user-node-detail-empty' });
        return;
    }
    panel.innerHTML = `
        <div class="user-node-detail-list">
            ${clients.map(client => renderUserOwnedNodeCard(userId, client)).join('')}
        </div>
    `;
}

function renderUserOwnedNodeCard(userId, client) {
    const originalHost = client.backend_public_host || '';
    const originalPort = Number(client.inbound_port || 0);
    const effectiveHost = client.subscription_effective_host || originalHost || '-';
    const effectivePort = Number(client.subscription_effective_port || originalPort || 0);
    const inboundTotal = Number(client.inbound_total ?? client.traffic_limit ?? 0);
    const inboundUsed = Number(client.inbound_used ?? client.traffic_used ?? 0);
    const usage = `${formatBytes(inboundUsed)} / ${inboundTotal ? formatBytes(inboundTotal) : '不限'}`;
    const expiryText = userNodeExpiryLabel(client.inbound_expiry_time ?? client.expiry_time);
    const resetText = userNodeResetLabel(Number(client.inbound_reset || 0));
    const hostId = `owned-node-host-${client.id}`;
    const portId = `owned-node-port-${client.id}`;
    return `
        <div class="user-owned-node-card" data-user-owned-node-id="${esc(client.id)}">
            <div class="user-owned-node-main">
                <div>
                    <strong>${esc(client.display_name || client.inbound_name || client.client_email)}</strong>
                    <span class="badge ${client.enabled ? 'badge-success' : 'badge-secondary'}">${client.enabled ? '启用' : '禁用'}</span>
                </div>
                <small>${esc(client.backend_name)} · ${esc(client.inbound_name)} · ${esc(String(client.inbound_protocol || '').toUpperCase())}</small>
                <small>原始节点：${esc(`${originalHost || '-'}:${originalPort || '-'}`)} · 订阅输出：${esc(`${effectiveHost || '-'}:${effectivePort || '-'}`)}</small>
                <small>统计：${esc(usage)} · ${esc(expiryText)} · ${esc(resetText)}</small>
            </div>
            <div class="user-owned-node-endpoint">
                <label for="${esc(hostId)}">
                    <span>订阅 IP / 域名</span>
                    <input type="text" id="${esc(hostId)}" class="user-owned-node-host" value="${esc(client.subscription_host || '')}" placeholder="${esc(originalHost || '原始地址')}">
                </label>
                <label for="${esc(portId)}">
                    <span>订阅端口</span>
                    <input type="number" id="${esc(portId)}" min="1" max="65535" class="user-owned-node-port" value="${esc(Number(client.subscription_port || 0) || '')}" placeholder="${esc(originalPort || '原始端口')}">
                </label>
                <button class="btn btn-secondary btn-small" type="button" ${act('saveUserOwnedNodeEndpoint', userId, client.id)}>保存覆盖</button>
            </div>
        </div>
    `;
}

async function loadUserOwnedNodes(userId) {
    const panel = $(`user-node-detail-panel-${userId}`);
    if (!panel) return;
    const ticket = seq.start(`owned-${userId}`);
    containerState(panel, 'loading', { message: '加载节点中…', className: 'user-node-detail-loading' });
    try {
        const params = new URLSearchParams({ sync: '0', include_inbounds: '0' });
        const data = await api(`/api/users/${encodeURIComponent(userId)}/xui-clients?${params}`, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        renderUserOwnedNodes(userId, data.clients || []);
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        containerState(panel, 'error', {
            message: `加载节点失败：${error.message}`,
            className: 'user-node-detail-empty',
            retry: () => loadUserOwnedNodes(userId)
        });
    }
}

async function saveUserOwnedNodeEndpoint(userId, clientId) {
    const card = document.querySelector(`[data-user-owned-node-id="${CSS.escape(String(clientId))}"]`);
    if (!card) return;
    const host = card.querySelector('.user-owned-node-host')?.value.trim() || '';
    const portValue = card.querySelector('.user-owned-node-port')?.value || '';
    const port = portValue === '' ? '' : Number(portValue);
    if (port !== '' && port !== 0 && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        return warn('订阅端口必须在 1-65535 之间，留空则使用原始端口');
    }
    await api(`/api/users/${encodeURIComponent(userId)}/xui-clients/${encodeURIComponent(clientId)}/subscription-endpoint`, {
        method: 'PUT',
        body: { subscription_host: host, subscription_port: port }
    });
    notify.success('订阅地址覆盖已保存');
    await loadUserOwnedNodes(userId);
}

function showAddUserModal() {
    $('userName').value = '';
    $('userRemark').value = '';
    $('userTrafficLimitGb').value = '0';
    openModal('addUserModal');
}

async function addUser() {
    const username = $('userName').value.trim();
    const remark = $('userRemark').value.trim();
    const traffic_limit_gb = Number($('userTrafficLimitGb').value || 0);
    if (!username) return warn('请填写名称');
    if (traffic_limit_gb < 0) return warn('流量限制不能小于 0');
    await api('/api/users', { method: 'POST', body: { username, remark, traffic_limit_gb } });
    closeModal('addUserModal');
    notify.success('用户已创建');
    refresh(['users', 'stats']);
}

function showEditUserModal(userId) {
    const user = findUser(userId);
    if (!user) return warn('用户不存在，请刷新后重试');
    userState.editId = Number(userId);
    $('editUserName').value = user.username;
    $('editUserRemark').value = user.remark || '';
    $('editUserCustomSlug').value = user.custom_slug || '';
    $('editUserCustomSlugEnabled').checked = Boolean(user.custom_slug_enabled);
    $('editUserTrafficLimitGb').value = user.traffic_limit_gb || 0;
    const templateSelect = $('editUserTemplate');
    templateSelect.replaceChildren(new Option('使用默认模板', ''));
    templateState.items.forEach(template => {
        templateSelect.add(new Option(template.name, template.id, false, user.template_id === template.id));
    });
    openModal('editUserModal');
}

function syncCustomSlugEnabled() {
    $('editUserCustomSlugEnabled').checked = Boolean(this.el.value.trim());
}

async function saveUserEdit() {
    const username = $('editUserName').value.trim();
    const remark = $('editUserRemark').value.trim();
    const customSlug = $('editUserCustomSlug').value.trim();
    const customSlugEnabled = $('editUserCustomSlugEnabled').checked;
    const templateId = $('editUserTemplate').value;
    const traffic_limit_gb = Number($('editUserTrafficLimitGb').value || 0);
    if (!username) return warn('名称不能为空');
    if (customSlugEnabled && !customSlug) return warn('请填写自定义链接后缀');
    if (customSlug && !/^[a-zA-Z0-9_-]+$/.test(customSlug)) return warn('自定义后缀只能包含字母、数字、下划线和中划线');
    const body = {
        username, remark, traffic_limit_gb,
        custom_slug: customSlug || null,
        custom_slug_enabled: customSlugEnabled
    };
    if (templateId) body.template_id = Number(templateId);
    await api(`/api/users/${encodeURIComponent(userState.editId)}`, { method: 'PUT', body });
    closeModal('editUserModal');
    notify.success('用户信息已保存');
    refresh(['users']);
}

async function toggleUserStatus(id, enabled) {
    if (!enabled) {
        const ok = await confirmDialog({
            title: '停用订阅',
            message: '停用后客户端无法再下载订阅，专属 3x-ui 客户端会在同步时停用。已经下载的共享节点需要在对应后端撤销。',
            confirmText: '停用',
            danger: true
        });
        if (!ok) return;
    }
    await api(`/api/users/${encodeURIComponent(id)}`, { method: 'PUT', body: { enabled: Boolean(enabled) } });
    notify.success(enabled ? '订阅已启用' : '订阅已停用');
    refresh(['users']);
}

async function deleteUser(id) {
    const ok = await confirmDialog({ title: '删除用户', message: '确定要删除此用户吗？', confirmText: '删除', danger: true });
    if (!ok) return;
    if (!await deleteWithForceFallback(`/api/users/${encodeURIComponent(id)}`, '删除用户')) return;
    userState.expanded.delete(Number(id));
    notify.success('用户已删除');
    refresh(['users', 'stats', 'subscriptions', 'nodes']);
}

// ============ 用户订阅分配 ============

async function showAssignSubscriptionsModal(userId) {
    const user = findUser(userId);
    userState.currentId = Number(userId);
    $('assignUserName').textContent = user ? user.username : '';
    const container = $('subscriptionSelection');
    containerState(container, 'loading', { message: '正在加载订阅分组…' });
    openModal('assignSubscriptionsModal');

    const ticket = seq.start('user-subscriptions');
    try {
        const userSubscriptions = await api(`/api/users/${encodeURIComponent(userId)}/subscriptions`, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        const selected = new Set((userSubscriptions || []).map(sub => Number(sub.id)));
        if (!subState.items.length) {
            containerState(container, 'empty', { message: '暂无订阅分组，请先在订阅管理中创建分组' });
            return;
        }
        container.innerHTML = subState.items.map(sub => R.selectionItem({
            value: sub.id,
            checked: selected.has(Number(sub.id)),
            title: sub.name,
            meta: `${sub.node_count ?? 0} 个节点 • 创建于 ${sub.created_at || '-'}`,
            idPrefix: 'assign-sub'
        })).join('');
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        containerState(container, 'error', {
            message: `加载失败：${error.message}`, retry: () => showAssignSubscriptionsModal(userId)
        });
    }
}

async function saveUserSubscriptions() {
    const subscriptionIds = Array.from(document.querySelectorAll('#subscriptionSelection input[type="checkbox"]:checked'))
        .map(checkbox => Number(checkbox.value));
    await api(`/api/users/${encodeURIComponent(userState.currentId)}/subscriptions`, {
        method: 'POST', body: { subscription_ids: subscriptionIds }
    });
    closeModal('assignSubscriptionsModal');
    notify.success('订阅分配已保存');
    refresh(['users', 'subscriptions', 'nodes']);
}

// ============ 用户 3x-ui 节点管理弹窗 ============

function userNodeDateTimeLocalFromMs(value) {
    const timestamp = Number(value || 0);
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    const pad = number => String(number).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function userNodeMsFromDateTimeLocal(value) {
    if (!value) return 0;
    const timestamp = new Date(value).getTime();
    return Number.isNaN(timestamp) ? 0 : timestamp;
}

function resetUserNodeCreateForm() {
    const form = document.getElementById('userNodeCreateForm');
    setVisible(form, false);
    userState.createMode = 'existing';
    userState.quickAdvancedOpen = false;
    userState.quickAutoPort = 0;
    delete xuiState.editors[USER_QUICK_INBOUND_PREFIX];
    [
        'userNodeCreateExpiry',
        'userXuiComment',
        'userQuickInboundName',
        'userQuickInboundPort',
        'userQuickInboundExpiry',
        'userQuickClientComment'
    ].forEach(id => {
        const field = document.getElementById(id);
        if (field) field.value = '';
    });
    const limit = document.getElementById('userNodeCreateLimitGb');
    if (limit) limit.value = '';
    const reset = document.getElementById('userNodeCreateReset');
    if (reset) reset.value = '';
    const limitIp = document.getElementById('userXuiLimitIp');
    if (limitIp) limitIp.value = '0';
    const enable = document.getElementById('userXuiEnable');
    if (enable) enable.checked = true;
    const inboundContainer = document.getElementById('userXuiInboundSelection');
    if (inboundContainer) inboundContainer.innerHTML = '';
    const quickLimit = document.getElementById('userQuickInboundTotalGb');
    if (quickLimit) quickLimit.value = '0';
    const quickReset = document.getElementById('userQuickInboundReset');
    if (quickReset) quickReset.value = '0';
    const quickLimitIp = document.getElementById('userQuickClientLimitIp');
    if (quickLimitIp) quickLimitIp.value = '0';
    const quickProtocol = document.getElementById('userQuickInboundProtocol');
    if (quickProtocol) quickProtocol.value = 'vless';
    const quickNetwork = document.getElementById('userQuickInboundNetwork');
    if (quickNetwork) quickNetwork.value = 'tcp';
    const quickSecurity = document.getElementById('userQuickInboundSecurity');
    if (quickSecurity) quickSecurity.value = 'none';
    const quickEnable = document.getElementById('userQuickClientEnable');
    if (quickEnable) quickEnable.checked = true;
    const quickAdvanced = document.getElementById('userQuickAdvancedConfig');
    setVisible(quickAdvanced, false);
    const quickMount = document.getElementById(xuiInboundMountId(USER_QUICK_INBOUND_PREFIX));
    if (quickMount) quickMount.innerHTML = '';
    const quickAdvancedButton = document.getElementById('userQuickAdvancedToggle');
    if (quickAdvancedButton) quickAdvancedButton.textContent = '展开完整配置';
}

function toggleUserNodeCreateForm(forceOpen, mode = userState.createMode || 'existing') {
    const form = document.getElementById('userNodeCreateForm');
    if (!form) return;
    const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : form.hidden;
    setVisible(form, shouldOpen);
    if (shouldOpen) showUserNodeCreateMode(mode);
}

function showUserNodeCreateMode(mode) {
    userState.createMode = mode === 'quick' ? 'quick' : 'existing';
    const existingSection = document.getElementById('userNodeExistingCreateSection');
    const quickSection = document.getElementById('userNodeQuickCreateSection');
    setVisible(existingSection, userState.createMode === 'existing');
    setVisible(quickSection, userState.createMode === 'quick');
    document.querySelectorAll('[data-user-node-create-mode]').forEach(button => {
        const active = button.dataset.userNodeCreateMode === userState.createMode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
    });
    if (userState.createMode === 'existing') {
        loadUserXuiBackendInbounds();
    } else {
        initUserQuickInboundForm();
    }
}

function userNodeExpiryLabel(value) {
    const timestamp = Number(value || 0);
    if (!timestamp) return '永不过期';
    const date = new Date(timestamp);
    return Number.isNaN(date.getTime()) ? '未知' : date.toLocaleString();
}

function userNodeResetLabel(value) {
    const labels = {
        0: '从不',
        1: '每日',
        2: '每周',
        3: '每月'
    };
    const reset = Number(value || 0);
    return labels[reset] || `策略 ${reset}`;
}

function renderUserXuiBackendOptions(backends, selectedBackendId) {
    const options = !backends.length
        ? '<option value="">暂无 3x-ui 后端</option>'
        : backends.map(backend => `
        <option value="${esc(backend.id)}" ${Number(backend.id) === Number(selectedBackendId) ? 'selected' : ''}>
            ${escapeHtml(backend.name || `后端 ${backend.id}`)}
        </option>
    `).join('');
    ['userXuiBackendSelect', 'userQuickXuiBackendSelect'].forEach(id => {
        const select = document.getElementById(id);
        if (select) select.innerHTML = options;
    });
}

function renderUserXuiInbounds(inbounds, inboundError = '') {
    const container = document.getElementById('userXuiInboundSelection');
    if (!container) return;
    if (inboundError) {
        containerState(container, 'error', { message: inboundError, retry: loadUserXuiBackendInbounds });
        return;
    }
    if (!inbounds.length) {
        containerState(container, 'empty', { message: '暂无可用入站，请先在 3x-ui 后端创建入站节点。' });
        return;
    }
    container.innerHTML = inbounds.map(inbound => {
        const supported = inbound.subscription_supported !== false && inbound.enable !== false;
        const reason = inbound.enable === false ? '入站未启用' : (inbound.unsupported_reason || '');
        return `
            <label class="user-node-card user-xui-inbound-card ${supported ? '' : 'disabled'}">
                <input type="checkbox" class="user-xui-inbound-checkbox" value="${esc(inbound.id)}" ${supported ? '' : 'disabled'}>
                <span class="user-xui-inbound-main">
                    <strong>${escapeHtml(inbound.remark || `Inbound ${inbound.id}`)}</strong>
                    <small>${escapeHtml(String(inbound.protocol || '').toUpperCase())} · ${escapeHtml(inbound.network || 'tcp')} · ${escapeHtml(String(inbound.port || '-'))}</small>
                    ${reason ? `<em>${escapeHtml(reason)}</em>` : ''}
                </span>
            </label>
        `;
    }).join('');
}

function userXuiClientBadges(client) {
    const statusBadge = client.last_error
        ? `<span class="badge badge-danger">${escapeHtml(client.last_error)}</span>`
        : `<span class="badge ${client.enabled ? 'badge-success' : 'badge-secondary'}">${client.enabled ? '启用' : '禁用'}</span>`;
    const onlineBadge = client.online ? '<span class="badge badge-info">在线</span>' : '';
    let inboundBadge = '';
    if (client.inbound_enable === false) inboundBadge = '<span class="badge badge-secondary">入站禁用</span>';
    else if (client.inbound_expired) inboundBadge = '<span class="badge badge-danger">入站过期</span>';
    else if (client.inbound_exhausted) inboundBadge = '<span class="badge badge-danger">流量耗尽</span>';
    return [statusBadge, onlineBadge, inboundBadge].filter(Boolean).join(' ');
}

function renderUserXuiClients(clients) {
    const container = document.getElementById('userNodeSelection');
    if (!container) return;
    if (!clients.length) {
        containerState(container, 'empty', { message: '该用户还没有 3x-ui 客户端。点击上方按钮为其创建。' });
        return;
    }
    container.innerHTML = clients.map(client => {
        const clientLimit = Number(client.traffic_limit || 0);
        const usage = `${formatBytes(client.traffic_used || 0)} / ${clientLimit ? formatBytes(clientLimit) : '不限'}`;
        const expiryValue = userNodeDateTimeLocalFromMs(client.expiry_time);
        const expiryText = userNodeExpiryLabel(client.expiry_time);
        return `
            <div class="user-node-card selected" data-user-xui-client-id="${esc(client.id)}">
                <div class="user-node-checkline">
                    <span>
                        <strong>${escapeHtml(client.display_name || client.inbound_name || client.client_email)}</strong>
                        ${userXuiClientBadges(client)}
                        <small>${escapeHtml(client.backend_name)} · ${escapeHtml(client.inbound_name)} · ${escapeHtml(String(client.inbound_protocol || '').toUpperCase())}</small>
                        <small>${escapeHtml(client.client_email)} · ${escapeHtml(usage)} · ${escapeHtml(expiryText)}</small>
                    </span>
                </div>
                <div class="user-node-fields">
                    <label>
                        <span>显示名称</span>
                        <input type="text" class="user-xui-display-name" value="${escapeHtml(client.display_name || '')}">
                    </label>
                    <label>
                        <span>客户端流量上限 GB</span>
                        <input type="number" min="0" step="0.1" class="user-node-limit" value="${esc(client.traffic_limit_gb ?? 0)}">
                    </label>
                    <label>
                        <span>客户端到期</span>
                        <input type="datetime-local" class="user-node-expiry" value="${esc(expiryValue)}">
                    </label>
                    <label>
                        <span>IP 限制</span>
                        <input type="number" min="0" class="user-xui-limit-ip" value="${esc(client.limit_ip || 0)}">
                    </label>
                    <label>
                        <span>备注</span>
                        <input type="text" class="user-xui-comment" value="${escapeHtml(client.comment || '')}">
                    </label>
                    <label class="user-xui-enable-line">
                        <span>启用</span>
                        <input type="checkbox" class="user-xui-enable" ${client.desired_enabled ? 'checked' : ''}>
                    </label>
                </div>
                <div class="user-node-create-footer">
                    <button class="btn btn-secondary btn-small" type="button" data-user-xui-save-button="${esc(client.id)}" ${act('updateUserXuiClient', client.id)}>保存到 3x-ui</button>
                    <button class="btn btn-danger-soft btn-small" type="button" ${act('deleteUserXuiClient', client.id)}>删除客户端</button>
                </div>
            </div>
        `;
    }).join('');
}

async function loadUserXuiClientData(userId = userState.currentId, options = {}) {
    if (!userId) return;
    const sync = options.sync === false ? 0 : 1;
    const includeInbounds = options.includeInbounds === true ? 1 : 0;
    const backendId = options.backendId || document.getElementById('userXuiBackendSelect')?.value || '';
    const params = new URLSearchParams({
        sync: String(sync),
        include_inbounds: String(includeInbounds)
    });
    if (backendId) params.set('backend_id', backendId);
    const ticket = seq.start('user-xui-clients');
    let data;
    try {
        data = await api(`/api/users/${encodeURIComponent(userId)}/xui-clients?${params}`, { signal: ticket.signal });
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        if (!userState.xui.clients.length) {
            containerState(document.getElementById('userNodeSelection'), 'error', {
                message: `加载 3x-ui 客户端失败：${error.message}`,
                retry: () => loadUserXuiClientData(userId, options)
            });
            return;
        }
        throw error;
    }
    if (!ticket.isCurrent() || Number(userId) !== Number(userState.currentId)) return;
    const responseIncludesInbounds = data.include_inbounds !== false;
    userState.xui = {
        clients: data.clients || [],
        backends: data.backends || [],
        inbounds: responseIncludesInbounds ? (data.inbounds || []) : (userState.xui.inbounds || []),
        selectedBackendId: data.selected_backend_id || null
    };
    renderUserXuiBackendOptions(userState.xui.backends, userState.xui.selectedBackendId);
    if (responseIncludesInbounds) {
        renderUserXuiInbounds(userState.xui.inbounds, data.inbound_error || '');
    }
    renderUserXuiClients(userState.xui.clients);
}

async function loadUserXuiBackendInbounds() {
    if (!userState.currentId) return;
    const backendId = document.getElementById('userXuiBackendSelect')?.value || '';
    await loadUserXuiClientData(userState.currentId, { sync: false, backendId, includeInbounds: true });
}

function userQuickTimestamp() {
    const date = new Date();
    const pad = number => String(number).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function userQuickDefaultInboundName() {
    const username = userState.currentName || 'user';
    return `${username}-${userQuickTimestamp()}`;
}

function selectedUserQuickBackendId() {
    return Number(
        document.getElementById('userQuickXuiBackendSelect')?.value
        || userState.xui.selectedBackendId
        || xuiDefaultInboundBackendId()
        || 0
    );
}

function initUserQuickInboundForm(forceRender = false) {
    const backendId = selectedUserQuickBackendId();
    if (!backendId) return;

    const nameInput = document.getElementById('userQuickInboundName');
    if (nameInput && !nameInput.value.trim()) nameInput.value = userQuickDefaultInboundName();

    const portInput = document.getElementById('userQuickInboundPort');
    if (portInput && !portInput.value) {
        userState.quickAutoPort = randomXuiInboundPort(backendId);
        portInput.value = String(userState.quickAutoPort);
    }

    const protocol = document.getElementById('userQuickInboundProtocol');
    if (protocol && !protocol.value) protocol.value = 'vless';
    const network = document.getElementById('userQuickInboundNetwork');
    if (network && !network.value) network.value = 'tcp';
    const security = document.getElementById('userQuickInboundSecurity');
    if (security && !security.value) security.value = 'none';

    const mount = document.getElementById(xuiInboundMountId(USER_QUICK_INBOUND_PREFIX));
    if (mount && (forceRender || !mount.innerHTML.trim())) {
        xuiState.editors[USER_QUICK_INBOUND_PREFIX] = {
            activeTab: 'base',
            mode: 'add',
            inbound: null,
            backendId
        };
        renderXuiInboundEditor(USER_QUICK_INBOUND_PREFIX);
    } else {
        xuiState.editors[USER_QUICK_INBOUND_PREFIX] = {
            ...(xuiState.editors[USER_QUICK_INBOUND_PREFIX] || {}),
            backendId
        };
    }

    syncUserQuickFieldsToEditor();
    const advanced = document.getElementById('userQuickAdvancedConfig');
    setVisible(advanced, userState.quickAdvancedOpen);
}

function handleUserQuickBackendChange() {
    const backendId = selectedUserQuickBackendId();
    const portInput = document.getElementById('userQuickInboundPort');
    if (portInput && (!portInput.value || Number(portInput.value) === Number(userState.quickAutoPort || 0))) {
        userState.quickAutoPort = randomXuiInboundPort(backendId);
        portInput.value = String(userState.quickAutoPort);
    }
    initUserQuickInboundForm(true);
}

function randomizeUserQuickInboundPort() {
    const backendId = selectedUserQuickBackendId();
    if (!backendId) {
        warn('请先选择 3x-ui 后端');
        return;
    }
    userState.quickAutoPort = randomXuiInboundPort(backendId);
    const portInput = document.getElementById('userQuickInboundPort');
    if (portInput) portInput.value = String(userState.quickAutoPort);
    syncUserQuickFieldsToEditor();
}

function toggleUserQuickFullConfig(forceOpen) {
    userState.quickAdvancedOpen = typeof forceOpen === 'boolean' ? forceOpen : !userState.quickAdvancedOpen;
    initUserQuickInboundForm();
    const advanced = document.getElementById('userQuickAdvancedConfig');
    setVisible(advanced, userState.quickAdvancedOpen);
    const button = document.getElementById('userQuickAdvancedToggle');
    if (button) button.textContent = userState.quickAdvancedOpen ? '收起完整配置' : '展开完整配置';
}

function syncUserQuickFieldsToEditor() {
    const prefix = USER_QUICK_INBOUND_PREFIX;
    const mount = document.getElementById(xuiInboundMountId(prefix));
    if (!mount || !mount.innerHTML.trim()) return;

    const backendId = selectedUserQuickBackendId();
    const fieldValues = {
        BackendId: backendId,
        Remark: document.getElementById('userQuickInboundName')?.value.trim() || '',
        Port: document.getElementById('userQuickInboundPort')?.value || '',
        Protocol: document.getElementById('userQuickInboundProtocol')?.value || 'vless',
        Network: document.getElementById('userQuickInboundNetwork')?.value || 'tcp',
        Security: document.getElementById('userQuickInboundSecurity')?.value || 'none',
        TotalGb: document.getElementById('userQuickInboundTotalGb')?.value || '0',
        ExpiryTime: document.getElementById('userQuickInboundExpiry')?.value || '',
        Reset: document.getElementById('userQuickInboundReset')?.value || '0'
    };

    Object.entries(fieldValues).forEach(([field, value]) => {
        const input = xuiInboundField(prefix, field);
        if (input) input.value = value;
    });
    const enableInput = xuiInboundField(prefix, 'Enable');
    if (enableInput) enableInput.checked = true;

    xuiState.editors[prefix] = {
        ...(xuiState.editors[prefix] || {}),
        backendId
    };
    refreshXuiInboundEditor(prefix);
    const actualSecurity = xuiInboundField(prefix, 'Security')?.value || 'none';
    const quickSecurity = document.getElementById('userQuickInboundSecurity');
    if (quickSecurity && quickSecurity.value !== actualSecurity) {
        quickSecurity.value = actualSecurity;
    }
    updateXuiInboundAdvancedPreview(prefix, false);
}

function validateUserQuickInboundPayload(payload) {
    const protocol = String(payload.protocol || '').toLowerCase();
    const network = String(payload.streamSettings?.network || 'tcp').toLowerCase();
    if (!USER_XUI_SUBSCRIPTION_PROTOCOLS.has(protocol)) {
        warn(`协议 ${protocol || 'unknown'} 暂不支持生成用户订阅`);
        return false;
    }
    if (!USER_XUI_SUBSCRIPTION_NETWORKS.has(network)) {
        warn(`传输 ${network || 'unknown'} 暂不支持生成用户订阅`);
        return false;
    }
    return true;
}

async function createInboundForCurrentUser() {
    if (!userState.currentId) return;
    const backendId = selectedUserQuickBackendId();
    const inboundTotalGb = Number(document.getElementById('userQuickInboundTotalGb')?.value || 0);
    const limitIp = Number(document.getElementById('userQuickClientLimitIp')?.value || 0);

    if (!backendId) {
        warn('请选择 3x-ui 后端');
        return;
    }
    if (inboundTotalGb < 0 || limitIp < 0) {
        warn('数值不能小于 0');
        return;
    }

    initUserQuickInboundForm();
    syncUserQuickFieldsToEditor();
    const payload = collectXuiInboundPayload(USER_QUICK_INBOUND_PREFIX);
    if (!payload || !payload.inbound_payload) return;
    if (!validateUserQuickInboundPayload(payload.inbound_payload)) return;

    const userId = userState.currentId;
    await api(`/api/users/${encodeURIComponent(userId)}/xui-clients/create-inbound`, {
        method: 'POST',
        body: {
            backend_id: backendId,
            inbound_payload: payload.inbound_payload,
            client: {
                limit_ip: limitIp,
                comment: document.getElementById('userQuickClientComment')?.value.trim() || '',
                enable: document.getElementById('userQuickClientEnable')?.checked !== false
            }
        }
    });
    notify.success('入站已创建并挂到用户');
    markModalClean('assignUserNodesModal');

    resetUserNodeCreateForm();
    delete xuiState.inboundGroups[String(backendId)];
    delete xuiState.clientGroups[String(backendId)];
    setCurrentXuiBackendId(backendId);
    xuiState.expanded.add(Number(backendId));
    refresh(['users']);
    await Promise.all([
        loadUserXuiClientData(userId, { sync: false, backendId }),
        loadXuiInbounds(backendId, { expand: true, withClients: false }),
        loadXuiClients(backendId)
    ]);
}

async function refreshUserXuiClients() {
    if (!userState.currentId) return;
    const userId = userState.currentId;
    await api(`/api/users/${encodeURIComponent(userId)}/xui-clients/sync`, { method: 'POST' });
    notify.success('流量已同步');
    markModalClean('assignUserNodesModal');
    refresh(['users']);
    await loadUserXuiClientData(userId, { sync: false, includeInbounds: userState.createMode === 'existing' });
}

async function createNodeForCurrentUser() {
    if (!userState.currentId) return;

    const backendId = Number(document.getElementById('userXuiBackendSelect')?.value || 0);
    const inboundIds = Array.from(document.querySelectorAll('#userXuiInboundSelection .user-xui-inbound-checkbox:checked'))
        .map(item => Number(item.value))
        .filter(Boolean);
    const trafficLimitValue = document.getElementById('userNodeCreateLimitGb').value;
    const trafficLimitGb = trafficLimitValue === '' ? null : Number(trafficLimitValue || 0);
    const expiryTime = userNodeMsFromDateTimeLocal(document.getElementById('userNodeCreateExpiry').value || '');
    const resetValue = document.getElementById('userNodeCreateReset')?.value ?? '';
    const limitIp = Number(document.getElementById('userXuiLimitIp').value || 0);
    const comment = document.getElementById('userXuiComment').value.trim();

    if (!backendId) {
        warn('请选择 3x-ui 后端');
        return;
    }
    if (!inboundIds.length) {
        warn('请选择至少一个入站');
        return;
    }
    if ((trafficLimitGb !== null && trafficLimitGb < 0) || limitIp < 0) {
        warn('数值不能小于 0');
        return;
    }

    const requestBody = {
        backend_id: backendId,
        inbound_ids: inboundIds,
        limit_ip: limitIp,
        comment,
        enable: document.getElementById('userXuiEnable')?.checked !== false
    };
    if (trafficLimitGb !== null) requestBody.total_gb = trafficLimitGb;
    if (expiryTime) requestBody.expiry_time = expiryTime;
    if (resetValue !== '') requestBody.reset = Number(resetValue);

    const userId = userState.currentId;
    await api(`/api/users/${encodeURIComponent(userId)}/xui-clients`, { method: 'POST', body: requestBody });
    notify.success('客户端已创建并挂到用户');
    markModalClean('assignUserNodesModal');
    resetUserNodeCreateForm();
    refresh(['users']);
    await loadUserXuiClientData(userId, { sync: false, backendId });
}


async function showAssignUserNodesModal(userId) {
    const user = findUser(userId);
    userState.currentId = Number(userId);
    userState.currentName = user ? user.username : '';
    userState.xui = { clients: [], backends: [], inbounds: [], selectedBackendId: null };
    document.getElementById('assignNodeUserName').textContent = userState.currentName;
    resetUserNodeCreateForm();
    containerState(document.getElementById('userNodeSelection'), 'loading', { message: '正在加载 3x-ui 客户端…' });
    openModal('assignUserNodesModal');
    await loadUserXuiClientData(userState.currentId, { sync: false, includeInbounds: false });
}

async function updateUserXuiClient(clientId) {
    if (!userState.currentId) return warn('当前用户状态已失效，请重新打开管理节点窗口');
    const card = document.querySelector(`[data-user-xui-client-id="${CSS.escape(String(clientId))}"]`);
    if (!card) return warn('没有找到这个客户端卡片，请刷新后重试');
    const trafficLimitGb = Number(card.querySelector('.user-node-limit')?.value || 0);
    const limitIp = Number(card.querySelector('.user-xui-limit-ip')?.value || 0);
    if (trafficLimitGb < 0 || limitIp < 0) return warn('数值不能小于 0');

    const userId = userState.currentId;
    await api(`/api/users/${encodeURIComponent(userId)}/xui-clients/${encodeURIComponent(clientId)}`, {
        method: 'PUT',
        body: {
            total_gb: trafficLimitGb,
            expiry_time: userNodeMsFromDateTimeLocal(card.querySelector('.user-node-expiry')?.value || ''),
            limit_ip: limitIp,
            comment: card.querySelector('.user-xui-comment')?.value.trim() || '',
            display_name: card.querySelector('.user-xui-display-name')?.value.trim() || '',
            enable: card.querySelector('.user-xui-enable')?.checked === true
        }
    });
    notify.success('已保存到 3x-ui');
    markModalClean('assignUserNodesModal');
    const backendId = userState.xui.clients.find(client => Number(client.id) === Number(clientId))?.backend_id || '';
    refresh(['users']);
    await loadUserXuiClientData(userId, { sync: false, backendId });
}

async function deleteUserXuiClient(clientId) {
    if (!userState.currentId) return;
    const ok = await confirmDialog({
        title: '删除客户端', message: '确认从 3x-ui 删除这个用户的客户端吗？', confirmText: '删除', danger: true
    });
    if (!ok) return;
    const userId = userState.currentId;
    const deleted = await deleteWithForceFallback(
        `/api/users/${encodeURIComponent(userId)}/xui-clients/${encodeURIComponent(clientId)}`, '删除客户端'
    );
    if (!deleted) return;
    notify.success('客户端已删除');
    markModalClean('assignUserNodesModal');
    refresh(['users']);
    await loadUserXuiClientData(userId, { sync: false });
}

// ============ 3x-ui 格式化工具 ============

function normalizeXuiTimestamp(value) {
    const timestamp = Number(value || 0);
    if (!timestamp) return 0;
    return timestamp < 1000000000000 ? timestamp * 1000 : timestamp;
}

function formatXuiExpiry(value) {
    const timestamp = normalizeXuiTimestamp(value);
    if (!timestamp) return '不限期';
    const diff = timestamp - Date.now();
    const dateText = new Date(timestamp).toLocaleString();
    if (diff <= 0) return `${dateText}（已过期）`;
    const days = Math.ceil(diff / 86400000);
    return `${dateText}（剩余 ${days} 天）`;
}

function xuiDaysFromExpiry(value) {
    const timestamp = normalizeXuiTimestamp(value);
    if (!timestamp) return 0;
    return Math.max(0, Math.ceil((timestamp - Date.now()) / 86400000));
}

function xuiBytesToGb(bytes) {
    const value = Number(bytes || 0);
    if (!value) return 0;
    return Number((value / 1024 / 1024 / 1024).toFixed(2));
}

function getSelectedNumberValues(selectId) {
    const select = document.getElementById(selectId);
    return Array.from(select.selectedOptions).map(option => Number(option.value)).filter(Boolean);
}

function toggleXuiAuthFields() {
    const authMode = document.getElementById('xuiAuthMode').value;
    setVisible(document.getElementById('xuiTokenFields'), authMode === 'token');
    setVisible(document.getElementById('xuiPasswordFields'), authMode === 'password');
}

function getStoredXuiBackendId() {
    try {
        const stored = localStorage.getItem('xuiBackendId');
        return stored ? Number(stored) : null;
    } catch (error) {
        return null;
    }
}

function setCurrentXuiBackendId(backendId) {
    xuiState.currentBackendId = backendId ? Number(backendId) : null;
    try {
        if (xuiState.currentBackendId) localStorage.setItem('xuiBackendId', String(xuiState.currentBackendId));
        else localStorage.removeItem('xuiBackendId');
    } catch (error) {
        // 存储不可用时仅保留内存状态
    }
}

function getCurrentXuiBackend() {
    return xuiState.backends.find(backend => Number(backend.id) === Number(xuiState.currentBackendId)) || null;
}

function getXuiCpuPercent(status) {
    return Math.max(0, Math.min(100, Number(status?.cpu || 0)));
}

function getXuiUsagePercent(metric) {
    if (!metric || !metric.total) return 0;
    return Math.max(0, Math.min(100, Number(metric.current || 0) / Number(metric.total) * 100));
}

function formatMemoryText(metric) {
    if (!metric || !metric.total) return '-';
    return `${formatBytes(metric.current || 0)} / ${formatBytes(metric.total || 0)}`;
}

function setXuiBackendTestHint(message, state = 'idle') {
    const hint = document.getElementById('xuiBackendTestHint');
    if (!hint) return;
    hint.className = `xui-test-hint ${state}`;
    hint.textContent = message;
}

function formatXuiBackendTestError(message) {
    const text = String(message || '连接失败，请检查配置。');
    if (/CERTIFICATE_VERIFY_FAILED|SSLCertVerificationError|self-signed|证书校验失败|自签/i.test(text)) {
        return 'HTTPS 证书校验失败。这个后端使用自签证书时，请关闭 HTTPS 证书验证后重新测试连接。';
    }
    return text;
}


// ============ 3x-ui 后端：加载、状态轮询（15s，原地更新指标） ============

function isXuiTabActive() {
    return Boolean(document.getElementById('xui-tab')?.classList.contains('active'));
}

const xuiPoller = createPoller({
    task: () => refreshXuiStatuses(),
    interval: XUI_STATUS_REFRESH_MS,
    isActive: () => isXuiTabActive() && !document.hidden
});

function findXuiBackend(backendId) {
    return xuiState.backends.find(backend => Number(backend.id) === Number(backendId)) || null;
}

/** 将 data-usage-percent / data-ring-value 等动态尺寸通过 CSSOM 应用（不使用内联 style 字符串）。 */
function applyDynamicStyles(root) {
    root.querySelectorAll('[data-usage-percent]').forEach(node => {
        node.style.width = `${Math.max(0, Math.min(100, Number(node.dataset.usagePercent) || 0))}%`;
    });
}

function setNodeText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
}

async function loadXuiBackendList() {
    const ticket = seq.start('xui-backends');
    const data = await api('/api/xui/backends', { signal: ticket.signal });
    if (!ticket.isCurrent()) return false;
    xuiState.backends = Array.isArray(data?.backends) ? data.backends : [];
    xuiState.loaded = true;
    const knownIds = new Set(xuiState.backends.map(backend => String(backend.id)));
    [xuiState.inboundGroups, xuiState.clientGroups, xuiState.statuses].forEach(map => {
        Object.keys(map).forEach(key => { if (!knownIds.has(String(key))) delete map[key]; });
    });
    const storedId = getStoredXuiBackendId();
    const selected = findXuiBackend(xuiState.currentBackendId) || findXuiBackend(storedId) || xuiState.backends[0] || null;
    setCurrentXuiBackendId(selected ? selected.id : null);
    return true;
}

async function loadXuiDashboard() {
    const cards = document.getElementById('xui-backend-cards');
    const groups = document.getElementById('xui-inbound-groups');
    if (!xuiState.loaded) {
        containerState(cards, 'loading', { message: '正在加载 3x-ui 后端…', className: 'xui-empty-state' });
        containerState(groups, 'loading', { message: '正在加载入站节点…', className: 'xui-empty-state' });
    }
    try {
        if (!await loadXuiBackendList()) return;
    } catch (error) {
        if (isAbortError(error)) return;
        if (!xuiState.loaded) {
            const retry = () => loadXuiDashboard();
            const message = `加载 3x-ui 后端失败：${error.message}`;
            containerState(cards, 'error', { message, retry, className: 'xui-empty-state' });
            containerState(groups, 'error', { message, retry, className: 'xui-empty-state' });
        } else {
            reportError(error, '刷新 3x-ui 后端失败');
        }
        return;
    }
    renderXuiBackendCards();
    renderXuiInboundGroups();
    const backend = getCurrentXuiBackend();
    const tasks = [refreshXuiStatuses().then(renderOverview)];
    if (backend && backend.configured) {
        tasks.push(loadXuiInbounds(backend.id, { withClients: false }), loadXuiClients(backend.id));
    }
    await Promise.all(tasks);
    xuiPoller.sync(false);
}

/** 刷新所有已配置后端的状态；并发调用会复用同一个进行中的请求，绝不重叠。 */
function refreshXuiStatuses() {
    if (xuiState.statusInFlight) return xuiState.statusInFlight;
    const configured = xuiState.backends.filter(backend => backend.configured);
    xuiState.statusInFlight = Promise.all(configured.map(backend => fetchXuiBackendStatus(backend.id)))
        .then(() => updateXuiStatusViews())
        .finally(() => { xuiState.statusInFlight = null; });
    return xuiState.statusInFlight;
}

async function fetchXuiBackendStatus(backendId) {
    try {
        const data = await api(`/api/xui/server/status?backend_id=${encodeURIComponent(backendId)}`);
        xuiState.statuses[backendId] = {
            loaded: true, online: Boolean(data?.online), status: data?.status || {}, message: data?.message || ''
        };
    } catch (error) {
        if (error.code === 'unauthorized') throw error;
        xuiState.statuses[backendId] = { loaded: true, online: false, status: {}, message: error.message };
    }
    return xuiState.statuses[backendId];
}

function xuiBackendStateBadge(backend) {
    const status = xuiState.statuses[backend.id] || {};
    if (!backend.configured) return { className: 'badge-secondary', text: '未配置' };
    if (status.online) return { className: 'badge-success', text: '在线' };
    if (status.loaded) return { className: 'badge-danger', text: '离线' };
    return { className: 'badge-info', text: '检测中' };
}

function updateXuiStatusViews() {
    document.querySelectorAll('#xui-backend-cards [data-backend-card]').forEach(card => {
        const backend = findXuiBackend(card.dataset.backendCard);
        if (backend) updateXuiCardMetrics(card, backend);
    });
    document.querySelectorAll('#xui-inbound-groups [data-backend-group]').forEach(item => {
        const backend = findXuiBackend(item.dataset.backendGroup);
        if (backend) updateXuiGroupStatusBadge(item, backend);
    });
}

// ---- 后端卡片（按 id 复用 DOM，只在结构变化时重建）

function xuiRingHtml(key, label) {
    return `
        <div class="xui-ring" data-ring="${esc(key)}">
            <div class="xui-ring-circle"><span data-metric="${esc(key)}-percent">0%</span></div>
            <strong>${esc(label)}</strong>
            <small data-metric="${esc(key)}-text">-</small>
        </div>
    `;
}

function xuiBackendCardHtml(backend) {
    return `
        <div class="xui-card-header">
            <div class="xui-card-icon" aria-hidden="true">${R.icon('server')}</div>
            <div class="xui-card-title">
                <strong>${esc(backend.name || `后端 ${backend.id}`)}</strong>
                <span>${esc(backend.base_url || '未填写地址')}</span>
                <span>订阅地址：${esc(backend.public_host || '自动提取')}</span>
            </div>
            <span class="badge" data-metric="state"></span>
        </div>
        <div class="xui-card-metrics">
            ${xuiRingHtml('cpu', 'CPU')}
            ${xuiRingHtml('mem', 'RAM')}
            ${xuiRingHtml('disk', 'Disk')}
        </div>
        <div class="xui-card-lines">
            <div><span>网络</span><strong><span class="xui-up" data-metric="up">↑ 0 B/s</span> <span class="xui-down" data-metric="down">↓ 0 B/s</span></strong></div>
            <div><span>Xray</span><strong data-metric="xray">-</strong></div>
            <div><span>认证</span><strong>${backend.auth_mode === 'password' ? '用户名密码' : 'API Token'}</strong></div>
        </div>
        <div class="xui-card-actions" data-action-boundary>
            <button type="button" class="btn btn-secondary btn-small" ${act('showXuiBackendModal', backend.id)}>编辑</button>
            <button type="button" class="btn btn-secondary btn-small" ${act('testXuiBackendCard', backend.id)}>测试</button>
            <button type="button" class="btn btn-danger-soft btn-small" ${act('deleteXuiBackend', backend.id)}>删除</button>
        </div>
    `;
}

function setXuiRing(card, key, percent, subText) {
    const value = Math.max(0, Math.min(100, Number(percent || 0)));
    const ring = card.querySelector(`[data-ring="${key}"]`);
    if (ring) ring.style.setProperty('--value', String(value));
    setNodeText(card.querySelector(`[data-metric="${key}-percent"]`), `${Math.round(value)}%`);
    setNodeText(card.querySelector(`[data-metric="${key}-text"]`), subText || '');
}

function updateXuiCardMetrics(card, backend) {
    const status = xuiState.statuses[backend.id] || {};
    const statusData = status.status || {};
    const cpu = getXuiCpuPercent(statusData);
    const net = statusData.netIO || statusData.netIo || {};
    const badge = card.querySelector('[data-metric="state"]');
    const state = xuiBackendStateBadge(backend);
    if (badge) {
        const className = `badge ${state.className}`;
        if (badge.className !== className) badge.className = className;
        setNodeText(badge, state.text);
        badge.title = status.message || '';
    }
    setXuiRing(card, 'cpu', cpu, `${cpu.toFixed(1)}%`);
    setXuiRing(card, 'mem', getXuiUsagePercent(statusData.mem), formatMemoryText(statusData.mem));
    setXuiRing(card, 'disk', getXuiUsagePercent(statusData.disk), formatMemoryText(statusData.disk));
    setNodeText(card.querySelector('[data-metric="up"]'), `↑ ${formatBytes(net.up || 0)}/s`);
    setNodeText(card.querySelector('[data-metric="down"]'), `↓ ${formatBytes(net.down || 0)}/s`);
    setNodeText(card.querySelector('[data-metric="xray"]'), String(statusData.xray?.state || '-'));
}

function renderXuiBackendCards() {
    const container = document.getElementById('xui-backend-cards');
    if (!container) return;
    if (!xuiState.backends.length) {
        containerState(container, 'empty', { message: '暂无后端，点击右上角“新增后端”添加', className: 'xui-empty-state' });
        return;
    }
    const existing = new Map(Array.from(container.querySelectorAll(':scope > [data-backend-card]'))
        .map(card => [card.dataset.backendCard, card]));
    Array.from(container.children).forEach(child => {
        if (!child.matches('[data-backend-card]')) child.remove();
    });
    xuiState.backends.forEach((backend, index) => {
        const key = String(backend.id);
        const html = xuiBackendCardHtml(backend);
        let card = existing.get(key);
        existing.delete(key);
        if (!card) {
            card = document.createElement('div');
            card.dataset.backendCard = key;
            card.dataset.action = 'selectXuiBackend';
            card.dataset.args = JSON.stringify([backend.id]);
        }
        if (card._html !== html) {
            setHtmlPreservingFocus(card, html);
            card._html = html;
        }
        const isCurrent = Number(backend.id) === Number(xuiState.currentBackendId);
        card.className = `xui-backend-card${isCurrent ? ' active' : ''}`;
        if (isCurrent) card.setAttribute('aria-current', 'true');
        else card.removeAttribute('aria-current');
        if (container.children[index] !== card) container.insertBefore(card, container.children[index] || null);
        updateXuiCardMetrics(card, backend);
    });
    existing.forEach(card => card.remove());
}

async function selectXuiBackend(backendId) {
    if (Number(backendId) === Number(xuiState.currentBackendId)) return;
    setCurrentXuiBackendId(backendId || null);
    renderXuiBackendCards();
    renderXuiInboundGroups();
    const backend = getCurrentXuiBackend();
    if (!backend || !backend.configured) return;
    await Promise.all([
        loadXuiInbounds(backend.id, { withClients: false }),
        loadXuiClients(backend.id)
    ]);
}

// ---- 后端新增/编辑弹窗

function fillXuiSettingsForm(settings) {
    const values = settings || {};
    document.getElementById('xuiBackendName').value = values.name || '';
    document.getElementById('xuiBaseUrl').value = values.base_url || '';
    document.getElementById('xuiPublicHost').value = values.public_host || '';
    document.getElementById('xuiAuthMode').value = values.auth_mode || 'token';
    document.getElementById('xuiUsername').value = values.username || '';
    document.getElementById('xuiApiToken').value = '';
    document.getElementById('xuiPassword').value = '';
    document.getElementById('xuiVerifySsl').checked = values.verify_ssl !== false;
    document.getElementById('xuiTimeout').value = values.timeout || 15;
    toggleXuiAuthFields();
}

function collectXuiBackendPayload() {
    return {
        name: document.getElementById('xuiBackendName').value.trim(),
        base_url: document.getElementById('xuiBaseUrl').value.trim(),
        public_host: document.getElementById('xuiPublicHost').value.trim(),
        auth_mode: document.getElementById('xuiAuthMode').value,
        username: document.getElementById('xuiUsername').value.trim(),
        password: document.getElementById('xuiPassword').value,
        api_token: document.getElementById('xuiApiToken').value.trim(),
        verify_ssl: document.getElementById('xuiVerifySsl').checked,
        timeout: Number(document.getElementById('xuiTimeout').value || 15)
    };
}

function markXuiBackendDraftDirty() {
    const modal = document.getElementById('xuiBackendModal');
    if (!modal || !modal.classList.contains('is-open')) return;
    xuiState.draftTested = false;
    const confirmBtn = document.getElementById('xuiBackendConfirmBtn');
    if (confirmBtn) confirmBtn.disabled = true;
    const hint = document.getElementById('xuiBackendTestHint');
    if (hint && !hint.classList.contains('loading')) {
        setXuiBackendTestHint('配置已变更，请重新测试连接。', 'idle');
    }
}

function bindXuiBackendDraftDirtyHandlers() {
    ['xuiBackendName', 'xuiTimeout', 'xuiBaseUrl', 'xuiPublicHost', 'xuiAuthMode', 'xuiApiToken',
        'xuiUsername', 'xuiPassword', 'xuiVerifySsl'].forEach(id => {
        const element = document.getElementById(id);
        if (!element) return;
        const eventName = element.type === 'checkbox' || element.tagName === 'SELECT' ? 'change' : 'input';
        element.addEventListener(eventName, markXuiBackendDraftDirty);
    });
}

function showXuiBackendModal(backendId = null) {
    const backend = backendId ? findXuiBackend(backendId) : null;
    xuiState.modalMode = backend ? 'edit' : 'create';
    xuiState.editingBackendId = backend ? backend.id : null;
    xuiState.draftTested = false;
    document.getElementById('xuiBackendModalTitle').textContent = backend ? '编辑 3x-ui 后端' : '新增 3x-ui 后端';
    fillXuiSettingsForm(backend || { auth_mode: 'token', verify_ssl: true, timeout: 15 });
    let hint = '请先填写信息并测试连接。';
    if (backend) {
        const secret = backend.auth_mode === 'password'
            ? (backend.has_password ? '已保存密码' : '未保存密码')
            : (backend.has_api_token ? '已保存 API Token' : '未保存 API Token');
        hint = `${secret}${backend.updated_at ? `，最后更新：${backend.updated_at}` : ''}。修改后请重新测试连接。`;
    }
    setXuiBackendTestHint(hint, 'idle');
    document.getElementById('xuiBackendConfirmBtn').disabled = true;
    openModal('xuiBackendModal');
}

async function testXuiBackendDraft() {
    const payload = collectXuiBackendPayload();
    if (xuiState.editingBackendId) payload.backend_id = xuiState.editingBackendId;
    if (!payload.name) return setXuiBackendTestHint('请填写后端名称。', 'error');
    if (!payload.base_url) return setXuiBackendTestHint('请填写 3x-ui 面板地址。', 'error');

    xuiState.draftTested = false;
    const confirmBtn = document.getElementById('xuiBackendConfirmBtn');
    confirmBtn.disabled = true;
    setXuiBackendTestHint('正在测试连接…', 'loading');
    try {
        await api('/api/xui/backends/test-draft', { method: 'POST', body: payload });
        xuiState.draftTested = true;
        confirmBtn.disabled = false;
        setXuiBackendTestHint('连接成功，可以确认保存。', 'success');
    } catch (error) {
        if (['unauthorized', 'csrf'].includes(error.code)) throw error;
        setXuiBackendTestHint(formatXuiBackendTestError(`连接失败：${error.message}`), 'error');
    }
}

async function confirmXuiBackend() {
    if (!xuiState.draftTested) return warn('请先测试连接成功后再确认保存');
    const payload = collectXuiBackendPayload();
    if (!payload.name) return warn('请填写后端名称');
    if (!payload.base_url) return warn('请填写 3x-ui 面板地址');

    if (xuiState.modalMode === 'edit') {
        const backendId = xuiState.editingBackendId;
        if (!backendId) return warn('请先选择或新增一个 3x-ui 后端');
        await api(`/api/xui/backends/${encodeURIComponent(backendId)}`, { method: 'PUT', body: payload });
        delete xuiState.inboundGroups[String(backendId)];
        delete xuiState.clientGroups[String(backendId)];
        xuiState.expanded.delete(Number(backendId));
        setCurrentXuiBackendId(backendId);
        notify.success('后端配置已保存');
    } else {
        const data = await api('/api/xui/backends', { method: 'POST', body: payload });
        if (data?.backend?.id) setCurrentXuiBackendId(data.backend.id);
        notify.success('后端已新增');
    }
    closeModal('xuiBackendModal');
    await loadXuiDashboard();
}

async function deleteXuiBackend(backendId) {
    const targetBackendId = Number(backendId);
    if (!targetBackendId) return;
    const backend = findXuiBackend(targetBackendId);
    const name = backend ? (backend.name || `后端 ${targetBackendId}`) : `后端 ${targetBackendId}`;
    const ok = await confirmDialog({
        title: '删除 3x-ui 后端',
        message: `确定要删除 3x-ui 后端“${name}”吗？本操作只删除本系统里的连接配置，不会删除远程 3x-ui 数据。`,
        confirmText: '删除',
        danger: true
    });
    if (!ok) return;
    showResponseWarning(await api(`/api/xui/backends/${targetBackendId}`, { method: 'DELETE' }));
    delete xuiState.statuses[targetBackendId];
    delete xuiState.inboundGroups[String(targetBackendId)];
    delete xuiState.clientGroups[String(targetBackendId)];
    xuiState.expanded.delete(targetBackendId);
    if (Number(xuiState.currentBackendId) === targetBackendId) setCurrentXuiBackendId(null);
    notify.success('后端已删除');
    await loadXuiDashboard();
}

async function testXuiBackendCard(backendId) {
    const targetBackendId = Number(backendId);
    const backend = findXuiBackend(targetBackendId);
    if (!backend) return;
    if (!backend.configured) {
        warn('请先编辑该后端，测试成功并确认保存。');
        showXuiBackendModal(targetBackendId);
        return;
    }
    xuiState.statuses[targetBackendId] = { loaded: false, online: false, status: {}, message: '检测中' };
    updateXuiStatusViews();
    const status = await fetchXuiBackendStatus(targetBackendId);
    updateXuiStatusViews();
    if (status.online) notify.success('3x-ui 连接成功');
    else notify.error(`连接失败：${status.message || '未知错误'}`);
}

// ============ 3x-ui 入站与客户端分组（按后端原地更新） ============

function xuiBackendQueryFor(backendId) {
    const targetBackendId = backendId || xuiState.currentBackendId;
    if (!targetBackendId) throw new Error('请先选择一个 3x-ui 后端');
    return `backend_id=${encodeURIComponent(targetBackendId)}`;
}

function ensureXuiBackendSelected() {
    if (!xuiState.currentBackendId) {
        warn('请先选择或新增一个 3x-ui 后端');
        return false;
    }
    return true;
}

function getXuiInboundGroup(backendId) {
    const key = String(backendId);
    if (!xuiState.inboundGroups[key]) xuiState.inboundGroups[key] = { loaded: false, loading: false, error: '', inbounds: [] };
    return xuiState.inboundGroups[key];
}

function getXuiInboundsForBackend(backendId) {
    return getXuiInboundGroup(backendId).inbounds || [];
}

function getXuiClientGroup(backendId) {
    const key = String(backendId);
    if (!xuiState.clientGroups[key]) xuiState.clientGroups[key] = { loaded: false, loading: false, error: '', clients: [] };
    return xuiState.clientGroups[key];
}

function getXuiClientsForBackend(backendId) {
    return getXuiClientGroup(backendId).clients || [];
}

async function loadXuiInbounds(backendId = xuiState.currentBackendId, options = {}) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    if (!targetBackendId) return;
    const backend = findXuiBackend(targetBackendId);
    const group = getXuiInboundGroup(targetBackendId);
    if (!backend || !backend.configured) {
        Object.assign(group, {
            loaded: true, loading: false, inbounds: [], error: backend ? '当前后端还未配置完整' : '后端不存在'
        });
        renderXuiInboundGroups();
        return;
    }
    if (options.expand) xuiState.expanded.add(targetBackendId);

    const ticket = seq.start(`xui-inbounds-${targetBackendId}`);
    group.loading = true;
    group.error = '';
    renderXuiInboundGroups();
    try {
        const data = await api(`/api/xui/inbounds?${xuiBackendQueryFor(targetBackendId)}`, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        Object.assign(group, { loaded: true, loading: false, error: '', inbounds: data?.inbounds || [] });
        renderXuiInboundGroups();
        if (options.withClients !== false) {
            const clientGroup = getXuiClientGroup(targetBackendId);
            if (!clientGroup.loaded && !clientGroup.loading) await loadXuiClients(targetBackendId);
        }
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        Object.assign(group, { loaded: true, loading: false, error: `加载入站节点失败：${error.message}`, inbounds: [] });
        renderXuiInboundGroups();
    }
}

async function loadXuiClients(backendId = xuiState.currentBackendId) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    if (!targetBackendId) return;
    const clientGroup = getXuiClientGroup(targetBackendId);
    const ticket = seq.start(`xui-clients-${targetBackendId}`);
    clientGroup.loading = true;
    clientGroup.error = '';
    renderXuiInboundGroups();
    try {
        const data = await api(`/api/xui/clients?${xuiBackendQueryFor(targetBackendId)}`, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        Object.assign(clientGroup, { loaded: true, loading: false, error: '', clients: data?.clients || [] });
        if (Array.isArray(data?.inbounds)) {
            const inboundGroup = getXuiInboundGroup(targetBackendId);
            if (!inboundGroup.inbounds.length && !inboundGroup.loading) {
                Object.assign(inboundGroup, { loaded: true, loading: false, error: '', inbounds: data.inbounds });
            }
        }
        renderXuiInboundGroups();
    } catch (error) {
        if (isAbortError(error) || !ticket.isCurrent()) return;
        Object.assign(clientGroup, { loaded: true, loading: false, error: `加载客户端失败：${error.message}`, clients: [] });
        renderXuiInboundGroups();
    }
}

function retryXuiInbounds(backendId) {
    return loadXuiInbounds(backendId, { expand: true });
}

function retryXuiClients(backendId) {
    return loadXuiClients(backendId);
}

async function toggleXuiInboundGroup(backendId) {
    const targetBackendId = Number(backendId);
    if (!targetBackendId) return;
    if (xuiState.expanded.has(targetBackendId)) {
        xuiState.expanded.delete(targetBackendId);
        renderXuiInboundGroups();
        return;
    }
    xuiState.expanded.add(targetBackendId);
    renderXuiInboundGroups();
    const group = getXuiInboundGroup(targetBackendId);
    const clientGroup = getXuiClientGroup(targetBackendId);
    const tasks = [];
    if (!group.loaded && !group.loading) tasks.push(loadXuiInbounds(targetBackendId, { expand: true, withClients: false }));
    if (!clientGroup.loaded && !clientGroup.loading) tasks.push(loadXuiClients(targetBackendId));
    await Promise.all(tasks);
}

function updateXuiGroupStatusBadge(item, backend) {
    const badge = item.querySelector('[data-metric="group-state"]');
    if (!badge) return;
    const state = xuiBackendStateBadge(backend);
    const className = `badge ${state.className}`;
    if (badge.className !== className) badge.className = className;
    setNodeText(badge, state.text);
}

function xuiGroupHeaderHtml(backend, group, expanded) {
    const countText = group.loaded && !group.error
        ? `${group.inbounds.length} 个节点`
        : (group.loading ? '加载中' : '点击展开');
    return `
        <span class="xui-inbound-caret" aria-hidden="true">${R.icon('chevron-right')}</span>
        <span class="xui-inbound-title">
            <strong>${esc(backend.name || `后端 ${backend.id}`)}</strong>
            <small>${esc(backend.base_url || '未填写地址')} · 订阅地址 ${esc(backend.public_host || '自动提取')}</small>
        </span>
        <span class="badge" data-metric="group-state"></span>
        <span class="xui-inbound-count">${esc(countText)}</span>
    `;
}

function renderXuiInboundGroups() {
    const container = document.getElementById('xui-inbound-groups');
    if (!container || !xuiState.loaded) return;
    if (!xuiState.backends.length) {
        containerState(container, 'empty', { message: '请先新增一个 3x-ui 后端', className: 'xui-empty-state' });
        return;
    }
    const existing = new Map(Array.from(container.querySelectorAll(':scope > [data-backend-group]'))
        .map(item => [item.dataset.backendGroup, item]));
    Array.from(container.children).forEach(child => {
        if (!child.matches('[data-backend-group]')) child.remove();
    });
    xuiState.backends.forEach((backend, index) => {
        const backendId = Number(backend.id);
        const key = String(backendId);
        let item = existing.get(key);
        existing.delete(key);
        if (!item) {
            item = document.createElement('div');
            item.dataset.backendGroup = key;
            item.innerHTML = `
                <button type="button" class="xui-inbound-group-header" ${act('toggleXuiInboundGroup', backendId)}
                    aria-controls="xui-group-body-${esc(backendId)}" aria-expanded="false"></button>
                <div class="xui-inbound-group-body" id="xui-group-body-${esc(backendId)}"></div>
            `;
        }
        if (container.children[index] !== item) container.insertBefore(item, container.children[index] || null);

        const group = getXuiInboundGroup(backendId);
        const expanded = xuiState.expanded.has(backendId);
        const isCurrent = Number(xuiState.currentBackendId) === backendId;
        item.className = `xui-inbound-group${expanded ? ' expanded' : ''}${isCurrent ? ' current' : ''}`;

        const header = item.querySelector('.xui-inbound-group-header');
        header.setAttribute('aria-expanded', String(expanded));
        const headerHtml = xuiGroupHeaderHtml(backend, group, expanded);
        if (header._html !== headerHtml) {
            header.innerHTML = headerHtml;
            header._html = headerHtml;
        }
        updateXuiGroupStatusBadge(item, backend);

        const body = item.querySelector('.xui-inbound-group-body');
        const bodyHtml = expanded ? renderXuiInboundGroupBody(backend, group) : '';
        if (body._html !== bodyHtml) {
            setHtmlPreservingFocus(body, bodyHtml);
            body._html = bodyHtml;
            applyDynamicStyles(body);
        }
    });
    existing.forEach(item => item.remove());
}

function renderXuiInboundGroupBody(backend, group) {
    const backendId = Number(backend.id);
    if (!backend.configured) return '<div class="xui-group-message">该后端还未配置完整，请先编辑并测试连接</div>';
    if (group.error) {
        return `
            <div class="xui-group-message error" role="alert">
                ${esc(group.error)}
                <button type="button" class="btn btn-secondary btn-small" ${act('retryXuiInbounds', backendId)}>重试</button>
            </div>
        `;
    }
    if (!group.loaded) {
        return `<div class="xui-group-message" role="status">${group.loading ? '正在加载入站节点…' : '点击后正在准备加载…'}</div>`;
    }
    if (!group.inbounds.length) return '<div class="xui-group-message">暂无入站节点</div>';
    const clientGroup = getXuiClientGroup(backendId);
    return `
        <div class="xui-node-client-grid">
            ${group.inbounds.map(inbound => renderXuiInboundNodeCard(inbound, backendId, clientGroup)).join('')}
        </div>
    `;
}

function getXuiClientsForInbound(backendId, inboundId) {
    const targetInboundId = Number(inboundId);
    return getXuiClientsForBackend(backendId).filter(client =>
        (client.inboundIds || []).map(Number).includes(targetInboundId)
    );
}

function xuiClientCountBadge(clientGroup, clients) {
    if (!clientGroup.loaded && clientGroup.loading) return '<span class="badge badge-info">客户端加载中</span>';
    if (clientGroup.error) return '<span class="badge badge-danger">客户端加载失败</span>';
    return `<span class="badge ${clients.length ? 'badge-primary' : 'badge-danger'}">${esc(clients.length)} 个客户端</span>`;
}

function renderXuiInboundNodeCard(inbound, backendId, clientGroup) {
    const used = Number(inbound.up || 0) + Number(inbound.down || 0);
    const total = Number(inbound.total || 0);
    const percent = total ? Math.min(100, Math.round(used / total * 100)) : 0;
    const clients = getXuiClientsForInbound(backendId, inbound.id);
    return `
        <div class="xui-node-client-card">
            <div class="xui-node-parent">
                <div class="xui-node-card-header">
                    <div class="xui-node-main">
                        <span class="xui-node-kind">入站节点</span>
                        <strong>${esc(inbound.remark)}</strong>
                        <small>${esc(inbound.tag || `inbound-${inbound.id}`)}</small>
                    </div>
                    <div class="xui-node-badges">
                        <span class="badge badge-info">${esc(String(inbound.protocol || '').toUpperCase())}</span>
                        <span class="badge ${inbound.enable ? 'badge-success' : 'badge-danger'}">${inbound.enable ? '启用' : '停用'}</span>
                        ${xuiClientCountBadge(clientGroup, clients)}
                    </div>
                    <div class="xui-node-actions">
                        <button type="button" class="btn btn-primary btn-small" ${act('showAddXuiClientModal', backendId, inbound.id)}>新增客户端</button>
                        <button type="button" class="btn btn-secondary btn-small" ${act('showEditXuiInboundModal', inbound.id, backendId)}>编辑节点</button>
                        <button type="button" class="btn btn-danger-soft btn-small" ${act('deleteXuiInbound', inbound.id, backendId)}>删除节点</button>
                    </div>
                </div>
                <div class="xui-node-meta">
                    <span>端口：${esc(inbound.listen || '0.0.0.0')}:${esc(inbound.port || '-')}</span>
                    <span>流量：${esc(formatBytes(used))} / ${esc(total ? formatBytes(total) : '不限')}</span>
                    <span>到期：${esc(formatXuiExpiry(inbound.expiryTime))}</span>
                </div>
                <div class="xui-usage-bar" role="img" aria-label="流量使用 ${esc(percent)}%"><span data-usage-percent="${esc(percent)}"></span></div>
            </div>
            ${renderXuiInboundClientList(clients, backendId, inbound.id, clientGroup)}
        </div>
    `;
}

function renderXuiInboundClientList(clients, backendId, inboundId, clientGroup) {
    if (clientGroup.error) {
        return `
            <div class="xui-client-child-panel">
                <div class="xui-client-list-message error" role="alert">
                    ${esc(clientGroup.error)}
                    <button type="button" class="btn btn-secondary btn-small" ${act('retryXuiClients', backendId)}>重试</button>
                </div>
            </div>
        `;
    }
    if (!clientGroup.loaded) {
        return `<div class="xui-client-child-panel"><div class="xui-client-list-message" role="status">${clientGroup.loading ? '正在加载下级客户端…' : '下级客户端尚未加载'}</div></div>`;
    }
    if (!clients.length) {
        return `
            <div class="xui-client-child-panel empty">
                <div class="xui-client-list-message warning">
                    未绑定客户端，节点暂不可用。
                    <button type="button" class="btn btn-primary btn-small" ${act('showAddXuiClientModal', backendId, inboundId)}>为此节点新增客户端</button>
                </div>
            </div>
        `;
    }
    return `
        <div class="xui-client-child-panel">
            <div class="xui-client-list-head">
                <strong>下级客户端</strong>
                <span>${esc(clients.length)} 个</span>
            </div>
            <div class="xui-client-list">
                ${clients.map(client => renderXuiInboundClientItem(client, backendId)).join('')}
            </div>
        </div>
    `;
}

function renderXuiInboundClientItem(client, backendId) {
    const used = Number(client.traffic?.used || 0);
    const total = Number(client.totalGB || 0);
    const percent = total ? Math.min(100, Math.round(used / total * 100)) : 0;
    return `
        <div class="xui-client-row">
            <span class="xui-client-branch" aria-hidden="true"></span>
            <div class="xui-client-name">
                <span class="xui-client-kind">客户端</span>
                <strong>${esc(client.email)}</strong>
                ${client.comment ? `<small>${esc(client.comment)}</small>` : ''}
            </div>
            <div class="xui-client-status">
                <span class="badge ${client.enable ? 'badge-success' : 'badge-danger'}">${client.enable ? '启用' : '停用'}</span>
                <span class="badge ${client.online ? 'badge-success' : 'badge-secondary'}">${client.online ? '在线' : '离线'}</span>
            </div>
            <div class="xui-client-usage">
                ${esc(formatBytes(used))} / ${esc(total ? formatBytes(total) : '不限')}
                <div class="xui-usage-bar" role="img" aria-label="流量使用 ${esc(percent)}%"><span data-usage-percent="${esc(percent)}"></span></div>
            </div>
            <div class="xui-client-expiry">${esc(formatXuiExpiry(client.expiryTime))}</div>
            <div class="action-buttons">
                <button type="button" class="btn btn-secondary btn-small" ${act('showEditXuiClientModal', client.email, backendId)}>编辑</button>
                <button type="button" class="btn btn-danger-soft btn-small" ${act('deleteXuiClient', client.email, backendId)}>删除</button>
            </div>
        </div>
    `;
}

// ============ 3x-ui 入站编辑器 ============

function xuiInboundBaseId(prefix) {
    if (prefix === 'edit') return 'editXuiInbound';
    if (prefix === USER_QUICK_INBOUND_PREFIX) return 'userQuickXuiInbound';
    return 'xuiInbound';
}

function xuiInboundMountId(prefix) {
    if (prefix === 'edit') return 'editXuiInboundEditorMount';
    if (prefix === USER_QUICK_INBOUND_PREFIX) return 'userQuickXuiInboundEditorMount';
    return 'xuiInboundEditorMount';
}

function isXuiInboundCreatePrefix(prefix) {
    return prefix === 'add' || prefix === USER_QUICK_INBOUND_PREFIX;
}

function xuiInboundFieldId(prefix, field) {
    return `${xuiInboundBaseId(prefix)}${field}`;
}

function xuiInboundField(prefix, field) {
    return document.getElementById(xuiInboundFieldId(prefix, field));
}

function xuiDeepClone(value) {
    if (value === undefined || value === null) return value;
    return JSON.parse(JSON.stringify(value));
}

function xuiJson(value) {
    return JSON.stringify(value ?? {}, null, 2);
}

function xuiSelectOptions(options, selected) {
    return options.map(option => `
        <option value="${escapeHtml(option.value)}"${option.value === selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>
    `).join('');
}

function xuiConfiguredBackends() {
    return xuiState.backends.filter(backend => backend.configured);
}

function xuiDefaultInboundBackendId() {
    const configured = xuiConfiguredBackends();
    const current = configured.find(backend => Number(backend.id) === Number(xuiState.currentBackendId));
    return Number(current?.id || configured[0]?.id || 0);
}

function xuiBackendSelectOptions(selectedBackendId) {
    const configured = xuiConfiguredBackends();
    if (!configured.length) {
        return '<option value="">暂无已配置后端</option>';
    }
    return configured.map(backend => {
        const status = xuiState.statuses[backend.id] || {};
        const stateText = status.online ? '在线' : status.loaded ? '离线' : '待检测';
        const label = `${backend.name || ('后端 ' + backend.id)} - ${stateText}`;
        return `<option value="${esc(backend.id)}"${Number(backend.id) === Number(selectedBackendId) ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
}

function randomXuiInboundPort(backendId = xuiDefaultInboundBackendId()) {
    const usedPorts = new Set(
        getXuiInboundsForBackend(backendId)
            .map(inbound => Number(inbound.port || 0))
            .filter(Boolean)
    );
    const minPort = 20000;
    const maxPort = 59999;
    for (let attempt = 0; attempt < 80; attempt += 1) {
        const port = Math.floor(Math.random() * (maxPort - minPort + 1)) + minPort;
        if (!usedPorts.has(port)) return port;
    }
    return Math.floor(Math.random() * (maxPort - minPort + 1)) + minPort;
}

function xuiDateTimeLocalFromMs(value) {
    const ms = Number(value || 0);
    if (!ms) return '';
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    const pad = part => String(part).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function xuiDateTimeLocalToMs(value) {
    if (!value) return 0;
    const date = new Date(value);
    const ms = date.getTime();
    return Number.isNaN(ms) ? 0 : ms;
}

function xuiParseJsonText(rawValue, fallback, label, silent = false) {
    const raw = String(rawValue ?? '').trim();
    if (!raw) return xuiDeepClone(fallback);
    try {
        return JSON.parse(raw);
    } catch (error) {
        if (!silent) warn(`${label} JSON 格式错误: ${error.message}`);
        throw error;
    }
}

function xuiListFromText(value) {
    return String(value || '')
        .split(/[\n,]/)
        .map(item => item.trim())
        .filter(Boolean);
}

function xuiListToText(value) {
    return Array.isArray(value) ? value.join(', ') : (value || '');
}

function xuiFirstValue(...values) {
    for (const value of values) {
        if (value !== undefined && value !== null && value !== '') return value;
    }
    return '';
}

function xuiListFromAny(value) {
    if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
    return xuiListFromText(value);
}

function xuiRandomHex(length = 8) {
    const bytes = new Uint8Array(Math.ceil(length / 2));
    if (window.crypto?.getRandomValues) {
        window.crypto.getRandomValues(bytes);
    } else {
        for (let index = 0; index < bytes.length; index += 1) {
            bytes[index] = Math.floor(Math.random() * 256);
        }
    }
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').slice(0, length);
}

function xuiDefaultRealityShortIds() {
    return [xuiRandomHex(8)];
}

function xuiApiObject(data) {
    if (!data || typeof data !== 'object') return data;
    if (data.obj !== undefined) return data.obj;
    if (data.cert !== undefined) return data.cert;
    if (data.auth !== undefined) return data.auth;
    if (data.seed !== undefined) return data.seed;
    if (data.kem !== undefined) return data.kem;
    if (data.payload && typeof data.payload === 'object' && data.payload.obj !== undefined) return data.payload.obj;
    if (data.payload !== undefined) return data.payload;
    return data;
}

function xuiInboundBackendIdFor(prefix) {
    return Number(xuiInboundField(prefix, 'BackendId')?.value || xuiState.editors[prefix]?.backendId || xuiState.currentBackendId || 0);
}

function xuiReadJsonField(prefix, field, fallback, label, silent = false) {
    const el = xuiInboundField(prefix, field);
    return xuiParseJsonText(el ? el.value : '', fallback, label, silent);
}

function xuiInboundNormalizedRaw(inbound) {
    const raw = xuiDeepClone(inbound?.raw || inbound || {});
    raw.settings = xuiDeepClone(inbound?.settings || xuiParseJsonText(raw.settings, {}, 'settings', true));
    raw.streamSettings = xuiDeepClone(inbound?.streamSettings || xuiParseJsonText(raw.streamSettings, {}, 'streamSettings', true));
    raw.sniffing = xuiDeepClone(inbound?.sniffing || xuiParseJsonText(raw.sniffing, {}, 'sniffing', true));
    return raw;
}

function xuiInboundDefaultPayload(backendId = xuiDefaultInboundBackendId()) {
    return {
        enable: true,
        remark: '',
        listen: '',
        port: randomXuiInboundPort(backendId),
        protocol: 'vless',
        total: 0,
        expiryTime: 0,
        settings: { clients: [], decryption: 'none', encryption: 'none', fallbacks: [] },
        streamSettings: {
            network: 'tcp',
            security: 'none',
            tcpSettings: { acceptProxyProtocol: false, header: { type: 'none' } }
        },
        sniffing: {
            enabled: true,
            destOverride: ['http', 'tls', 'quic', 'fakedns'],
            metadataOnly: false,
            routeOnly: false
        }
    };
}

function xuiInboundInitialPayload(inbound, backendId = xuiDefaultInboundBackendId()) {
    if (!inbound) return xuiInboundDefaultPayload(backendId);
    const payload = xuiInboundNormalizedRaw(inbound);
    payload.settings = payload.settings || {};
    payload.streamSettings = payload.streamSettings || {};
    payload.sniffing = payload.sniffing || {};
    return payload;
}

function xuiInboundProtocolSections(prefix, settings) {
    const fallbackJson = xuiJson(settings.fallbacks || []);
    const accountsJson = xuiJson(settings.accounts || []);
    const peersJson = xuiJson(settings.peers || []);
    const wgAddress = Array.isArray(settings.address) ? settings.address.join(', ') : (settings.address || '10.0.0.1/24');
    const vlessSeedValues = [
        ...xuiListFromAny(settings.testseed || settings.visionTestSeed || []),
        900,
        500,
        900,
        256
    ].slice(0, 4);
    const vlessAuthSelected = (settings.decryption && settings.decryption !== 'none') || (settings.encryption && settings.encryption !== 'none')
        ? `${settings.decryption || 'none'} / ${settings.encryption || 'none'}`
        : 'None';
    return `
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="vless">
            <div class="form-group">
                <label>解密</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'Decryption')}" value="${escapeHtml(settings.decryption || 'none')}">
            </div>
            <div class="form-group">
                <label>加密</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'Encryption')}" value="${escapeHtml(settings.encryption || 'none')}">
            </div>
            <div class="form-group xui-span-2">
                <div class="xui-form-actions xui-inline-actions">
                    <button type="button" class="btn btn-secondary btn-small" ${act('fillXuiVlessAuth', prefix, 'x25519')}>X25519 认证</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('fillXuiVlessAuth', prefix, 'mlkem768')}>ML-KEM-768 认证</button>
                    <button type="button" class="btn btn-danger-soft btn-small" ${act('clearXuiVlessAuth', prefix)}>清除</button>
                </div>
                <small id="${xuiInboundFieldId(prefix, 'VlessAuthSelected')}">已选择：${escapeHtml(vlessAuthSelected)}</small>
            </div>
            <div class="form-group xui-span-2">
                <label>Vision testseed</label>
                <div class="xui-inline-fields">
                    ${vlessSeedValues.map((value, index) => `
                        <input type="number" min="0" id="${xuiInboundFieldId(prefix, `VisionSeed${index}`)}" value="${escapeHtml(value)}">
                    `).join('')}
                </div>
                <small>仅对使用 xtls-rprx-vision flow 的客户端生效；其他客户端会忽略</small>
            </div>
            <div class="form-group xui-span-2">
                <div class="xui-fallback-box">
                    <div class="xui-fallback-header">
                        <span>Fallbacks</span>
                        <div class="xui-form-actions xui-inline-actions">
                            <button type="button" class="btn btn-secondary btn-small" ${act('addXuiVlessFallback', prefix)}>添加回落</button>
                            <button type="button" class="btn btn-secondary btn-small" ${act('fillXuiVlessFallbacks', prefix)}>全部添加</button>
                        </div>
                    </div>
                    <textarea id="${xuiInboundFieldId(prefix, 'Fallbacks')}" rows="5">${escapeHtml(fallbackJson)}</textarea>
                    <small>保存到 3x-ui fallbacks JSON；不需要回落时保持 []。</small>
                </div>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="vmess">
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'DisableInsecureEncryption')}" ${settings.disableInsecureEncryption ? 'checked' : ''}> 禁用不安全加密</label>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="trojan">
            <div class="form-group xui-span-2">
                <label>Fallbacks JSON</label>
                <textarea id="${xuiInboundFieldId(prefix, 'TrojanFallbacks')}" rows="4">${escapeHtml(fallbackJson)}</textarea>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="shadowsocks">
            <div class="form-group">
                <label>加密方法</label>
                <select id="${xuiInboundFieldId(prefix, 'SsMethod')}">
                    ${xuiSelectOptions([
                        { value: 'aes-256-gcm', label: 'aes-256-gcm' },
                        { value: 'aes-128-gcm', label: 'aes-128-gcm' },
                        { value: 'chacha20-poly1305', label: 'chacha20-poly1305' },
                        { value: '2022-blake3-aes-128-gcm', label: '2022-blake3-aes-128-gcm' },
                        { value: '2022-blake3-aes-256-gcm', label: '2022-blake3-aes-256-gcm' },
                        { value: '2022-blake3-chacha20-poly1305', label: '2022-blake3-chacha20-poly1305' }
                    ], settings.method || 'aes-256-gcm')}
                </select>
            </div>
            <div class="form-group">
                <label>密码</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'SsPassword')}" value="${escapeHtml(settings.password || '')}">
            </div>
            <div class="form-group">
                <label>网络</label>
                <select id="${xuiInboundFieldId(prefix, 'SsNetwork')}">
                    ${xuiSelectOptions([
                        { value: 'tcp,udp', label: 'TCP + UDP' },
                        { value: 'tcp', label: 'TCP' },
                        { value: 'udp', label: 'UDP' }
                    ], settings.network || 'tcp,udp')}
                </select>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="wireguard">
            <div class="form-group">
                <label>Secret Key</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'WgSecretKey')}" value="${escapeHtml(settings.secretKey || '')}">
            </div>
            <div class="form-group">
                <label>地址</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'WgAddress')}" value="${escapeHtml(wgAddress)}">
            </div>
            <div class="form-group">
                <label>MTU</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'WgMtu')}" value="${Number(settings.mtu || 1420)}">
            </div>
            <div class="form-group">
                <label>Workers</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'WgWorkers')}" value="${Number(settings.workers || 0)}">
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'WgKernelMode')}" ${settings.kernelMode ? 'checked' : ''}> Kernel Mode</label>
            </div>
            <div class="form-group xui-span-2">
                <label>Peers JSON</label>
                <textarea id="${xuiInboundFieldId(prefix, 'WgPeers')}" rows="4">${escapeHtml(peersJson)}</textarea>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="hysteria2">
            <div class="form-group">
                <label>伪装地址</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'HyMasquerade')}" value="${escapeHtml(settings.masquerade || '')}">
            </div>
            <div class="form-group">
                <label>上行 Mbps</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'HyUpMbps')}" value="${Number(settings.up_mbps || settings.upMbps || 100)}">
            </div>
            <div class="form-group">
                <label>下行 Mbps</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'HyDownMbps')}" value="${Number(settings.down_mbps || settings.downMbps || 100)}">
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'HyIgnoreBandwidth')}" ${settings.ignoreClientBandwidth ? 'checked' : ''}> 忽略客户端带宽</label>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="http">
            <div class="form-group xui-span-2">
                <label>Accounts JSON</label>
                <textarea id="${xuiInboundFieldId(prefix, 'HttpAccounts')}" rows="4">${escapeHtml(accountsJson)}</textarea>
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'AllowTransparent')}" ${settings.allowTransparent ? 'checked' : ''}> Allow Transparent</label>
            </div>
            <div class="form-group">
                <label>User Level</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'HttpUserLevel')}" value="${Number(settings.userLevel || 0)}">
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="socks">
            <div class="form-group">
                <label>认证</label>
                <select id="${xuiInboundFieldId(prefix, 'SocksAuth')}">
                    ${xuiSelectOptions([{ value: 'noauth', label: 'noauth' }, { value: 'password', label: 'password' }], settings.auth || 'noauth')}
                </select>
            </div>
            <div class="form-group">
                <label>绑定 IP</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'SocksIp')}" value="${escapeHtml(settings.ip || '127.0.0.1')}">
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'SocksUdp')}" ${settings.udp !== false ? 'checked' : ''}> UDP</label>
            </div>
            <div class="form-group xui-span-2">
                <label>Accounts JSON</label>
                <textarea id="${xuiInboundFieldId(prefix, 'SocksAccounts')}" rows="4">${escapeHtml(accountsJson)}</textarea>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="dokodemo-door">
            <div class="form-group">
                <label>目标地址</label>
                <input type="text" id="${xuiInboundFieldId(prefix, 'TargetAddress')}" value="${escapeHtml(settings.address || '')}">
            </div>
            <div class="form-group">
                <label>目标端口</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'TargetPort')}" value="${Number(settings.port || 0)}">
            </div>
            <div class="form-group">
                <label>网络</label>
                <select id="${xuiInboundFieldId(prefix, 'TargetNetwork')}">
                    ${xuiSelectOptions([
                        { value: 'tcp,udp', label: 'TCP + UDP' },
                        { value: 'tcp', label: 'TCP' },
                        { value: 'udp', label: 'UDP' }
                    ], settings.network || 'tcp,udp')}
                </select>
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'FollowRedirect')}" ${settings.followRedirect ? 'checked' : ''}> Follow Redirect</label>
            </div>
        </div>
        <div class="xui-form-grid xui-protocol-section" data-xui-protocol-section="tun">
            <div class="form-group">
                <label>Stack</label>
                <select id="${xuiInboundFieldId(prefix, 'TunStack')}">
                    ${xuiSelectOptions([{ value: 'system', label: 'system' }, { value: 'gvisor', label: 'gVisor' }, { value: 'mixed', label: 'mixed' }], settings.stack || 'system')}
                </select>
            </div>
            <div class="form-group">
                <label>MTU</label>
                <input type="number" id="${xuiInboundFieldId(prefix, 'TunMtu')}" value="${Number(settings.mtu || 1500)}">
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'TunNat')}" ${settings.endpointIndependentNat ? 'checked' : ''}> Endpoint Independent NAT</label>
            </div>
            <div class="form-group checkbox-group">
                <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'TunSniff')}" ${settings.sniff !== false ? 'checked' : ''}> Sniff</label>
            </div>
        </div>
    `;
}

function renderXuiInboundEditor(prefix, inbound = null) {
    const mount = document.getElementById(xuiInboundMountId(prefix));
    if (!mount) return;

    const createMode = isXuiInboundCreatePrefix(prefix);
    const initialBackendId = createMode
        ? Number(xuiState.editors[prefix]?.backendId || xuiDefaultInboundBackendId())
        : null;
    const payload = xuiInboundInitialPayload(inbound, initialBackendId);
    const settings = payload.settings || {};
    const stream = payload.streamSettings || {};
    const sniffing = payload.sniffing || {};
    const protocol = payload.protocol || 'vless';
    const network = stream.network || 'tcp';
    const security = stream.security || 'none';
    const tlsSettings = stream.tlsSettings || stream.xtlsSettings || {};
    const realitySettings = stream.realitySettings || {};
    const tlsNestedSettings = tlsSettings.settings || {};
    const tcpSettings = stream.tcpSettings || {};
    const wsSettings = stream.wsSettings || {};
    const grpcSettings = stream.grpcSettings || {};
    const kcpSettings = stream.kcpSettings || {};
    const httpupgradeSettings = stream.httpupgradeSettings || {};
    const xhttpSettings = stream.xhttpSettings || {};
    const activeTab = xuiState.editors[prefix]?.activeTab || 'base';
    const destOverride = Array.isArray(sniffing.destOverride) ? sniffing.destOverride : ['http', 'tls', 'quic', 'fakedns'];
    const pathValue = wsSettings.path || httpupgradeSettings.path || xhttpSettings.path || '/';
    const hostValue = wsSettings.host || wsSettings.headers?.Host || httpupgradeSettings.host || xhttpSettings.host || tlsSettings.serverName || '';
    const selectedBackendId = createMode ? initialBackendId : null;
    const tlsCertificate = (Array.isArray(tlsSettings.certificates) && tlsSettings.certificates[0]) ? tlsSettings.certificates[0] : {};
    const tlsAlpnValue = xuiListToText(tlsSettings.alpn || ['h2', 'http/1.1']);
    const tlsCurveValue = xuiListToText(tlsSettings.curvePreferences || tlsNestedSettings.curvePreferences || []);
    const tlsPinnedValue = xuiListToText(tlsSettings.pinnedPeerCertificateChainSha256 || tlsNestedSettings.pinnedPeerCertSha256 || []);
    const tlsVerifyNamesValue = xuiListToText(tlsSettings.verifyPeerCertInNames || tlsNestedSettings.verifyPeerCertInNames || []);
    const realityNestedSettings = realitySettings.settings || {};
    const realityDestValue = xuiFirstValue(realitySettings.target, realitySettings.dest, 'www.amd.com:443');
    const realityServerNamesValue = xuiListToText(realitySettings.serverNames || realityNestedSettings.serverNames || (realityNestedSettings.serverName ? [realityNestedSettings.serverName] : ['www.amd.com']));
    const realityShortIdsValue = xuiListToText(
        (Array.isArray(realitySettings.shortIds) && realitySettings.shortIds.length)
            ? realitySettings.shortIds
            : ((security === 'reality' || createMode) ? xuiDefaultRealityShortIds() : [])
    );
    const realityPublicKeyValue = xuiFirstValue(realityNestedSettings.publicKey, realitySettings.publicKey);
    const realityMldsaSeedValue = xuiFirstValue(realitySettings.mldsa65Seed, realityNestedSettings.mldsa65Seed);
    const realityMldsaVerifyValue = xuiFirstValue(realityNestedSettings.mldsa65Verify, realitySettings.mldsa65Verify, realitySettings.mldsa65PublicKey);

    xuiState.editors[prefix] = {
        ...(xuiState.editors[prefix] || {}),
        mode: prefix === 'edit' ? 'edit' : 'add',
        inbound,
        seedPayload: payload,
        activeTab,
        backendId: selectedBackendId || xuiState.editors[prefix]?.backendId || null,
        autoPort: createMode ? Number(payload.port || 0) : null
    };

    mount.innerHTML = `
        <div class="xui-inbound-editor" data-prefix="${escapeHtml(prefix)}">
            <div class="xui-inbound-tabs">
                ${XUI_INBOUND_TABS.map(tab => `
                    <button type="button" class="${tab.value === activeTab ? 'active' : ''}" data-xui-inbound-tab="${esc(tab.value)}" ${act('switchXuiInboundEditorTab', prefix, tab.value)}>${escapeHtml(tab.label)}</button>
                `).join('')}
            </div>

            <div class="xui-inbound-tab-panel ${activeTab === 'base' ? 'active' : ''}" data-xui-inbound-panel="base">
                <div class="xui-form-grid">
                    ${createMode ? `
                    <div class="form-group xui-span-2">
                        <label>生成到后端</label>
                        <select id="${xuiInboundFieldId(prefix, 'BackendId')}">
                            ${xuiBackendSelectOptions(selectedBackendId)}
                        </select>
                        <small>入站节点会创建到这里选择的 3x-ui 后端</small>
                    </div>
                    ` : ''}
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'Enable')}" ${payload.enable !== false ? 'checked' : ''}> 启用</label>
                    </div>
                    <div class="form-group">
                        <label>备注</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'Remark')}" value="${escapeHtml(payload.remark || '')}" placeholder="例如: VLESS-443">
                    </div>
                    <div class="form-group">
                        <label>协议</label>
                        <select id="${xuiInboundFieldId(prefix, 'Protocol')}">${xuiSelectOptions(XUI_INBOUND_PROTOCOL_OPTIONS, protocol)}</select>
                    </div>
                    <div class="form-group">
                        <label>地址</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'Listen')}" value="${escapeHtml(payload.listen || '')}" placeholder="留空表示监听所有 IP">
                    </div>
                    <div class="form-group">
                        <label>分享地址策略</label>
                        <select id="${xuiInboundFieldId(prefix, 'ShareStrategy')}">
                            ${xuiSelectOptions([
                                { value: 'inbound', label: '入站监听地址' },
                                { value: 'backend', label: '后端面板地址' },
                                { value: 'custom', label: '高级 JSON 指定' }
                            ], 'inbound')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>订阅排序</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'SubSort')}" value="${Number(payload.subSort || payload.sort || 0)}">
                    </div>
                    <div class="form-group">
                        <label>端口</label>
                        <div class="xui-port-row">
                            <input type="number" id="${xuiInboundFieldId(prefix, 'Port')}" min="1" max="65535" value="${escapeHtml(payload.port || '')}" placeholder="自动随机">
                            ${createMode ? `<button type="button" class="btn btn-secondary btn-small" ${act('regenerateXuiInboundPort', prefix)}>随机</button>` : ''}
                        </div>
                    </div>
                    <div class="form-group">
                        <label>总流量 GB</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'TotalGb')}" min="0" step="0.1" value="${xuiBytesToGb(payload.total || 0)}">
                    </div>
                    <div class="form-group">
                        <label>流量重置</label>
                        <select id="${xuiInboundFieldId(prefix, 'Reset')}">
                            ${xuiSelectOptions([
                                { value: '0', label: '从不' },
                                { value: '1', label: '每日' },
                                { value: '2', label: '每周' },
                                { value: '3', label: '每月' }
                            ], String(payload.reset || 0))}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>到期时间</label>
                        <input type="datetime-local" id="${xuiInboundFieldId(prefix, 'ExpiryTime')}" value="${escapeHtml(xuiDateTimeLocalFromMs(payload.expiryTime || 0))}">
                    </div>
                </div>
            </div>

            <div class="xui-inbound-tab-panel ${activeTab === 'protocol' ? 'active' : ''}" data-xui-inbound-panel="protocol">
                ${xuiInboundProtocolSections(prefix, settings)}
            </div>

            <div class="xui-inbound-tab-panel ${activeTab === 'transport' ? 'active' : ''}" data-xui-inbound-panel="transport">
                <div class="xui-form-grid">
                    <div class="form-group">
                        <label>传输</label>
                        <select id="${xuiInboundFieldId(prefix, 'Network')}">${xuiSelectOptions(XUI_INBOUND_NETWORK_OPTIONS, network)}</select>
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'AcceptProxyProtocol')}" ${(tcpSettings.acceptProxyProtocol || wsSettings.acceptProxyProtocol || httpupgradeSettings.acceptProxyProtocol) ? 'checked' : ''}> Proxy Protocol</label>
                    </div>
                    <div class="form-group checkbox-group" data-xui-network-section="tcp">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'HttpObfuscation')}" ${tcpSettings.header?.type === 'http' ? 'checked' : ''}> HTTP 混淆</label>
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'Sockopt')}" ${stream.sockopt ? 'checked' : ''}> Sockopt</label>
                    </div>
                    <div class="form-group" data-xui-network-section="path">
                        <label>路径</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'Path')}" value="${escapeHtml(pathValue)}" placeholder="/ws">
                    </div>
                    <div class="form-group" data-xui-network-section="host">
                        <label>Host</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'Host')}" value="${escapeHtml(hostValue)}">
                    </div>
                    <div class="form-group" data-xui-network-section="grpc">
                        <label>gRPC 服务名</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'GrpcServiceName')}" value="${escapeHtml(grpcSettings.serviceName || '')}">
                    </div>
                    <div class="form-group" data-xui-network-section="kcp">
                        <label>mKCP Header</label>
                        <select id="${xuiInboundFieldId(prefix, 'KcpHeader')}">
                            ${xuiSelectOptions([
                                { value: 'none', label: 'none' },
                                { value: 'srtp', label: 'srtp' },
                                { value: 'utp', label: 'utp' },
                                { value: 'wechat-video', label: 'wechat-video' },
                                { value: 'dtls', label: 'dtls' },
                                { value: 'wireguard', label: 'wireguard' }
                            ], kcpSettings.header?.type || 'none')}
                        </select>
                    </div>
                    <div class="form-group" data-xui-network-section="kcp">
                        <label>mKCP MTU</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'KcpMtu')}" value="${Number(kcpSettings.mtu || 1350)}">
                    </div>
                    <div class="form-group" data-xui-network-section="kcp">
                        <label>mKCP TTI</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'KcpTti')}" value="${Number(kcpSettings.tti || 20)}">
                    </div>
                    <div class="form-group" data-xui-network-section="kcp">
                        <label>上行容量</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'KcpUplink')}" value="${Number(kcpSettings.uplinkCapacity || 5)}">
                    </div>
                    <div class="form-group" data-xui-network-section="kcp">
                        <label>下行容量</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'KcpDownlink')}" value="${Number(kcpSettings.downlinkCapacity || 20)}">
                    </div>
                    <div class="form-group checkbox-group" data-xui-network-section="kcp">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'KcpCongestion')}" ${kcpSettings.congestion ? 'checked' : ''}> Congestion</label>
                    </div>
                    <div class="form-group" data-xui-network-section="xhttp">
                        <label>XHTTP 模式</label>
                        <select id="${xuiInboundFieldId(prefix, 'XhttpMode')}">
                            ${xuiSelectOptions([
                                { value: 'auto', label: 'auto' },
                                { value: 'packet-up', label: 'packet-up' },
                                { value: 'stream-up', label: 'stream-up' },
                                { value: 'stream-one', label: 'stream-one' }
                            ], xhttpSettings.mode || 'auto')}
                        </select>
                    </div>
                    <div class="form-group xui-span-2" data-xui-network-section="xhttp">
                        <label>XHTTP Extra JSON</label>
                        <textarea id="${xuiInboundFieldId(prefix, 'XhttpExtra')}" rows="4">${escapeHtml(xuiJson(xhttpSettings.extra || {}))}</textarea>
                    </div>
                    <div class="form-group xui-span-2" data-xui-network-section="tcp">
                        <label>TCP Masks JSON</label>
                        <textarea id="${xuiInboundFieldId(prefix, 'TcpMasks')}" rows="3">${escapeHtml(xuiJson(tcpSettings.masks || []))}</textarea>
                    </div>
                </div>
            </div>

            <div class="xui-inbound-tab-panel ${activeTab === 'security' ? 'active' : ''}" data-xui-inbound-panel="security">
                <input type="hidden" id="${xuiInboundFieldId(prefix, 'Security')}" value="${escapeHtml(security)}">
                <div class="xui-segmented">
                    ${XUI_INBOUND_SECURITY_OPTIONS.map(option => `
                        <button type="button" class="${option.value === security ? 'active' : ''}" data-xui-security="${esc(option.value)}" ${act('setXuiInboundSecurity', prefix, option.value)}>${escapeHtml(option.label)}</button>
                    `).join('')}
                </div>
                <div class="xui-form-grid xui-security-fields" data-xui-security-section="tls">
                    <div class="form-group">
                        <label>SNI</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'Sni')}" value="${escapeHtml(tlsSettings.serverName || realitySettings.serverNames?.[0] || hostValue || '')}" placeholder="SNI">
                    </div>
                    <div class="form-group">
                        <label>Cipher Suites</label>
                        <select id="${xuiInboundFieldId(prefix, 'CipherSuites')}">
                            ${xuiSelectOptions([
                                { value: '', label: '自动' },
                                { value: 'TLS_AES_128_GCM_SHA256', label: 'TLS_AES_128_GCM_SHA256' },
                                { value: 'TLS_AES_256_GCM_SHA384', label: 'TLS_AES_256_GCM_SHA384' },
                                { value: 'TLS_CHACHA20_POLY1305_SHA256', label: 'TLS_CHACHA20_POLY1305_SHA256' }
                            ], tlsSettings.cipherSuites || '')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>最小版本</label>
                        <select id="${xuiInboundFieldId(prefix, 'TlsMinVersion')}">
                            ${xuiSelectOptions([{ value: '1.0', label: '1.0' }, { value: '1.1', label: '1.1' }, { value: '1.2', label: '1.2' }, { value: '1.3', label: '1.3' }], tlsSettings.minVersion || '1.2')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>最大版本</label>
                        <select id="${xuiInboundFieldId(prefix, 'TlsMaxVersion')}">
                            ${xuiSelectOptions([{ value: '1.0', label: '1.0' }, { value: '1.1', label: '1.1' }, { value: '1.2', label: '1.2' }, { value: '1.3', label: '1.3' }], tlsSettings.maxVersion || '1.3')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>uTLS</label>
                        <select id="${xuiInboundFieldId(prefix, 'TlsFingerprint')}">
                            ${xuiSelectOptions([
                                { value: 'chrome', label: 'chrome' },
                                { value: 'firefox', label: 'firefox' },
                                { value: 'safari', label: 'safari' },
                                { value: 'ios', label: 'ios' },
                                { value: 'android', label: 'android' },
                                { value: 'edge', label: 'edge' },
                                { value: '360', label: '360' },
                                { value: 'qq', label: 'qq' },
                                { value: 'random', label: 'random' },
                                { value: 'randomized', label: 'randomized' }
                            ], tlsSettings.fingerprint || tlsNestedSettings.fingerprint || 'chrome')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>ALPN</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'Alpn')}" value="${escapeHtml(tlsAlpnValue)}" placeholder="h2, http/1.1">
                    </div>
                    <div class="form-group xui-span-2">
                        <label>曲线偏好</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'CurvePreferences')}" value="${escapeHtml(tlsCurveValue)}" placeholder="例如: X25519, P-256">
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'RejectUnknownSni')}" ${tlsSettings.rejectUnknownSni ? 'checked' : ''}> 拒绝未知 SNI</label>
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'DisableSystemRoot')}" ${tlsSettings.disableSystemRoot ? 'checked' : ''}> 禁用系统根证书</label>
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'SessionResumption')}" ${tlsSettings.enableSessionResumption ? 'checked' : ''}> 会话恢复</label>
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'TlsOneTimeLoading')}" ${tlsSettings.oneTimeLoading || tlsNestedSettings.oneTimeLoading ? 'checked' : ''}> 一次性加载</label>
                    </div>
                    <div class="form-group xui-span-2">
                        <span class="form-label" id="${xuiInboundFieldId(prefix, 'TlsCertModeLabel')}">数字证书</span>
                        <input type="hidden" id="${xuiInboundFieldId(prefix, 'TlsCertMode')}" value="${escapeHtml(tlsCertificate.certificate || tlsCertificate.key ? 'content' : 'file')}">
                        <div class="xui-segmented compact" role="group" aria-labelledby="${xuiInboundFieldId(prefix, 'TlsCertModeLabel')}">
                            <button type="button" data-xui-cert-mode="file" ${act('setXuiTlsCertMode', prefix, 'file')}>文件路径</button>
                            <button type="button" data-xui-cert-mode="content" ${act('setXuiTlsCertMode', prefix, 'content')}>文件内容</button>
                        </div>
                    </div>
                    <div class="form-group" data-xui-cert-section="file">
                        <label>公钥文件</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'CertFile')}" value="${escapeHtml(tlsCertificate.certificateFile || '')}">
                    </div>
                    <div class="form-group" data-xui-cert-section="file">
                        <label>私钥文件</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'KeyFile')}" value="${escapeHtml(tlsCertificate.keyFile || '')}">
                    </div>
                    <div class="form-group" data-xui-cert-section="content">
                        <label>公钥</label>
                        <textarea id="${xuiInboundFieldId(prefix, 'CertContent')}" rows="3">${escapeHtml(tlsCertificate.certificate || '')}</textarea>
                    </div>
                    <div class="form-group" data-xui-cert-section="content">
                        <label>私钥</label>
                        <textarea id="${xuiInboundFieldId(prefix, 'KeyContent')}" rows="3">${escapeHtml(tlsCertificate.key || '')}</textarea>
                    </div>
                    <div class="form-group xui-span-2">
                        <div class="xui-form-actions">
                            <button type="button" class="btn btn-secondary btn-small" ${act('fillXuiTlsCertFromBackend', prefix)}>从面板设置证书</button>
                            <button type="button" class="btn btn-danger-soft btn-small" ${act('clearXuiTlsCertificate', prefix)}>清除</button>
                        </div>
                    </div>
                    <div class="form-group">
                        <label>OCSP Stapling</label>
                        <div class="xui-unit-row">
                            <input type="number" id="${xuiInboundFieldId(prefix, 'OcspStapling')}" min="0" value="${Number(tlsSettings.ocspStapling || tlsNestedSettings.ocspStapling || 0)}">
                            <span>s</span>
                        </div>
                    </div>
                    <div class="form-group">
                        <label>使用选项</label>
                        <select id="${xuiInboundFieldId(prefix, 'TlsUsage')}">
                            ${xuiSelectOptions([
                                { value: 'encipherment', label: 'encipherment' },
                                { value: 'verify', label: 'verify' },
                                { value: 'issue', label: 'issue' }
                            ], tlsSettings.usage || tlsNestedSettings.usage || 'encipherment')}
                        </select>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>主密钥日志</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'MasterKeyLog')}" value="${escapeHtml(tlsSettings.masterKeyLog || tlsNestedSettings.masterKeyLog || '')}" placeholder="/path/to/sslkeylog.txt">
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'EchSockopt')}" ${tlsSettings.echSockopt || tlsNestedSettings.echSockopt ? 'checked' : ''}> ECH Sockopt</label>
                    </div>
                    <div></div>
                    <div class="form-group">
                        <label>ECH key</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'EchKey')}" value="${escapeHtml(xuiFirstValue(tlsSettings.echServerKeys, tlsNestedSettings.echKey))}">
                    </div>
                    <div class="form-group">
                        <label>ECH 配置</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'EchConfig')}" value="${escapeHtml(xuiFirstValue(tlsSettings.echConfigList, tlsNestedSettings.echConfig))}">
                    </div>
                    <div class="form-group xui-span-2">
                        <div class="xui-form-actions">
                            <button type="button" class="btn btn-secondary btn-small" ${act('fetchXuiEchCertificate', prefix)}>获取 ECH 证书</button>
                            <button type="button" class="btn btn-danger-soft btn-small" ${act('clearXuiEchFields', prefix)}>清除</button>
                        </div>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>固定对端证书 SHA-256</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'PinnedPeerCertSha256')}" value="${escapeHtml(tlsPinnedValue)}" placeholder="十六进制哈希，逗号分隔">
                    </div>
                    <div class="form-group xui-span-2">
                        <label>按名称验证对端证书</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'VerifyPeerCertNames')}" value="${escapeHtml(tlsVerifyNamesValue)}" placeholder="example.com">
                    </div>
                </div>
                <div class="xui-form-grid xui-security-fields" data-xui-security-section="reality">
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'RealityShow')}" ${realitySettings.show ? 'checked' : ''}> 显示</label>
                    </div>
                    <div class="form-group">
                        <label>Xver</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'RealityXver')}" min="0" value="${Number(realitySettings.xver || 0)}">
                    </div>
                    <div class="form-group">
                        <label>uTLS</label>
                        <select id="${xuiInboundFieldId(prefix, 'RealityFingerprint')}">
                            ${xuiSelectOptions(XUI_TLS_FINGERPRINT_OPTIONS, realityNestedSettings.fingerprint || 'chrome')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>目标</label>
                        <div class="xui-port-row">
                            <input type="text" id="${xuiInboundFieldId(prefix, 'RealityDest')}" value="${escapeHtml(realityDestValue)}" placeholder="www.amd.com:443">
                            <button type="button" class="btn btn-secondary btn-small" ${act('randomizeXuiRealityTarget', prefix)}>随机</button>
                        </div>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>SNI</label>
                        <div class="xui-port-row">
                            <input type="text" id="${xuiInboundFieldId(prefix, 'RealityServerNames')}" value="${escapeHtml(realityServerNamesValue)}" placeholder="www.amd.com">
                            <button type="button" class="btn btn-secondary btn-small" ${act('syncXuiRealitySniFromTarget', prefix)}>同步</button>
                        </div>
                    </div>
                    <div class="form-group">
                        <label>最大时间差 (ms)</label>
                        <input type="number" id="${xuiInboundFieldId(prefix, 'RealityMaxTimeDiff')}" min="0" value="${Number(realitySettings.maxTimediff ?? realitySettings.maxTimeDiff ?? 0)}">
                    </div>
                    <div class="form-group">
                        <label>最小客户端版本</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'RealityMinClientVer')}" value="${escapeHtml(realitySettings.minClientVer || '')}" placeholder="25.9.11">
                    </div>
                    <div class="form-group">
                        <label>最大客户端版本</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'RealityMaxClientVer')}" value="${escapeHtml(realitySettings.maxClientVer || '')}" placeholder="25.9.11">
                    </div>
                    <div class="form-group">
                        <label>Short IDs</label>
                        <div class="xui-port-row">
                            <input type="text" id="${xuiInboundFieldId(prefix, 'RealityShortIds')}" value="${escapeHtml(realityShortIdsValue)}" placeholder="必填，逗号分隔">
                            <button type="button" class="btn btn-secondary btn-small" ${act('randomizeXuiRealityShortIds', prefix)}>随机</button>
                        </div>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>SpiderX</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'RealitySpiderX')}" value="${escapeHtml(realityNestedSettings.spiderX || '/')}">
                    </div>
                    <div class="form-group">
                        <label>公钥</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'RealityPublicKey')}" value="${escapeHtml(realityPublicKeyValue)}">
                    </div>
                    <div class="form-group">
                        <label>私钥</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'RealityPrivateKey')}" value="${escapeHtml(realitySettings.privateKey || '')}">
                    </div>
                    <div class="form-group xui-span-2">
                        <div class="xui-form-actions xui-inline-actions">
                            <button type="button" class="btn btn-secondary btn-small" ${act('fetchXuiRealityCertificate', prefix)}>获取新证书</button>
                            <button type="button" class="btn btn-danger-soft btn-small" ${act('clearXuiRealityCertificate', prefix)}>清除</button>
                        </div>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>mldsa65 Seed</label>
                        <textarea id="${xuiInboundFieldId(prefix, 'RealityMldsa65Seed')}" rows="2">${escapeHtml(realityMldsaSeedValue)}</textarea>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>mldsa65 Verify</label>
                        <textarea id="${xuiInboundFieldId(prefix, 'RealityMldsa65Verify')}" rows="2">${escapeHtml(realityMldsaVerifyValue)}</textarea>
                    </div>
                    <div class="form-group xui-span-2">
                        <div class="xui-form-actions xui-inline-actions">
                            <button type="button" class="btn btn-secondary btn-small" ${act('fetchXuiMldsa65Seed', prefix)}>获取 Seed</button>
                            <button type="button" class="btn btn-danger-soft btn-small" ${act('clearXuiMldsa65Seed', prefix)}>清除</button>
                        </div>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>主密钥日志</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'RealityMasterKeyLog')}" value="${escapeHtml(realitySettings.masterKeyLog || realityNestedSettings.masterKeyLog || '')}" placeholder="/path/to/sslkeylog.txt">
                    </div>
                    <div class="form-group xui-span-2">
                        <details class="xui-advanced-details">
                            <summary>限制 Fallback</summary>
                            <textarea id="${xuiInboundFieldId(prefix, 'RealityLimitFallback')}" rows="4">${escapeHtml(xuiJson(realitySettings.limitFallback || realityNestedSettings.limitFallback || {}))}</textarea>
                        </details>
                    </div>
                </div>
            </div>

            <div class="xui-inbound-tab-panel ${activeTab === 'sniffing' ? 'active' : ''}" data-xui-inbound-panel="sniffing">
                <div class="xui-form-grid">
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'SniffingEnabled')}" ${sniffing.enabled !== false ? 'checked' : ''}> 启用嗅探</label>
                    </div>
                    ${['http', 'tls', 'quic', 'fakedns'].map(item => `
                        <div class="form-group checkbox-group">
                            <label><input type="checkbox" id="${xuiInboundFieldId(prefix, `Sniff${item}`)}" ${destOverride.includes(item) ? 'checked' : ''}> ${escapeHtml(item)}</label>
                        </div>
                    `).join('')}
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'SniffMetadataOnly')}" ${sniffing.metadataOnly ? 'checked' : ''}> Metadata Only</label>
                    </div>
                    <div class="form-group checkbox-group">
                        <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'SniffRouteOnly')}" ${sniffing.routeOnly ? 'checked' : ''}> Route Only</label>
                    </div>
                    <div class="form-group xui-span-2">
                        <label>排除的 IP</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'SniffIpsExcluded')}" value="${escapeHtml(xuiListToText(sniffing.ipsExcluded || []))}" placeholder="IP/CIDR/geoip:* / ext:*">
                    </div>
                    <div class="form-group xui-span-2">
                        <label>排除的域名</label>
                        <input type="text" id="${xuiInboundFieldId(prefix, 'SniffDomainsExcluded')}" value="${escapeHtml(xuiListToText(sniffing.domainsExcluded || []))}" placeholder="domain:* / ext:*">
                    </div>
                </div>
            </div>

            <div class="xui-inbound-tab-panel ${activeTab === 'advanced' ? 'active' : ''}" data-xui-inbound-panel="advanced">
                <div class="form-group checkbox-group">
                    <label><input type="checkbox" id="${xuiInboundFieldId(prefix, 'AdvancedUse')}"> 保存时使用高级 JSON</label>
                </div>
                <div class="form-group">
                    <label>完整 inbound payload</label>
                    <textarea id="${xuiInboundFieldId(prefix, 'AdvancedPayload')}" rows="14" spellcheck="false"></textarea>
                </div>
                <div class="xui-form-actions">
                    <button type="button" class="btn btn-secondary btn-small" ${act('updateXuiInboundAdvancedPreview', prefix, true)}>从表单生成 JSON</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('applyXuiInboundAdvancedJson', prefix)}>从 JSON 回填表单</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('formatXuiInboundAdvancedJson', prefix)}>格式化</button>
                </div>
            </div>
        </div>
    `;

    linkLabels(mount);
    bindXuiInboundEditor(prefix);
    refreshXuiInboundEditor(prefix);
    updateXuiInboundAdvancedPreview(prefix, true);
}

function bindXuiInboundEditor(prefix) {
    const mount = document.getElementById(xuiInboundMountId(prefix));
    if (!mount) return;
    mount.querySelectorAll('input, select, textarea').forEach(el => {
        if (el.id === xuiInboundFieldId(prefix, 'AdvancedPayload')) return;
        el.addEventListener('input', () => {
            refreshXuiInboundEditor(prefix);
            updateXuiInboundAdvancedPreview(prefix, false);
        });
        el.addEventListener('change', () => {
            refreshXuiInboundEditor(prefix);
            updateXuiInboundAdvancedPreview(prefix, false);
        });
    });
    const advancedUse = xuiInboundField(prefix, 'AdvancedUse');
    if (advancedUse) {
        advancedUse.addEventListener('change', () => updateXuiInboundAdvancedPreview(prefix, false));
    }
    const backendSelect = xuiInboundField(prefix, 'BackendId');
    if (backendSelect) {
        backendSelect.addEventListener('change', () => {
            const previousAutoPort = Number(xuiState.editors[prefix]?.autoPort || 0);
            const portInput = xuiInboundField(prefix, 'Port');
            xuiState.editors[prefix] = {
                ...(xuiState.editors[prefix] || {}),
                backendId: Number(backendSelect.value || 0)
            };
            if (portInput && (!portInput.value || Number(portInput.value) === previousAutoPort)) {
                regenerateXuiInboundPort(prefix);
            }
        });
    }
}

function switchXuiInboundEditorTab(prefix, tab) {
    if (!xuiState.editors[prefix]) return;
    xuiState.editors[prefix].activeTab = tab;
    document.querySelectorAll(`#${xuiInboundMountId(prefix)} [data-xui-inbound-tab]`).forEach(button => {
        button.classList.toggle('active', button.dataset.xuiInboundTab === tab);
    });
    document.querySelectorAll(`#${xuiInboundMountId(prefix)} [data-xui-inbound-panel]`).forEach(panel => {
        panel.classList.toggle('active', panel.dataset.xuiInboundPanel === tab);
    });
}

function setXuiInboundSecurity(prefix, security) {
    const input = xuiInboundField(prefix, 'Security');
    if (input) input.value = security;
    refreshXuiInboundEditor(prefix);
    updateXuiInboundAdvancedPreview(prefix, false);
}

function setXuiTlsCertMode(prefix, mode) {
    const input = xuiInboundField(prefix, 'TlsCertMode');
    if (input) input.value = mode;
    refreshXuiInboundEditor(prefix);
    updateXuiInboundAdvancedPreview(prefix, false);
}

function clearXuiTlsCertificate(prefix) {
    ['CertFile', 'KeyFile', 'CertContent', 'KeyContent'].forEach(field => {
        const input = xuiInboundField(prefix, field);
        if (input) input.value = '';
    });
    updateXuiInboundAdvancedPreview(prefix, false);
}

async function fillXuiTlsCertFromBackend(prefix) {
    const backendId = xuiInboundBackendIdFor(prefix);
    if (!backendId) return warn('请先选择后端');
    const data = await api(`/api/xui/server/web-cert-files?${xuiBackendQueryFor(backendId)}`);
    const cert = data.cert || data.obj || data.payload || {};
    const certFile = xuiFirstValue(cert.certificateFile, cert.certFile, cert.publicKeyFile, cert.cert, cert.certificate);
    const keyFile = xuiFirstValue(cert.keyFile, cert.privateKeyFile, cert.key, cert.privateKey);
    if (!certFile && !keyFile) return warn('面板未返回证书路径');
    if (certFile) xuiInboundField(prefix, 'CertFile').value = certFile;
    if (keyFile) xuiInboundField(prefix, 'KeyFile').value = keyFile;
    setXuiTlsCertMode(prefix, 'file');
}

function clearXuiEchFields(prefix) {
    ['EchKey', 'EchConfig'].forEach(field => {
        const input = xuiInboundField(prefix, field);
        if (input) input.value = '';
    });
    updateXuiInboundAdvancedPreview(prefix, false);
}

async function fetchXuiEchCertificate(prefix) {
    const backendId = xuiInboundBackendIdFor(prefix);
    if (!backendId) return warn('请先选择后端');
    const sni = xuiInboundField(prefix, 'Sni')?.value.trim() || '';
    if (!sni) return warn('请先填写 SNI');
    const data = await api('/api/xui/server/ech-cert', { method: 'POST', body: { backend_id: backendId, sni } });
    const cert = data.cert || data.obj || data.payload || {};
    const echKey = xuiFirstValue(cert.echServerKeys, cert.serverKeys, cert.key, cert.privateKey, cert.echKey);
    const echConfig = xuiFirstValue(cert.echConfigList, cert.configList, cert.configs, cert.echConfig);
    if (echKey) xuiInboundField(prefix, 'EchKey').value = Array.isArray(echKey) ? echKey.join(',') : echKey;
    if (echConfig) xuiInboundField(prefix, 'EchConfig').value = Array.isArray(echConfig) ? echConfig.join(',') : echConfig;
    updateXuiInboundAdvancedPreview(prefix, false);
}

function updateXuiVlessAuthLabel(prefix) {
    const label = document.getElementById(xuiInboundFieldId(prefix, 'VlessAuthSelected'));
    if (!label) return;
    const decryption = xuiInboundField(prefix, 'Decryption')?.value.trim() || 'none';
    const encryption = xuiInboundField(prefix, 'Encryption')?.value.trim() || 'none';
    label.textContent = `已选择：${decryption === 'none' && encryption === 'none' ? 'None' : `${decryption} / ${encryption}`}`;
}

async function fetchXuiServerHelper(prefix, path, label) {
    const backendId = xuiInboundBackendIdFor(prefix);
    if (!backendId) return warn('请先选择后端');
    try {
        return xuiApiObject(await api(`${path}?${xuiBackendQueryFor(backendId)}`));
    } catch (error) {
        reportError(error, `${label}失败`);
        return null;
    }
}

async function fillXuiVlessAuth(prefix, type) {
    const obj = await fetchXuiServerHelper(prefix, '/api/xui/server/vless-auth', '获取 VLESS 认证');
    if (!obj) return;
    const auths = Array.isArray(obj?.auths) ? obj.auths : (Array.isArray(obj) ? obj : []);
    if (!auths.length) {
        warn('当前后端没有返回可用的 VLESS 认证选项');
        return;
    }
    const needle = type === 'mlkem768' ? 'ml' : 'x25519';
    const auth = auths.find(item => {
        const text = `${item.id || ''} ${item.label || ''} ${item.name || ''}`.toLowerCase().replace(/[-_ ]/g, '');
        return text.includes(needle.replace(/[-_ ]/g, ''));
    }) || auths[0];
    const decryption = xuiFirstValue(auth.decryption, auth.decrypt, auth.dec, 'none');
    const encryption = xuiFirstValue(auth.encryption, auth.encrypt, auth.enc, 'none');
    if (xuiInboundField(prefix, 'Decryption')) xuiInboundField(prefix, 'Decryption').value = decryption;
    if (xuiInboundField(prefix, 'Encryption')) xuiInboundField(prefix, 'Encryption').value = encryption;
    updateXuiVlessAuthLabel(prefix);
    updateXuiInboundAdvancedPreview(prefix, false);
}

function clearXuiVlessAuth(prefix) {
    if (xuiInboundField(prefix, 'Decryption')) xuiInboundField(prefix, 'Decryption').value = 'none';
    if (xuiInboundField(prefix, 'Encryption')) xuiInboundField(prefix, 'Encryption').value = 'none';
    updateXuiVlessAuthLabel(prefix);
    updateXuiInboundAdvancedPreview(prefix, false);
}

function setXuiFallbacks(prefix, fallbacks) {
    const input = xuiInboundField(prefix, 'Fallbacks');
    if (!input) return;
    input.value = xuiJson(fallbacks);
    updateXuiInboundAdvancedPreview(prefix, false);
}

function addXuiVlessFallback(prefix) {
    const current = xuiReadJsonField(prefix, 'Fallbacks', [], 'Fallbacks', true);
    const fallbacks = Array.isArray(current) ? current : [];
    fallbacks.push({ name: '', alpn: '', path: '', dest: '', xver: 0 });
    setXuiFallbacks(prefix, fallbacks);
}

function fillXuiVlessFallbacks(prefix) {
    const backendId = xuiInboundBackendIdFor(prefix) || xuiDefaultInboundBackendId();
    const currentInboundId = Number(xuiState.editInboundId || 0);
    const fallbacks = getXuiInboundsForBackend(backendId)
        .filter(inbound => Number(inbound.id || 0) !== currentInboundId && inbound.port)
        .map(inbound => ({
            name: inbound.remark || inbound.tag || `inbound-${inbound.port}`,
            alpn: '',
            path: '',
            dest: String(inbound.port),
            xver: 0
        }));
    if (!fallbacks.length) {
        warn('当前后端没有可自动加入的其他入站节点');
        return;
    }
    setXuiFallbacks(prefix, fallbacks);
}

function syncXuiRealitySniFromTarget(prefix) {
    const dest = xuiInboundField(prefix, 'RealityDest')?.value.trim() || '';
    const host = dest.replace(/^\[?([^\]:]+)\]?.*$/, '$1');
    if (host && xuiInboundField(prefix, 'RealityServerNames')) {
        xuiInboundField(prefix, 'RealityServerNames').value = host;
    }
    updateXuiInboundAdvancedPreview(prefix, false);
}

function randomizeXuiRealityTarget(prefix) {
    const target = XUI_REALITY_TARGET_PRESETS[Math.floor(Math.random() * XUI_REALITY_TARGET_PRESETS.length)];
    if (xuiInboundField(prefix, 'RealityDest')) {
        xuiInboundField(prefix, 'RealityDest').value = target;
    }
    syncXuiRealitySniFromTarget(prefix);
}

function randomizeXuiRealityShortIds(prefix) {
    const values = [8, 4, 8, 2, 8, 8].map(length => xuiRandomHex(length));
    if (xuiInboundField(prefix, 'RealityShortIds')) {
        xuiInboundField(prefix, 'RealityShortIds').value = values.join(', ');
    }
    updateXuiInboundAdvancedPreview(prefix, false);
}

async function fetchXuiRealityCertificate(prefix) {
    const obj = await fetchXuiServerHelper(prefix, '/api/xui/server/x25519-cert', '获取 Reality 证书');
    if (!obj) return;
    const privateKey = xuiFirstValue(obj.privateKey, obj.private_key);
    const publicKey = xuiFirstValue(obj.publicKey, obj.public_key);
    if (privateKey && xuiInboundField(prefix, 'RealityPrivateKey')) xuiInboundField(prefix, 'RealityPrivateKey').value = privateKey;
    if (publicKey && xuiInboundField(prefix, 'RealityPublicKey')) xuiInboundField(prefix, 'RealityPublicKey').value = publicKey;
    updateXuiInboundAdvancedPreview(prefix, false);
}

function clearXuiRealityCertificate(prefix) {
    ['RealityPublicKey', 'RealityPrivateKey'].forEach(field => {
        const input = xuiInboundField(prefix, field);
        if (input) input.value = '';
    });
    updateXuiInboundAdvancedPreview(prefix, false);
}

async function fetchXuiMldsa65Seed(prefix) {
    const obj = await fetchXuiServerHelper(prefix, '/api/xui/server/mldsa65', '获取 ML-DSA-65 Seed');
    if (!obj) return;
    const seed = xuiFirstValue(obj.seed, obj.privateKey, obj.private_key);
    const verify = xuiFirstValue(obj.publicKey, obj.public_key, obj.verify);
    if (seed && xuiInboundField(prefix, 'RealityMldsa65Seed')) xuiInboundField(prefix, 'RealityMldsa65Seed').value = seed;
    if (verify && xuiInboundField(prefix, 'RealityMldsa65Verify')) xuiInboundField(prefix, 'RealityMldsa65Verify').value = verify;
    updateXuiInboundAdvancedPreview(prefix, false);
}

function clearXuiMldsa65Seed(prefix) {
    ['RealityMldsa65Seed', 'RealityMldsa65Verify'].forEach(field => {
        const input = xuiInboundField(prefix, field);
        if (input) input.value = '';
    });
    updateXuiInboundAdvancedPreview(prefix, false);
}

function regenerateXuiInboundPort(prefix = 'add') {
    const backendId = Number(xuiInboundField(prefix, 'BackendId')?.value || xuiState.editors[prefix]?.backendId || xuiDefaultInboundBackendId());
    const port = randomXuiInboundPort(backendId);
    const portInput = xuiInboundField(prefix, 'Port');
    if (portInput) {
        portInput.value = port;
    }
    xuiState.editors[prefix] = {
        ...(xuiState.editors[prefix] || {}),
        backendId,
        autoPort: port
    };
    refreshXuiInboundEditor(prefix);
    updateXuiInboundAdvancedPreview(prefix, false);
}

function refreshXuiInboundEditor(prefix) {
    const protocol = xuiInboundField(prefix, 'Protocol')?.value || 'vless';
    const network = xuiInboundField(prefix, 'Network')?.value || 'tcp';
    const securityInput = xuiInboundField(prefix, 'Security');
    let security = securityInput?.value || 'none';
    const mount = document.getElementById(xuiInboundMountId(prefix));
    if (!mount) return;

    const allowedSecurityValues = protocol === 'vmess'
        ? XUI_VMESS_SECURITY_VALUES
        : (protocol === 'vless' ? XUI_VLESS_SECURITY_VALUES : null);
    if (allowedSecurityValues && !allowedSecurityValues.has(security)) {
        security = 'none';
        if (securityInput) securityInput.value = security;
    }

    const hideProtocolTab = protocol === 'vmess';
    const protocolTabButton = mount.querySelector('[data-xui-inbound-tab="protocol"]');
    const protocolTabPanel = mount.querySelector('[data-xui-inbound-panel="protocol"]');
    if (protocolTabButton) protocolTabButton.classList.toggle('hidden', hideProtocolTab);
    if (protocolTabPanel) protocolTabPanel.classList.toggle('hidden', hideProtocolTab);
    if (hideProtocolTab && protocolTabPanel?.classList.contains('active')) {
        switchXuiInboundEditorTab(prefix, 'base');
    }

    mount.querySelectorAll('[data-xui-protocol-section]').forEach(section => {
        section.classList.toggle('hidden', section.dataset.xuiProtocolSection !== protocol);
    });
    mount.querySelectorAll('[data-xui-network-section]').forEach(section => {
        const target = section.dataset.xuiNetworkSection;
        const visible = target === network
            || (target === 'path' && ['ws', 'httpupgrade', 'xhttp'].includes(network))
            || (target === 'host' && ['ws', 'httpupgrade', 'xhttp'].includes(network));
        section.classList.toggle('hidden', !visible);
    });
    mount.querySelectorAll('[data-xui-security]').forEach(button => {
        const unsupportedForProtocol = allowedSecurityValues && !allowedSecurityValues.has(button.dataset.xuiSecurity);
        button.classList.toggle('hidden', unsupportedForProtocol);
        button.classList.toggle('active', button.dataset.xuiSecurity === security);
    });
    mount.querySelectorAll('[data-xui-security-section]').forEach(section => {
        const target = section.dataset.xuiSecuritySection;
        section.classList.toggle('hidden', !(
            (target === 'tls' && ['tls', 'xtls'].includes(security)) ||
            (target === 'reality' && security === 'reality')
        ));
    });

    const certMode = xuiInboundField(prefix, 'TlsCertMode')?.value || 'file';
    mount.querySelectorAll('[data-xui-cert-mode]').forEach(button => {
        button.classList.toggle('active', button.dataset.xuiCertMode === certMode);
    });
    mount.querySelectorAll('[data-xui-cert-section]').forEach(section => {
        section.classList.toggle('hidden', section.dataset.xuiCertSection !== certMode);
    });

    if (protocol === 'vless') updateXuiVlessAuthLabel(prefix);

    const advancedUse = xuiInboundField(prefix, 'AdvancedUse');
    const advancedPayload = xuiInboundField(prefix, 'AdvancedPayload');
    if (advancedPayload && advancedUse) {
        advancedPayload.readOnly = !advancedUse.checked;
        advancedPayload.classList.toggle('readonly', !advancedUse.checked);
    }
}

function buildXuiInboundSettings(prefix, protocol, existingSettings = {}, silent = false) {
    const clients = Array.isArray(existingSettings.clients) ? xuiDeepClone(existingSettings.clients) : [];
    const accounts = Array.isArray(existingSettings.accounts) ? xuiDeepClone(existingSettings.accounts) : [];
    const peers = Array.isArray(existingSettings.peers) ? xuiDeepClone(existingSettings.peers) : [];

    if (protocol === 'vless') {
        const testseed = [0, 1, 2, 3]
            .map(index => Number(xuiInboundField(prefix, `VisionSeed${index}`)?.value || 0))
            .filter(value => Number.isFinite(value));
        return {
            ...existingSettings,
            clients,
            decryption: xuiInboundField(prefix, 'Decryption')?.value.trim() || 'none',
            encryption: xuiInboundField(prefix, 'Encryption')?.value.trim() || 'none',
            testseed: testseed.length === 4 ? testseed : (Array.isArray(existingSettings.testseed) ? existingSettings.testseed : [900, 500, 900, 256]),
            fallbacks: xuiReadJsonField(prefix, 'Fallbacks', [], 'Fallbacks', silent)
        };
    }
    if (protocol === 'vmess') {
        return {
            ...existingSettings,
            clients,
            disableInsecureEncryption: Boolean(xuiInboundField(prefix, 'DisableInsecureEncryption')?.checked)
        };
    }
    if (protocol === 'trojan') {
        return {
            ...existingSettings,
            clients,
            fallbacks: xuiReadJsonField(prefix, 'TrojanFallbacks', [], 'Fallbacks', silent)
        };
    }
    if (protocol === 'shadowsocks') {
        return {
            ...existingSettings,
            clients,
            method: xuiInboundField(prefix, 'SsMethod')?.value || 'aes-256-gcm',
            password: xuiInboundField(prefix, 'SsPassword')?.value.trim() || existingSettings.password || '',
            network: xuiInboundField(prefix, 'SsNetwork')?.value || 'tcp,udp'
        };
    }
    if (protocol === 'wireguard') {
        return {
            ...existingSettings,
            secretKey: xuiInboundField(prefix, 'WgSecretKey')?.value.trim() || existingSettings.secretKey || '',
            address: String(xuiInboundField(prefix, 'WgAddress')?.value || '10.0.0.1/24').split(',').map(item => item.trim()).filter(Boolean),
            peers: xuiReadJsonField(prefix, 'WgPeers', peers, 'Peers', silent),
            mtu: Number(xuiInboundField(prefix, 'WgMtu')?.value || 1420),
            kernelMode: Boolean(xuiInboundField(prefix, 'WgKernelMode')?.checked),
            workers: Number(xuiInboundField(prefix, 'WgWorkers')?.value || 0)
        };
    }
    if (protocol === 'hysteria2') {
        return {
            ...existingSettings,
            clients,
            masquerade: xuiInboundField(prefix, 'HyMasquerade')?.value.trim() || '',
            up_mbps: Number(xuiInboundField(prefix, 'HyUpMbps')?.value || 100),
            down_mbps: Number(xuiInboundField(prefix, 'HyDownMbps')?.value || 100),
            ignoreClientBandwidth: Boolean(xuiInboundField(prefix, 'HyIgnoreBandwidth')?.checked)
        };
    }
    if (protocol === 'http') {
        return {
            ...existingSettings,
            accounts: xuiReadJsonField(prefix, 'HttpAccounts', accounts, 'Accounts', silent),
            allowTransparent: Boolean(xuiInboundField(prefix, 'AllowTransparent')?.checked),
            userLevel: Number(xuiInboundField(prefix, 'HttpUserLevel')?.value || 0)
        };
    }
    if (protocol === 'socks') {
        return {
            ...existingSettings,
            auth: xuiInboundField(prefix, 'SocksAuth')?.value || 'noauth',
            accounts: xuiReadJsonField(prefix, 'SocksAccounts', accounts, 'Accounts', silent),
            udp: Boolean(xuiInboundField(prefix, 'SocksUdp')?.checked),
            ip: xuiInboundField(prefix, 'SocksIp')?.value.trim() || '127.0.0.1',
            userLevel: Number(existingSettings.userLevel || 0)
        };
    }
    if (protocol === 'dokodemo-door') {
        return {
            ...existingSettings,
            address: xuiInboundField(prefix, 'TargetAddress')?.value.trim() || '',
            port: Number(xuiInboundField(prefix, 'TargetPort')?.value || 0),
            network: xuiInboundField(prefix, 'TargetNetwork')?.value || 'tcp,udp',
            followRedirect: Boolean(xuiInboundField(prefix, 'FollowRedirect')?.checked),
            userLevel: Number(existingSettings.userLevel || 0)
        };
    }
    if (protocol === 'tun') {
        return {
            ...existingSettings,
            mtu: Number(xuiInboundField(prefix, 'TunMtu')?.value || 1500),
            stack: xuiInboundField(prefix, 'TunStack')?.value || 'system',
            endpointIndependentNat: Boolean(xuiInboundField(prefix, 'TunNat')?.checked),
            sniff: Boolean(xuiInboundField(prefix, 'TunSniff')?.checked)
        };
    }
    return { ...existingSettings, clients };
}

function buildXuiInboundStreamSettings(prefix, existingStream = {}, silent = false) {
    const network = xuiInboundField(prefix, 'Network')?.value || 'tcp';
    const security = xuiInboundField(prefix, 'Security')?.value || 'none';
    const acceptProxyProtocol = Boolean(xuiInboundField(prefix, 'AcceptProxyProtocol')?.checked);
    const path = xuiInboundField(prefix, 'Path')?.value.trim() || '/';
    const host = xuiInboundField(prefix, 'Host')?.value.trim() || '';
    const stream = {
        ...existingStream,
        network,
        security
    };

    if (network === 'tcp') {
        stream.tcpSettings = {
            ...(existingStream.tcpSettings || {}),
            acceptProxyProtocol,
            header: { type: xuiInboundField(prefix, 'HttpObfuscation')?.checked ? 'http' : 'none' }
        };
        const masks = xuiReadJsonField(prefix, 'TcpMasks', [], 'TCP Masks', silent);
        if (Array.isArray(masks) && masks.length) stream.tcpSettings.masks = masks;
    }
    if (network === 'kcp') {
        stream.kcpSettings = {
            ...(existingStream.kcpSettings || {}),
            mtu: Number(xuiInboundField(prefix, 'KcpMtu')?.value || 1350),
            tti: Number(xuiInboundField(prefix, 'KcpTti')?.value || 20),
            uplinkCapacity: Number(xuiInboundField(prefix, 'KcpUplink')?.value || 5),
            downlinkCapacity: Number(xuiInboundField(prefix, 'KcpDownlink')?.value || 20),
            congestion: Boolean(xuiInboundField(prefix, 'KcpCongestion')?.checked),
            readBufferSize: Number(existingStream.kcpSettings?.readBufferSize || 2),
            writeBufferSize: Number(existingStream.kcpSettings?.writeBufferSize || 2),
            header: { type: xuiInboundField(prefix, 'KcpHeader')?.value || 'none' }
        };
    }
    if (network === 'ws') {
        stream.wsSettings = {
            ...(existingStream.wsSettings || {}),
            acceptProxyProtocol,
            path,
            host,
            headers: host ? { Host: host } : {}
        };
    }
    if (network === 'grpc') {
        stream.grpcSettings = {
            ...(existingStream.grpcSettings || {}),
            serviceName: xuiInboundField(prefix, 'GrpcServiceName')?.value.trim() || '',
            multiMode: Boolean(existingStream.grpcSettings?.multiMode)
        };
    }
    if (network === 'httpupgrade') {
        stream.httpupgradeSettings = {
            ...(existingStream.httpupgradeSettings || {}),
            acceptProxyProtocol,
            path,
            host,
            headers: host ? { Host: host } : {}
        };
    }
    if (network === 'xhttp') {
        stream.xhttpSettings = {
            ...(existingStream.xhttpSettings || {}),
            path,
            host,
            mode: xuiInboundField(prefix, 'XhttpMode')?.value || 'auto',
            extra: xuiReadJsonField(prefix, 'XhttpExtra', {}, 'XHTTP Extra', silent)
        };
    }

    if (xuiInboundField(prefix, 'Sockopt')?.checked) {
        stream.sockopt = existingStream.sockopt || {
            tcpFastOpen: false,
            tproxy: 'off',
            domainStrategy: 'AsIs',
            dialerProxy: ''
        };
    } else {
        delete stream.sockopt;
    }

    const sni = xuiInboundField(prefix, 'Sni')?.value.trim() || '';
    const alpn = String(xuiInboundField(prefix, 'Alpn')?.value || '').split(',').map(item => item.trim()).filter(Boolean);
    if (security === 'tls' || security === 'xtls') {
        const key = security === 'xtls' ? 'xtlsSettings' : 'tlsSettings';
        const existingTls = existingStream[key] || {};
        const nestedSettings = { ...(existingTls.settings || {}) };
        const certFile = xuiInboundField(prefix, 'CertFile')?.value.trim() || '';
        const keyFile = xuiInboundField(prefix, 'KeyFile')?.value.trim() || '';
        const certContent = xuiInboundField(prefix, 'CertContent')?.value.trim() || '';
        const keyContent = xuiInboundField(prefix, 'KeyContent')?.value.trim() || '';
        const certMode = xuiInboundField(prefix, 'TlsCertMode')?.value || 'file';
        const cipherSuites = xuiInboundField(prefix, 'CipherSuites')?.value || '';
        const fingerprint = xuiInboundField(prefix, 'TlsFingerprint')?.value || '';
        const curvePreferences = xuiListFromText(xuiInboundField(prefix, 'CurvePreferences')?.value);
        const ocspStapling = Number(xuiInboundField(prefix, 'OcspStapling')?.value || 0);
        const usage = xuiInboundField(prefix, 'TlsUsage')?.value || '';
        const masterKeyLog = xuiInboundField(prefix, 'MasterKeyLog')?.value.trim() || '';
        const echKey = xuiInboundField(prefix, 'EchKey')?.value.trim() || '';
        const echConfig = xuiInboundField(prefix, 'EchConfig')?.value.trim() || '';
        const pinnedPeerCertSha256 = xuiListFromText(xuiInboundField(prefix, 'PinnedPeerCertSha256')?.value);
        const verifyPeerCertNames = xuiListFromText(xuiInboundField(prefix, 'VerifyPeerCertNames')?.value);
        const certificate = {};
        if (certMode === 'content') {
            if (certContent) certificate.certificate = certContent;
            if (keyContent) certificate.key = keyContent;
        } else {
            if (certFile) certificate.certificateFile = certFile;
            if (keyFile) certificate.keyFile = keyFile;
        }
        if (fingerprint) nestedSettings.fingerprint = fingerprint;
        if (curvePreferences.length) nestedSettings.curvePreferences = curvePreferences;
        if (usage) nestedSettings.usage = usage;
        if (ocspStapling > 0) nestedSettings.ocspStapling = ocspStapling;
        if (xuiInboundField(prefix, 'TlsOneTimeLoading')?.checked) nestedSettings.oneTimeLoading = true;
        if (xuiInboundField(prefix, 'EchSockopt')?.checked) nestedSettings.echSockopt = true;
        if (echKey) nestedSettings.echKey = echKey;
        if (echConfig) nestedSettings.echConfig = echConfig;
        stream[key] = {
            ...existingTls,
            serverName: sni,
            minVersion: xuiInboundField(prefix, 'TlsMinVersion')?.value || existingTls.minVersion || '1.2',
            maxVersion: xuiInboundField(prefix, 'TlsMaxVersion')?.value || existingTls.maxVersion || '1.3',
            cipherSuites,
            certificates: Object.keys(certificate).length ? [certificate] : (existingTls.certificates || []),
            alpn,
            rejectUnknownSni: Boolean(xuiInboundField(prefix, 'RejectUnknownSni')?.checked),
            disableSystemRoot: Boolean(xuiInboundField(prefix, 'DisableSystemRoot')?.checked),
            enableSessionResumption: Boolean(xuiInboundField(prefix, 'SessionResumption')?.checked),
            fingerprint,
            curvePreferences,
            settings: nestedSettings
        };
        if (masterKeyLog) stream[key].masterKeyLog = masterKeyLog;
        if (ocspStapling > 0) stream[key].ocspStapling = ocspStapling;
        if (xuiInboundField(prefix, 'TlsOneTimeLoading')?.checked) stream[key].oneTimeLoading = true;
        if (usage) stream[key].usage = usage;
        if (echKey) stream[key].echServerKeys = xuiListFromText(echKey);
        if (echConfig) stream[key].echConfigList = xuiListFromText(echConfig);
        if (pinnedPeerCertSha256.length) stream[key].pinnedPeerCertificateChainSha256 = pinnedPeerCertSha256;
        if (verifyPeerCertNames.length) stream[key].verifyPeerCertInNames = verifyPeerCertNames;
        if (security === 'tls') delete stream.xtlsSettings;
        if (security === 'xtls') delete stream.tlsSettings;
        delete stream.realitySettings;
    }
    if (security === 'reality') {
        const target = xuiInboundField(prefix, 'RealityDest')?.value.trim() || 'www.amd.com:443';
        const serverNames = xuiListFromText(xuiInboundField(prefix, 'RealityServerNames')?.value);
        let shortIds = xuiListFromText(xuiInboundField(prefix, 'RealityShortIds')?.value);
        if (!shortIds.length) {
            shortIds = xuiDefaultRealityShortIds();
            const shortIdsInput = xuiInboundField(prefix, 'RealityShortIds');
            if (shortIdsInput) shortIdsInput.value = shortIds.join(', ');
        }
        const publicKey = xuiInboundField(prefix, 'RealityPublicKey')?.value.trim() || '';
        const mldsa65Seed = xuiInboundField(prefix, 'RealityMldsa65Seed')?.value.trim() || '';
        const mldsa65Verify = xuiInboundField(prefix, 'RealityMldsa65Verify')?.value.trim() || '';
        const masterKeyLog = xuiInboundField(prefix, 'RealityMasterKeyLog')?.value.trim() || '';
        const maxTimediff = Number(xuiInboundField(prefix, 'RealityMaxTimeDiff')?.value || 0);
        const limitFallback = xuiReadJsonField(prefix, 'RealityLimitFallback', {}, '限制 Fallback', silent);
        const nestedSettings = {
            ...(existingStream.realitySettings?.settings || {}),
            fingerprint: xuiInboundField(prefix, 'RealityFingerprint')?.value.trim() || 'chrome',
            serverName: serverNames[0] || target.split(':')[0] || 'www.amd.com',
            spiderX: xuiInboundField(prefix, 'RealitySpiderX')?.value.trim() || '/'
        };
        if (publicKey) nestedSettings.publicKey = publicKey;
        if (mldsa65Verify) nestedSettings.mldsa65Verify = mldsa65Verify;
        if (masterKeyLog) nestedSettings.masterKeyLog = masterKeyLog;
        stream.realitySettings = {
            ...(existingStream.realitySettings || {}),
            show: Boolean(xuiInboundField(prefix, 'RealityShow')?.checked),
            xver: Number(xuiInboundField(prefix, 'RealityXver')?.value || 0),
            target,
            dest: target,
            serverNames: serverNames.length ? serverNames : [target.split(':')[0] || 'www.amd.com'],
            privateKey: xuiInboundField(prefix, 'RealityPrivateKey')?.value.trim() || '',
            minClientVer: xuiInboundField(prefix, 'RealityMinClientVer')?.value.trim() || '',
            maxClientVer: xuiInboundField(prefix, 'RealityMaxClientVer')?.value.trim() || '',
            maxTimediff,
            maxTimeDiff: maxTimediff,
            shortIds,
            settings: nestedSettings
        };
        if (publicKey) stream.realitySettings.publicKey = publicKey;
        if (mldsa65Seed) stream.realitySettings.mldsa65Seed = mldsa65Seed;
        if (mldsa65Verify) stream.realitySettings.mldsa65Verify = mldsa65Verify;
        if (masterKeyLog) stream.realitySettings.masterKeyLog = masterKeyLog;
        if (limitFallback && typeof limitFallback === 'object' && Object.keys(limitFallback).length) {
            stream.realitySettings.limitFallback = limitFallback;
        }
        delete stream.tlsSettings;
        delete stream.xtlsSettings;
    }
    if (security === 'none') {
        delete stream.tlsSettings;
        delete stream.xtlsSettings;
        delete stream.realitySettings;
    }
    return stream;
}

function buildXuiInboundSniffing(prefix) {
    const destOverride = ['http', 'tls', 'quic', 'fakedns'].filter(item => xuiInboundField(prefix, `Sniff${item}`)?.checked);
    const sniffing = {
        enabled: Boolean(xuiInboundField(prefix, 'SniffingEnabled')?.checked),
        destOverride,
        metadataOnly: Boolean(xuiInboundField(prefix, 'SniffMetadataOnly')?.checked),
        routeOnly: Boolean(xuiInboundField(prefix, 'SniffRouteOnly')?.checked)
    };
    const ipsExcluded = xuiListFromText(xuiInboundField(prefix, 'SniffIpsExcluded')?.value);
    const domainsExcluded = xuiListFromText(xuiInboundField(prefix, 'SniffDomainsExcluded')?.value);
    if (ipsExcluded.length) sniffing.ipsExcluded = ipsExcluded;
    if (domainsExcluded.length) sniffing.domainsExcluded = domainsExcluded;
    return sniffing;
}

function buildXuiInboundPayloadFromForm(prefix, silent = false) {
    try {
        const state = xuiState.editors[prefix] || {};
        const seed = xuiDeepClone(state.seedPayload || xuiInboundDefaultPayload());
        ['id', 'up', 'down', 'clientStats', 'raw'].forEach(key => delete seed[key]);

        const protocol = xuiInboundField(prefix, 'Protocol')?.value || 'vless';
        const port = Number(xuiInboundField(prefix, 'Port')?.value || (silent ? 443 : NaN));
        const remark = xuiInboundField(prefix, 'Remark')?.value.trim() || (silent ? 'New Inbound' : '');
        if (!remark) {
            if (!silent) warn('请填写节点备注');
            return null;
        }
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            if (!silent) warn('端口必须是 1-65535 的整数');
            return null;
        }

        const totalGb = Number(xuiInboundField(prefix, 'TotalGb')?.value || 0);
        const payload = {
            ...seed,
            enable: Boolean(xuiInboundField(prefix, 'Enable')?.checked),
            remark,
            listen: xuiInboundField(prefix, 'Listen')?.value.trim() || '',
            port,
            protocol,
            total: totalGb > 0 ? Math.round(totalGb * 1024 * 1024 * 1024) : 0,
            expiryTime: xuiDateTimeLocalToMs(xuiInboundField(prefix, 'ExpiryTime')?.value),
            reset: Number(xuiInboundField(prefix, 'Reset')?.value || 0),
            settings: buildXuiInboundSettings(prefix, protocol, seed.settings || {}, silent),
            streamSettings: buildXuiInboundStreamSettings(prefix, seed.streamSettings || {}, silent),
            sniffing: buildXuiInboundSniffing(prefix)
        };
        const subSort = Number(xuiInboundField(prefix, 'SubSort')?.value || 0);
        if (subSort) payload.subSort = subSort;
        return payload;
    } catch (error) {
        if (!silent) console.error('构建入站 payload 失败:', error);
        return null;
    }
}

function updateXuiInboundAdvancedPreview(prefix, force = false) {
    const advancedUse = xuiInboundField(prefix, 'AdvancedUse');
    const advancedPayload = xuiInboundField(prefix, 'AdvancedPayload');
    if (!advancedPayload) return;
    refreshXuiInboundEditor(prefix);
    if (!advancedUse?.checked || force) {
        const payload = buildXuiInboundPayloadFromForm(prefix, true);
        if (payload) advancedPayload.value = xuiJson(payload);
    }
}

function applyXuiInboundAdvancedJson(prefix) {
    const advancedPayload = xuiInboundField(prefix, 'AdvancedPayload');
    if (!advancedPayload) return;
    let parsed;
    try {
        parsed = JSON.parse(advancedPayload.value);
    } catch (error) {
        warn('高级 JSON 格式错误: ' + error.message);
        return;
    }
    xuiState.editors[prefix] = {
        ...(xuiState.editors[prefix] || {}),
        seedPayload: parsed,
        inbound: { raw: parsed, settings: parsed.settings, streamSettings: parsed.streamSettings, sniffing: parsed.sniffing }
    };
    renderXuiInboundEditor(prefix, xuiState.editors[prefix].inbound);
}

function formatXuiInboundAdvancedJson(prefix) {
    const advancedPayload = xuiInboundField(prefix, 'AdvancedPayload');
    if (!advancedPayload) return;
    try {
        advancedPayload.value = xuiJson(JSON.parse(advancedPayload.value));
    } catch (error) {
        warn('高级 JSON 格式错误: ' + error.message);
    }
}

function collectXuiInboundPayload(prefix) {
    const advancedUse = xuiInboundField(prefix, 'AdvancedUse');
    const advancedPayload = xuiInboundField(prefix, 'AdvancedPayload');
    if (advancedUse?.checked) {
        try {
            return {
                inbound_payload: JSON.parse(advancedPayload.value),
                preserve_clients: true
            };
        } catch (error) {
            warn('高级 JSON 格式错误: ' + error.message);
            return null;
        }
    }
    const payload = buildXuiInboundPayloadFromForm(prefix, false);
    if (!payload) return null;
    return {
        inbound_payload: payload,
        preserve_clients: true
    };
}


// ============ 3x-ui 入站 / 客户端增删改 ============

function reloadXuiBackendData(backendId) {
    xuiState.expanded.add(Number(backendId));
    return Promise.all([
        loadXuiInbounds(backendId, { expand: true, withClients: false }),
        loadXuiClients(backendId)
    ]);
}

function showAddXuiInboundModal() {
    const backendId = xuiDefaultInboundBackendId();
    if (!backendId) return warn('请先新增并配置一个 3x-ui 后端，再创建入站节点');
    xuiState.editors.add = { activeTab: 'base', mode: 'add', inbound: null, backendId };
    renderXuiInboundEditor('add');
    openModal('addXuiInboundModal');
}

async function createXuiInbound() {
    const backendId = Number(xuiInboundField('add', 'BackendId')?.value || xuiState.editors.add?.backendId || 0);
    if (!backendId) return warn('请选择要生成入站节点的 3x-ui 后端');
    const payload = collectXuiInboundPayload('add');
    if (!payload) return;
    payload.backend_id = backendId;
    await api('/api/xui/inbounds', { method: 'POST', body: payload });
    closeModal('addXuiInboundModal');
    notify.success('入站节点已创建');
    setCurrentXuiBackendId(backendId);
    renderXuiBackendCards();
    await reloadXuiBackendData(backendId);
}

function showEditXuiInboundModal(inboundId, backendId = xuiState.currentBackendId) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    const inbound = getXuiInboundsForBackend(targetBackendId).find(item => Number(item.id) === Number(inboundId));
    if (!inbound) return warn('入站节点不存在，请刷新后重试');
    xuiState.editInboundId = Number(inboundId);
    xuiState.editInboundBackendId = targetBackendId;
    xuiState.editors.edit = { activeTab: 'base', mode: 'edit', inbound };
    renderXuiInboundEditor('edit', inbound);
    openModal('editXuiInboundModal');
}

async function saveXuiInboundEdit() {
    if (!xuiState.editInboundId) return;
    const targetBackendId = xuiState.editInboundBackendId || xuiState.currentBackendId;
    if (!targetBackendId) return;
    const payload = collectXuiInboundPayload('edit');
    if (!payload) return;
    payload.backend_id = targetBackendId;
    await api(`/api/xui/inbounds/${encodeURIComponent(xuiState.editInboundId)}`, { method: 'PUT', body: payload });
    closeModal('editXuiInboundModal');
    notify.success('入站节点已保存');
    await reloadXuiBackendData(targetBackendId);
}

async function deleteXuiInbound(inboundId, backendId = xuiState.currentBackendId) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    if (!targetBackendId) return;
    const ok = await confirmDialog({
        title: '删除入站节点',
        message: '确定要删除这个 3x-ui 入站节点吗？此操作会影响挂载的客户端。',
        confirmText: '删除',
        danger: true
    });
    if (!ok) return;
    showResponseWarning(await api(
        `/api/xui/inbounds/${encodeURIComponent(inboundId)}?${xuiBackendQueryFor(targetBackendId)}`,
        { method: 'DELETE' }
    ));
    const group = getXuiInboundGroup(targetBackendId);
    group.inbounds = (group.inbounds || []).filter(item => Number(item.id) !== Number(inboundId));
    const clientGroup = getXuiClientGroup(targetBackendId);
    clientGroup.clients = (clientGroup.clients || []).filter(client =>
        !(client.inboundIds || []).map(Number).includes(Number(inboundId))
    );
    renderXuiInboundGroups();
    notify.success('入站节点已删除');
    await reloadXuiBackendData(targetBackendId);
}

async function showAddXuiClientModal(backendId = xuiState.currentBackendId, inboundId = null) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    if (!targetBackendId) return warn('请先选择或新增一个 3x-ui 后端');
    setCurrentXuiBackendId(targetBackendId);
    renderXuiBackendCards();
    renderXuiInboundGroups();
    const group = getXuiInboundGroup(targetBackendId);
    if (!group.loaded && !group.loading) await loadXuiInbounds(targetBackendId, { expand: true });

    const backend = findXuiBackend(targetBackendId);
    const inbound = inboundId
        ? getXuiInboundsForBackend(targetBackendId).find(item => Number(item.id) === Number(inboundId))
        : null;
    document.getElementById('xuiClientNodeHint').textContent = inbound
        ? `将客户端挂载到：${backend?.name || '当前后端'} / ${inbound.remark || `节点 ${inbound.id}`}`
        : '请选择要挂载的入站节点。';
    document.getElementById('xuiClientEmail').value = '';
    document.getElementById('xuiClientSubId').value = '';
    document.getElementById('xuiClientTotalGb').value = 0;
    document.getElementById('xuiClientExpiryDays').value = 0;
    document.getElementById('xuiClientLimitIp').value = 0;
    document.getElementById('xuiClientComment').value = '';
    document.getElementById('xuiClientEnable').checked = true;
    renderXuiInboundOptions('xuiClientInboundIds', inboundId ? [Number(inboundId)] : [], targetBackendId);
    openModal('addXuiClientModal');
}

async function createXuiClient() {
    if (!ensureXuiBackendSelected()) return;
    const backendId = xuiState.currentBackendId;
    const email = document.getElementById('xuiClientEmail').value.trim();
    const inboundIds = getSelectedNumberValues('xuiClientInboundIds');
    if (!email) return warn('请填写客户端 Email / 唯一标识');
    if (!inboundIds.length) return warn('请至少选择一个入站节点');
    await api('/api/xui/clients', {
        method: 'POST',
        body: {
            email,
            sub_id: document.getElementById('xuiClientSubId').value.trim(),
            total_gb: document.getElementById('xuiClientTotalGb').value,
            expiry_days: document.getElementById('xuiClientExpiryDays').value,
            limit_ip: document.getElementById('xuiClientLimitIp').value,
            comment: document.getElementById('xuiClientComment').value.trim(),
            enable: document.getElementById('xuiClientEnable').checked,
            inbound_ids: inboundIds,
            backend_id: backendId
        }
    });
    closeModal('addXuiClientModal');
    notify.success('客户端已创建');
    await reloadXuiBackendData(backendId);
}

async function showEditXuiClientModal(email, backendId = xuiState.currentBackendId) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    setCurrentXuiBackendId(targetBackendId);
    if (!getXuiInboundGroup(targetBackendId).loaded) {
        await loadXuiInbounds(targetBackendId, { expand: true, withClients: false });
    }
    const client = getXuiClientsForBackend(targetBackendId).find(item => item.email === email);
    if (!client) return warn('客户端不存在，请刷新后重试');

    xuiState.editClientEmail = email;
    xuiState.editClientBackendId = targetBackendId;
    document.getElementById('editXuiClientEmailLabel').textContent = email;
    document.getElementById('editXuiClientUsageLabel').textContent =
        `${formatBytes(client.traffic?.used || 0)} / ${client.totalGB ? formatBytes(client.totalGB) : '不限'}`;
    document.getElementById('editXuiClientTotalGb').value = xuiBytesToGb(client.totalGB);
    document.getElementById('editXuiClientExpiryDays').value = xuiDaysFromExpiry(client.expiryTime);
    document.getElementById('editXuiClientLimitIp').value = client.limitIp || 0;
    document.getElementById('editXuiClientComment').value = client.comment || '';
    document.getElementById('editXuiClientEnable').checked = client.enable !== false;
    renderXuiInboundOptions('editXuiClientInboundIds', client.inboundIds || [], targetBackendId);
    openModal('editXuiClientModal');
}

async function saveXuiClientEdit() {
    if (!xuiState.editClientEmail) return;
    const targetBackendId = xuiState.editClientBackendId || xuiState.currentBackendId;
    if (!targetBackendId) return;
    await api(`/api/xui/clients/${encodeURIComponent(xuiState.editClientEmail)}`, {
        method: 'PUT',
        body: {
            total_gb: document.getElementById('editXuiClientTotalGb').value,
            expiry_days: document.getElementById('editXuiClientExpiryDays').value,
            limit_ip: document.getElementById('editXuiClientLimitIp').value,
            comment: document.getElementById('editXuiClientComment').value.trim(),
            enable: document.getElementById('editXuiClientEnable').checked,
            inbound_ids: getSelectedNumberValues('editXuiClientInboundIds'),
            backend_id: targetBackendId
        }
    });
    closeModal('editXuiClientModal');
    notify.success('客户端已保存');
    await reloadXuiBackendData(targetBackendId);
}

async function deleteXuiClient(email, backendId = xuiState.currentBackendId) {
    const targetBackendId = Number(backendId || xuiState.currentBackendId);
    if (!targetBackendId) return;
    const ok = await confirmDialog({
        title: '删除客户端', message: `确定要删除客户端 ${email} 吗？`, confirmText: '删除', danger: true
    });
    if (!ok) return;
    showResponseWarning(await api(
        `/api/xui/clients/${encodeURIComponent(email)}?${xuiBackendQueryFor(targetBackendId)}`,
        { method: 'DELETE' }
    ));
    notify.success('客户端已删除');
    await reloadXuiBackendData(targetBackendId);
}

function renderXuiInboundOptions(selectId, selectedIds = [], backendId = xuiState.currentBackendId) {
    const select = document.getElementById(selectId);
    const selected = new Set(selectedIds.map(Number));
    const inbounds = getXuiInboundsForBackend(backendId);
    select.replaceChildren();

    if (!inbounds.length) {
        const option = document.createElement('option');
        option.textContent = '暂无可用入站节点';
        option.disabled = true;
        select.appendChild(option);
        return;
    }

    inbounds.forEach(inbound => {
        const option = document.createElement('option');
        option.value = inbound.id;
        option.textContent = `${inbound.remark} (${String(inbound.protocol).toUpperCase()} :${inbound.port})`;
        option.selected = selected.has(Number(inbound.id));
        select.appendChild(option);
    });
}


// ============ 管理员设置 ============

async function loadAdminProfile() {
    try {
        const data = await api('/api/admin/profile');
        if (data?.username) setSessionUsername(data.username);
        $('account-created').textContent = data?.created_at || '-';
    } catch (error) {
        $('account-created').textContent = '加载失败';
        reportError(error, '加载管理员信息失败');
    }
}

async function changePassword() {
    const currentPassword = $('current-password').value;
    const newPassword = $('new-password').value;
    const confirmPassword = $('confirm-password').value;
    if (!currentPassword || !newPassword || !confirmPassword) return warn('请填写完整信息');
    if (newPassword.length < 6) return warn('新密码至少需要 6 位字符');
    if (newPassword !== confirmPassword) return warn('两次输入的新密码不一致');
    await api('/api/admin/change-password', {
        method: 'POST',
        body: { current_password: currentPassword, new_password: newPassword }
    });
    ['current-password', 'new-password', 'confirm-password'].forEach(id => { $(id).value = ''; });
    notify.success('密码已修改');
}

async function changeUsername() {
    const newUsername = $('new-username').value.trim();
    const password = $('username-password').value;
    if (!newUsername || !password) return warn('请填写完整信息');
    if (newUsername.length < 3) return warn('用户名至少需要 3 位字符');
    const ok = await confirmDialog({
        title: '修改用户名', message: '确定要修改用户名吗？修改后需要使用新用户名登录。', confirmText: '修改'
    });
    if (!ok) return;
    await api('/api/admin/change-username', {
        method: 'POST',
        body: { new_username: newUsername, password }
    });
    setSessionUsername(newUsername);
    $('new-username').value = '';
    $('username-password').value = '';
    notify.success('用户名已修改');
}

async function logout() {
    try {
        await api('/logout', { method: 'POST' });
    } catch (error) {
        if (error.code !== 'unauthorized') throw error;
    }
    location.href = '/login';
}

// ============ 模板管理 ============

function loadTemplates() {
    const tbody = tbodyOf('templates-table');
    return loadResource({
        key: 'templates', url: '/api/templates', state: templateState, tbody, colspan: 6,
        apply: data => {
            templateState.items = Array.isArray(data) ? data : [];
            renderRows(tbody, templateState.items, R.templateRow, {
                colspan: 6, empty: '暂无模板，点击右上角创建或导入模板'
            });
            renderOverview();
        }
    });
}

function showAddTemplateModal() {
    $('templateName').value = '';
    $('templateDescription').value = '';
    $('templateContent').value = '';
    openModal('addTemplateModal');
}

async function addTemplate() {
    const name = $('templateName').value.trim();
    const description = $('templateDescription').value.trim();
    const content = $('templateContent').value.trim();
    if (!name || !content) return warn('请填写模板名称和内容');
    await api('/api/templates', { method: 'POST', body: { name, description, content } });
    closeModal('addTemplateModal');
    notify.success('模板已创建');
    refresh(['templates', 'stats']);
}

async function showEditTemplateModal(templateId) {
    const template = await api(`/api/templates/${encodeURIComponent(templateId)}`);
    templateState.editId = Number(templateId);
    $('editTemplateName').value = template.name || '';
    $('editTemplateDescription').value = template.description || '';
    $('editTemplateContent').value = template.content || '';
    openModal('editTemplateModal');
}

async function saveTemplateEdit() {
    const name = $('editTemplateName').value.trim();
    const description = $('editTemplateDescription').value.trim();
    const content = $('editTemplateContent').value.trim();
    if (!name || !content) return warn('请填写模板名称和内容');
    await api(`/api/templates/${encodeURIComponent(templateState.editId)}`, {
        method: 'PUT', body: { name, description, content }
    });
    closeModal('editTemplateModal');
    notify.success('模板已保存');
    refresh(['templates']);
}

async function deleteTemplate(templateId) {
    const ok = await confirmDialog({ title: '删除模板', message: '确定要删除此模板吗？', confirmText: '删除', danger: true });
    if (!ok) return;
    showResponseWarning(await api(`/api/templates/${encodeURIComponent(templateId)}`, { method: 'DELETE' }));
    notify.success('模板已删除');
    refresh(['templates', 'stats', 'users']);
}

async function setDefaultTemplate(templateId) {
    await api(`/api/templates/${encodeURIComponent(templateId)}/set-default`, { method: 'POST' });
    notify.success('已设为默认模板');
    refresh(['templates', 'users']);
}

function showImportTemplateModal() {
    $('importTemplateName').value = '';
    $('importTemplateDescription').value = '';
    $('importTemplateFile').value = '';
    setVisible($('importPreviewContainer'), false);
    $('importTemplatePreview').value = '';
    $('importTemplateBtn').disabled = true;
    templateState.importContent = '';
    openModal('importTemplateModal');
}

function handleTemplateFileSelect() {
    const file = this.el.files && this.el.files[0];
    const importButton = $('importTemplateBtn');
    if (!file) {
        templateState.importContent = '';
        importButton.disabled = true;
        setVisible($('importPreviewContainer'), false);
        return;
    }
    const reader = new FileReader();
    reader.onload = () => {
        templateState.importContent = String(reader.result || '');
        const lines = templateState.importContent.split('\n');
        $('importTemplatePreview').value = lines.slice(0, 50).join('\n')
            + (lines.length > 50 ? `\n\n... 还有 ${lines.length - 50} 行` : '');
        setVisible($('importPreviewContainer'), true);
        importButton.disabled = false;
        if (!$('importTemplateName').value) {
            $('importTemplateName').value = file.name.replace(/\.(yaml|yml)$/i, '');
        }
    };
    reader.onerror = () => {
        notify.error('读取文件失败');
        importButton.disabled = true;
    };
    reader.readAsText(file, 'UTF-8');
}

async function importTemplateFromFile() {
    const name = $('importTemplateName').value.trim();
    const description = $('importTemplateDescription').value.trim();
    if (!name) return warn('请填写模板名称');
    if (!templateState.importContent) return warn('请选择配置文件');
    await api('/api/templates/import', {
        method: 'POST', body: { name, description, content: templateState.importContent }
    });
    closeModal('importTemplateModal');
    notify.success('配置文件已导入为模板');
    refresh(['templates', 'stats']);
}

// ============ 节点编辑 / 手动创建 ============

async function showEditNodeModal(nodeId) {
    const node = await api(`/api/nodes/${encodeURIComponent(nodeId)}/detail`);
    if (!node) return warn('节点不存在');
    nodeState.editId = Number(nodeId);
    nodeState.editProtocol = node.protocol;
    $('editNodeName').value = node.name || '';
    $('editNodeProtocol').value = String(node.protocol || '').toUpperCase();
    const fieldsContainer = $('editNodeConfigFields');
    fieldsContainer.replaceChildren();
    renderNodeConfigFields(fieldsContainer, node.protocol, node.config || {});
    openModal('editNodeModal');
}

async function saveNodeEdit() {
    const name = $('editNodeName').value.trim();
    if (!name) return warn('节点名称不能为空');
    const config = collectNodeConfig('editNodeConfigFields');
    config.name = name;
    config.type = nodeState.editProtocol;
    await api(`/api/nodes/${encodeURIComponent(nodeState.editId)}/config`, { method: 'PUT', body: { config } });
    closeModal('editNodeModal');
    notify.success('节点已保存');
    refresh(['nodes', 'users', 'subscriptions']);
}

function showManualCreateNodeModal() {
    fillSubscriptionSelect('manualNodeSubscription');
    $('manualNodeName').value = '';
    $('manualNodeProtocol').value = '';
    $('manualNodeConfigFields').replaceChildren();
    openModal('manualCreateNodeModal');
}

function updateManualNodeFields() {
    const protocol = $('manualNodeProtocol').value;
    const fieldsContainer = $('manualNodeConfigFields');
    fieldsContainer.replaceChildren();
    if (protocol) renderNodeConfigFields(fieldsContainer, protocol, {});
}

async function createManualNode() {
    const name = $('manualNodeName').value.trim();
    const protocol = $('manualNodeProtocol').value;
    const subscription_id = $('manualNodeSubscription').value || null;
    if (!name) return warn('请输入节点名称');
    if (!protocol) return warn('请选择协议类型');
    const config = collectNodeConfig('manualNodeConfigFields');
    config.name = name;
    config.type = protocol;
    await api('/api/nodes/manual-create', { method: 'POST', body: { config, subscription_id } });
    closeModal('manualCreateNodeModal');
    notify.success('节点已创建');
    refreshAfterNodeChange();
}

// ============ 节点配置字段渲染 ============

function renderNodeConfigFields(container, protocol, config) {
    const fields = getProtocolFields(protocol);
    
    // 预处理配置 - 将嵌套配置展开为平面字段
    const flatConfig = { ...config };
    
    // WebSocket 配置展开
    if (config['ws-opts']) {
        if (config['ws-opts']['path']) flatConfig['ws-path'] = config['ws-opts']['path'];
        if (config['ws-opts']['headers'] && config['ws-opts']['headers']['Host']) {
            flatConfig['ws-host'] = config['ws-opts']['headers']['Host'];
        }
    }
    
    // HTTP/2 配置展开
    if (config['h2-opts']) {
        if (config['h2-opts']['path']) flatConfig['h2-path'] = config['h2-opts']['path'];
        if (config['h2-opts']['host'] && config['h2-opts']['host'][0]) {
            flatConfig['h2-host'] = config['h2-opts']['host'][0];
        }
    }
    
    // gRPC 配置展开
    if (config['grpc-opts'] && config['grpc-opts']['grpc-service-name']) {
        flatConfig['grpc-service-name'] = config['grpc-opts']['grpc-service-name'];
    }
    
    // Reality 配置展开
    if (config['reality-opts']) {
        if (config['reality-opts']['public-key']) {
            flatConfig['reality-public-key'] = config['reality-opts']['public-key'];
        }
        if (config['reality-opts']['short-id']) {
            flatConfig['reality-short-id'] = config['reality-opts']['short-id'];
        }
    }
    
    // SS 插件配置展开
    if (config['plugin-opts']) {
        if (config['plugin-opts']['mode']) {
            flatConfig['plugin-opts-mode'] = config['plugin-opts']['mode'];
        }
        if (config['plugin-opts']['host']) {
            flatConfig['plugin-opts-host'] = config['plugin-opts']['host'];
        }
    }
    
    // ALPN 数组转字符串
    if (config['alpn'] && Array.isArray(config['alpn'])) {
        flatConfig['alpn'] = config['alpn'].join(', ');
    }
    
    // 渲染字段
    fields.forEach(field => {
        const formGroup = document.createElement('div');
        formGroup.className = 'form-group';
        
        const label = document.createElement('label');
        label.textContent = field.label;
        if (field.required) {
            const marker = document.createElement('span');
            marker.className = 'required-marker';
            marker.setAttribute('aria-hidden', 'true');
            marker.textContent = ' *';
            label.appendChild(marker);
        }
        formGroup.appendChild(label);
        
        let input;
        
        if (field.type === 'select') {
            input = document.createElement('select');
            field.options.forEach(opt => {
                const option = document.createElement('option');
                option.value = opt.value;
                option.textContent = opt.label;
                input.appendChild(option);
            });
            const value = flatConfig[field.key];
            input.value = value !== undefined ? value : (field.default || '');
        } else if (field.type === 'checkbox') {
            input = document.createElement('input');
            input.type = 'checkbox';
            const value = flatConfig[field.key];
            input.checked = value !== undefined ? value : (field.default || false);
        } else if (field.type === 'number') {
            input = document.createElement('input');
            input.type = 'number';
            const value = flatConfig[field.key];
            input.value = value !== undefined ? value : (field.default || '');
            if (field.min !== undefined) input.min = field.min;
            if (field.max !== undefined) input.max = field.max;
        } else {
            input = document.createElement('input');
            input.type = 'text';
            const value = flatConfig[field.key];
            input.value = value !== undefined ? value : (field.default || '');
            if (field.placeholder) input.placeholder = field.placeholder;
        }
        
        input.id = `${container.id}-${field.key}`;
        input.dataset.key = field.key;
        if (field.required) input.required = true;
        label.htmlFor = input.id;
        
        formGroup.appendChild(input);
        
        // 个UUID 字段添加生成按钮
        if (field.key === 'uuid') {
            const uuidBtn = document.createElement('button');
            uuidBtn.type = 'button';
            uuidBtn.className = 'btn btn-secondary btn-small';
            uuidBtn.classList.add('uuid-generate-btn');
            uuidBtn.innerHTML = `${R.icon('shuffle')}<span>生成 UUID</span>`;
            uuidBtn.addEventListener('click', () => {
                input.value = generateUUID();
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
            formGroup.appendChild(uuidBtn);
        }
        
        if (field.description) {
            const desc = document.createElement('small');
            desc.className = 'form-hint';
            desc.textContent = field.description;
            formGroup.appendChild(desc);
        }
        
        container.appendChild(formGroup);
    });
}

function collectNodeConfig(containerId) {
    const container = document.getElementById(containerId);
    const inputs = container.querySelectorAll('input, select, textarea');
    const config = {};
    
    inputs.forEach(input => {
        const key = input.dataset.key;
        if (!key) return;
        
        if (input.type === 'checkbox') {
            config[key] = input.checked;
        } else if (input.type === 'number') {
            const value = input.value.trim();
            if (value) {
                config[key] = parseInt(value);
            }
        } else {
            const value = input.value.trim();
            if (value) {
                config[key] = value;
            }
        }
    });
    
    // 处理传输层配置 - 转换为 Clash 格式
    const network = config['network'];
    
    // WebSocket 配置
    if (network === 'ws') {
        if (config['ws-path'] || config['ws-host']) {
            config['ws-opts'] = {};
            if (config['ws-path']) {
                config['ws-opts']['path'] = config['ws-path'];
                delete config['ws-path'];
            }
            if (config['ws-host']) {
                config['ws-opts']['headers'] = { 'Host': config['ws-host'] };
                delete config['ws-host'];
            }
        }
    }
    
    // HTTP/2 配置
    if (network === 'h2') {
        if (config['h2-path'] || config['h2-host']) {
            config['h2-opts'] = {};
            if (config['h2-path']) {
                config['h2-opts']['path'] = config['h2-path'];
                delete config['h2-path'];
            }
            if (config['h2-host']) {
                config['h2-opts']['host'] = [config['h2-host']];
                delete config['h2-host'];
            }
        }
    }
    
    // gRPC 配置
    if (network === 'grpc' && config['grpc-service-name']) {
        config['grpc-opts'] = {
            'grpc-service-name': config['grpc-service-name']
        };
        delete config['grpc-service-name'];
    }
    
    // Reality 配置
    if (config['reality-public-key'] || config['reality-short-id']) {
        config['reality-opts'] = {};
        if (config['reality-public-key']) {
            config['reality-opts']['public-key'] = config['reality-public-key'];
            delete config['reality-public-key'];
        }
        if (config['reality-short-id']) {
            config['reality-opts']['short-id'] = config['reality-short-id'];
            delete config['reality-short-id'];
        }
    }
    
    // SS 插件配置
    if (config['plugin']) {
        if (config['plugin-opts-mode'] || config['plugin-opts-host']) {
            config['plugin-opts'] = {};
            if (config['plugin-opts-mode']) {
                config['plugin-opts']['mode'] = config['plugin-opts-mode'];
                delete config['plugin-opts-mode'];
            }
            if (config['plugin-opts-host']) {
                config['plugin-opts']['host'] = config['plugin-opts-host'];
                delete config['plugin-opts-host'];
            }
        }
    }
    
    // ALPN 处理（字符串转数组）
    if (config['alpn']) {
        config['alpn'] = config['alpn'].split(',').map(s => s.trim()).filter(s => s);
    }
    
    return config;
}

function getProtocolFields(protocol) {
    const commonFields = [
        { key: 'name', label: '节点名称', type: 'text', required: true, placeholder: '例如：香港 01' },
        { key: 'server', label: '服务器地址', type: 'text', required: true, placeholder: 'example.com 或 IP' },
        { key: 'port', label: '端口', type: 'number', required: true, min: 1, max: 65535 },
        { key: 'udp', label: 'UDP 支持', type: 'checkbox', default: true }
    ];

    const fingerprintOptions = [
        { value: '', label: '默认' },
        { value: 'chrome', label: 'Chrome' },
        { value: 'firefox', label: 'Firefox' },
        { value: 'safari', label: 'Safari' },
        { value: 'ios', label: 'iOS' },
        { value: 'android', label: 'Android' },
        { value: 'edge', label: 'Edge' },
        { value: '360', label: '360 浏览器' },
        { value: 'qq', label: 'QQ 浏览器' }
    ];

    const transportFields = [
        { key: 'network', label: '传输协议', type: 'select', options: [
            { value: 'tcp', label: 'TCP' },
            { value: 'ws', label: 'WebSocket' },
            { value: 'h2', label: 'HTTP/2' },
            { value: 'grpc', label: 'gRPC' },
            { value: 'http', label: 'HTTP' }
        ]},
        { key: 'ws-path', label: 'WebSocket 路径', type: 'text', placeholder: '例如：/path' },
        { key: 'ws-host', label: 'WebSocket Host', type: 'text', placeholder: '例如：example.com' },
        { key: 'h2-path', label: 'HTTP/2 路径', type: 'text', placeholder: '例如：/path' },
        { key: 'h2-host', label: 'HTTP/2 Host', type: 'text', placeholder: '例如：example.com' },
        { key: 'grpc-service-name', label: 'gRPC 服务名', type: 'text', placeholder: '例如：GunService' }
    ];

    const tlsFields = [
        { key: 'tls', label: 'TLS', type: 'checkbox', default: false },
        { key: 'servername', label: 'Server Name / SNI', type: 'text', placeholder: '例如：example.com' },
        { key: 'skip-cert-verify', label: '跳过证书验证', type: 'checkbox', default: false },
        { key: 'client-fingerprint', label: '客户端指纹', type: 'select', options: fingerprintOptions },
        { key: 'alpn', label: 'ALPN', type: 'text', placeholder: '例如：h2,http/1.1' }
    ];

    const protocolSpecificFields = {
        ss: [
            ...commonFields,
            { key: 'cipher', label: '加密方式', type: 'select', required: true, options: [
                { value: 'aes-128-gcm', label: 'aes-128-gcm' },
                { value: 'aes-256-gcm', label: 'aes-256-gcm' },
                { value: 'chacha20-ietf-poly1305', label: 'chacha20-ietf-poly1305' },
                { value: 'xchacha20-ietf-poly1305', label: 'xchacha20-ietf-poly1305' },
                { value: '2022-blake3-aes-128-gcm', label: '2022-blake3-aes-128-gcm' },
                { value: '2022-blake3-aes-256-gcm', label: '2022-blake3-aes-256-gcm' },
                { value: '2022-blake3-chacha20-poly1305', label: '2022-blake3-chacha20-poly1305' }
            ]},
            { key: 'password', label: '密码', type: 'text', required: true },
            { key: 'plugin', label: '插件', type: 'select', options: [
                { value: '', label: '无插件' },
                { value: 'obfs', label: 'simple-obfs' },
                { value: 'v2ray-plugin', label: 'v2ray-plugin' },
                { value: 'shadow-tls', label: 'shadow-tls' },
                { value: 'restls', label: 'restls' }
            ]},
            { key: 'plugin-opts-mode', label: '插件模式', type: 'text', placeholder: '例如：tls 或 http' },
            { key: 'plugin-opts-host', label: '插件 Host', type: 'text', placeholder: '例如：cloudflare.com' }
        ],
        ssr: [
            ...commonFields,
            { key: 'cipher', label: '加密方式', type: 'text', required: true, placeholder: '例如：aes-256-cfb' },
            { key: 'password', label: '密码', type: 'text', required: true },
            { key: 'protocol', label: '协议', type: 'text', required: true, placeholder: '例如：origin' },
            { key: 'obfs', label: '混淆', type: 'text', required: true, placeholder: '例如：plain' },
            { key: 'protocol-param', label: '协议参数', type: 'text', placeholder: '可选' },
            { key: 'obfs-param', label: '混淆参数', type: 'text', placeholder: '可选' }
        ],
        vmess: [
            ...commonFields,
            { key: 'uuid', label: 'UUID', type: 'text', required: true },
            { key: 'alterId', label: 'Alter ID', type: 'number', default: 0, min: 0 },
            { key: 'cipher', label: '加密方式', type: 'select', options: [
                { value: 'auto', label: 'auto' },
                { value: 'aes-128-gcm', label: 'aes-128-gcm' },
                { value: 'chacha20-poly1305', label: 'chacha20-poly1305' },
                { value: 'none', label: 'none' },
                { value: 'zero', label: 'zero' }
            ]},
            ...transportFields,
            ...tlsFields
        ],
        vless: [
            ...commonFields,
            { key: 'uuid', label: 'UUID', type: 'text', required: true },
            { key: 'encryption', label: '加密方式', type: 'text', placeholder: 'none' },
            { key: 'flow', label: '流控', type: 'select', options: [
                { value: '', label: '无' },
                { value: 'xtls-rprx-vision', label: 'xtls-rprx-vision' },
                { value: 'xtls-rprx-vision-udp443', label: 'xtls-rprx-vision-udp443' }
            ]},
            ...transportFields,
            ...tlsFields,
            { key: 'reality-public-key', label: 'Reality Public Key', type: 'text' },
            { key: 'reality-short-id', label: 'Reality Short ID', type: 'text' }
        ],
        trojan: [
            ...commonFields,
            { key: 'password', label: '密码', type: 'text', required: true },
            ...transportFields,
            ...tlsFields
        ],
        hysteria2: [
            ...commonFields,
            { key: 'password', label: '密码/认证', type: 'text', required: true },
            { key: 'sni', label: 'SNI', type: 'text' },
            { key: 'skip-cert-verify', label: '跳过证书验证', type: 'checkbox', default: false },
            { key: 'fingerprint', label: '证书指纹', type: 'text', placeholder: '可选' },
            { key: 'obfs', label: '混淆类型', type: 'select', options: [
                { value: '', label: '无' },
                { value: 'salamander', label: 'salamander' }
            ]},
            { key: 'obfs-password', label: '混淆密码', type: 'text' },
            { key: 'up', label: '上传速度 Mbps', type: 'text' },
            { key: 'down', label: '下载速度 Mbps', type: 'text' }
        ],
        anytls: [
            ...commonFields,
            { key: 'password', label: '密码/认证', type: 'text', required: true },
            ...tlsFields,
            { key: 'idle-session-check-interval', label: '空闲会话检查间隔', type: 'number', default: 30, min: 1 },
            { key: 'idle-session-timeout', label: '空闲会话超时', type: 'number', default: 30, min: 1 },
            { key: 'min-idle-session', label: '最小空闲会话数', type: 'number', default: 0, min: 0 }
        ],
        socks5: [
            ...commonFields,
            { key: 'username', label: '用户名', type: 'text', placeholder: '可选' },
            { key: 'password', label: '密码', type: 'text', placeholder: '可选' },
            { key: 'tls', label: 'TLS', type: 'checkbox', default: false },
            { key: 'skip-cert-verify', label: '跳过证书验证', type: 'checkbox', default: false }
        ],
        http: [
            ...commonFields,
            { key: 'username', label: '用户名', type: 'text', placeholder: '可选' },
            { key: 'password', label: '密码', type: 'text', placeholder: '可选' },
            { key: 'tls', label: 'TLS/HTTPS', type: 'checkbox', default: false },
            { key: 'skip-cert-verify', label: '跳过证书验证', type: 'checkbox', default: false },
            { key: 'sni', label: 'SNI', type: 'text' }
        ]
    };

    return protocolSpecificFields[protocol] || commonFields;
}

function generateUUID() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}


// ============ 链式代理 ============

/**
 * 渲染链式节点表。优先使用 /api/nodes 返回的 node.chain；
 * 仅在既无 chain 也无 dialer_proxy（旧 relay 协议）时回退请求节点详情。
 */
async function renderRelayNodes(ticket) {
    const tbody = relayTbody();
    const relayNodes = nodeState.items.filter(node => node.protocol === 'relay' || node.dialer_proxy);
    const configs = new Map();
    const missing = relayNodes.filter(node => (node.chain === undefined || node.chain === null) && !node.dialer_proxy);
    if (missing.length) {
        await Promise.all(missing.map(async node => {
            try {
                const detail = await api(`/api/nodes/${encodeURIComponent(node.id)}/detail`, { signal: ticket.signal });
                configs.set(Number(node.id), detail?.config || null);
            } catch (error) {
                if (isAbortError(error)) throw error;
                configs.set(Number(node.id), null);
            }
        }));
        if (!ticket.isCurrent()) return;
    }
    renderRows(tbody, relayNodes, node => R.relayRow(node, R.describeChain(node, configs.get(Number(node.id)))), {
        colspan: 5, empty: '暂无链式节点，点击右上角按钮创建'
    });
}

function showCreateRelayModal() {
    fillSubscriptionSelect('relayNodeSubscription');
    $('relayNodeNameTemplate').value = '';
    $('relayEnableUdp').checked = false;
    renderRelayNodeSelections();
    openModal('createRelayModal');
}

function renderRelayNodeSelections() {
    const availableNodes = nodeState.items.filter(node => node.protocol !== 'relay' && !node.dialer_proxy);
    [['relayFrontNodes', 'relay-front-checkbox', 'relay-front'], ['relayBackNodes', 'relay-back-checkbox', 'relay-back']]
        .forEach(([containerId, inputClass, idPrefix]) => {
            const container = $(containerId);
            if (!availableNodes.length) {
                containerState(container, 'empty', { message: '暂无可用节点' });
                return;
            }
            container.innerHTML = availableNodes.map(node => R.nodeSelectionItem(node, {
                inputClass, changeAction: 'updateRelayCount', idPrefix
            })).join('');
        });
    updateRelayCount();
}

function toggleAllRelayCheckboxes(selector) {
    const checkboxes = Array.from(document.querySelectorAll(selector));
    const allChecked = checkboxes.length > 0 && checkboxes.every(checkbox => checkbox.checked);
    checkboxes.forEach(checkbox => { checkbox.checked = !allChecked; });
    updateRelayCount();
}

function toggleAllFrontNodes() {
    toggleAllRelayCheckboxes('.relay-front-checkbox');
}

function toggleAllBackNodes() {
    toggleAllRelayCheckboxes('.relay-back-checkbox');
}

function updateRelayCount() {
    const frontCount = document.querySelectorAll('.relay-front-checkbox:checked').length;
    const backCount = document.querySelectorAll('.relay-back-checkbox:checked').length;
    $('frontNodeCount').textContent = String(frontCount);
    $('backNodeCount').textContent = String(backCount);
    $('relayGenerateCount').textContent = String(frontCount * backCount);
}

async function batchCreateRelayNodes() {
    const nameTemplate = $('relayNodeNameTemplate').value.trim();
    const subscription_id = $('relayNodeSubscription').value || null;
    const enableUdp = $('relayEnableUdp').checked;
    const pick = selector => Array.from(document.querySelectorAll(`${selector}:checked`))
        .map(checkbox => nodeState.items.find(node => Number(node.id) === Number(checkbox.value)))
        .filter(Boolean);
    const frontNodes = pick('.relay-front-checkbox');
    const backNodes = pick('.relay-back-checkbox');
    if (!frontNodes.length) return warn('请至少选择一个前置节点');
    if (!backNodes.length) return warn('请至少选择一个后置节点');

    const totalCount = frontNodes.length * backNodes.length;
    const ok = await confirmDialog({
        title: '批量生成链式节点',
        message: `确定要生成 ${totalCount} 个链式节点吗？\n\n组合方式：${frontNodes.length} 个前置节点 × ${backNodes.length} 个后置节点 = ${totalCount} 个链式节点\nUDP 支持：${enableUdp ? '已启用' : '已禁用'}\n\n注意：将使用 dialer-proxy 方式创建`,
        confirmText: '生成'
    });
    if (!ok) return;

    const configs = [];
    frontNodes.forEach(frontNode => {
        backNodes.forEach(backNode => {
            const name = nameTemplate
                ? nameTemplate.replace(/\[前置\]/g, frontNode.name).replace(/\[后置\]/g, backNode.name)
                : `${frontNode.name}-${backNode.name}`;
            configs.push({ name, backNodeId: backNode.id, frontNodeId: frontNode.id, enableUdp });
        });
    });
    const data = await api('/api/nodes/batch-dialer-proxy', { method: 'POST', body: { configs, subscription_id } });
    closeModal('createRelayModal');
    notify.success(`成功创建 ${data?.count ?? configs.length} 个链式节点（dialer-proxy 方式）`);
    refreshAfterNodeChange();
}

async function deleteRelayNode(id) {
    const ok = await confirmDialog({ title: '删除链式节点', message: '确定要删除此链式节点吗？', confirmText: '删除', danger: true });
    if (!ok) return;
    showResponseWarning(await api(`/api/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }));
    notify.success('链式节点已删除');
    refreshAfterNodeChange();
}

// ============ 动作注册与初始化 ============

function registerDashboardActions() {
    registerActions({
        logout, toggleSidebar, openNavDrawer, closeNavDrawer,
        copyToClipboard: text => copyText(String(text)),
        // 订阅
        showAddSubscriptionModal, addSubscription, deleteSubscription, toggleSubscriptionEnabled,
        rotateSubscriptionLink, showManageSubscriptionNodesModal, saveSubscriptionNodes,
        // 节点
        showAddNodeModal, showBatchImportModal, addNode, batchImportNodes, exportNode, renameNode, deleteNode,
        toggleAllNodeSelection, updateBatchDeleteButton, batchDeleteNodes, moveNodeToPosition,
        showEditNodeModal, saveNodeEdit, showManualCreateNodeModal, updateManualNodeFields, createManualNode,
        // 链式
        showCreateRelayModal, toggleAllFrontNodes, toggleAllBackNodes, updateRelayCount,
        batchCreateRelayNodes, deleteRelayNode,
        // 用户
        showAddUserModal, addUser, showEditUserModal, syncCustomSlugEnabled, saveUserEdit, toggleUserStatus,
        deleteUser, toggleUserOwnedNodes, saveUserOwnedNodeEndpoint, showAssignSubscriptionsModal,
        saveUserSubscriptions, showAssignUserNodesModal, toggleUserNodeCreateForm, showUserNodeCreateMode,
        refreshUserXuiClients, loadUserXuiBackendInbounds, createNodeForCurrentUser,
        handleUserQuickBackendChange, syncUserQuickFieldsToEditor, randomizeUserQuickInboundPort,
        toggleUserQuickFullConfig, createInboundForCurrentUser, updateUserXuiClient, deleteUserXuiClient,
        // 模板
        showAddTemplateModal, addTemplate, showEditTemplateModal, saveTemplateEdit, deleteTemplate,
        setDefaultTemplate, showImportTemplateModal, handleTemplateFileSelect, importTemplateFromFile,
        // 设置
        changeUsername, changePassword,
        // 3x-ui 后端
        loadXuiDashboard, selectXuiBackend, showXuiBackendModal, toggleXuiAuthFields, testXuiBackendDraft,
        confirmXuiBackend, deleteXuiBackend, testXuiBackendCard, toggleXuiInboundGroup,
        retryXuiInbounds, retryXuiClients,
        // 3x-ui 入站 / 客户端
        showAddXuiInboundModal, createXuiInbound, showEditXuiInboundModal, saveXuiInboundEdit, deleteXuiInbound,
        showAddXuiClientModal, createXuiClient, showEditXuiClientModal, saveXuiClientEdit, deleteXuiClient,
        // 3x-ui 入站编辑器
        switchXuiInboundEditorTab, regenerateXuiInboundPort, setXuiInboundSecurity, setXuiTlsCertMode,
        fillXuiTlsCertFromBackend, clearXuiTlsCertificate, fetchXuiEchCertificate, clearXuiEchFields,
        fillXuiVlessAuth, clearXuiVlessAuth, addXuiVlessFallback, fillXuiVlessFallbacks,
        randomizeXuiRealityTarget, syncXuiRealitySniFromTarget, randomizeXuiRealityShortIds,
        fetchXuiRealityCertificate, clearXuiRealityCertificate, fetchXuiMldsa65Seed, clearXuiMldsa65Seed,
        updateXuiInboundAdvancedPreview, applyXuiInboundAdvancedJson, formatXuiInboundAdvancedJson
    });
}

function init() {
    registerDashboardActions();
    window.lucide?.createIcons({ attrs: { 'aria-hidden': 'true', focusable: 'false' } });
    restoreSidebarState();
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && document.body.classList.contains('nav-open')) closeNavDrawer();
    });
    linkLabels(document);
    bindXuiBackendDraftDirtyHandlers();
    setupNodeSorting();
    updateBatchDeleteButton();

    window.addEventListener('hashchange', () => activateTab(tabFromHash()));
    document.addEventListener('visibilitychange', () => xuiPoller.sync(true));

    activateTab(tabFromHash());
    refresh(['stats', 'subscriptions', 'nodes', 'users', 'templates']);
    loadAdminProfile();
    if (!isXuiTabActive()) {
        // 后台加载后端列表（用户“快捷新建入站”需要），不拉取状态。
        loadXuiBackendList()
            .then(loaded => {
                if (!loaded) return;
                renderXuiBackendCards();
                renderXuiInboundGroups();
                renderOverview();
                if (tabFromHash() === 'overview') refreshOverviewXuiStatus();
            })
            .catch(error => { if (!isAbortError(error)) reportError(error, '加载 3x-ui 后端失败'); });
    }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

})();
