/*
 * 列表行渲染函数（纯函数，返回 HTML 字符串）。
 * 所有动态值都经过 escapeHtml；交互通过 data-action 事件委托完成，不生成任何内联 on* 属性。
 * 浏览器中挂载为 window.ClashShareRenderers，node 中可 require 用于测试。
 */
(function (root, factory) {
    const isNode = typeof module === 'object' && module.exports;
    const core = isNode ? require('./core.js') : root.ClashShareCore;
    const renderers = factory(core);
    if (isNode) module.exports = renderers;
    else root.ClashShareRenderers = renderers;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core) {
    'use strict';

    const { escapeHtml: esc, act, onChange } = core;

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

    function userBadges(names) {
        if (!Array.isArray(names) || !names.length) return '<span class="badge badge-secondary">未分配</span>';
        return names.map(name => `<span class="badge badge-success">${esc(name)}</span>`).join(' ');
    }

    function subscriptionBadge(node) {
        const name = node?.subscription_name;
        if (!name || name === '手动添加') return '<span class="badge badge-secondary">手动添加</span>';
        return `<span class="badge badge-primary">${esc(name)}</span>`;
    }

    function subscriptionRow(sub) {
        const enabled = sub.enabled !== false;
        return `
            <tr data-subscription-id="${esc(sub.id)}" class="${enabled ? '' : 'is-disabled'}">
                <td><strong>${esc(sub.name)}</strong></td>
                <td>${userBadges(sub.user_names)}</td>
                <td><span class="badge badge-info">${esc(sub.node_count ?? 0)} 个</span></td>
                <td><span class="badge ${enabled ? 'badge-success' : 'badge-danger'}">${enabled ? '启用' : '停用'}</span></td>
                <td>${esc(sub.created_at || '-')}</td>
                <td class="action-buttons">
                    <button type="button" class="btn btn-primary btn-small" ${act('showManageSubscriptionNodesModal', sub.id)}>📌 管理节点</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('toggleSubscriptionEnabled', sub.id, !enabled)} aria-pressed="${enabled ? 'true' : 'false'}">${enabled ? '停用' : '启用'}</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('rotateSubscriptionLink', 'subscriptions', sub.id)}>换链接</button>
                    <button type="button" class="btn btn-danger btn-small" ${act('deleteSubscription', sub.id)}>删除</button>
                </td>
            </tr>
        `;
    }

    function nodeRow(node) {
        const order = Number(node.order || 0);
        const showOriginal = node.original_name && node.original_name !== node.name;
        return `
            <tr data-node-id="${esc(node.id)}">
                <td class="node-select-cell">
                    <input type="checkbox" class="node-checkbox" value="${esc(node.id)}" aria-label="选择节点 ${esc(node.name)}" ${onChange('updateBatchDeleteButton')}>
                </td>
                <td>
                    <strong>${esc(node.name)}</strong>
                    ${showOriginal ? `<br><small>原: ${esc(node.original_name)}</small>` : ''}
                </td>
                <td><span class="badge badge-info">${esc(String(node.protocol || '').toUpperCase())}</span></td>
                <td>${subscriptionBadge(node)}</td>
                <td>${userBadges(node.user_names)}</td>
                <td class="node-order-cell">
                    <button type="button" class="node-drag-handle" aria-label="调整节点「${esc(node.name)}」的顺序：拖动，或聚焦后按方向键上移/下移" title="拖动或使用方向键调整顺序">⠿</button>
                    <button type="button" class="order-badge" ${act('moveNodeToPosition', node.id)} title="移动到指定位置" aria-label="排序 ${esc(order)}，点击移动到指定位置">${esc(order)}</button>
                </td>
                <td class="action-buttons">
                    <button type="button" class="btn btn-info btn-small" ${act('showEditNodeModal', node.id)}>✏️ 编辑</button>
                    <button type="button" class="btn btn-primary btn-small" ${act('renameNode', node.id)}>📝 重命名</button>
                    <button type="button" class="btn btn-success btn-small" ${act('exportNode', node.id)}>📤 导出</button>
                    <button type="button" class="btn btn-danger btn-small" ${act('deleteNode', node.id)}>删除</button>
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
                <td><strong>${esc(node.name)}</strong></td>
                <td><code class="relay-chain">${esc(chainText || '-')}</code></td>
                <td>${subscriptionBadge(node)}</td>
                <td>${userBadges(node.user_names)}</td>
                <td class="action-buttons">
                    <button type="button" class="btn btn-primary btn-small" ${act('renameNode', node.id)}>📝 重命名</button>
                    <button type="button" class="btn btn-danger btn-small" ${act('deleteRelayNode', node.id)}>删除</button>
                </td>
            </tr>
        `;
    }

    function userRows(user, { origin = '', expanded = false } = {}) {
        const hasCustomLink = Boolean(user.custom_slug && user.custom_slug_enabled);
        const token = hasCustomLink ? user.custom_slug : user.subscription_token;
        const subUrl = `${origin}/sub/user/${encodeURIComponent(token || '')}`;
        const shadowrocketSubUrl = `${subUrl}/shadowrocket`;
        const linkTitle = hasCustomLink ? '自定义订阅链接' : '随机订阅链接';
        const trafficLimit = Number(user.traffic_limit || 0);
        const trafficText = `${formatTrafficGb(user.traffic_used)} / ${trafficLimit ? formatTrafficGb(trafficLimit) : '不限'}`;
        return `
            <tr class="user-summary-row" data-user-id="${esc(user.id)}">
                <td class="user-expand-cell">
                    <button class="user-row-toggle ${expanded ? 'expanded' : ''}" type="button" data-user-node-toggle="${esc(user.id)}"
                        aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="user-node-detail-${esc(user.id)}"
                        aria-label="${expanded ? '收起节点' : '展开节点'}" ${act('toggleUserOwnedNodes', user.id)}>${expanded ? '▾' : '▸'}</button>
                </td>
                <td><strong>${esc(user.username)}</strong></td>
                <td>${user.remark ? esc(user.remark) : '-'}</td>
                <td><span class="badge badge-info">${esc(user.template_name || '默认')}</span></td>
                <td><span class="badge badge-primary">${esc(user.subscription_count ?? 0)} 个</span></td>
                <td>
                    <span class="badge badge-info">${esc(user.node_count ?? 0)} 个</span>
                    ${user.direct_node_count ? `<br><small class="user-direct-count">直分 ${esc(user.direct_node_count)} 个</small>` : ''}
                </td>
                <td>${esc(trafficText)}</td>
                <td><span class="badge ${user.enabled ? 'badge-success' : 'badge-danger'}">${user.enabled ? '启用' : '禁用'}</span></td>
                <td>
                    <div class="subscription-link-stack">
                        <div class="subscription-link-row subscription-link-row--primary">
                            <code class="url-display" title="${esc(linkTitle)}">${esc(truncateUrl(subUrl, 40))}</code>
                            <button type="button" class="copy-btn" ${act('copyToClipboard', subUrl)}>📋 复制</button>
                        </div>
                        <div class="subscription-link-row">
                            <span class="subscription-link-label">Shadowrocket</span>
                            <code class="url-display" title="Shadowrocket 订阅链接">${esc(truncateUrl(shadowrocketSubUrl, 40))}</code>
                            <button type="button" class="copy-btn" ${act('copyToClipboard', shadowrocketSubUrl)}>📋 复制</button>
                        </div>
                    </div>
                </td>
                <td class="action-buttons">
                    <button type="button" class="btn btn-primary btn-small" ${act('showAssignSubscriptionsModal', user.id)}>📌 管理订阅</button>
                    <button type="button" class="btn btn-info btn-small" ${act('showAssignUserNodesModal', user.id)}>🌐 管理节点</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('showEditUserModal', user.id)}>✏️ 编辑</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('toggleUserStatus', user.id, !user.enabled)}>${user.enabled ? '停用订阅' : '启用订阅'}</button>
                    <button type="button" class="btn btn-secondary btn-small" ${act('rotateSubscriptionLink', 'users', user.id)}>换链接</button>
                    <button type="button" class="btn btn-danger btn-small" ${act('deleteUser', user.id)}>删除</button>
                </td>
            </tr>
            <tr class="user-node-detail-row" id="user-node-detail-${esc(user.id)}" ${expanded ? '' : 'hidden'}>
                <td colspan="10">
                    <div class="user-node-detail-panel" id="user-node-detail-panel-${esc(user.id)}"></div>
                </td>
            </tr>
        `;
    }

    function templateRow(template) {
        return `
            <tr data-template-id="${esc(template.id)}">
                <td><strong>${esc(template.name)}</strong></td>
                <td>${template.description ? esc(template.description) : '-'}</td>
                <td><span class="badge badge-info">${esc(template.usage_count ?? 0)} 次</span></td>
                <td>${template.is_default ? '<span class="badge badge-success">默认</span>' : '-'}</td>
                <td>${esc(template.created_at || '-')}</td>
                <td class="action-buttons">
                    <button type="button" class="btn btn-primary btn-small" ${act('showEditTemplateModal', template.id)}>编辑</button>
                    ${template.is_default ? '' : `<button type="button" class="btn btn-success btn-small" ${act('setDefaultTemplate', template.id)}>设为默认</button>`}
                    <button type="button" class="btn btn-danger btn-small" ${act('deleteTemplate', template.id)}>删除</button>
                </td>
            </tr>
        `;
    }

    /** 复选列表项：用 <label> 包裹，点击整行即可切换，无需脚本。 */
    function selectionItem({ value, checked = false, title, meta, inputClass = '', changeAction = null, idPrefix = 'sel' }) {
        const inputId = `${idPrefix}-${value}`;
        return `
            <label class="node-item" for="${esc(inputId)}">
                <input type="checkbox" id="${esc(inputId)}" class="${esc(inputClass)}" value="${esc(value)}" ${checked ? 'checked' : ''} ${changeAction ? onChange(changeAction) : ''}>
                <span class="node-item-info">
                    <span class="node-item-name">${esc(title)}</span><br>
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

    return {
        truncateUrl,
        formatBytes,
        formatTrafficGb,
        userBadges,
        subscriptionBadge,
        subscriptionRow,
        nodeRow,
        describeChain,
        relayRow,
        userRows,
        templateRow,
        selectionItem,
        nodeSelectionItem
    };
});
