(function () {
    'use strict';

    const form = document.getElementById('loginForm');
    const errorMessage = document.getElementById('errorMessage');
    const submitButton = document.getElementById('loginButton') || form.querySelector('button[type="submit"]');

    function csrfToken() {
        return document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
    }

    function showError(message) {
        errorMessage.textContent = message;
        errorMessage.hidden = false;
    }

    function clearError() {
        errorMessage.textContent = '';
        errorMessage.hidden = true;
    }

    async function postLogin(payload) {
        let response;
        try {
            response = await fetch('/login', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken()
                },
                body: JSON.stringify(payload)
            });
        } catch (error) {
            throw new Error('网络错误，请检查连接后重试');
        }
        let data = null;
        const text = await response.text();
        if (text) {
            try {
                data = JSON.parse(text);
            } catch (error) {
                throw new Error(`服务器返回了无法解析的响应（HTTP ${response.status}）`);
            }
        }
        const message = data && (data.message || data.error);
        if (response.status === 429) throw new Error(message || '尝试次数过多，请稍后再试');
        if (response.status === 403 && /过期|csrf/i.test(message || '')) {
            const error = new Error(message || '页面已过期，请刷新后重试');
            error.csrf = true;
            throw error;
        }
        if (!response.ok || !data || data.success === false) {
            throw new Error(message || `登录失败（HTTP ${response.status}）`);
        }
        return data;
    }

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submitButton.disabled) return;

        const username = document.getElementById('username').value.trim();
        const password = document.getElementById('password').value;
        const remember = document.getElementById('remember').checked;
        if (!username || !password) {
            showError('请输入用户名和密码');
            return;
        }

        clearError();
        submitButton.disabled = true;
        submitButton.setAttribute('aria-busy', 'true');
        try {
            await postLogin({ username, password, remember });
            window.location.href = '/dashboard';
        } catch (error) {
            showError(error.csrf ? `${error.message}（请刷新页面后重试）` : error.message);
            submitButton.disabled = false;
            submitButton.removeAttribute('aria-busy');
        }
    });
})();
