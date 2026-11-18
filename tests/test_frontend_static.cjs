/*
 * 前端静态安全审计：
 * - 模板与生成的 HTML 中没有内联 on* 事件、内联 <script>、内联 style
 * - 没有 alert/prompt/confirm、escapeJs、散落的 fetch
 * - 所有 data-action/data-change/data-input 都已注册
 * - HTML 模板字符串中的每个 ${...} 插值都经过转义或属于已审计的安全形式
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const jsFiles = fs.readdirSync(path.join(root, 'static/js'))
    .filter(name => name.endsWith('.js'))
    .map(name => `static/js/${name}`);
const templates = ['templates/dashboard.html', 'templates/login.html'];

function lineOf(source, index) {
    return source.slice(0, index).split('\n').length;
}

function findAll(source, regex) {
    const hits = [];
    let match;
    const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    while ((match = re.exec(source))) hits.push({ line: lineOf(source, match.index), text: match[0] });
    return hits;
}

// ---------------------------------------------------------------- 模板字符串解析

function extractTemplateLiterals(src) {
    const results = [];
    let i = 0;

    function previousSignificant(index) {
        let j = index - 1;
        while (j >= 0 && /\s/.test(src[j])) j -= 1;
        if (j < 0) return '';
        const word = src.slice(Math.max(0, j - 5), j + 1);
        if (/return$|typeof$/.test(word)) return '(';
        return src[j];
    }

    function skipString(quote) {
        i += 1;
        while (i < src.length && src[i] !== quote) {
            if (src[i] === '\\') i += 1;
            i += 1;
        }
        i += 1;
    }

    function skipRegex() {
        i += 1;
        let inClass = false;
        while (i < src.length) {
            const c = src[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '[') inClass = true;
            else if (c === ']') inClass = false;
            else if (c === '/' && !inClass) { i += 1; break; }
            i += 1;
        }
        while (/[a-z]/i.test(src[i] || '')) i += 1;
    }

    function readTemplate() {
        const start = i;
        i += 1;
        let raw = '';
        const exprs = [];
        while (i < src.length) {
            const c = src[i];
            if (c === '\\') { raw += src.slice(i, i + 2); i += 2; continue; }
            if (c === '`') { i += 1; break; }
            if (c === '$' && src[i + 1] === '{') {
                i += 2;
                const exprStart = i;
                readCode('}');
                exprs.push({ code: src.slice(exprStart, i), line: lineOf(src, exprStart) });
                raw += '${}';
                i += 1;
                continue;
            }
            raw += c;
            i += 1;
        }
        results.push({ raw, exprs, line: lineOf(src, start) });
    }

    function readCode(terminator) {
        let depth = 0;
        while (i < src.length) {
            const c = src[i];
            if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
            if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
            if (c === '"' || c === "'") { skipString(c); continue; }
            if (c === '`') { readTemplate(); continue; }
            if (c === '/' && /^[(,=:[!&|?{};+\-*%<>~^]?$/.test(previousSignificant(i))) { skipRegex(); continue; }
            if (c === '{' || c === '(' || c === '[') depth += 1;
            if (c === '}' || c === ')' || c === ']') {
                if (depth === 0 && c === terminator) return;
                depth -= 1;
            }
            i += 1;
        }
    }

    readCode(null);
    return results;
}

// 返回 HTML（内部已转义）或数字的函数，可直接插值
const SAFE_CALLS = [
    'esc', 'escapeHtml', 'act', 'onChange', 'onInput', 'Number', 'Math\\.\\w+', 'R\\.\\w+',
    'userBadges', 'subscriptionBadge', 'selectionItem', 'nodeSelectionItem',
    'xuiRingHtml', 'xuiSelectOptions', 'xuiBackendSelectOptions', 'xuiInboundProtocolSections',
    'xuiInboundFieldId', 'xuiBytesToGb', 'xuiGroupHeaderHtml',
    'renderXuiInboundGroupBody', 'renderXuiInboundNodeCard', 'renderXuiInboundClientList',
    'renderXuiInboundClientItem', 'renderUserOwnedNodeCard', 'userXuiClientBadges', 'xuiClientCountBadge',
    // renderers.js 内部的 HTML 片段函数（每个都在内部转义所有动态值）
    'icon', 'iconButton', 'overflowMenu', 'statusBadge', 'cellLabel', 'protocolBadge', 'nodeFlag',
    'trafficCell', 'emptyNote', 'meterLevel', 'backendStatusBadge'
];
const SAFE_CALL_RE = new RegExp(`(?<![\\w.$])(?:${SAFE_CALLS.join('|')})\\(`, 'g');

function replaceBalanced(expr, startRegex) {
    let out = '';
    let index = 0;
    const re = new RegExp(startRegex.source, 'g');
    let match;
    while ((match = re.exec(expr))) {
        if (match.index < index) continue;
        out += expr.slice(index, match.index);
        let depth = 0;
        let j = match.index + match[0].length - 1;
        for (; j < expr.length; j += 1) {
            if (expr[j] === '(') depth += 1;
            else if (expr[j] === ')') {
                depth -= 1;
                if (depth === 0) break;
            }
        }
        out += 'S';
        index = j + 1;
        re.lastIndex = index;
    }
    return out + expr.slice(index);
}

function reduceLiterals(expr) {
    let out = '';
    let i = 0;
    while (i < expr.length) {
        const c = expr[i];
        if (c === "'" || c === '"') {
            i += 1;
            while (i < expr.length && expr[i] !== c) { if (expr[i] === '\\') i += 1; i += 1; }
            i += 1;
            out += 'S';
            continue;
        }
        if (c === '`') {
            let depth = 0;
            i += 1;
            while (i < expr.length) {
                if (expr[i] === '\\') { i += 2; continue; }
                if (expr[i] === '$' && expr[i + 1] === '{') { depth += 1; i += 2; continue; }
                if (expr[i] === '}' && depth > 0) { depth -= 1; i += 1; continue; }
                if (expr[i] === '`' && depth === 0) { i += 1; break; }
                i += 1;
            }
            out += 'S';
            continue;
        }
        out += c;
        i += 1;
    }
    return out;
}

function isSafeInterpolation(code) {
    const expr = code.trim();
    if (/^-?\d+(\.\d+)?$/.test(expr)) return true;
    // items.map(x => `...`).join('')：回调直接返回模板字符串或安全调用（嵌套模板会单独审计）
    if (/\.map\(\s*\(?[\w\s,]*\)?\s*=>\s*(?:`|\(?\s*`|(?:esc|R\.\w+|render\w+)\()[\s\S]*\)\s*\.join\(\s*(?:''|"")\s*\)$/.test(expr)) return true;
    const reduced = replaceBalanced(reduceLiterals(expr), SAFE_CALL_RE)
        .replace(/\?\./g, '.')
        .replace(/\?\?/g, '||')
        .replace(/\s+/g, ' ')
        .trim();
    if (/^S( \+ S)*$/.test(reduced)) return true;
    // 条件只决定选择哪个字面量/安全值：cond ? S : S（可链式）
    if (/^(?:[^?:]+\? ?S ?: ?)+S$/.test(reduced)) return true;
    return false;
}

function looksLikeHtml(raw) {
    return /<\/?[a-zA-Z][\w-]*[\s>/]/.test(raw);
}

// ---------------------------------------------------------------- 测试

test('templates contain no inline event handlers, inline scripts or inline styles', () => {
    for (const file of templates) {
        const html = read(file);
        assert.deepEqual(findAll(html, /\son[a-z]+\s*=/i), [], `${file} 含内联事件`);
        assert.deepEqual(findAll(html, /<script(?![^>]*\bsrc=)[^>]*>/i), [], `${file} 含内联脚本`);
        assert.deepEqual(findAll(html, /\sstyle\s*=/i), [], `${file} 含内联 style`);
        assert.deepEqual(findAll(html, /href="\/logout"/), [], `${file} 仍使用 GET 登出`);
        assert.match(html, /<meta name="csrf-token" content="\{\{ csrf_token\(\) \}\}">/);
    }
});

test('all static assets share one cache-busting version', () => {
    const versions = new Set();
    for (const file of templates) {
        const html = read(file);
        const assets = findAll(html, /url_for\('static', filename='[^']+'\) \}\}[^"]*/);
        assert.ok(assets.length > 0);
        for (const asset of assets) {
            const match = asset.text.match(/\?v=([\w.-]+)$/);
            assert.ok(match, `${file}:${asset.line} 缺少版本号`);
            versions.add(match[1]);
        }
    }
    assert.equal(versions.size, 1, `版本号不一致: ${[...versions].join(', ')}`);
});

