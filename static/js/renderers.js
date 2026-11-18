/*
 * 列表行渲染函数（纯函数，返回 HTML 字符串）。
 * 所有动态值都经过 escapeHtml；交互通过 data-action 事件委托完成，不生成任何内联 on* 属性。
 * 图标在渲染时直接输出为内联 SVG（取自 lucide 图标数据），不依赖运行时 DOM 改写。
 * 浏览器中挂载为 window.ClashShareRenderers，node 中可 require 用于测试。
 */
(function (root, factory) {
    const isNode = typeof module === 'object' && module.exports;
    const core = isNode ? require('./core.js') : root.ClashShareCore;
    const env = {
        lucide: () => root.lucide || null,
        countries: () => (isNode ? require('./node-country.js') : root.ClashShareCountries) || null
    };
    const renderers = factory(core, env);
    if (isNode) module.exports = renderers;
    else root.ClashShareRenderers = renderers;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, env) {
    'use strict';

    const { escapeHtml: esc, act, onChange } = core;

    // ------------------------------------------------------------------ 基础

    function truncateUrl(url, maxLength = 50) {
        const text = String(url ?? '');
        return text.length <= maxLength ? text : `${text.substring(0, maxLength)}...`;
    }

    function formatBytes(bytes) {
        const value = Number(bytes || 0);
        if (!value) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
        let size = Math.abs(value);
        let index = 0;
        while (size >= 1024 && index < units.length - 1) {
            size /= 1024;
            index += 1;
        }
        const formatted = size >= 100 || index === 0 ? size.toFixed(0) : size.toFixed(1);
        return `${value < 0 ? '-' : ''}${formatted} ${units[index]}`;
    }

    function formatTrafficGb(bytes, decimals = 3) {
        const gb = Number(bytes || 0) / 1024 / 1024 / 1024;
        const fixed = gb.toFixed(decimals);
        return `${fixed.replace(/\.?0+$/, '') || '0'} GB`;
    }

    /** 'trash-2' -> 'Trash2'（lucide 图标数据的键名）。 */
    function iconKey(name) {
        return String(name || '').split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
    }

    function svgNode(node) {
        const [tag, attrs, children] = node;
        const attrText = Object.entries(attrs || {})
            .map(([key, value]) => ' ' + esc(key) + '="' + esc(value) + '"').join('');
        const inner = Array.isArray(children) ? children.map(svgNode).join('') : '';
        return '<' + esc(tag) + attrText + (inner ? '>' + inner + '</' + esc(tag) + '>' : '/>');
    }

    /**
     * 图标：lucide 已加载时直接输出内联 SVG；否则输出 data-lucide 占位（由 lucide.createIcons 替换）。
     * 名称与 class 都经过转义，返回值可安全插入 HTML。
     */
    function icon(name, extraClass = '') {
        const className = extraClass ? `icon ${extraClass}` : 'icon';
        const data = env.lucide()?.icons?.[iconKey(name)];
        if (!Array.isArray(data) || !Array.isArray(data[2])) {
            return '<i class="' + esc(className) + '" data-lucide="' + esc(name) + '" aria-hidden="true"></i>';
        }
        const attrs = {
            class: className, width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
            'aria-hidden': 'true', focusable: 'false'
        };
        return svgNode(['svg', attrs, data[2]]);
    }

    /** 仅图标按钮：始终带 aria-label 与 title 提示。 */
    function iconButton(iconName, label, action, args = [], { variant = '' } = {}) {
        const cls = variant ? `btn-icon btn-icon--${variant}` : 'btn-icon';
        return `<button type="button" class="${esc(cls)}" aria-label="${esc(label)}" title="${esc(label)}" ${act(action, ...args)}>${icon(iconName)}</button>`;
    }

    /** 溢出菜单（details/summary，无需内联脚本）。items: [{ icon, label, action, args, danger }] */
    function overflowMenu(label, items) {
        return `
            <details class="menu">
                <summary class="btn-icon" aria-label="${esc(label)}" title="${esc(label)}">${icon('ellipsis')}</summary>
                <div class="menu-panel" role="menu" aria-label="${esc(label)}">
                    ${items.map(item => `<button type="button" role="menuitem" class="${item.danger ? 'menu-item menu-item--danger' : 'menu-item'}" ${act(item.action, ...(item.args || []))}>${icon(item.icon)}<span>${esc(item.label)}</span></button>`).join('')}
                </div>
            </details>
        `;
    }

    function statusBadge(on, onText = '启用', offText = '停用') {
        return `<span class="badge ${on ? 'badge-success' : 'badge-neutral'}"><span class="badge-dot" aria-hidden="true"></span>${esc(on ? onText : offText)}</span>`;
    }

    function cellLabel(text) {
        return `<span class="cell-label">${esc(text)}</span>`;
    }

    function userBadges(names, max = 2) {
        if (!Array.isArray(names) || !names.length) return '<span class="text-muted">未分配</span>';
        const shown = names.slice(0, max);
        const rest = names.length - shown.length;
        return `<span class="pill-list" title="${esc(names.join('、'))}">${shown.map(name => `<span class="badge badge-outline">${esc(name)}</span>`).join('')}${rest > 0 ? `<span class="badge badge-neutral">+${esc(rest)}</span>` : ''}</span>`;
    }

    function subscriptionBadge(node) {
        const name = node?.subscription_name;
        if (!name || name === '手动添加') return '<span class="text-muted">手动添加</span>';
        return `<span class="badge badge-accent">${esc(name)}</span>`;
    }

    function protocolBadge(protocol) {
        return `<span class="badge badge-mono">${esc(String(protocol || '-').toUpperCase())}</span>`;
    }

    // ------------------------------------------------------------------ 订阅分组

    function subscriptionRow(sub) {
        const enabled = sub.enabled !== false;
        return `
            <tr data-subscription-id="${esc(sub.id)}" class="${enabled ? '' : 'is-disabled'}">
                <td class="cell-main"><span class="cell-title">${icon('folder', 'cell-icon')}<strong class="truncate">${esc(sub.name)}</strong></span></td>
                <td class="cell-meta">${cellLabel('用户')}${userBadges(sub.user_names)}</td>
                <td class="cell-meta col-num">${cellLabel('节点')}<span class="num">${esc(sub.node_count ?? 0)}</span></td>
                <td class="cell-meta">${statusBadge(enabled)}</td>
                <td class="cell-meta cell-date col-optional">${cellLabel('创建')}${esc(sub.created_at || '-')}</td>
                <td class="cell-actions">
                    <div class="row-actions">
                        ${iconButton('list-checks', '管理节点', 'showManageSubscriptionNodesModal', [sub.id])}
                        ${iconButton(enabled ? 'pause' : 'play', enabled ? '停用分组' : '启用分组', 'toggleSubscriptionEnabled', [sub.id, !enabled])}
                        ${iconButton('refresh-cw', '更换订阅链接', 'rotateSubscriptionLink', ['subscriptions', sub.id])}
                        ${iconButton('trash-2', '删除分组', 'deleteSubscription', [sub.id], { variant: 'danger' })}
                    </div>
                </td>
            </tr>
        `;
    }

    // ------------------------------------------------------------------ 节点

    const FLAG_EMOJI = /^\s*[\u{1F1E6}-\u{1F1FF}]{2}\s*/u;

    function nodeCountry(node) {
        const countries = env.countries();
        if (!countries) return null;
        return countries.inferCountry(node.name) || countries.inferCountry(node.original_name || '');
    }

    function nodeFlag(country) {
        if (!country) return `<span class="flag flag--none" aria-hidden="true">${icon('globe')}</span>`;
        return `<img class="flag" src="/static/img/flags/${esc(country.code)}.svg" alt="" width="20" height="15" title="${esc(country.name)}（根据节点名称识别）" loading="lazy" decoding="async">`;
    }

    function nodeRow(node) {
        const order = Number(node.order || 0);
        const showOriginal = node.original_name && node.original_name !== node.name;
        const country = nodeCountry(node);
        const displayName = country ? String(node.name ?? '').replace(FLAG_EMOJI, '') || node.name : node.name;
        return `
            <tr data-node-id="${esc(node.id)}">
                <td class="cell-select">
                    <input type="checkbox" class="node-checkbox" value="${esc(node.id)}" aria-label="选择节点 ${esc(node.name)}" ${onChange('updateBatchDeleteButton')}>
                </td>
                <td class="cell-order">
                    <span class="order-tools">
                        <button type="button" class="node-drag-handle" aria-label="调整节点「${esc(node.name)}」的顺序：拖动，或聚焦后按方向键上移/下移" title="拖动或使用方向键调整顺序">${icon('grip-vertical')}</button>
                        <button type="button" class="order-badge" ${act('moveNodeToPosition', node.id)} title="移动到指定位置" aria-label="排序 ${esc(order)}，点击移动到指定位置">${esc(order)}</button>
                    </span>
                </td>
                <td class="cell-main">
                    <span class="cell-title">
                        ${nodeFlag(country)}
                        <span class="cell-title-text">
                            <strong class="truncate" title="${esc(node.name)}">${esc(displayName)}</strong>
                            ${showOriginal ? `<small class="truncate text-muted">原: ${esc(node.original_name)}</small>` : ''}
                        </span>
                    </span>
                </td>
                <td class="cell-meta">${protocolBadge(node.protocol)}</td>
                <td class="cell-meta">${cellLabel('分组')}${subscriptionBadge(node)}</td>
                <td class="cell-meta col-optional">${cellLabel('用户')}${userBadges(node.user_names)}</td>
                <td class="cell-actions">
                    <div class="row-actions">
                        ${iconButton('pencil', '编辑节点', 'showEditNodeModal', [node.id])}
                        ${iconButton('text-cursor-input', '重命名', 'renameNode', [node.id])}
                        ${iconButton('share-2', '导出分享链接', 'exportNode', [node.id])}
                        ${iconButton('trash-2', '删除节点', 'deleteNode', [node.id], { variant: 'danger' })}
                    </div>
                </td>
            </tr>
        `;
    }

    /**
     * 根据节点列表中的 chain 字段（或回退的节点详情 config）生成链路描述。
     * chain 可能是数组、字符串，或与节点详情 config 相同结构的对象。
     */
    function describeChain(node, fallbackConfig) {
        const chain = node && node.chain !== undefined && node.chain !== null ? node.chain : fallbackConfig;
        if (!chain) return node?.dialer_proxy ? `${node.dialer_proxy} → ${node.name}` : '-';
        if (Array.isArray(chain)) return chain.map(String).join(' → ') || '-';
        if (typeof chain === 'string') return chain;
        const config = chain.config && typeof chain.config === 'object' ? chain.config : chain;
        const path = config.proxies || config.path || config.nodes;
        if (Array.isArray(path) && path.length) {
            return path.map(item => (item && typeof item === 'object' ? item.name : item)).join(' → ');
        }
        const front = config['dialer-proxy'] || config.dialer_proxy || config.front_name || config.front
            || node?.dialer_proxy;
        const frontName = front && typeof front === 'object' ? front.name : front;
        if (frontName) return `${frontName} → ${config.name || node?.name || ''}`;
        return '-';
    }

    function relayRow(node, chainText) {
        return `
            <tr data-node-id="${esc(node.id)}">
                <td class="cell-main"><span class="cell-title">${icon('waypoints', 'cell-icon')}<strong class="truncate" title="${esc(node.name)}">${esc(node.name)}</strong></span></td>
                <td class="cell-meta cell-wide"><code class="relay-chain">${esc(chainText || '-')}</code></td>
                <td class="cell-meta">${cellLabel('分组')}${subscriptionBadge(node)}</td>
                <td class="cell-meta">${cellLabel('用户')}${userBadges(node.user_names)}</td>
                <td class="cell-actions">
                    <div class="row-actions">
                        ${iconButton('text-cursor-input', '重命名', 'renameNode', [node.id])}
                        ${iconButton('trash-2', '删除链式节点', 'deleteRelayNode', [node.id], { variant: 'danger' })}
                    </div>
                </td>
            </tr>
        `;
    }

    // ------------------------------------------------------------------ 用户

    function trafficPercent(used, limit) {
        const total = Number(limit || 0);
        if (!total) return null;
        return Math.max(0, Math.min(100, Math.round(Number(used || 0) / total * 100)));
    }

    function meterLevel(percent) {
        if (percent >= 95) return 'meter--danger';
        if (percent >= 80) return 'meter--warning';
        return '';
    }

    function trafficCell(used, limit) {
        const percent = trafficPercent(used, limit);
        const text = `${formatTrafficGb(used, 2)} / ${percent === null ? '不限' : formatTrafficGb(limit, 2)}`;
        if (percent === null) return `<span class="traffic"><span class="traffic-text">${esc(text)}</span></span>`;
        return `
            <span class="traffic">
                <span class="traffic-text">${esc(text)}<span class="text-muted"> · ${esc(percent)}%</span></span>
                <progress class="meter ${meterLevel(percent)}" max="100" value="${esc(percent)}" aria-label="流量已使用 ${esc(percent)}%">${esc(percent)}%</progress>
            </span>
        `;
    }

    function userRows(user, { origin = '', expanded = false } = {}) {
        const hasCustomLink = Boolean(user.custom_slug && user.custom_slug_enabled);
        const token = hasCustomLink ? user.custom_slug : user.subscription_token;
        const subUrl = `${origin}/sub/user/${encodeURIComponent(token || '')}`;
        const shadowrocketSubUrl = `${subUrl}/shadowrocket`;
        const linkTitle = hasCustomLink ? '自定义订阅链接' : '随机订阅链接';
        return `
            <tr class="user-summary-row ${user.enabled ? '' : 'is-disabled'}" data-user-id="${esc(user.id)}">
                <td class="cell-expand">
                    <button class="btn-icon user-row-toggle ${expanded ? 'expanded' : ''}" type="button" data-user-node-toggle="${esc(user.id)}"
                        aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="user-node-detail-${esc(user.id)}"
                        aria-label="${expanded ? '收起节点' : '展开节点'}" title="3x-ui 节点" ${act('toggleUserOwnedNodes', user.id)}>${icon('chevron-right')}</button>
                </td>
                <td class="cell-main">
                    <span class="cell-title-text">
                        <strong class="truncate" title="${esc(user.username)}">${esc(user.username)}</strong>
                        ${user.remark ? `<small class="truncate text-muted" title="${esc(user.remark)}">${esc(user.remark)}</small>` : ''}
                    </span>
                </td>
                <td class="cell-meta col-optional">${cellLabel('模板')}<span class="truncate">${esc(user.template_name || '默认')}</span></td>
                <td class="cell-meta col-num col-optional">${cellLabel('订阅')}<span class="num">${esc(user.subscription_count ?? 0)}</span></td>
                <td class="cell-meta col-num">
                    ${cellLabel('节点')}<span class="num">${esc(user.node_count ?? 0)}</span>
                    ${user.direct_node_count ? `<small class="user-direct-count text-muted">直分 ${esc(user.direct_node_count)}</small>` : ''}
                </td>
                <td class="cell-meta cell-traffic">${cellLabel('流量')}${trafficCell(user.traffic_used, user.traffic_limit)}</td>
                <td class="cell-meta">${statusBadge(user.enabled)}</td>
                <td class="cell-link">
                    <div class="link-field">
                        <code class="url-display" title="${esc(linkTitle)}：${esc(subUrl)}">${esc(subUrl)}</code>
                        ${iconButton('copy', '复制订阅链接', 'copyToClipboard', [subUrl])}
                    </div>
                </td>
                <td class="cell-actions">
                    <div class="row-actions">
                        ${iconButton('folders', '管理订阅分组', 'showAssignSubscriptionsModal', [user.id])}
                        ${iconButton('server', '管理 3x-ui 节点', 'showAssignUserNodesModal', [user.id])}
                        ${iconButton('pencil', '编辑用户', 'showEditUserModal', [user.id])}
                        ${overflowMenu('更多操作', [
                            { icon: 'rocket', label: '复制 Shadowrocket 订阅链接', action: 'copyToClipboard', args: [shadowrocketSubUrl] },
                            { icon: user.enabled ? 'pause' : 'play', label: user.enabled ? '停用订阅' : '启用订阅', action: 'toggleUserStatus', args: [user.id, !user.enabled] },
                            { icon: 'refresh-cw', label: '更换订阅链接', action: 'rotateSubscriptionLink', args: ['users', user.id] },
                            { icon: 'trash-2', label: '删除用户', action: 'deleteUser', args: [user.id], danger: true }
                        ])}
                    </div>
                </td>
            </tr>
            <tr class="user-node-detail-row" id="user-node-detail-${esc(user.id)}" ${expanded ? '' : 'hidden'}>
                <td colspan="9">
                    <div class="user-node-detail-panel" id="user-node-detail-panel-${esc(user.id)}"></div>
                </td>
            </tr>
        `;
    }

    // ------------------------------------------------------------------ 模板

    function templateRow(template) {
        return `
            <tr data-template-id="${esc(template.id)}">
                <td class="cell-main"><span class="cell-title">${icon('file-code-2', 'cell-icon')}<strong class="truncate">${esc(template.name)}</strong></span></td>
                <td class="cell-meta cell-wide"><span class="truncate text-muted" title="${esc(template.description || '')}">${template.description ? esc(template.description) : '—'}</span></td>
                <td class="cell-meta col-num">${cellLabel('使用')}<span class="num">${esc(template.usage_count ?? 0)}</span></td>
                <td class="cell-meta">${template.is_default ? '<span class="badge badge-accent">默认</span>' : ''}</td>
                <td class="cell-meta cell-date col-optional">${cellLabel('创建')}${esc(template.created_at || '-')}</td>
                <td class="cell-actions">
                    <div class="row-actions">
                        ${iconButton('pencil', '编辑模板', 'showEditTemplateModal', [template.id])}
                        ${template.is_default ? '' : iconButton('star', '设为默认模板', 'setDefaultTemplate', [template.id])}
                        ${iconButton('trash-2', '删除模板', 'deleteTemplate', [template.id], { variant: 'danger' })}
                    </div>
                </td>
            </tr>
        `;
    }

    // ------------------------------------------------------------------ 选择列表

    /** 复选列表项：用 <label> 包裹，点击整行即可切换，无需脚本。 */
    function selectionItem({ value, checked = false, title, meta, inputClass = '', changeAction = null, idPrefix = 'sel' }) {
        const inputId = `${idPrefix}-${value}`;
        return `
            <label class="node-item" for="${esc(inputId)}">
                <input type="checkbox" id="${esc(inputId)}" class="${esc(inputClass)}" value="${esc(value)}" ${checked ? 'checked' : ''} ${changeAction ? onChange(changeAction) : ''}>
                <span class="node-item-info">
                    <span class="node-item-name">${esc(title)}</span>
                    <span class="node-item-meta">${esc(meta)}</span>
                </span>
            </label>
        `;
    }

    function nodeSelectionItem(node, { checked = false, inputClass = '', changeAction = null, idPrefix = 'node' } = {}) {
        return selectionItem({
            value: node.id,
            checked,
            title: node.name,
            meta: `${String(node.protocol || '').toUpperCase()} • ${node.subscription_name || '手动添加'}`,
            inputClass,
            changeAction,
            idPrefix
        });
    }

    // ------------------------------------------------------------------ 概览

    function emptyNote(message) {
        return `<div class="list-state list-state--empty"><span class="list-state-message">${esc(message)}</span></div>`;
    }

    function renderBarRow([name, count], max) {
        return `
            <li>
                <span class="bar-label">${esc(name)}</span>
                <meter class="bar" min="0" max="${esc(max)}" value="${esc(count)}" aria-label="${esc(name)} ${esc(count)} 个">${esc(count)}</meter>
                <span class="bar-value num">${esc(count)}</span>
            </li>
        `;
    }

    function renderUsageRow({ user, percent }) {
        return `
            <li>
                <span class="usage-head">
                    <strong class="truncate" title="${esc(user.username)}">${esc(user.username)}</strong>
                    <span class="num text-muted">${esc(formatTrafficGb(user.traffic_used, 1))} / ${esc(formatTrafficGb(user.traffic_limit, 1))}</span>
                </span>
                <progress class="meter ${meterLevel(percent)}" max="100" value="${esc(percent)}" aria-label="${esc(user.username)} 已使用 ${esc(percent)}%">${esc(percent)}%</progress>
            </li>
        `;
    }

    function backendStatusBadge(backend, status) {
        if (!backend.configured) return '<span class="badge badge-neutral">未配置</span>';
        if (status.online) return '<span class="badge badge-success"><span class="badge-dot" aria-hidden="true"></span>在线</span>';
        if (status.loaded) return '<span class="badge badge-danger"><span class="badge-dot" aria-hidden="true"></span>离线</span>';
        return '<span class="badge badge-info">检测中</span>';
    }

    function renderBackendStatusRow(backend, status) {
        return `
            <li>
                <span class="status-main">
                    <strong class="truncate">${esc(backend.name || `后端 ${backend.id}`)}</strong>
                    <small class="truncate text-muted">${esc(backend.public_host || backend.base_url || '')}</small>
                </span>
                ${backendStatusBadge(backend, status)}
            </li>
        `;
    }

    /** 节点按协议计数的条形列表。 */
    function overviewProtocols(nodes) {
        const counts = new Map();
        (nodes || []).forEach(node => {
            const key = String(node.protocol || 'unknown').toUpperCase();
            counts.set(key, (counts.get(key) || 0) + 1);
        });
        if (!counts.size) return emptyNote('暂无节点');
        const max = Math.max(...counts.values());
        const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        return `
            <ul class="bar-list">
                ${rows.map(row => renderBarRow(row, max)).join('')}
            </ul>
        `;
    }

    /** 流量使用率 ≥ 80% 的用户（最多 6 个）。 */
    function overviewTraffic(users) {
        const list = (users || [])
            .map(user => ({ user, percent: trafficPercent(user.traffic_used, user.traffic_limit) }))
            .filter(item => item.percent !== null && item.percent >= 80)
            .sort((a, b) => b.percent - a.percent)
            .slice(0, 6);
        if (!list.length) return emptyNote('没有接近流量上限的用户');
        return `
            <ul class="usage-list">
                ${list.map(item => renderUsageRow(item)).join('')}
            </ul>
        `;
    }

    /** 3x-ui 后端在线状态。statuses: { [id]: { loaded, online, message } } */
    function overviewXui(backends, statuses = {}) {
        if (!Array.isArray(backends) || !backends.length) return emptyNote('尚未对接 3x-ui 后端');
        return `
            <ul class="status-list">
                ${backends.map(backend => renderBackendStatusRow(backend, statuses[backend.id] || {})).join('')}
            </ul>
        `;
    }

    return {
        truncateUrl,
        formatBytes,
        formatTrafficGb,
        icon,
        iconButton,
        overflowMenu,
        statusBadge,
        userBadges,
        subscriptionBadge,
        protocolBadge,
        subscriptionRow,
        nodeRow,
        describeChain,
        relayRow,
        trafficCell,
        userRows,
        templateRow,
        selectionItem,
        nodeSelectionItem,
        overviewProtocols,
        overviewTraffic,
        overviewXui
    };
});
