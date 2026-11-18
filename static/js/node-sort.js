/*
 * 节点排序：支持多列网格的二维拖拽（Pointer Events，兼容触屏）与键盘排序。
 * 纯函数可在 node 中测试；createSortable 只依赖传入容器的少量 DOM 接口。
 * 浏览器中挂载为 window.ClashShareNodeSort。
 */
(function (root, factory) {
    const sort = factory();
    if (typeof module === 'object' && module.exports) module.exports = sort;
    else root.ClashShareNodeSort = sort;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    function distanceToRect(point, rect) {
        const dx = Math.max(rect.left - point.x, 0, point.x - rect.right);
        const dy = Math.max(rect.top - point.y, 0, point.y - rect.bottom);
        return Math.hypot(dx, dy);
    }

    function centerOf(rect) {
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

    function verticalOverlap(a, b) {
        return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    }

    /**
     * 找出距离指针最近的目标项，并判断插入到其前还是后。
     * candidates: [{ item, rect: {left, top, right, bottom, width, height} }]（不含被拖动项）
     * layoutRects: 用于判断布局的全部矩形（应包含被拖动项，默认取 candidates）。
     * 若目标与其它项处于同一视觉行（网格布局），按水平中线判断；否则按垂直中线判断。
     */
    function computeDropTarget(candidates, point, layoutRects = candidates.map(candidate => candidate.rect)) {
        if (!candidates.length) return null;
        let best = null;
        candidates.forEach(candidate => {
            const distance = distanceToRect(point, candidate.rect);
            const center = centerOf(candidate.rect);
            const centerDistance = Math.hypot(point.x - center.x, point.y - center.y);
            if (!best || distance < best.distance || (distance === best.distance && centerDistance < best.centerDistance)) {
                best = { candidate, distance, centerDistance };
            }
        });
        const { candidate } = best;
        const rect = candidate.rect;
        const center = centerOf(rect);
        let before;
        if (point.y < rect.top) before = true;
        else if (point.y > rect.bottom) before = false;
        else {
            const sharesRow = layoutRects.some(other => other !== rect
                && Math.abs(centerOf(other).x - center.x) > 1
                && verticalOverlap(other, rect) > Math.min(other.height, rect.height) / 2);
            before = sharesRow ? point.x < center.x : point.y < center.y;
        }
        return { item: candidate.item, before };
    }

    /** 将 draggedId 移动到 targetId 之前/之后，返回新数组。 */
    function reorderIds(ids, draggedId, targetId, before) {
        if (draggedId === targetId) return ids.slice();
        const result = ids.filter(id => id !== draggedId);
        const targetIndex = result.indexOf(targetId);
        if (targetIndex === -1) return ids.slice();
        result.splice(before ? targetIndex : targetIndex + 1, 0, draggedId);
        return result;
    }

    /** 将 id 移动到 index（0 起始，自动夹到合法范围）。 */
    function moveToIndex(ids, id, index) {
        const current = ids.indexOf(id);
        if (current === -1) return ids.slice();
        const result = ids.filter(item => item !== id);
        const clamped = Math.max(0, Math.min(result.length, index));
        result.splice(clamped, 0, id);
        return result;
    }

    function sameOrder(a, b) {
        return a.length === b.length && a.every((value, index) => value === b[index]);
    }

    /**
     * 为容器启用拖拽与键盘排序（事件委托，容器内容重新渲染后无需重新绑定）。
     * options:
     *   container, itemSelector, handleSelector, getId(item)
     *   onCommit(newIds, previousIds) -> Promise  保存排序
     *   isLocked() -> boolean                    保存中时锁定
     *   onStatus(message)                        状态提示（aria-live）
     */
    function createSortable(options) {
        const {
            container,
            itemSelector,
            handleSelector,
            getId,
            onCommit,
            isLocked = () => false,
            onStatus = () => {},
            draggingClass = 'node-dragging'
        } = options;
        let drag = null;

        const items = () => Array.from(container.querySelectorAll(itemSelector));
        const currentIds = () => items().map(getId);

        function restore(order) {
            order.forEach(item => container.appendChild(item));
        }

        function finish(commit) {
            if (!drag) return null;
            const state = drag;
            drag = null;
            state.item.classList.remove(draggingClass);
            if (container.releasePointerCapture && state.pointerId !== undefined) {
                try { container.releasePointerCapture(state.pointerId); } catch (error) { /* 已释放 */ }
            }
            if (!commit) {
                restore(state.originalOrder);
                return null;
            }
            const ids = currentIds();
            if (sameOrder(ids, state.originalIds)) return null;
            return Promise.resolve(onCommit(ids, state.originalIds));
        }

        function onPointerDown(event) {
            const handle = event.target.closest ? event.target.closest(handleSelector) : null;
            if (!handle || !container.contains(handle)) return;
            if (event.button !== undefined && event.button !== 0) return;
            if (isLocked()) {
                event.preventDefault();
                onStatus('正在保存排序，请稍候…');
                return;
            }
            const item = handle.closest(itemSelector);
            if (!item) return;
            event.preventDefault();
            drag = {
                item,
                handle,
                pointerId: event.pointerId,
                originalOrder: items(),
                originalIds: currentIds()
            };
            // 捕获在容器上：拖动过程中行会被移动，若捕获在手柄上会因节点移出 DOM 而丢失
            if (container.setPointerCapture && event.pointerId !== undefined) {
                try { container.setPointerCapture(event.pointerId); } catch (error) { /* 忽略 */ }
            }
            item.classList.add(draggingClass);
        }

        function onPointerMove(event) {
            if (!drag || (drag.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
            event.preventDefault();
            const point = { x: event.clientX, y: event.clientY };
            const measured = items().map(item => ({ item, rect: item.getBoundingClientRect() }));
            const own = measured.find(entry => entry.item === drag.item);
            // 指针仍在被拖动项自身（新位置）上时不移动，避免在两个位置之间来回抖动
            if (own && distanceToRect(point, own.rect) === 0) return;
            const candidates = measured.filter(entry => entry.item !== drag.item);
            const target = computeDropTarget(candidates, point, measured.map(entry => entry.rect));
            if (!target) return;
            const reference = target.before ? target.item : target.item.nextElementSibling;
            if (reference === drag.item) return;
            if (target.before && target.item.previousElementSibling === drag.item) return;
            if (!target.before && target.item.nextElementSibling === null) {
                container.appendChild(drag.item);
            } else {
                container.insertBefore(drag.item, reference);
            }
        }

        function onPointerUp(event) {
            if (!drag || (drag.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
            return finish(true);
        }

        function onPointerCancel() {
            return finish(false);
        }

        function moveBy(item, offset) {
            const list = items();
            const index = list.indexOf(item);
            const targetIndex = index + offset;
            if (index === -1 || targetIndex < 0 || targetIndex >= list.length) return null;
            const previousIds = currentIds();
            const target = list[targetIndex];
            container.insertBefore(item, offset < 0 ? target : target.nextElementSibling);
            return Promise.resolve(onCommit(currentIds(), previousIds));
        }

        function onKeyDown(event) {
            const handle = event.target.closest ? event.target.closest(handleSelector) : null;
            if (!handle || !container.contains(handle)) return;
            if (drag && event.key === 'Escape') {
                event.preventDefault();
                finish(false);
                return;
            }
            const offset = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
            if (!offset) return;
            event.preventDefault();
            if (isLocked()) {
                onStatus('正在保存排序，请稍候…');
                return;
            }
            const item = handle.closest(itemSelector);
            const result = moveBy(item, offset);
            if (handle.focus) handle.focus();
            return result;
        }

        container.addEventListener('pointerdown', onPointerDown);
        container.addEventListener('pointermove', onPointerMove);
        container.addEventListener('pointerup', onPointerUp);
        container.addEventListener('pointercancel', onPointerCancel);
        container.addEventListener('lostpointercapture', event => {
            if (drag && event.pointerId === drag.pointerId) finish(true);
        });
        container.addEventListener('keydown', onKeyDown);

        return {
            isDragging: () => Boolean(drag),
            cancel: () => finish(false),
            /** 把某项移动到指定下标并保存（用于“移动到指定位置”对话框）。 */
            moveTo(id, index) {
                if (isLocked()) return null;
                const previousIds = currentIds();
                const nextIds = moveToIndex(previousIds, id, index);
                if (sameOrder(nextIds, previousIds)) return null;
                const byId = new Map(items().map(item => [getId(item), item]));
                nextIds.forEach(nextId => container.appendChild(byId.get(nextId)));
                return Promise.resolve(onCommit(nextIds, previousIds));
            }
        };
    }

    return { computeDropTarget, reorderIds, moveToIndex, sameOrder, createSortable };
});