test('template labels are associated with controls', () => {
    const html = read('templates/dashboard.html');
    const bare = findAll(html, /<label>(?:(?!<\/label>)[\s\S])*?<\/label>/).filter(hit => !/<(input|select|textarea)\b/.test(hit.text));
    assert.deepEqual(bare, []);
    for (const hit of findAll(html, /<label for="([\w-]+)"/)) {
        const id = hit.text.match(/for="([\w-]+)"/)[1];
        assert.match(html, new RegExp(`id="${id}"`), `label for=${id} 没有对应控件`);
    }
});

test('JavaScript has no inline handlers, blocking dialogs, escapeJs or stray fetch', () => {
    for (const file of jsFiles) {
        const src = read(file);
        assert.deepEqual(findAll(src, /\son(?:click|change|input|submit|load|error|mouse\w*|key\w*|focus|blur|toggle)\s*=\s*\\?["']/i), [], `${file} 生成了内联事件`);
        assert.deepEqual(findAll(src, /\bstyle=\\?["'][^"']/), [], `${file} 生成了内联 style 字符串`);
        assert.deepEqual(findAll(src, /(?<![\w.$])(?:alert|prompt|confirm)\s*\(/), [], `${file} 使用了阻塞对话框`);
        assert.deepEqual(findAll(src, /window\.(?:alert|prompt|confirm)\b/), [], `${file} 使用了阻塞对话框`);
        assert.deepEqual(findAll(src, /\bescapeJs\b/), [], `${file} 使用了 escapeJs`);
        assert.deepEqual(findAll(src, /[✅❌]/u), [], `${file} 含状态 emoji`);
        if (!['static/js/core.js', 'static/js/login.js'].includes(file)) {
            assert.deepEqual(findAll(src, /(?<![\w.$])fetch\s*\(/), [], `${file} 绕过了统一请求层`);
        }
    }
});

test('every declarative action is registered', () => {
    const dashboard = read('static/js/dashboard.js');
    const block = dashboard.slice(dashboard.indexOf('registerActions({'), dashboard.indexOf('});', dashboard.indexOf('registerActions({')));
    const registered = new Set(
        block.replace(/\/\/[^\n]*/g, '').replace(/registerActions\(\{/, '')
            .split(',')
            .map(part => part.trim().split(/[:\s(]/)[0])
            .filter(Boolean)
    );
    const used = new Map();
    const note = (name, where) => { if (!used.has(name)) used.set(name, where); };
    for (const file of templates) {
        for (const hit of findAll(read(file), /data-(?:action|change|input)="(\w+)"/)) {
            note(hit.text.match(/"(\w+)"/)[1], `${file}:${hit.line}`);
        }
    }
    for (const file of ['static/js/dashboard.js', 'static/js/renderers.js']) {
        const src = read(file);
        for (const hit of findAll(src, /(?:\bact|\bonChange|\bonInput)\(\s*'(\w+)'/)) note(hit.text.match(/'(\w+)'/)[1], `${file}:${hit.line}`);
        for (const hit of findAll(src, /changeAction:\s*'(\w+)'/)) note(hit.text.match(/'(\w+)'/)[1], `${file}:${hit.line}`);
        // iconButton(icon, label, 'action', ...) 与 overflowMenu 的 { action: 'name' }
        for (const hit of findAll(src, /\biconButton\(\s*(?:'[^']*'|[^,()]+(?:\([^)]*\))?)\s*,\s*(?:'[^']*'|[^,()]+(?:\([^)]*\))?)\s*,\s*'(\w+)'/)) {
            note(hit.text.match(/'(\w+)'$/)[1], `${file}:${hit.line}`);
        }
        for (const hit of findAll(src, /\baction:\s*'(\w+)'/)) note(hit.text.match(/'(\w+)'/)[1], `${file}:${hit.line}`);
        for (const hit of findAll(src, /dataset\.action = '(\w+)'/)) note(hit.text.match(/'(\w+)'/)[1], `${file}:${hit.line}`);
    }
    const missing = [...used].filter(([name]) => !registered.has(name)).map(([name, where]) => `${name} (${where})`);
    assert.deepEqual(missing, []);
});

test('every interpolation inside HTML template literals is escaped', () => {
    const problems = [];
    for (const file of ['static/js/dashboard.js', 'static/js/renderers.js', 'static/js/ui.js']) {
        const src = read(file);
        for (const literal of extractTemplateLiterals(src)) {
            if (!looksLikeHtml(literal.raw)) continue;
            for (const expr of literal.exprs) {
                if (!isSafeInterpolation(expr.code)) problems.push(`${file}:${expr.line} \${${expr.code.trim().slice(0, 80)}}`);
            }
        }
    }
    assert.deepEqual(problems, []);
});

test('the interpolation auditor flags unescaped values', () => {
    const sample = 'const html = `<td>${node.name}</td><td>${esc(node.name)}</td><td>${ok ? \'a\' : \'b\'}</td>`;';
    const [literal] = extractTemplateLiterals(sample);
    const flagged = literal.exprs.filter(expr => !isSafeInterpolation(expr.code)).map(expr => expr.code);
    assert.deepEqual(flagged, ['node.name']);
});
