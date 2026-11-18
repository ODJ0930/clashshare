/*
 * 节点排序测试：二维（多列网格）拖拽目标计算、指针拖拽、取消、键盘排序、保存锁。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Sort = require('../static/js/node-sort.js');

const CELL_W = 100;
const CELL_H = 50;

function rect(left, top, width = CELL_W, height = CELL_H) {
    return { left, top, width, height, right: left + width, bottom: top + height };
}

/** 构造一个按 columns 列网格布局的假容器（位置随 DOM 顺序实时变化）。 */
function setup({ ids = [1, 2, 3, 4, 5, 6], columns = 3, locked = () => false, commit } = {}) {
    const listeners = {};
    const commits = [];
    const statuses = [];
    let focused = null;
    const container = {
        children: [],
        addEventListener(name, fn) { listeners[name] = fn; },
        querySelectorAll() { return this.children.slice(); },
        contains(node) { return this.children.includes(node) || this.children.includes(node?.row); },
        appendChild(node) {
            this.children.splice(this.children.indexOf(node), 1);
            this.children.push(node);
        },
        insertBefore(node, reference) {
            if (node === reference) throw new Error('insertBefore(self)');
            this.children.splice(this.children.indexOf(node), 1);
            const index = reference ? this.children.indexOf(reference) : this.children.length;
            this.children.splice(index, 0, node);
        }
    };
    const rows = ids.map(id => {
        const classes = new Set();
        const row = {
            id,
            classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
            closest: selector => (selector === 'tr' ? row : null),
            getBoundingClientRect() {
                const index = container.children.indexOf(row);
                return rect((index % columns) * CELL_W, Math.floor(index / columns) * CELL_H);
            },
            get nextElementSibling() { return container.children[container.children.indexOf(row) + 1] || null; },
            get previousElementSibling() { return container.children[container.children.indexOf(row) - 1] || null; }
        };
        row.handle = {
            row,
            closest: selector => (selector === '.handle' ? row.handle : row),
            setPointerCapture() {},
            releasePointerCapture() {},
            focus() { focused = row.handle; }
        };
        return row;
    });
    container.children = rows.slice();
    const sortable = Sort.createSortable({
        container,
        itemSelector: 'tr',
        handleSelector: '.handle',
        getId: row => row.id,
        isLocked: locked,
        onStatus: message => statuses.push(message),
        onCommit: (nextIds, previousIds) => {
            commits.push({ nextIds, previousIds });
            return commit ? commit(nextIds) : undefined;
        }
    });
    const order = () => container.children.map(row => row.id);
    const byId = id => rows.find(row => row.id === id);
    const center = id => {
        const r = byId(id).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    const pointer = (target, x, y, extra = {}) => ({
        target, clientX: x, clientY: y, pointerId: 1, button: 0, preventDefault() { this.prevented = true; }, ...extra
    });
    const key = (target, keyName) => ({ target, key: keyName, preventDefault() { this.prevented = true; } });
    return { listeners, commits, statuses, sortable, order, byId, center, pointer, key, focused: () => focused };
}

test('computeDropTarget uses horizontal halves inside a multi-column row', () => {
    const items = [
        { item: 'a', rect: rect(0, 0) }, { item: 'b', rect: rect(100, 0) }, { item: 'c', rect: rect(200, 0) }
    ];
    assert.deepEqual(Sort.computeDropTarget(items, { x: 120, y: 25 }), { item: 'b', before: true });
    assert.deepEqual(Sort.computeDropTarget(items, { x: 180, y: 25 }), { item: 'b', before: false });
    assert.deepEqual(Sort.computeDropTarget(items, { x: 260, y: 49 }), { item: 'c', before: false });
});

test('computeDropTarget treats the dragged card as a row-mate in a 2-column grid', () => {
    const candidates = [
        { item: 'c', rect: rect(0, 0) }, { item: 'b', rect: rect(100, 0) }, { item: 'd', rect: rect(100, 50) }
    ];
    const layout = [...candidates.map(candidate => candidate.rect), rect(0, 50)];
    // 指针位于 d 的右上部：只有被拖动的卡片与 d 同行，仍应按水平方向判断为“之后”
    assert.deepEqual(Sort.computeDropTarget(candidates, { x: 180, y: 60 }, layout), { item: 'd', before: false });
    assert.deepEqual(Sort.computeDropTarget(candidates, { x: 120, y: 95 }, layout), { item: 'd', before: true });
});

test('computeDropTarget falls back to vertical halves in a single column', () => {
    const items = [{ item: 'a', rect: rect(0, 0, 300) }, { item: 'b', rect: rect(0, 50, 300) }];
    assert.deepEqual(Sort.computeDropTarget(items, { x: 280, y: 55 }), { item: 'b', before: true });
    assert.deepEqual(Sort.computeDropTarget(items, { x: 10, y: 95 }), { item: 'b', before: false });
    assert.deepEqual(Sort.computeDropTarget(items, { x: 10, y: -20 }), { item: 'a', before: true });
    assert.equal(Sort.computeDropTarget([], { x: 0, y: 0 }), null);
});

test('reorderIds and moveToIndex', () => {
    assert.deepEqual(Sort.reorderIds([1, 2, 3, 4], 1, 3, false), [2, 3, 1, 4]);
    assert.deepEqual(Sort.reorderIds([1, 2, 3, 4], 4, 1, true), [4, 1, 2, 3]);
    assert.deepEqual(Sort.moveToIndex([1, 2, 3, 4], 2, 99), [1, 3, 4, 2]);
    assert.deepEqual(Sort.moveToIndex([1, 2, 3, 4], 4, 0), [4, 1, 2, 3]);
});

test('dragging across columns of a grid saves the 2D drop position', async () => {
    const ui = setup();
    const start = ui.center(1);
    ui.listeners.pointerdown(ui.pointer(ui.byId(1).handle, start.x, start.y));
    assert.equal(ui.sortable.isDragging(), true);
    // 指针落在第二行中间卡片（节点 5）的右半边
    ui.listeners.pointermove(ui.pointer(ui.byId(5), 180, 75));
    assert.deepEqual(ui.order(), [2, 3, 4, 5, 1, 6]);
    // 指针停在被拖动卡片的新位置上：不应来回抖动
    ui.listeners.pointermove(ui.pointer(ui.byId(1), 180, 75));
    ui.listeners.pointermove(ui.pointer(ui.byId(1), 182, 76));
    assert.deepEqual(ui.order(), [2, 3, 4, 5, 1, 6]);
    await ui.listeners.pointerup(ui.pointer(ui.byId(1).handle, 180, 75));
    assert.deepEqual(ui.commits.map(c => c.nextIds), [[2, 3, 4, 5, 1, 6]]);
    assert.deepEqual(ui.commits[0].previousIds, [1, 2, 3, 4, 5, 6]);
    assert.equal(ui.byId(1).classList.contains('node-dragging'), false);
});

test('dragging upward and to the left inserts before the target', async () => {
    const ui = setup();
    const start = ui.center(6);
    ui.listeners.pointerdown(ui.pointer(ui.byId(6).handle, start.x, start.y));
    ui.listeners.pointermove(ui.pointer(ui.byId(2), 110, 10));
    await ui.listeners.pointerup(ui.pointer(ui.byId(6).handle, 110, 10));
    assert.deepEqual(ui.commits[0].nextIds, [1, 6, 2, 3, 4, 5]);
});

test('cancelled and unchanged drags do not save', async () => {
    const ui = setup();
    ui.listeners.pointerdown(ui.pointer(ui.byId(1).handle, 50, 25));
    ui.listeners.pointermove(ui.pointer(ui.byId(6), 290, 90));
    assert.notDeepEqual(ui.order(), [1, 2, 3, 4, 5, 6]);
    ui.listeners.pointercancel(ui.pointer(ui.byId(1).handle, 290, 90));
    assert.deepEqual(ui.order(), [1, 2, 3, 4, 5, 6]);

    ui.listeners.pointerdown(ui.pointer(ui.byId(1).handle, 50, 25));
    await ui.listeners.pointerup(ui.pointer(ui.byId(1).handle, 50, 25));
    assert.equal(ui.commits.length, 0);
});

test('keyboard arrows move the focused handle and keep focus', async () => {
    const ui = setup();
    const down = ui.key(ui.byId(2).handle, 'ArrowDown');
    await ui.listeners.keydown(down);
    assert.equal(down.prevented, true);
    assert.deepEqual(ui.order(), [1, 3, 2, 4, 5, 6]);
    assert.equal(ui.focused(), ui.byId(2).handle);
    await ui.listeners.keydown(ui.key(ui.byId(2).handle, 'ArrowLeft'));
    assert.deepEqual(ui.order(), [1, 2, 3, 4, 5, 6]);
    await ui.listeners.keydown(ui.key(ui.byId(1).handle, 'ArrowUp'));
    assert.equal(ui.commits.length, 2, '已在顶部时不再保存');
    assert.equal(ui.listeners.keydown(ui.key(ui.byId(1).handle, 'Enter')), undefined);
});

test('reordering is locked while a save is in flight', async () => {
    let saving = false;
    let finish;
    const ui = setup({
        locked: () => saving,
        commit: () => { saving = true; return new Promise(resolve => { finish = () => { saving = false; resolve(); }; }); }
    });
    const pending = ui.listeners.keydown(ui.key(ui.byId(1).handle, 'ArrowDown'));
    const blocked = ui.pointer(ui.byId(3).handle, 250, 25);
    ui.listeners.pointerdown(blocked);
    assert.equal(blocked.prevented, true);
    assert.equal(ui.sortable.isDragging(), false);
    await ui.listeners.keydown(ui.key(ui.byId(3).handle, 'ArrowDown'));
    assert.equal(ui.commits.length, 1);
    assert.ok(ui.statuses.some(message => message.includes('正在保存')));
    assert.equal(ui.sortable.moveTo(3, 0), null);
    finish();
    await pending;
});

test('moveTo moves an item to an absolute position and saves', async () => {
    const ui = setup();
    await ui.sortable.moveTo(5, 0);
    assert.deepEqual(ui.order(), [5, 1, 2, 3, 4, 6]);
    assert.deepEqual(ui.commits[0].nextIds, [5, 1, 2, 3, 4, 6]);
    assert.equal(ui.sortable.moveTo(5, 0), null, '位置未变化时不保存');
});
