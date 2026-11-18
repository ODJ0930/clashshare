#!/usr/bin/env python3
"""
Web 管理界面主程序
"""

from flask import Flask, render_template, request, jsonify, session, redirect, url_for, make_response
from storage import DATABASE_PATH, INSTANCE_DIR, backup_database
from models import db, Admin, Subscription, Node, User, UserNode, UserXuiClient, Template, XuiConfig
from parsers import ProxyParser
from generator import ClashConfigGenerator
from sqlalchemy.orm import selectinload
import os
import sys
import secrets
import copy
import base64
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timedelta
from functools import wraps
from pathlib import Path
import requests as req
import hashlib
import hmac
import ipaddress
import logging
import json
import re
import socket
import threading
import time
import uuid
from urllib.parse import quote, quote_plus, urljoin, urlsplit
import yaml

try:
    import fcntl
except ImportError:  # pragma: no cover - 仅生产 Linux 环境需要文件锁
    fcntl = None

try:
    from yaml import CDumper as YamlDumper
except ImportError:
    from yaml import Dumper as YamlDumper

app = Flask(__name__)
app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY') or secrets.token_hex(32)
app.config['SQLALCHEMY_DATABASE_URI'] = f'sqlite:///{DATABASE_PATH}'
app.config['SESSION_COOKIE_SECURE'] = os.environ.get('CLASHSHARE_SECURE_COOKIE') == '1'
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
app.config['SQLALCHEMY_ENGINE_OPTIONS'] = {'hide_parameters': True, 'connect_args': {'timeout': 15}}
app.config['PERMANENT_SESSION_LIFETIME'] = timedelta(days=7)  # Session 保持 7 天

if os.environ.get('CLASHSHARE_TRUST_PROXY') == '1':
    from werkzeug.middleware.proxy_fix import ProxyFix

    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

db.init_app(app)


class SubscriptionLogFilter(logging.Filter):
    def filter(self, record):
        message = record.getMessage()
        redacted = re.sub(r"/sub/(user|subscription)/[^\s\"']+", r'/sub/\1/[redacted]', message)
        if redacted != message:
            record.msg = redacted
            record.args = ()
        return True


for logger in (app.logger, logging.getLogger('werkzeug'), logging.getLogger('waitress')):
    logger.addFilter(SubscriptionLogFilter())

SUBSCRIPTION_CACHE_MAX_SIZE = int(os.environ.get('SUBSCRIPTION_CACHE_MAX_SIZE', '256'))
_subscription_cache = {}
_subscription_cache_version = 0
_subscription_cache_lock = threading.Lock()


class ApiError(Exception):
    """可安全返回给前端的业务错误（message 不含内部细节）。"""

    def __init__(self, message, status_code=400):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def _error_json(message, status_code, **extra):
    payload = {'success': False, 'message': message}
    payload.update(extra)
    return jsonify(payload), status_code


@app.errorhandler(ApiError)
def _handle_api_error(error):
    return _error_json(error.message, error.status_code)


@app.errorhandler(404)
def _handle_not_found(error):
    if request.path.startswith('/api/'):
        return _error_json('资源不存在', 404)
    return error


@app.errorhandler(405)
def _handle_method_not_allowed(error):
    if request.path.startswith('/api/'):
        return _error_json('不支持的请求方法', 405)
    return error


@app.errorhandler(500)
def _handle_internal_error(error):
    # Flask 已在调用本处理器前记录完整异常；这里只返回通用提示，不泄露内部细节。
    if request.path.startswith('/api/'):
        return _error_json('服务器内部错误，请查看服务日志', 500)
    return 'Internal Server Error', 500


def _internal_error_response(message='服务器内部错误，请查看服务日志', log_message='unhandled API error'):
    """记录完整异常到日志，只把通用提示返回给客户端。"""
    app.logger.exception(log_message)
    return _error_json(message, 500)


def _json_body():
    """读取 JSON 请求体；空请求体返回 {}，非对象或格式错误时返回 400。"""
    data = request.get_json(silent=True)
    if data is None:
        if request.get_data(cache=True).strip():
            raise ApiError('请求体必须是 JSON 对象', 400)
        return {}
    if not isinstance(data, dict):
        raise ApiError('请求体必须是 JSON 对象', 400)
    return data


_TRUE_STRINGS = {'1', 'true', 'yes', 'on', 'enable', 'enabled', 'y', 't'}
_FALSE_STRINGS = {'0', 'false', 'no', 'off', 'disable', 'disabled', 'n', 'f', '', 'none', 'null'}


def _parse_bool(value, default=False):
    """把 JSON/表单里的布尔值安全转换为 bool；避免 bool("false") 为 True 的问题。"""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in _TRUE_STRINGS:
            return True
        if normalized in _FALSE_STRINGS:
            return False
        return default
    return default


def _dump_yaml_bytes(config):
    """使用 PyYAML C Dumper（可用时）生成 UTF-8 YAML。"""
    yaml_content = yaml.dump(
        config,
        Dumper=YamlDumper,
        default_flow_style=False,
        allow_unicode=True,
        sort_keys=False
    )
    return yaml_content.encode('utf-8')


def _invalidate_subscription_cache(reason='api-write'):
    """清空订阅缓存。"""
    global _subscription_cache_version
    with _subscription_cache_lock:
        _subscription_cache_version += 1
        _subscription_cache.clear()
        version = _subscription_cache_version
    app.logger.debug("subscription cache invalidated: reason=%s version=%s", reason, version)


def _current_subscription_cache_version():
    with _subscription_cache_lock:
        return _subscription_cache_version


def _get_subscription_cache(cache_type, entity_id):
    cache_key = (cache_type, entity_id)
    with _subscription_cache_lock:
        cache_entry = _subscription_cache.get(cache_key)
        if not cache_entry:
            return None

        if cache_entry.get('version') != _subscription_cache_version:
            _subscription_cache.pop(cache_key, None)
            return None

        return cache_entry


def _store_subscription_cache(cache_type, entity_id, cache_entry, build_version=None):
    """保存订阅缓存。

    build_version 是开始构建订阅前读取的缓存版本；如果构建期间发生了写操作
    （版本号变化），本次结果可能基于旧数据，只返回给当前请求而不写入缓存。
    """
    with _subscription_cache_lock:
        current_version = _subscription_cache_version
        if build_version is None:
            build_version = current_version
        cache_entry['version'] = build_version

        if SUBSCRIPTION_CACHE_MAX_SIZE <= 0 or build_version != current_version:
            return cache_entry

        cache_key = (cache_type, entity_id)
        _subscription_cache.pop(cache_key, None)
        while len(_subscription_cache) >= SUBSCRIPTION_CACHE_MAX_SIZE:
            oldest_key = next(iter(_subscription_cache))
            _subscription_cache.pop(oldest_key, None)

        _subscription_cache[cache_key] = cache_entry
        return cache_entry


class XuiApiError(Exception):
    """3x-ui 远程调用错误。"""

    def __init__(self, message, status_code=502, payload=None):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.payload = payload


def _parse_json_or_yaml(value):
    """先按 JSON 解析（快且严格），失败再按 YAML 解析；无法解析时抛出 ValueError。"""
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        pass
    try:
        return yaml.safe_load(value)
    except yaml.YAMLError as error:
        raise ValueError(str(error))


def _safe_json_loads(value, fallback=None):
    """容错解析 JSON/YAML。

    返回值类型与 fallback 保持一致：期望 dict 时一定返回 dict，期望 list 时一定返回 list，
    调用方可以放心使用 .get() / 遍历。
    """
    if fallback is None:
        fallback = {}
    expected_type = dict if isinstance(fallback, dict) else list if isinstance(fallback, list) else None

    if isinstance(value, (dict, list)):
        result = value
    elif not value:
        return fallback
    elif isinstance(value, (str, bytes)):
        try:
            result = _parse_json_or_yaml(value)
        except ValueError:
            return fallback
    else:
        return fallback

    if result in (None, '') or (expected_type is not None and not isinstance(result, expected_type)):
        return fallback
    return result


def _normalize_xui_base_url(base_url):
    return (base_url or '').strip().rstrip('/')


def _normalize_public_host(value):
    raw_value = (value or '').strip()
    if not raw_value:
        return ''
    parsed = urlsplit(raw_value if '://' in raw_value else f'//{raw_value}')
    return (parsed.hostname or raw_value.split('/')[0]).strip()


def _public_host_from_xui_config(config):
    public_host = _normalize_public_host(getattr(config, 'public_host', None))
    if public_host:
        return public_host
    return _normalize_public_host(config.base_url)


def _join_xui_url(base_url, path):
    base_url = _normalize_xui_base_url(base_url)
    if not base_url:
        raise XuiApiError('请先配置 3x-ui 面板地址', 400)

    normalized_path = '/' + path.lstrip('/')

    # 有些用户会把面板地址填成 https://host/panel；此时避免拼出 /panel/panel/api。
    parsed = urlsplit(base_url)
    if parsed.path.rstrip('/').endswith('/panel') and normalized_path.startswith('/panel/'):
        normalized_path = normalized_path[len('/panel'):]

    return f'{base_url}{normalized_path}'


def _get_xui_config(config_id=None, create_default=False):
    if config_id:
        try:
            config_id = int(config_id)
        except (TypeError, ValueError):
            raise XuiApiError('后端 ID 不正确', 400)

        config = db.session.get(XuiConfig, config_id)
        if not config:
            raise XuiApiError('指定的 3x-ui 后端不存在', 404)
        return config

    config = XuiConfig.query.order_by(XuiConfig.id.asc()).first()
    if not config and create_default:
        config = XuiConfig(name='默认后端', base_url='')
        db.session.add(config)
        db.session.commit()
    return config


def _require_xui_config(config_id=None):
    config = _get_xui_config(config_id)
    if not config:
        raise XuiApiError('请先新增一个 3x-ui 后端', 400)

    _validate_xui_config_ready(config)
    return config


def _validate_xui_config_ready(config):
    if not config.base_url:
        raise XuiApiError('请先保存 3x-ui 面板地址', 400)

    if config.auth_mode == 'token':
        if not config.api_token:
            raise XuiApiError('请先填写 3x-ui API Token', 400)
    elif not config.username or not config.password:
        raise XuiApiError('请先填写 3x-ui 用户名和密码', 400)

    return True


def _get_xui_backend_id(data=None):
    if data is None:
        data = {}

    backend_id = data.get('backend_id') or request.args.get('backend_id')
    if backend_id in (None, ''):
        return None

    try:
        return int(backend_id)
    except (TypeError, ValueError):
        raise XuiApiError('后端 ID 不正确', 400)


def _xui_timeout(config):
    try:
        return max(3, min(int(config.timeout or 15), 60))
    except (TypeError, ValueError):
        return 15


def _xui_message(data, default='3x-ui 请求失败'):
    if isinstance(data, dict):
        return data.get('msg') or data.get('message') or default
    return default


def _xui_obj(data):
    if isinstance(data, dict) and 'obj' in data:
        return data.get('obj')
    return data


def _xui_parse_response(response):
    try:
        data = response.json()
    except ValueError:
        raise XuiApiError(f'3x-ui 返回了非 JSON 响应 (HTTP {response.status_code})',
                          502 if response.ok else response.status_code)

    if not response.ok:
        raise XuiApiError(_xui_message(data, f'3x-ui HTTP {response.status_code}'), response.status_code, data)

    if not isinstance(data, dict) or data.get('success') is not True:
        raise XuiApiError(_xui_message(data), 400, data)

    return data


def _raise_xui_connection_error(error):
    # 完整异常只写日志；返回给前端的信息不包含内部地址或堆栈细节。
    app.logger.warning('3x-ui connection error: %r', error)
    if isinstance(error, req.exceptions.SSLError):
        raise XuiApiError(
            'HTTPS 证书校验失败：如果该 3x-ui 后端使用自签证书，请在新增/编辑后端时关闭“验证 HTTPS 证书”后重试。',
            502
        )
    if isinstance(error, req.exceptions.Timeout):
        raise XuiApiError('连接 3x-ui 超时，请检查面板地址和网络', 502)
    raise XuiApiError(f'无法连接 3x-ui（{type(error).__name__}），请检查面板地址和网络', 502)


class _XuiConnInfo:
    """3x-ui 连接参数的只读快照，避免在网络请求期间持有 ORM 对象/触发 autoflush。"""

    __slots__ = ('id', 'base_url', 'auth_mode', 'username', 'password', 'api_token', 'verify_ssl', 'timeout')

    def __init__(self, config):
        self.id = getattr(config, 'id', None)
        self.base_url = config.base_url
        self.auth_mode = config.auth_mode
        self.username = config.username
        self.password = config.password
        self.api_token = config.api_token
        self.verify_ssl = bool(config.verify_ssl) if config.verify_ssl is not None else True
        self.timeout = _xui_timeout(config)

    def cache_key(self):
        if not self.id:
            return None  # 未保存的草稿配置不缓存会话
        fingerprint = hashlib.sha256('\x00'.join(str(part) for part in (
            self.base_url, self.auth_mode, self.username, self.password, self.api_token, self.verify_ssl
        )).encode('utf-8')).hexdigest()
        return (self.id, fingerprint)


XUI_SESSION_MAX_AGE = 30 * 60
_xui_session_cache = {}
_xui_session_lock = threading.Lock()


def _xui_drop_cached_session(key):
    if key is None:
        return
    with _xui_session_lock:
        entry = _xui_session_cache.pop(key, None)
    if entry:
        try:
            entry[0].close()
        except Exception:
            pass


def _xui_login_session(conn):
    session_obj = req.Session()
    session_obj.headers.update({'Accept': 'application/json'})

    if conn.auth_mode == 'token':
        session_obj.headers.update({'Authorization': f'Bearer {conn.api_token}'})
        return session_obj

    try:
        login_response = session_obj.post(
            _join_xui_url(conn.base_url, '/login'),
            json={'username': conn.username, 'password': conn.password},
            timeout=conn.timeout,
            verify=conn.verify_ssl
        )
    except req.RequestException as e:
        _raise_xui_connection_error(e)
    _xui_parse_response(login_response)

    try:
        csrf_response = session_obj.get(
            _join_xui_url(conn.base_url, '/csrf-token'),
            timeout=conn.timeout,
            verify=conn.verify_ssl
        )
        csrf_data = _xui_parse_response(csrf_response)
        csrf_token = _xui_obj(csrf_data)
        if csrf_token:
            session_obj.headers.update({'X-CSRF-Token': str(csrf_token)})
    except req.RequestException as e:
        _raise_xui_connection_error(e)
    except XuiApiError:
        # 老版本 3x-ui 可能没有 CSRF 端点；后续请求会给出真实错误。
        pass

    return session_obj


def _xui_get_session(conn, force_new=False):
    """获取（或建立并缓存）某个后端的已登录 requests.Session。线程安全。"""
    key = conn.cache_key()
    if key is None:
        return _xui_login_session(conn), None

    now = time.monotonic()
    with _xui_session_lock:
        entry = _xui_session_cache.get(key)
        if entry and not force_new and now - entry[1] < XUI_SESSION_MAX_AGE:
            return entry[0], key

    session_obj = _xui_login_session(conn)
    with _xui_session_lock:
        # 同一后端的旧凭据会话全部淘汰（凭据修改后不再复用）。
        for stale_key in [k for k in _xui_session_cache if k[0] == key[0] and k != key]:
            stale = _xui_session_cache.pop(stale_key)
            try:
                stale[0].close()
            except Exception:
                pass
        previous = _xui_session_cache.get(key)
        _xui_session_cache[key] = (session_obj, now)
    if previous and previous[0] is not session_obj:
        try:
            previous[0].close()
        except Exception:
            pass
    return session_obj, key


def _xui_response_needs_relogin(response):
    if response.status_code in (401, 403):
        return True
    if response.status_code in (404, 200) and 'json' not in (response.headers.get('Content-Type') or '').lower():
        # 会话过期时部分 3x-ui 版本会返回登录页 HTML 或 404 页面。
        try:
            response.json()
            return False
        except ValueError:
            return True
    return False


def _xui_request_with_config(config, method, path, json_body=None, form_body=None, params=None):
    """向指定 3x-ui 后端发请求；复用已登录会话，会话失效时自动重新登录一次。"""
    _validate_xui_config_ready(config)
    conn = config if isinstance(config, _XuiConnInfo) else _XuiConnInfo(config)
    url = _join_xui_url(conn.base_url, path)

    for attempt in range(2):
        session_obj, key = _xui_get_session(conn, force_new=attempt > 0)
        try:
            response = session_obj.request(
                method,
                url,
                json=json_body,
                data=form_body,
                params=params,
                timeout=conn.timeout,
                verify=conn.verify_ssl
            )
        except req.RequestException as e:
            _xui_drop_cached_session(key)
            _raise_xui_connection_error(e)

        if attempt == 0 and key is not None and conn.auth_mode == 'password' and _xui_response_needs_relogin(response):
            _xui_drop_cached_session(key)
            continue
        if response.status_code in (401, 403):
            _xui_drop_cached_session(key)
        return _xui_parse_response(response)

    raise XuiApiError('3x-ui 登录会话失效，请重试', 502)  # pragma: no cover


def _xui_request(method, path, json_body=None, form_body=None, params=None, config_id=None):
    with db.session.no_autoflush:
        conn = _XuiConnInfo(_require_xui_config(config_id))
    return _xui_request_with_config(conn, method, path, json_body=json_body, form_body=form_body, params=params)


def _xui_error_response(error):
    return jsonify({
        'success': False,
        'message': error.message,
        'remote_status': error.status_code,
        'payload': error.payload
    }), error.status_code if error.status_code and error.status_code < 500 else 502


def _apply_xui_config_data(config, data):
    name = (data.get('name') or config.name or '').strip()
    if not name:
        raise XuiApiError('后端名称不能为空', 400)

    base_url = _normalize_xui_base_url(data.get('base_url', config.base_url))
    auth_mode = data.get('auth_mode') or config.auth_mode or 'token'
    if auth_mode not in {'token', 'password'}:
        raise XuiApiError('认证方式只能是 token 或 password', 400)

    timeout = data.get('timeout', config.timeout or 15)
    try:
        timeout = max(3, min(int(timeout), 60))
    except (TypeError, ValueError):
        raise XuiApiError('超时时间必须是 3-60 秒的整数', 400)

    config.name = name
    config.base_url = base_url
    if 'public_host' in data:
        config.public_host = _normalize_public_host(data.get('public_host'))
    elif not getattr(config, 'public_host', None):
        config.public_host = _normalize_public_host(base_url)
    config.auth_mode = auth_mode
    config.username = (data.get('username') or config.username or '').strip()
    config.verify_ssl = _parse_bool(data.get('verify_ssl'), True if config.verify_ssl is None else bool(config.verify_ssl))
    config.timeout = timeout

    if data.get('password'):
        config.password = data.get('password')
    if data.get('clear_password'):
        config.password = None

    if data.get('api_token'):
        config.api_token = data.get('api_token').strip()
    if data.get('clear_api_token'):
        config.api_token = None

    return config


def _gb_to_bytes(value, default=0):
    if value in (None, ''):
        return default
    try:
        numeric_value = float(value)
    except (TypeError, ValueError):
        raise XuiApiError('流量上限必须是数字', 400)
    if numeric_value <= 0:
        return 0
    return int(numeric_value * 1024 * 1024 * 1024)


def _bytes_to_gb(value):
    try:
        bytes_value = int(value or 0)
    except (TypeError, ValueError):
        bytes_value = 0
    if bytes_value <= 0:
        return 0
    return round(bytes_value / 1024 / 1024 / 1024, 3)


def _int_or_zero(value):
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _coerce_ms_timestamp(value, default=0):
    if value in (None, ''):
        return int(default or 0)
    try:
        timestamp = int(value)
    except (TypeError, ValueError):
        raise XuiApiError('到期时间必须是毫秒时间戳', 400)
    return max(0, timestamp)


def _unix_seconds_from_ms(value):
    try:
        ms = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return int(ms / 1000) if ms > 0 else 0


def _expiry_from_days(value, default=None):
    if value in (None, ''):
        return default
    try:
        days = int(value)
    except (TypeError, ValueError):
        raise XuiApiError('有效期天数必须是整数', 400)
    if days <= 0:
        return 0
    return int((time.time() + days * 86400) * 1000)


def _parse_advanced_payload(raw_value):
    if not raw_value:
        return None
    if isinstance(raw_value, dict):
        return raw_value
    try:
        parsed = yaml.safe_load(raw_value)
    except Exception as e:
        raise XuiApiError(f'高级 JSON/YAML 解析失败: {e}', 400)
    if not isinstance(parsed, dict):
        raise XuiApiError('高级配置必须是一个对象', 400)
    return parsed


def _coerce_bool(value, default=False):
    return _parse_bool(value, default)


def _coerce_port(value, default=None):
    if value in (None, ''):
        if default is None:
            raise XuiApiError('端口不能为空', 400)
        value = default
    try:
        port = int(value)
    except (TypeError, ValueError):
        raise XuiApiError('端口必须是 1-65535 的整数', 400)
    if port < 1 or port > 65535:
        raise XuiApiError('端口必须在 1-65535 之间', 400)
    return port


XUI_INBOUND_PROTOCOLS = {
    'vless',
    'vmess',
    'trojan',
    'shadowsocks',
    'wireguard',
    'hysteria2',
    'http',
    'socks',
    'dokodemo-door',
    'tun',
}

XUI_INBOUND_NETWORKS = {'tcp', 'kcp', 'ws', 'grpc', 'httpupgrade', 'xhttp'}
XUI_INBOUND_SECURITIES = {'none', 'tls', 'xtls', 'reality'}
XUI_INBOUND_RUNTIME_FIELDS = {'id', 'up', 'down', 'clientStats', 'raw'}
XUI_SUBSCRIPTION_PROTOCOLS = {'vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2'}
XUI_SUBSCRIPTION_NETWORKS = {'tcp', 'ws', 'grpc', 'httpupgrade', 'xhttp'}


def _new_reality_short_id():
    return secrets.token_hex(4)


def _normalize_inbound_object_field(payload, key, default):
    value = payload.get(key)
    if isinstance(value, str) and value.strip():
        try:
            value = _parse_json_or_yaml(value)
        except ValueError:
            raise XuiApiError(f'{key} 不是有效的 JSON/YAML', 400)
    if value in (None, ''):
        value = copy.deepcopy(default)
    if not isinstance(value, dict):
        raise XuiApiError(f'{key} 必须是对象，不能是空值或数组', 400)
    payload[key] = value
    return value


def _strip_inbound_runtime_fields(payload):
    for key in XUI_INBOUND_RUNTIME_FIELDS:
        payload.pop(key, None)
    return payload


def _merge_existing_inbound_payload(payload, existing, preserve_clients=True):
    payload = copy.deepcopy(payload or {})
    existing = copy.deepcopy(existing or {})
    _strip_inbound_runtime_fields(payload)
    _strip_inbound_runtime_fields(existing)

    if existing.get('tag') and not payload.get('tag'):
        payload['tag'] = existing.get('tag')

    existing_settings = _safe_json_loads(existing.get('settings'), {})
    payload_settings = _safe_json_loads(payload.get('settings'), {})
    if preserve_clients and isinstance(existing_settings, dict) and isinstance(payload_settings, dict):
        for key in ('clients', 'accounts', 'peers'):
            existing_value = existing_settings.get(key)
            payload_value = payload_settings.get(key)
            if isinstance(existing_value, list) and existing_value and (not isinstance(payload_value, list) or not payload_value):
                payload_settings[key] = existing_value
        payload['settings'] = payload_settings

    return payload


def _validate_inbound_payload(payload):
    if not isinstance(payload, dict):
        raise XuiApiError('入站节点配置必须是对象', 400)

    required_fields = ['enable', 'remark', 'port', 'protocol', 'settings', 'streamSettings', 'sniffing']
    missing = [field for field in required_fields if field not in payload]
    if missing:
        raise XuiApiError(f'入站节点配置不完整，缺少字段: {", ".join(missing)}', 400)

    remark = str(payload.get('remark') or '').strip()
    if not remark:
        raise XuiApiError('节点名称不能为空', 400)
    payload['remark'] = remark
    payload['port'] = _coerce_port(payload.get('port'))
    payload['enable'] = _coerce_bool(payload.get('enable'), True)
    payload['listen'] = payload.get('listen') or ''
    payload['protocol'] = str(payload.get('protocol') or '').strip().lower()
    if not payload['protocol']:
        raise XuiApiError('协议不能为空', 400)
    if payload['protocol'] not in XUI_INBOUND_PROTOCOLS:
        raise XuiApiError(f'不支持的入站协议: {payload["protocol"]}', 400)
    try:
        payload['total'] = int(payload.get('total') or 0)
        payload['expiryTime'] = int(payload.get('expiryTime') or 0)
        payload['reset'] = int(payload.get('reset') or 0)
    except (TypeError, ValueError):
        raise XuiApiError('total、expiryTime 和 reset 必须是数字', 400)

    settings = _normalize_inbound_object_field(payload, 'settings', {'clients': []})
    stream_settings = _normalize_inbound_object_field(payload, 'streamSettings', {})
    _normalize_inbound_object_field(payload, 'sniffing', {
        'enabled': True,
        'destOverride': ['http', 'tls', 'quic', 'fakedns'],
        'metadataOnly': False,
        'routeOnly': False
    })

    if 'clients' in settings and not isinstance(settings.get('clients'), list):
        raise XuiApiError('settings.clients 必须是数组', 400)
    if 'network' not in stream_settings:
        stream_settings['network'] = 'tcp'
    if not isinstance(stream_settings.get('network'), str):
        raise XuiApiError('streamSettings.network 必须是字符串', 400)
    stream_settings['network'] = stream_settings.get('network').strip().lower() or 'tcp'
    if stream_settings['network'] not in XUI_INBOUND_NETWORKS:
        raise XuiApiError(f'不支持的传输方式: {stream_settings["network"]}', 400)

    if 'security' not in stream_settings:
        stream_settings['security'] = 'none'
    if not isinstance(stream_settings.get('security'), str):
        raise XuiApiError('streamSettings.security 必须是字符串', 400)
    stream_settings['security'] = stream_settings.get('security').strip().lower() or 'none'
    if stream_settings['security'] not in XUI_INBOUND_SECURITIES:
        raise XuiApiError(f'不支持的安全类型: {stream_settings["security"]}', 400)

    if stream_settings['security'] == 'reality':
        reality_settings = stream_settings.get('realitySettings')
        if not isinstance(reality_settings, dict):
            raise XuiApiError('Reality 配置缺少 streamSettings.realitySettings', 400)
        short_ids = reality_settings.get('shortIds')
        if isinstance(short_ids, str):
            short_ids = [item.strip() for item in short_ids.split(',') if item.strip()]
            reality_settings['shortIds'] = short_ids
        valid_short_ids = [str(item).strip() for item in short_ids or [] if str(item or '').strip()] if isinstance(short_ids, list) else []
        if not valid_short_ids:
            raise XuiApiError('Reality 配置 shortIds 不能为空，请点击“随机”生成 Short IDs 后再保存', 400)
        reality_settings['shortIds'] = valid_short_ids

    return payload


def _build_existing_inbound_update_payload(data, existing):
    structural_fields = {'protocol', 'network', 'security', 'settings', 'streamSettings', 'sniffing'}
    requested_structural = structural_fields.intersection(data.keys())
    if requested_structural:
        raise XuiApiError('基础编辑只允许修改名称、端口、启用、流量和到期；协议/传输/TLS/Reality 等结构变更请粘贴完整高级 payload。', 400)

    payload = copy.deepcopy(existing or {})
    for readonly_key in ('clientStats', 'raw'):
        payload.pop(readonly_key, None)

    payload['settings'] = _safe_json_loads(payload.get('settings'), {'clients': []})
    payload['streamSettings'] = _safe_json_loads(payload.get('streamSettings'), {})
    payload['sniffing'] = _safe_json_loads(payload.get('sniffing'), {
        'enabled': True,
        'destOverride': ['http', 'tls', 'quic', 'fakedns'],
        'metadataOnly': False,
        'routeOnly': False
    })
    if 'enable' not in payload:
        payload['enable'] = True

    if data.get('remark') is not None:
        payload['remark'] = (data.get('remark') or '').strip()
    if data.get('listen') is not None:
        payload['listen'] = data.get('listen') or ''
    if data.get('port') not in (None, ''):
        payload['port'] = _coerce_port(data.get('port'), payload.get('port'))
    if 'enable' in data:
        payload['enable'] = _coerce_bool(data.get('enable'), payload.get('enable', True))
    if 'expiry_time' in data:
        payload['expiryTime'] = _coerce_ms_timestamp(data.get('expiry_time'), payload.get('expiryTime', 0))
    elif 'expiry_days' in data:
        payload['expiryTime'] = _expiry_from_days(data.get('expiry_days'), payload.get('expiryTime', 0))
    if 'total_gb' in data:
        payload['total'] = _gb_to_bytes(data.get('total_gb'), payload.get('total', 0))
    if 'reset' in data:
        payload['reset'] = _int_or_zero(data.get('reset'))

    return _validate_inbound_payload(payload)


def _default_stream_settings(network, security, data):
    network = (network or 'tcp').lower()
    security = (security or 'none').lower()
    stream = {
        'network': network,
        'security': security
    }

    accept_proxy_protocol = _coerce_bool(data.get('accept_proxy_protocol'), False)

    if network == 'tcp':
        stream['tcpSettings'] = {
            'acceptProxyProtocol': accept_proxy_protocol,
            'header': {
                'type': 'http' if _coerce_bool(data.get('http_obfuscation'), False) else 'none'
            }
        }
    elif network == 'kcp':
        stream['kcpSettings'] = {
            'mtu': int(data.get('kcp_mtu') or 1350),
            'tti': int(data.get('kcp_tti') or 20),
            'uplinkCapacity': int(data.get('kcp_uplink') or 5),
            'downlinkCapacity': int(data.get('kcp_downlink') or 20),
            'congestion': _coerce_bool(data.get('kcp_congestion'), False),
            'readBufferSize': int(data.get('kcp_read_buffer') or 2),
            'writeBufferSize': int(data.get('kcp_write_buffer') or 2),
            'header': {'type': data.get('kcp_header') or 'none'}
        }
    elif network == 'ws':
        stream['wsSettings'] = {
            'acceptProxyProtocol': accept_proxy_protocol,
            'path': data.get('path') or '/',
            'host': data.get('host') or '',
            'headers': {'Host': data.get('host') or ''} if data.get('host') else {}
        }
    elif network == 'grpc':
        stream['grpcSettings'] = {
            'serviceName': data.get('service_name') or '',
            'multiMode': False
        }
    elif network == 'httpupgrade':
        stream['httpupgradeSettings'] = {
            'acceptProxyProtocol': accept_proxy_protocol,
            'path': data.get('path') or '/',
            'host': data.get('host') or '',
            'headers': {'Host': data.get('host') or ''} if data.get('host') else {}
        }
    elif network == 'xhttp':
        stream['xhttpSettings'] = {
            'path': data.get('path') or '/',
            'host': data.get('host') or '',
            'mode': data.get('xhttp_mode') or 'auto',
            'extra': _safe_json_loads(data.get('xhttp_extra'), {})
        }

    if _coerce_bool(data.get('sockopt_enabled'), False):
        stream['sockopt'] = {
            'tcpFastOpen': False,
            'tproxy': 'off',
            'domainStrategy': 'AsIs',
            'dialerProxy': ''
        }

    if security == 'tls':
        stream['tlsSettings'] = {
            'serverName': data.get('sni') or '',
            'minVersion': '1.2',
            'maxVersion': '1.3',
            'cipherSuites': '',
            'certificates': [],
            'alpn': ['http/1.1'],
            'settings': {}
        }
    elif security == 'xtls':
        stream['xtlsSettings'] = {
            'serverName': data.get('sni') or '',
            'minVersion': '1.2',
            'maxVersion': '1.3',
            'cipherSuites': '',
            'certificates': [],
            'alpn': ['http/1.1'],
            'settings': {}
        }
    elif security == 'reality':
        stream['realitySettings'] = {
            'show': False,
            'xver': 0,
            'dest': data.get('reality_dest') or 'www.cloudflare.com:443',
            'serverNames': [data.get('sni') or 'www.cloudflare.com'],
            'privateKey': data.get('reality_private_key') or '',
            'minClientVer': '',
            'maxClientVer': '',
            'maxTimeDiff': 0,
            'shortIds': [data.get('reality_short_id') or _new_reality_short_id()]
        }

    return stream


def _default_inbound_settings(protocol, data):
    protocol = (protocol or 'vless').lower()

    if protocol == 'vless':
        return {
            'clients': [],
            'decryption': data.get('decryption') or 'none',
            'encryption': data.get('encryption') or 'none',
            'fallbacks': _safe_json_loads(data.get('fallbacks'), [])
        }
    if protocol == 'vmess':
        return {
            'clients': [],
            'disableInsecureEncryption': _coerce_bool(data.get('disable_insecure_encryption'), False)
        }
    if protocol == 'trojan':
        return {
            'clients': [],
            'fallbacks': _safe_json_loads(data.get('fallbacks'), [])
        }
    if protocol == 'shadowsocks':
        return {
            'method': data.get('ss_method') or 'aes-256-gcm',
            'password': data.get('ss_password') or secrets.token_urlsafe(16),
            'network': data.get('ss_network') or 'tcp,udp',
            'clients': []
        }
    if protocol == 'wireguard':
        return {
            'secretKey': data.get('wg_secret_key') or secrets.token_urlsafe(32),
            'address': [data.get('wg_address') or '10.0.0.1/24'],
            'peers': _safe_json_loads(data.get('wg_peers'), []),
            'mtu': int(data.get('wg_mtu') or 1420),
            'kernelMode': _coerce_bool(data.get('wg_kernel_mode'), False),
            'workers': int(data.get('wg_workers') or 0)
        }
    if protocol == 'hysteria2':
        return {
            'clients': [],
            'masquerade': data.get('hy_masquerade') or '',
            'up_mbps': int(data.get('hy_up_mbps') or 100),
            'down_mbps': int(data.get('hy_down_mbps') or 100),
            'ignoreClientBandwidth': _coerce_bool(data.get('hy_ignore_bandwidth'), False)
        }
    if protocol == 'http':
        return {
            'accounts': _safe_json_loads(data.get('accounts'), []),
            'allowTransparent': _coerce_bool(data.get('allow_transparent'), False),
            'userLevel': int(data.get('user_level') or 0)
        }
    if protocol == 'socks':
        return {
            'auth': data.get('socks_auth') or 'noauth',
            'accounts': _safe_json_loads(data.get('accounts'), []),
            'udp': _coerce_bool(data.get('socks_udp'), True),
            'ip': data.get('socks_ip') or '127.0.0.1',
            'userLevel': int(data.get('user_level') or 0)
        }
    if protocol == 'dokodemo-door':
        return {
            'address': data.get('target_address') or '',
            'port': int(data.get('target_port') or 0),
            'network': data.get('target_network') or 'tcp,udp',
            'followRedirect': _coerce_bool(data.get('follow_redirect'), False),
            'userLevel': int(data.get('user_level') or 0)
        }
    if protocol == 'tun':
        return {
            'mtu': int(data.get('tun_mtu') or 1500),
            'stack': data.get('tun_stack') or 'system',
            'endpointIndependentNat': _coerce_bool(data.get('tun_nat'), False),
            'sniff': _coerce_bool(data.get('tun_sniff'), True)
        }

    return {'clients': []}


def _build_inbound_payload(data, existing=None):
    full_payload = data.get('inbound_payload') or data.get('payload')
    if full_payload is not None:
        parsed_payload = _parse_advanced_payload(full_payload) if isinstance(full_payload, str) else full_payload
        if not isinstance(parsed_payload, dict):
            raise XuiApiError('完整入站 payload 必须是对象', 400)
        if existing:
            parsed_payload = _merge_existing_inbound_payload(
                parsed_payload,
                existing,
                _coerce_bool(data.get('preserve_clients'), True)
            )
        else:
            parsed_payload = _strip_inbound_runtime_fields(copy.deepcopy(parsed_payload))
        return _validate_inbound_payload(parsed_payload)

    advanced_payload = _parse_advanced_payload(data.get('advanced_payload'))
    if advanced_payload is not None:
        if existing:
            advanced_payload = _merge_existing_inbound_payload(
                advanced_payload,
                existing,
                _coerce_bool(data.get('preserve_clients'), True)
            )
        return _validate_inbound_payload(copy.deepcopy(advanced_payload))

    existing = existing or {}

    if existing:
        return _build_existing_inbound_update_payload(data, existing)

    protocol = data.get('protocol') or existing.get('protocol') or 'vless'
    network = data.get('network') or _safe_json_loads(existing.get('streamSettings')).get('network') or 'tcp'
    security = data.get('security') or _safe_json_loads(existing.get('streamSettings')).get('security') or 'none'

    if protocol not in XUI_INBOUND_PROTOCOLS:
        raise XuiApiError(f'不支持的入站协议: {protocol}', 400)
    if network not in XUI_INBOUND_NETWORKS:
        raise XuiApiError(f'不支持的传输方式: {network}', 400)
    if security not in XUI_INBOUND_SECURITIES:
        raise XuiApiError(f'不支持的安全类型: {security}', 400)

    settings = _default_inbound_settings(protocol, data)

    payload = {
        'enable': _coerce_bool(data.get('enable'), existing.get('enable', True)),
        'remark': (data.get('remark') or existing.get('remark') or 'New Inbound').strip(),
        'listen': data.get('listen', existing.get('listen', '')) or '',
        'port': _coerce_port(data.get('port'), existing.get('port') or 443),
        'protocol': protocol,
        'expiryTime': _expiry_from_days(data.get('expiry_days'), existing.get('expiryTime', 0)),
        'total': _gb_to_bytes(data.get('total_gb'), existing.get('total', 0)),
        'settings': settings,
        'streamSettings': _default_stream_settings(network, security, data),
        'sniffing': {
            'enabled': _parse_bool(data.get('sniffing_enabled'), True),
            'destOverride': ['http', 'tls', 'quic', 'fakedns'],
            'metadataOnly': False,
            'routeOnly': False
        }
    }

    return _validate_inbound_payload(payload)


def _build_client_payload(data, existing=None):
    existing = existing or {}
    client = dict(existing)
    for runtime_key in ('traffic', 'inboundIds', 'inbound_ids', 'inboundNames', 'remainingBytes', 'online', 'raw'):
        client.pop(runtime_key, None)

    if data.get('email'):
        client['email'] = data.get('email')
    if data.get('sub_id'):
        client['subId'] = data.get('sub_id')
    if data.get('comment') is not None:
        client['comment'] = data.get('comment') or ''
    if data.get('flow') is not None:
        client['flow'] = data.get('flow') or ''
    if data.get('limit_ip') not in (None, ''):
        client['limitIp'] = int(data.get('limit_ip'))
    elif 'limitIp' not in client:
        client['limitIp'] = 0
    if data.get('tg_id') not in (None, ''):
        client['tgId'] = int(data.get('tg_id'))
    elif 'tgId' not in client:
        client['tgId'] = 0
    if data.get('enable') is not None:
        client['enable'] = _parse_bool(data.get('enable'), True)
    elif 'enable' not in client:
        client['enable'] = True
    else:
        client['enable'] = _parse_bool(client.get('enable'), True)

    if 'total_gb' in data:
        client['totalGB'] = _gb_to_bytes(data.get('total_gb'), client.get('totalGB', 0))
    elif 'totalGB' not in client:
        client['totalGB'] = 0

    if 'expiry_time' in data:
        client['expiryTime'] = _coerce_ms_timestamp(data.get('expiry_time'), client.get('expiryTime', 0))
    elif 'expiry_days' in data:
        client['expiryTime'] = _expiry_from_days(data.get('expiry_days'), client.get('expiryTime', 0))
    elif 'expiryTime' not in client:
        client['expiryTime'] = 0

    if not client.get('email'):
        raise XuiApiError('客户端 Email 不能为空', 400)
    if client.get('id') not in (None, '') and not isinstance(client.get('id'), str):
        client['id'] = str(client.get('id'))

    return client


def _normalize_xui_inbound(inbound):
    settings = _safe_json_loads(inbound.get('settings'), {})
    stream_settings = _safe_json_loads(inbound.get('streamSettings'), {})
    sniffing = _safe_json_loads(inbound.get('sniffing'), {})
    client_stats = inbound.get('clientStats') or []
    clients = settings.get('clients') if isinstance(settings, dict) else []
    if not isinstance(clients, list):
        clients = []

    return {
        'id': inbound.get('id'),
        'remark': inbound.get('remark') or inbound.get('tag') or f"Inbound {inbound.get('id')}",
        'tag': inbound.get('tag') or '',
        'protocol': inbound.get('protocol') or '',
        'port': inbound.get('port') or 0,
        'listen': inbound.get('listen') or '',
        'enable': _parse_bool(inbound.get('enable'), True),
        'total': inbound.get('total') or 0,
        'up': inbound.get('up') or 0,
        'down': inbound.get('down') or 0,
        'expiryTime': inbound.get('expiryTime') or 0,
        'reset': inbound.get('reset') or 0,
        'client_count': len(clients) or len(client_stats),
        'network': stream_settings.get('network') if isinstance(stream_settings, dict) else '',
        'security': stream_settings.get('security') if isinstance(stream_settings, dict) else '',
        'settings': settings,
        'streamSettings': stream_settings,
        'sniffing': sniffing,
        'raw': inbound
    }


def _normalize_xui_client(client, inbound_map=None, online_emails=None):
    inbound_map = inbound_map or {}
    online_emails = online_emails or set()
    if isinstance(client.get('client'), dict):
        client = {**client, **client['client']}
        client.pop('client', None)
    traffic = client.get('traffic') or {}
    inbound_ids = client.get('inboundIds') or client.get('inbound_ids') or []
    if not isinstance(inbound_ids, list):
        inbound_ids = []

    total = _int_or_zero(client.get('totalGB', client.get('total')))
    up = _int_or_zero(traffic.get('up', client.get('up')) if isinstance(traffic, dict) else client.get('up'))
    down = _int_or_zero(traffic.get('down', client.get('down')) if isinstance(traffic, dict) else client.get('down'))
    used = up + down

    inbound_names = []
    for inbound_id in inbound_ids:
        inbound = inbound_map.get(inbound_id)
        inbound_names.append(inbound.get('remark') if inbound else str(inbound_id))

    return {
        'id': client.get('id'),
        'email': client.get('email') or '',
        'subId': client.get('subId') or '',
        'enable': _parse_bool(client.get('enable'), True),
        'totalGB': total,
        'expiryTime': client.get('expiryTime') or 0,
        'limitIp': client.get('limitIp') or 0,
        'comment': client.get('comment') or '',
        'flow': client.get('flow') or '',
        'traffic': {'up': up, 'down': down, 'used': used},
        'remainingBytes': max(total - used, 0) if total else 0,
        'inboundIds': inbound_ids,
        'inboundNames': inbound_names,
        'online': (client.get('email') or '') in online_emails,
        'raw': client
    }


def _json_dump(value):
    return json.dumps(value or {}, ensure_ascii=False, default=str)


def _coerce_int_list(value):
    if value in (None, ''):
        return []
    if isinstance(value, str):
        value = [item.strip() for item in value.split(',')]
    if not isinstance(value, list):
        raise XuiApiError('ID 列表格式不正确', 400)

    result = []
    seen = set()
    for item in value:
        try:
            item_id = int(item)
        except (TypeError, ValueError):
            raise XuiApiError('ID 必须是数字', 400)
        if item_id > 0 and item_id not in seen:
            seen.add(item_id)
            result.append(item_id)
    return result


def _xui_identifier_slug(value):
    slug = re.sub(r'[^a-zA-Z0-9]+', '-', value or '').strip('-').lower()
    return slug or 'user'


def _make_user_xui_client_email(user, inbound_id):
    return f'{_xui_identifier_slug(user.username)}-u{user.id}-in{int(inbound_id)}'


def _new_xui_sub_id():
    """3x-ui 订阅 subId：随机且不可预测（旧版本由用户名/ID/入站拼接，可被枚举）。"""
    return secrets.token_urlsafe(16)


def _is_legacy_predictable_sub_id(client_email, sub_id):
    return bool(client_email and sub_id and sub_id == f'{client_email}-sub')


def _xui_fetch_client_state(backend_id):
    inbounds_data = _xui_request('GET', '/panel/api/inbounds/options', config_id=backend_id)
    inbound_options = _xui_obj(inbounds_data)
    if not isinstance(inbound_options, list):
        raise XuiApiError('3x-ui 入站列表返回格式无效', 502)
    normalized_inbounds = [_normalize_xui_inbound(item) for item in inbound_options]
    inbound_map = {
        int(item['id']): item
        for item in normalized_inbounds
        if item.get('id') is not None
    }

    clients_data = _xui_request('GET', '/panel/api/clients/list', config_id=backend_id)
    clients = _xui_obj(clients_data)
    if not isinstance(clients, list):
        raise XuiApiError('3x-ui 客户端列表返回格式无效', 502)
    try:
        online_data = _xui_request('POST', '/panel/api/clients/onlines', config_id=backend_id)
        online_obj = _xui_obj(online_data) or []
        online_emails = set(online_obj if isinstance(online_obj, list) else [])
    except XuiApiError:
        online_emails = set()

    normalized_clients = [_normalize_xui_client(item, inbound_map, online_emails) for item in clients]
    client_map = {
        item['email']: item
        for item in normalized_clients
        if item.get('email')
    }
    return inbound_map, client_map


def _xui_fetch_inbound_by_id(backend_id, inbound_id):
    try:
        target_id = int(inbound_id or 0)
    except (TypeError, ValueError):
        return None
    if target_id <= 0:
        return None

    last_error = None
    for path in ('/panel/api/inbounds/options', '/panel/api/inbounds/list'):
        try:
            data = _xui_request('GET', path, config_id=backend_id)
        except XuiApiError as e:
            last_error = e
            continue
        for item in _xui_obj(data) or []:
            inbound = _normalize_xui_inbound(item)
            if int(inbound.get('id') or 0) == target_id:
                return inbound

    if last_error:
        raise last_error
    return None


def _xui_fetch_inbound_raw_by_id(backend_id, inbound_id):
    data = _xui_request('GET', f'/panel/api/inbounds/get/{int(inbound_id)}', config_id=backend_id)
    inbound = _xui_obj(data) or {}
    if not inbound:
        raise XuiApiError(f'入站不存在: {inbound_id}', 404)
    return inbound


def _xui_fetch_inbound_list(backend_id):
    data = _xui_request('GET', '/panel/api/inbounds/list', config_id=backend_id)
    inbounds = _xui_obj(data) or []
    return [_normalize_xui_inbound(item) for item in inbounds]


def _extract_xui_created_inbound_id(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    if isinstance(value, dict):
        for key in ('id', 'inboundId', 'inbound_id'):
            found = _extract_xui_created_inbound_id(value.get(key))
            if found:
                return found
        for key in ('obj', 'data', 'payload', 'inbound'):
            found = _extract_xui_created_inbound_id(value.get(key))
            if found:
                return found
    if isinstance(value, list) and len(value) == 1:
        return _extract_xui_created_inbound_id(value[0])
    return None


def _find_created_xui_inbound(before_inbounds, after_inbounds, inbound_payload, add_response):
    created_id = _extract_xui_created_inbound_id(add_response)
    if created_id:
        for inbound in after_inbounds:
            if int(inbound.get('id') or 0) == created_id:
                return inbound

    before_ids = {int(item.get('id') or 0) for item in before_inbounds if item.get('id')}
    new_inbounds = [
        item for item in after_inbounds
        if item.get('id') and int(item.get('id') or 0) not in before_ids
    ]
    if len(new_inbounds) == 1:
        return new_inbounds[0]

    expected_port = int(inbound_payload.get('port') or 0)
    expected_remark = (inbound_payload.get('remark') or '').strip()
    for candidates in (new_inbounds, after_inbounds):
        matched = [
            item for item in candidates
            if int(item.get('port') or 0) == expected_port
            and (item.get('remark') or '').strip() == expected_remark
        ]
        if len(matched) == 1:
            return matched[0]

    raise XuiApiError('入站已创建，但无法识别新入站 ID，请刷新后重试', 502)


def _xui_inbound_missing_limit_fields(inbound):
    raw = inbound.get('raw') if isinstance(inbound, dict) else inbound
    if not isinstance(raw, dict):
        return True
    return any(field not in raw for field in ('enable', 'total', 'expiryTime', 'reset'))


def _slim_inbound_for_cache(raw_inbound, client_email):
    """只缓存生成订阅需要的入站字段：去掉 clientStats 以及同入站其他客户端的凭据。"""
    raw = copy.deepcopy(raw_inbound) if isinstance(raw_inbound, dict) else {}
    raw.pop('clientStats', None)
    raw.pop('raw', None)
    if 'settings' in raw:
        settings = _safe_json_loads(raw.get('settings'), {})
        if 'clients' in settings:
            clients = settings.get('clients') if isinstance(settings.get('clients'), list) else []
            settings['clients'] = [
                client for client in clients
                if isinstance(client, dict) and client.get('email') == client_email
            ]
        raw['settings'] = settings
    return raw


def _xui_inbound_cache_raw(mapping, inbound):
    raw = inbound.get('raw') if isinstance(inbound, dict) and isinstance(inbound.get('raw'), dict) else inbound
    raw = copy.deepcopy(raw) if isinstance(raw, dict) else {}
    existing = _safe_json_loads(mapping.raw_inbound, {})
    for field in ('enable', 'total', 'up', 'down', 'expiryTime', 'reset', 'settings', 'streamSettings', 'port', 'protocol'):
        if field not in raw and field in existing:
            raw[field] = existing[field]
    return _slim_inbound_for_cache(raw, mapping.client_email)


def _ledger_delta(previous, current):
    """计算远端累计计数的增量；计数变小视为远端重置（重置流量/重建客户端），增量为新值。"""
    previous = max(_int_or_zero(previous), 0)
    current = max(_int_or_zero(current), 0)
    if current >= previous:
        return current - previous
    return current


def _adjust_user_traffic(user, delta):
    if user is None or not delta:
        return
    user.traffic_used = max(0, int(user.traffic_used or 0) + int(delta))


def _cache_user_xui_mapping(mapping, inbound=None, client=None, user=None):
    """把远端入站/客户端状态写入本地映射缓存，并把流量增量计入用户账本。"""
    if inbound:
        raw_inbound = _xui_inbound_cache_raw(mapping, inbound)
        mapping.inbound_name = inbound.get('remark') or mapping.inbound_name
        mapping.inbound_protocol = inbound.get('protocol') or mapping.inbound_protocol
        mapping.raw_inbound = _json_dump(raw_inbound)

    if client:
        traffic = client.get('traffic') or {}
        up = max(_int_or_zero(traffic.get('up')), 0)
        down = max(_int_or_zero(traffic.get('down')), 0)
        delta = _ledger_delta(mapping.last_seen_up, up) + _ledger_delta(mapping.last_seen_down, down)
        _adjust_user_traffic(user if user is not None else mapping.user, delta)
        mapping.last_seen_up = up
        mapping.last_seen_down = down

        mapping.sub_id = client.get('subId') or mapping.sub_id
        mapping.comment = client.get('comment') or mapping.comment
        mapping.flow = client.get('flow') or ''
        mapping.limit_ip = _int_or_zero(client.get('limitIp'))
        mapping.enabled = _parse_bool(client.get('enable'), True)
        mapping.online = bool(client.get('online', False))
        mapping.traffic_up = up
        mapping.traffic_down = down
        mapping.traffic_used = up + down
        mapping.traffic_limit = _int_or_zero(client.get('totalGB'))
        mapping.expiry_time = _int_or_zero(client.get('expiryTime'))
        mapping.raw_client = _json_dump(_slim_client_for_cache(client.get('raw') or client))
        mapping.last_error = None
        mapping.last_sync_at = datetime.utcnow()

    return mapping


def _slim_client_for_cache(raw_client):
    raw = dict(raw_client) if isinstance(raw_client, dict) else {}
    for runtime_key in ('raw', 'inboundNames', 'remainingBytes'):
        raw.pop(runtime_key, None)
    return raw


def _user_xui_inbound_state(mapping):
    raw_inbound = _safe_json_loads(mapping.raw_inbound, {})
    inbound = _normalize_xui_inbound(raw_inbound) if isinstance(raw_inbound, dict) and raw_inbound else {}
    up = _int_or_zero(inbound.get('up'))
    down = _int_or_zero(inbound.get('down'))
    used = up + down
    total = _int_or_zero(inbound.get('total'))
    expiry_time = _int_or_zero(inbound.get('expiryTime'))
    now_ms = int(time.time() * 1000)

    return {
        'enable': _parse_bool(inbound.get('enable'), True),
        'total': total,
        'up': up,
        'down': down,
        'used': used,
        'remaining': max(total - used, 0) if total else 0,
        'expiry_time': expiry_time,
        'reset': _int_or_zero(inbound.get('reset')),
        'expired': bool(expiry_time and expiry_time <= now_ms),
        'exhausted': bool(total and used >= total)
    }


def _collect_xui_snapshots(mappings, snapshots=None):
    """拉取映射涉及的所有后端快照（只读网络操作，期间不写数据库）。

    snapshots[backend_id] 为 (inbound_map, client_map) 或 XuiApiError（该后端本轮不可用）。
    """
    snapshots = {} if snapshots is None else snapshots
    needed = {}
    for mapping in mappings:
        needed.setdefault(mapping.backend_id, set()).add(_int_or_zero(mapping.inbound_id))

    with db.session.no_autoflush:
        for backend_id, inbound_ids in needed.items():
            if backend_id not in snapshots:
                try:
                    snapshots[backend_id] = _xui_fetch_client_state(backend_id)
                except XuiApiError as error:
                    app.logger.warning('3x-ui 后端 %s 同步失败: %s', backend_id, error.message)
                    snapshots[backend_id] = error
                    continue
            snapshot = snapshots[backend_id]
            if isinstance(snapshot, XuiApiError):
                continue
            inbounds = snapshot[0]
            for inbound_id in inbound_ids:
                inbound = inbounds.get(inbound_id)
                if not inbound or inbound.get('_full_fetch_failed') or not _xui_inbound_missing_limit_fields(inbound):
                    continue
                try:
                    inbounds[inbound_id] = _normalize_xui_inbound(_xui_fetch_inbound_raw_by_id(backend_id, inbound_id))
                except XuiApiError as error:
                    inbound['_full_fetch_failed'] = True
                    app.logger.warning('获取 3x-ui 完整入站失败: backend=%s inbound=%s error=%s',
                                       backend_id, inbound_id, error.message)
    return snapshots


def _apply_xui_snapshot_to_mapping(mapping, snapshot, user=None):
    """返回 'ok' | 'missing' | 'error'。

    只有远端明确表示客户端/入站不存在或已移出入站时才禁用映射；后端暂时不可达时保留
    上次成功同步的快照继续提供订阅，只记录 last_error。
    """
    if snapshot is None or isinstance(snapshot, XuiApiError):
        message = snapshot.message if isinstance(snapshot, XuiApiError) else '后端未同步'
        mapping.last_error = f'同步失败（继续使用上次成功同步的数据）: {message}'
        return 'error'

    inbounds, clients = snapshot
    inbound_id = _int_or_zero(mapping.inbound_id)
    inbound = inbounds.get(inbound_id)
    client = clients.get(mapping.client_email)
    client_inbound_ids = []
    if client and client.get('inboundIds'):
        try:
            client_inbound_ids = _coerce_int_list(client.get('inboundIds'))
        except XuiApiError:
            client_inbound_ids = []
    if not inbound or not client or (client_inbound_ids and inbound_id not in client_inbound_ids):
        mapping.enabled = False
        mapping.online = False
        mapping.last_error = '远端入站或客户端不存在，或客户端已移出此入站'
        mapping.last_sync_at = datetime.utcnow()
        return 'missing'

    _cache_user_xui_mapping(mapping, inbound, client, user=user)
    return 'ok'


def _sync_user_xui_clients(user, snapshots=None, statuses=None):
    """用远端快照刷新用户的全部 3x-ui 映射。

    不提交事务（调用方负责 commit）。调用前不应有已 flush 的写操作，避免在网络 I/O 期间持有
    SQLite 写锁；本函数在 no_autoflush 下运行。
    """
    mappings = list(user.xui_clients)
    if not mappings:
        return []
    snapshots = _collect_xui_snapshots(mappings, snapshots)
    with db.session.no_autoflush:
        for mapping in mappings:
            previous_enabled = bool(mapping.enabled)
            status = _apply_xui_snapshot_to_mapping(mapping, snapshots.get(mapping.backend_id), user=user)
            if statuses is not None:
                statuses[mapping.id] = (status, previous_enabled)
    return mappings


def _user_within_quota(user):
    return not user.traffic_limit or _user_traffic_used_bytes(user) < user.traffic_limit


def _xui_client_within_limits(mapping):
    expired = mapping.expiry_time and mapping.expiry_time <= int(time.time() * 1000)
    exhausted = mapping.traffic_limit and (mapping.traffic_used or 0) >= mapping.traffic_limit
    return not (expired or exhausted)


def _plan_managed_client_actions(user, mappings, statuses, snapshots):
    """根据用户状态/额度与 desired_enabled 计算需要下发到 3x-ui 的动作（不做网络请求）。"""
    actions = []
    allowed = bool(user.enabled) and _user_within_quota(user)
    for mapping in mappings:
        status, previous_enabled = statuses.get(mapping.id, ('error', mapping.enabled))
        if status != 'ok':
            continue

        remote_enabled = bool(mapping.enabled)
        target = None
        clear_desired = False
        if not allowed:
            if remote_enabled:
                if mapping.desired_enabled is None:
                    mapping.desired_enabled = True  # 额度/启用状态恢复后需要重新启用
                else:
                    mapping.last_error = '检测到面板中启用了被 ClashShare 限制的客户端，已重新禁用'
                target = False
        else:
            desired = mapping.desired_enabled
            if desired is None:
                if previous_enabled and not remote_enabled and _xui_client_within_limits(mapping):
                    mapping.last_error = '该客户端已在 3x-ui 面板中被手动禁用，ClashShare 不会自动重新启用'
            elif bool(desired) == remote_enabled:
                mapping.desired_enabled = None
            elif desired and not _xui_client_within_limits(mapping):
                pass  # 客户端自身已到期/超额，等待管理员调整
            else:
                target = bool(desired)
                clear_desired = True

        if target is not None:
            actions.append({
                'type': 'set_enabled', 'mapping_id': mapping.id, 'backend_id': mapping.backend_id,
                'email': mapping.client_email, 'enable': target, 'clear_desired': clear_desired,
            })

        snapshot = snapshots.get(mapping.backend_id)
        remote_client = None
        if isinstance(snapshot, tuple):
            remote_client = snapshot[1].get(mapping.client_email)
        remote_sub_id = (remote_client or {}).get('subId') or mapping.sub_id
        if _is_legacy_predictable_sub_id(mapping.client_email, remote_sub_id):
            actions.append({
                'type': 'rotate_sub_id', 'mapping_id': mapping.id, 'backend_id': mapping.backend_id,
                'email': mapping.client_email,
            })
    return actions


def _xui_client_credentials_present(payload, protocol):
    protocol = (protocol or '').lower()
    if protocol in {'vless', 'vmess'}:
        client_id = payload.get('id')
        return isinstance(client_id, str) and client_id.strip() and not client_id.strip().isdigit()
    if protocol in {'trojan', 'shadowsocks', 'hysteria2'}:
        return bool(payload.get('password')) or protocol == 'shadowsocks'
    return True


def _rotate_managed_client_sub_id(mapping_id):
    """把旧版可预测的 subId 换成随机值：先改远端，再改本地；可重复执行。"""
    mapping = db.session.get(UserXuiClient, mapping_id)
    if mapping is None:
        return False
    email = mapping.client_email
    backend_id = mapping.backend_id
    raw_inbound = _safe_json_loads(mapping.raw_inbound, {})
    inbound_for_credentials = {
        'protocol': mapping.inbound_protocol,
        'settings': _safe_json_loads(raw_inbound.get('settings'), {}),
    }
    cached_client = _safe_json_loads(mapping.raw_client, {})
    db.session.rollback()  # 结束读事务，网络请求期间不持有任何数据库锁

    current = _xui_obj(_xui_request('GET', f'/panel/api/clients/get/{quote_plus(email)}', config_id=backend_id))
    current_client = current.get('client') if isinstance(current, dict) and isinstance(current.get('client'), dict) else {}
    if not current_client:
        current_client = cached_client
    if not _is_legacy_predictable_sub_id(email, current_client.get('subId')):
        new_sub_id = current_client.get('subId')  # 远端已轮换（例如上次本地提交失败），只需同步本地
    else:
        new_sub_id = _new_xui_sub_id()
        payload = _build_client_payload({'email': email, 'sub_id': new_sub_id}, current_client)
        existing_inbound_client = _xui_find_inbound_client(inbound_for_credentials, email)
        for key in ('id', 'password', 'method'):
            if not payload.get(key) and existing_inbound_client.get(key):
                payload[key] = existing_inbound_client[key]
        if isinstance(payload.get('id'), int):
            inbound_id_value = existing_inbound_client.get('id')
            if isinstance(inbound_id_value, str) and inbound_id_value.strip():
                payload['id'] = inbound_id_value
        if not _xui_client_credentials_present(payload, inbound_for_credentials['protocol']):
            app.logger.warning('跳过 subId 轮换：无法确认客户端 %s 的现有凭据，避免误改客户端 UUID/密码', email)
            return False
        _xui_request('POST', f'/panel/api/clients/update/{quote_plus(email)}', json_body=payload, config_id=backend_id)
        app.logger.warning('已将 3x-ui 客户端 %s 的可预测 subId 轮换为随机值', email)

    mapping = db.session.get(UserXuiClient, mapping_id)
    if mapping is not None and new_sub_id:
        mapping.sub_id = new_sub_id
        raw_client = _safe_json_loads(mapping.raw_client, {})
        raw_client['subId'] = new_sub_id
        mapping.raw_client = _json_dump(raw_client)
        db.session.commit()
    return True


def _execute_managed_client_action(action):
    if action['type'] == 'rotate_sub_id':
        return _rotate_managed_client_sub_id(action['mapping_id'])

    suffix = 'bulkEnable' if action['enable'] else 'bulkDisable'
    _xui_request('POST', f'/panel/api/clients/{suffix}',
                 json_body={'emails': [action['email']]}, config_id=action['backend_id'])
    mapping = db.session.get(UserXuiClient, action['mapping_id'])
    if mapping is not None:
        mapping.enabled = action['enable']
        if not action['enable']:
            mapping.online = False
        if action['clear_desired']:
            mapping.desired_enabled = None
        db.session.commit()
    return True


def _refresh_managed_clients():
    """后台同步全部受管 3x-ui 客户端。

    1. 先拉取所有后端快照（纯网络，不写库）；
    2. 逐用户应用快照、计算账本与需要的远端动作，每个用户一个短事务，单个用户出错不影响其他用户；
    3. 逐个执行远端动作，成功后用短事务更新本地状态。
    """
    summary = {'users': 0, 'mappings': 0, 'errors': 0, 'backend_errors': {}, 'actions': 0, 'action_errors': 0}
    mappings = UserXuiClient.query.order_by(UserXuiClient.id).all()
    summary['mappings'] = len(mappings)
    user_ids = sorted({mapping.user_id for mapping in mappings})
    snapshots = _collect_xui_snapshots(mappings)
    db.session.rollback()
    for backend_id, snapshot in snapshots.items():
        if isinstance(snapshot, XuiApiError):
            summary['backend_errors'][backend_id] = snapshot.message

    actions = []
    for user_id in user_ids:
        try:
            user = db.session.get(User, user_id)
            if user is None:
                continue
            statuses = {}
            user_mappings = _sync_user_xui_clients(user, snapshots, statuses)
            actions.extend(_plan_managed_client_actions(user, user_mappings, statuses, snapshots))
            db.session.commit()
            summary['users'] += 1
        except Exception:
            db.session.rollback()
            summary['errors'] += 1
            app.logger.exception('同步用户 %s 的 3x-ui 客户端失败', user_id)

    for action in actions:
        try:
            _execute_managed_client_action(action)
            summary['actions'] += 1
        except Exception as error:
            db.session.rollback()
            summary['action_errors'] += 1
            message = error.message if isinstance(error, XuiApiError) else '内部错误，详见服务日志'
            if isinstance(error, XuiApiError):
                app.logger.warning('3x-ui 客户端状态下发失败，绑定 ID=%s: %s', action['mapping_id'], message)
            else:
                app.logger.exception('3x-ui 客户端状态下发失败，绑定 ID=%s', action['mapping_id'])
            try:
                mapping = db.session.get(UserXuiClient, action['mapping_id'])
                if mapping is not None:
                    mapping.last_error = f'下发到 3x-ui 失败: {message}'
                    db.session.commit()
            except Exception:
                db.session.rollback()
                app.logger.exception('记录同步错误失败')

    summary['errors'] += summary['action_errors']
    return summary


def _active_user_xui_clients(user):
    """订阅中可用的 3x-ui 映射。

    不因“同步过期”而丢弃：后端暂时不可达时继续使用最后一次成功同步的快照；只有远端明确
    禁用/删除、或客户端/入站已到期/超额时才排除。
    """
    result = []
    for mapping in getattr(user, 'xui_clients', []) or []:
        if not mapping.enabled or not _xui_client_within_limits(mapping):
            continue
        inbound_state = _user_xui_inbound_state(mapping)
        if not inbound_state['enable']:
            continue
        if inbound_state['expired']:
            continue
        if inbound_state['exhausted']:
            continue
        result.append(mapping)
    return result


def _serialize_user_xui_client(mapping):
    backend = mapping.backend
    inbound_state = _user_xui_inbound_state(mapping)
    raw_inbound = _safe_json_loads(mapping.raw_inbound, {})
    inbound_port = _int_or_zero(raw_inbound.get('port')) if isinstance(raw_inbound, dict) else 0
    default_host = _public_host_from_xui_config(backend) if backend else ''
    subscription_host = (getattr(mapping, 'subscription_host', None) or '').strip()
    subscription_port = _int_or_zero(getattr(mapping, 'subscription_port', 0))
    return {
        'id': mapping.id,
        'user_id': mapping.user_id,
        'backend_id': mapping.backend_id,
        'backend_name': backend.name if backend else f'Backend {mapping.backend_id}',
        'backend_public_host': _public_host_from_xui_config(backend) if backend else '',
        'inbound_id': mapping.inbound_id,
        'inbound_name': mapping.inbound_name or f'Inbound {mapping.inbound_id}',
        'inbound_protocol': mapping.inbound_protocol or '',
        'inbound_port': inbound_port,
        'client_email': mapping.client_email,
        'sub_id': mapping.sub_id or '',
        'display_name': mapping.display_name or mapping.inbound_name or mapping.client_email,
        'comment': mapping.comment or '',
        'flow': mapping.flow or '',
        'limit_ip': mapping.limit_ip or 0,
        'enabled': bool(mapping.enabled),
        'desired_enabled': mapping.desired_enabled if mapping.desired_enabled is not None else bool(mapping.enabled),
        'online': bool(mapping.online),
        'traffic_up': mapping.traffic_up or 0,
        'traffic_down': mapping.traffic_down or 0,
        'traffic_used': mapping.traffic_used or 0,
        'traffic_limit': mapping.traffic_limit or 0,
        'traffic_used_gb': _bytes_to_gb(mapping.traffic_used),
        'traffic_limit_gb': _bytes_to_gb(mapping.traffic_limit),
        'expiry_time': mapping.expiry_time or 0,
        'inbound_enable': inbound_state['enable'],
        'inbound_total': inbound_state['total'],
        'inbound_up': inbound_state['up'],
        'inbound_down': inbound_state['down'],
        'inbound_used': inbound_state['used'],
        'inbound_remaining': inbound_state['remaining'],
        'inbound_total_gb': _bytes_to_gb(inbound_state['total']),
        'inbound_used_gb': _bytes_to_gb(inbound_state['used']),
        'inbound_remaining_gb': _bytes_to_gb(inbound_state['remaining']),
        'inbound_expiry_time': inbound_state['expiry_time'],
        'inbound_reset': inbound_state['reset'],
        'inbound_expired': inbound_state['expired'],
        'inbound_exhausted': inbound_state['exhausted'],
        'subscription_host': subscription_host,
        'subscription_port': subscription_port,
        'subscription_effective_host': subscription_host or default_host,
        'subscription_effective_port': subscription_port or inbound_port,
        'last_sync_at': mapping.last_sync_at.strftime('%Y-%m-%d %H:%M:%S') if mapping.last_sync_at else None,
        'last_error': mapping.last_error or '',
        'desired_enabled': mapping.desired_enabled,
    }


def _xui_inbound_support_status(inbound):
    protocol = (inbound.get('protocol') or '').lower()
    network = (inbound.get('network') or '').lower() or 'tcp'
    if protocol not in XUI_SUBSCRIPTION_PROTOCOLS:
        return False, f'协议 {protocol or "unknown"} 暂不支持生成订阅'
    if network not in XUI_SUBSCRIPTION_NETWORKS:
        return False, f'传输 {network or "unknown"} 暂不支持生成订阅'
    return True, ''


def _first_non_empty(*values):
    for value in values:
        if value not in (None, ''):
            return value
    return None


def _first_list_item(value):
    if isinstance(value, list) and value:
        return value[0]
    return None


def _xui_find_client_credentials(inbound_settings, raw_client, email):
    clients = inbound_settings.get('clients') if isinstance(inbound_settings, dict) else []
    if not isinstance(clients, list):
        clients = []

    merged = {}
    for client in clients:
        if isinstance(client, dict) and client.get('email') == email:
            merged.update(client)
            break

    if isinstance(raw_client, dict):
        raw_source = raw_client.get('client') if isinstance(raw_client.get('client'), dict) else raw_client
        for key, value in raw_source.items():
            if value not in (None, ''):
                merged[key] = value

    return merged


def _apply_xui_stream_to_proxy(proxy, stream_settings):
    if not isinstance(stream_settings, dict):
        return proxy

    network = (stream_settings.get('network') or 'tcp').lower()
    security = (stream_settings.get('security') or 'none').lower()
    proxy['network'] = network

    if security in {'tls', 'xtls', 'reality'}:
        proxy['tls'] = True

    tls_settings = stream_settings.get('tlsSettings') if isinstance(stream_settings.get('tlsSettings'), dict) else {}
    reality_settings = stream_settings.get('realitySettings') if isinstance(stream_settings.get('realitySettings'), dict) else {}
    if security == 'reality':
        servername = _first_list_item(reality_settings.get('serverNames')) or reality_settings.get('serverName')
        public_key = reality_settings.get('publicKey')
        short_id = _first_list_item(reality_settings.get('shortIds')) or reality_settings.get('shortId')
        if servername:
            proxy['servername'] = servername
        if public_key or short_id:
            proxy['reality-opts'] = {}
            if public_key:
                proxy['reality-opts']['public-key'] = public_key
            if short_id:
                proxy['reality-opts']['short-id'] = short_id
        fingerprint = reality_settings.get('fingerprint')
        if fingerprint:
            proxy['client-fingerprint'] = fingerprint
    elif security in {'tls', 'xtls'}:
        servername = tls_settings.get('serverName') or tls_settings.get('serverNames')
        if isinstance(servername, list):
            servername = _first_list_item(servername)
        if servername:
            proxy['servername'] = servername
        if tls_settings.get('allowInsecure') is not None:
            proxy['skip-cert-verify'] = _parse_bool(tls_settings.get('allowInsecure'), False)
        fingerprint = tls_settings.get('fingerprint')
        if fingerprint:
            proxy['client-fingerprint'] = fingerprint

    if network == 'ws':
        ws_settings = stream_settings.get('wsSettings') if isinstance(stream_settings.get('wsSettings'), dict) else {}
        opts = {}
        if ws_settings.get('path'):
            opts['path'] = ws_settings.get('path')
        headers = ws_settings.get('headers') if isinstance(ws_settings.get('headers'), dict) else {}
        host = headers.get('Host') or headers.get('host')
        if host:
            opts['headers'] = {'Host': host}
        if opts:
            proxy['ws-opts'] = opts
    elif network == 'grpc':
        grpc_settings = stream_settings.get('grpcSettings') if isinstance(stream_settings.get('grpcSettings'), dict) else {}
        service_name = grpc_settings.get('serviceName') or grpc_settings.get('grpc-service-name')
        if service_name:
            proxy['grpc-opts'] = {'grpc-service-name': service_name}
    elif network in {'httpupgrade', 'xhttp'}:
        key = 'httpupgradeSettings' if network == 'httpupgrade' else 'xhttpSettings'
        settings = stream_settings.get(key) if isinstance(stream_settings.get(key), dict) else {}
        opts = {}
        if settings.get('path'):
            opts['path'] = settings.get('path')
        host = settings.get('host') or settings.get('Host')
        if host:
            opts['headers'] = {'Host': host}
        if opts:
            proxy[f'{network}-opts'] = opts

    return proxy


def _xui_mapping_to_proxy(mapping):
    backend = mapping.backend
    server = (getattr(mapping, 'subscription_host', None) or '').strip()
    if not server:
        server = _public_host_from_xui_config(backend) if backend else ''
    if not server:
        raise XuiApiError('3x-ui 后端缺少订阅连接地址', 400)

    raw_inbound = _safe_json_loads(mapping.raw_inbound, {})
    if not raw_inbound:
        raise XuiApiError('缺少 3x-ui 入站缓存，请先同步', 400)

    protocol = (raw_inbound.get('protocol') or mapping.inbound_protocol or '').lower()
    settings = _safe_json_loads(raw_inbound.get('settings'), {})
    stream_settings = _safe_json_loads(raw_inbound.get('streamSettings'), {})
    normalized_inbound = _normalize_xui_inbound(raw_inbound)
    supported, reason = _xui_inbound_support_status(normalized_inbound)
    if not supported:
        raise XuiApiError(reason, 400)

    raw_client = _safe_json_loads(mapping.raw_client, {})
    credentials = _xui_find_client_credentials(settings, raw_client, mapping.client_email)
    name = mapping.display_name or mapping.inbound_name or mapping.client_email
    proxy = {
        'name': name,
        'type': protocol,
        'server': server,
        'port': _int_or_zero(getattr(mapping, 'subscription_port', 0) or raw_inbound.get('port')),
        'udp': True,
        '__alias_suffix': f'#x{mapping.id}',
    }
    if not proxy['port']:
        raise XuiApiError('3x-ui 入站缺少端口', 400)

    if protocol in {'vless', 'vmess'}:
        uuid = _first_non_empty(credentials.get('id'), credentials.get('uuid'))
        if not uuid:
            raise XuiApiError('3x-ui 客户端缺少 UUID', 400)
        proxy['uuid'] = uuid
        if protocol == 'vmess':
            proxy['alterId'] = int(credentials.get('alterId') or credentials.get('alter_id') or 0)
            proxy['cipher'] = credentials.get('security') or credentials.get('cipher') or 'auto'
        else:
            flow = credentials.get('flow') or mapping.flow
            if flow:
                proxy['flow'] = flow
    elif protocol == 'trojan':
        password = credentials.get('password')
        if not password:
            raise XuiApiError('3x-ui Trojan 客户端缺少密码', 400)
        proxy['password'] = password
    elif protocol == 'shadowsocks':
        cipher = _first_non_empty(credentials.get('method'), credentials.get('cipher'), settings.get('method'))
        password = _first_non_empty(credentials.get('password'), settings.get('password'))
        if not cipher or not password:
            raise XuiApiError('3x-ui Shadowsocks 客户端缺少加密方式或密码', 400)
        proxy['cipher'] = cipher
        proxy['password'] = password
    elif protocol == 'hysteria2':
        password = _first_non_empty(credentials.get('password'), settings.get('password'))
        if not password:
            raise XuiApiError('3x-ui Hysteria2 客户端缺少密码', 400)
        proxy['password'] = password
        obfs_password = _first_non_empty(settings.get('obfsPassword'), settings.get('obfs-password'))
        if obfs_password:
            proxy['obfs'] = settings.get('obfs') or 'salamander'
            proxy['obfs-password'] = obfs_password

    _apply_xui_stream_to_proxy(proxy, stream_settings)
    if protocol in {'trojan', 'hysteria2'} and proxy.get('servername') and not proxy.get('sni'):
        proxy['sni'] = proxy['servername']
    return proxy


def _build_xui_subscription_proxies(user):
    proxies = []
    for mapping in _active_user_xui_clients(user):
        try:
            proxies.append(_xui_mapping_to_proxy(mapping))
        except XuiApiError as e:
            app.logger.warning(
                "skip 3x-ui user client in subscription: user=%s mapping=%s error=%s",
                user.id,
                mapping.id,
                e.message
            )
    return proxies


def _xui_find_inbound_client(inbound, email):
    settings = inbound.get('settings') if isinstance(inbound.get('settings'), dict) else {}
    clients = settings.get('clients') if isinstance(settings, dict) else []
    if not isinstance(clients, list):
        return {}
    for client in clients:
        if isinstance(client, dict) and client.get('email') == email:
            return client
    return {}


def _ensure_xui_client_credentials(client_payload, inbound):
    protocol = (inbound.get('protocol') or '').lower()
    settings = inbound.get('settings') if isinstance(inbound.get('settings'), dict) else {}
    if protocol in {'vless', 'vmess'}:
        client_id = client_payload.get('id')
        if not isinstance(client_id, str) or not client_id.strip() or client_id.strip().isdigit():
            inbound_client = _xui_find_inbound_client(inbound, client_payload.get('email'))
            existing_id = _first_non_empty(inbound_client.get('id'), inbound_client.get('uuid'), client_payload.get('uuid'))
            client_payload['id'] = str(existing_id) if existing_id else str(uuid.uuid4())
    elif protocol == 'trojan' and not client_payload.get('password'):
        client_payload['password'] = secrets.token_urlsafe(18)
    elif protocol in {'shadowsocks', 'hysteria2'} and not client_payload.get('password'):
        client_payload['password'] = secrets.token_urlsafe(18)
    if protocol == 'shadowsocks' and not client_payload.get('method') and settings.get('method'):
        client_payload['method'] = settings.get('method')
    return client_payload


def _mapping_display_name(mapping):
    return mapping.display_name or mapping.inbound_name or mapping.client_email


def _unique_mapping_display_name(user, desired_name, exclude_mapping_id=None, reserved=None):
    taken = {
        _mapping_display_name(mapping)
        for mapping in user.xui_clients
        if mapping.id != exclude_mapping_id
    }
    taken |= set(reserved or ())
    name = desired_name
    index = 2
    while name in taken:
        name = f'{desired_name} ({index})'
        index += 1
    return name


def _plan_user_xui_client(user, backend_id, inbound, client_data, client_map=None, reserved_names=None):
    """校验并准备一个“用户-入站”客户端。不写数据库、不发远端请求。

    如果 3x-ui 已存在同一确定性 Email 且属于该入站、而本地没有映射（上次删除/创建中途失败
    留下的孤儿客户端），则接管它而不是报错。
    """
    client_data = client_data or {}
    inbound_id = _int_or_zero(inbound.get('id'))
    if inbound_id <= 0:
        raise XuiApiError('入站 ID 不正确', 502)

    supported, reason = _xui_inbound_support_status(inbound)
    if not supported:
        raise XuiApiError(reason, 400)

    if UserXuiClient.query.filter_by(user_id=user.id, backend_id=backend_id, inbound_id=inbound_id).first():
        raise XuiApiError(f'用户已绑定入站 {inbound.get("remark") or inbound_id}', 400)

    email = _make_user_xui_client_email(user, inbound_id)
    if UserXuiClient.query.filter_by(backend_id=backend_id, client_email=email).first():
        raise XuiApiError(f'本地已存在客户端映射 {email}', 409)

    comment = (client_data.get('comment') or '').strip()
    if not comment:
        comment = f'用户 {user.username} / 入站 {inbound.get("remark") or inbound_id}'
    display_name = (client_data.get('display_name') or '').strip() or f'{user.username}-{inbound.get("remark") or inbound_id}'
    display_name = _unique_mapping_display_name(user, display_name, reserved=reserved_names)
    if reserved_names is not None:
        reserved_names.add(display_name)

    desired = _parse_bool(client_data.get('enable'), True)
    allowed = bool(user.enabled) and _user_within_quota(user)
    plan = {
        'inbound': inbound, 'inbound_id': inbound_id, 'email': email, 'comment': comment,
        'display_name': display_name, 'desired': desired, 'adopt': False,
    }

    remote_client = (client_map or {}).get(email)
    if remote_client is not None:
        try:
            remote_inbound_ids = _coerce_int_list(remote_client.get('inboundIds'))
        except XuiApiError:
            remote_inbound_ids = []
        if remote_inbound_ids and inbound_id not in remote_inbound_ids:
            raise XuiApiError(f'3x-ui 已存在客户端 {email}，但不属于该入站，无法接管', 409)
        plan.update(adopt=True, remote_client=remote_client)
        return plan

    client_payload = _build_client_payload({
        'email': email,
        'sub_id': client_data.get('sub_id') or _new_xui_sub_id(),
        'comment': comment,
        'flow': client_data.get('flow') or '',
        'limit_ip': client_data.get('limit_ip'),
        'enable': desired and allowed,
        **{key: client_data[key] for key in ('total_gb', 'expiry_time', 'expiry_days') if key in client_data}
    })
    plan['payload'] = _ensure_xui_client_credentials(client_payload, inbound)
    return plan


def _execute_user_xui_client_plan(plan, backend_id, created_remote_emails):
    if plan['adopt']:
        app.logger.warning('接管 3x-ui 中已存在的孤儿客户端 %s（后端 %s）', plan['email'], backend_id)
        return
    _xui_request(
        'POST',
        '/panel/api/clients/add',
        json_body={'client': plan['payload'], 'inboundIds': [plan['inbound_id']]},
        config_id=backend_id
    )
    created_remote_emails.append(plan['email'])


def _mapping_from_plan(user, backend_id, plan):
    inbound = plan['inbound']
    inbound_id = plan['inbound_id']
    mapping = UserXuiClient(
        user_id=user.id,
        backend_id=backend_id,
        inbound_id=inbound_id,
        inbound_name=inbound.get('remark') or f'Inbound {inbound_id}',
        inbound_protocol=inbound.get('protocol') or '',
        client_email=plan['email'],
        display_name=plan['display_name'],
        comment=plan['comment'],
        last_sync_at=datetime.utcnow(),
        last_seen_up=0,
        last_seen_down=0,
    )
    mapping.raw_inbound = _json_dump(_slim_inbound_for_cache(inbound.get('raw') or inbound, plan['email']))

    if plan['adopt']:
        remote = plan['remote_client']
        traffic = remote.get('traffic') or {}
        # 孤儿客户端已有的流量不重复计入账本：以当前计数为基线。
        mapping.last_seen_up = max(_int_or_zero(traffic.get('up')), 0)
        mapping.last_seen_down = max(_int_or_zero(traffic.get('down')), 0)
        _cache_user_xui_mapping(mapping, client=remote, user=user)
        mapping.comment = remote.get('comment') or plan['comment']
        remote_enabled = bool(mapping.enabled)
        mapping.desired_enabled = plan['desired'] if plan['desired'] != remote_enabled else None
        return mapping

    payload = plan['payload']
    mapping.sub_id = payload.get('subId') or ''
    mapping.flow = payload.get('flow') or ''
    mapping.limit_ip = _int_or_zero(payload.get('limitIp'))
    mapping.enabled = bool(payload.get('enable', True))
    mapping.desired_enabled = plan['desired'] if plan['desired'] != mapping.enabled else None
    mapping.traffic_limit = _int_or_zero(payload.get('totalGB'))
    mapping.expiry_time = _int_or_zero(payload.get('expiryTime'))
    mapping.raw_client = _json_dump(payload)
    return mapping


def _cleanup_remote_xui_objects(backend_id, emails, inbound_id=None):
    """本地事务失败后的补偿：删除本次新建的远端客户端/入站（不删除被接管的孤儿客户端）。"""
    for email in emails:
        try:
            _xui_request('POST', f'/panel/api/clients/del/{quote_plus(email)}', config_id=backend_id)
        except Exception:
            app.logger.warning('补偿删除 3x-ui 客户端失败: %s', email)
    if inbound_id:
        try:
            _xui_request('POST', f'/panel/api/inbounds/del/{inbound_id}', config_id=backend_id)
        except Exception:
            app.logger.warning('补偿删除 3x-ui 入站失败: %s', inbound_id)


def _sync_user_after_change(user_id):
    """在本地事务提交后再做网络同步，同步失败不影响已完成的创建。"""
    user = db.session.get(User, user_id)
    if user is None:
        return None
    try:
        _sync_user_xui_clients(user)
        db.session.commit()
    except Exception:
        db.session.rollback()
        app.logger.exception('创建后同步 3x-ui 客户端失败')
        user = db.session.get(User, user_id)
    return user


def _update_custom_subscription_slug(entity, data):
    if 'custom_slug' not in data and 'custom_slug_enabled' not in data:
        return

    raw_slug = data.get('custom_slug', entity.custom_slug)
    if raw_slug is not None and not isinstance(raw_slug, str):
        raise ValueError('自定义链接后缀必须是字符串')
    slug = (raw_slug.strip() or None) if raw_slug else None
    changed = slug != entity.custom_slug
    enabled = data.get('custom_slug_enabled', bool(slug) if changed else bool(entity.legacy_slug_enabled))
    if type(enabled) is not bool:
        raise ValueError('自定义链接启用状态必须是布尔值')
    if enabled and not slug:
        raise ValueError('请填写自定义链接后缀')

    if slug and (changed or enabled and not entity.legacy_slug_enabled):
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', slug):
            raise ValueError('自定义后缀限 100 位，只能包含字母、数字、下划线和中划线')
        model = type(entity)
        if model.query.filter(model.custom_slug == slug, model.id != entity.id).first():
            raise ValueError('该自定义后缀已被使用')
        if model.query.filter_by(subscription_token=slug).first():
            raise ValueError('该自定义后缀与已有订阅链接冲突')

    entity.custom_slug = slug
    entity.legacy_slug_enabled = enabled


def _subscription_by_credential(model, credential):
    return (model.query.filter_by(subscription_token=credential).first()
            or model.query.filter_by(custom_slug=credential, legacy_slug_enabled=True).first())


def _request_etag_matches(etag):
    header_value = request.headers.get('If-None-Match', '')
    if not header_value:
        return False

    for candidate in header_value.split(','):
        normalized = candidate.strip()
        if normalized == '*':
            return True
        if normalized.startswith('W/'):
            normalized = normalized[2:].strip()
        if normalized.strip('"') == etag:
            return True

    return False


def _apply_subscription_headers(response, cache_entry, cache_status):
    encoded_filename = quote(cache_entry['filename'])
    response.headers['Content-Type'] = 'text/yaml; charset=utf-8'
    response.headers['Content-Disposition'] = (
        f"attachment; filename={encoded_filename}; filename*=UTF-8''{encoded_filename}"
    )
    response.headers['Subscription-Userinfo'] = cache_entry.get('subscription_userinfo') or 'upload=0; download=0; total=0; expire=0'
    response.headers['Cache-Control'] = 'private, no-cache, must-revalidate'
    response.headers['Referrer-Policy'] = 'no-referrer'
    response.headers['X-Subscription-Cache'] = cache_status
    response.headers['X-Subscription-Cache-Version'] = str(cache_entry['version'])
    response.headers['X-Subscription-Bytes'] = str(cache_entry['yaml_bytes'])
    response.set_etag(cache_entry['etag'])
    return response


def _make_subscription_response(cache_entry, cache_status):
    if _request_etag_matches(cache_entry['etag']):
        response = make_response('', 304)
        return _apply_subscription_headers(response, cache_entry, 'NOT_MODIFIED')

    response = make_response(cache_entry['body'], 200)
    return _apply_subscription_headers(response, cache_entry, cache_status)


def _apply_shadowrocket_subscription_headers(response, cache_entry, cache_status):
    """为 Shadowrocket 远程订阅附加下载、流量和缓存响应头。"""
    encoded_filename = quote(cache_entry['filename'])
    response.headers['Content-Type'] = 'text/plain; charset=utf-8'
    response.headers['Content-Disposition'] = (
        f"attachment; filename={encoded_filename}; filename*=UTF-8''{encoded_filename}"
    )
    response.headers['Subscription-Userinfo'] = cache_entry.get('subscription_userinfo') or 'upload=0; download=0; total=0; expire=0'
    response.headers['Cache-Control'] = 'private, no-cache, must-revalidate'
    response.headers['Referrer-Policy'] = 'no-referrer'
    response.headers['X-Subscription-Cache'] = cache_status
    response.headers['X-Subscription-Cache-Version'] = str(cache_entry['version'])
    response.headers['X-Subscription-Bytes'] = str(cache_entry['yaml_bytes'])
    response.headers['X-Subscription-Format'] = 'shadowrocket'
    response.headers['X-Shadowrocket-Node-Count'] = str(cache_entry.get('shadowrocket_node_count', 0))
    response.headers['X-Shadowrocket-Skipped-Count'] = str(cache_entry.get('shadowrocket_skipped_count', 0))
    response.set_etag(cache_entry['etag'])
    return response


def _make_shadowrocket_subscription_response(cache_entry, cache_status):
    if _request_etag_matches(cache_entry['etag']):
        response = make_response('', 304)
        return _apply_shadowrocket_subscription_headers(response, cache_entry, 'NOT_MODIFIED')

    response = make_response(cache_entry['body'], 200)
    return _apply_shadowrocket_subscription_headers(response, cache_entry, cache_status)


def _build_shadowrocket_subscription_body(proxy_configs):
    """将有序 Clash 节点转换为 Shadowrocket 可读取的 Base64 URI 列表。"""
    share_urls = []
    seen_names = set()
    skipped_count = 0

    for raw_proxy in proxy_configs:
        if not isinstance(raw_proxy, dict):
            skipped_count += 1
            continue
        if raw_proxy.get('__hidden'):
            continue  # 仅作为链式依赖存在的隐藏节点，不单独导出

        is_chain = bool(raw_proxy.get('__chain_dependencies'))
        proxy = _strip_internal_keys(raw_proxy)
        name = str(proxy.get('name') or '').strip()
        if not name:
            skipped_count += 1
            continue
        if name in seen_names:
            skipped_count += 1
            app.logger.warning('Shadowrocket 订阅中出现重名节点，已跳过: %s', name)
            continue

        if str(proxy.get('type') or '').lower() == 'relay' or proxy.get('dialer-proxy') or is_chain:
            skipped_count += 1
            continue

        if str(proxy.get('type') or '').lower() == 'shadowsocks':
            proxy['type'] = 'ss'

        try:
            share_url = ProxyParser.to_share_url(proxy)
        except (TypeError, ValueError) as exc:
            skipped_count += 1
            app.logger.warning(
                "skip node in Shadowrocket subscription: name=%s type=%s error=%s",
                name,
                proxy.get('type') or '',
                exc
            )
            continue

        if not share_url:
            skipped_count += 1
            continue

        seen_names.add(name)
        share_urls.append(share_url)

    plain_body = '\n'.join(share_urls).encode('utf-8')
    return base64.b64encode(plain_body), len(share_urls), skipped_count


def _log_subscription_timing(cache_type, name, cache_status, stats, started_at):
    total_ms = (time.perf_counter() - started_at) * 1000
    app.logger.info(
        "subscription cache=%s type=%s name=%s nodes=%s proxies=%s bytes=%s "
        "collect_ms=%.2f deps_ms=%.2f generate_ms=%.2f yaml_ms=%.2f total_ms=%.2f",
        cache_status,
        cache_type,
        name,
        stats.get('node_count', 0),
        stats.get('proxy_count', 0),
        stats.get('yaml_bytes', 0),
        stats.get('collect_ms', 0),
        stats.get('deps_ms', 0),
        stats.get('generate_ms', 0),
        stats.get('yaml_ms', 0),
        total_ms
    )


def _append_extra_proxies(proxies, extra_proxies):
    """追加 3x-ui 等额外节点；与已有节点重名时自动加后缀，而不是被生成器静默丢弃。"""
    used_names = {proxy.get('name') for proxy in proxies if isinstance(proxy, dict)}
    for extra in extra_proxies or []:
        if not isinstance(extra, dict):
            continue
        extra = copy.deepcopy(extra)
        base_name = str(extra.get('name') or '').strip() or '未命名节点'
        name = base_name
        if name in used_names:
            name = f'{base_name} ({extra.get("__alias_suffix") or "#" + str(len(used_names) + 1)})'
            while name in used_names:
                name += '-'
            app.logger.info('订阅节点重名，已重命名: %s -> %s', base_name, name)
        extra['name'] = name
        used_names.add(name)
        proxies.append(extra)
    return proxies


def _build_subscription_cache_entry(
    cache_type,
    entity_id,
    name,
    filename,
    nodes,
    proxy_group_name,
    template_content,
    subscription_userinfo=None,
    extra_proxies=None,
    store=True,
    build_version=None
):
    stats = {}
    if build_version is None:
        build_version = _current_subscription_cache_version()

    deps_start = time.perf_counter()
    proxies = _build_proxy_configs_with_chain_dependencies(nodes)
    _append_extra_proxies(proxies, extra_proxies)
    stats['deps_ms'] = (time.perf_counter() - deps_start) * 1000

    generate_start = time.perf_counter()
    generator = ClashConfigGenerator()
    config = generator.generate(proxies, proxy_group_name, template_content)
    stats['generate_ms'] = (time.perf_counter() - generate_start) * 1000

    yaml_start = time.perf_counter()
    yaml_body = _dump_yaml_bytes(config)
    stats['yaml_ms'] = (time.perf_counter() - yaml_start) * 1000

    stats['node_count'] = len(nodes)
    stats['extra_proxy_count'] = len(extra_proxies or [])
    stats['proxy_count'] = len(config.get('proxies', []))
    stats['yaml_bytes'] = len(yaml_body)

    cache_entry = {
        'body': yaml_body,
        'etag': hashlib.sha256(yaml_body).hexdigest(),
        'filename': filename,
        'name': name,
        'yaml_bytes': len(yaml_body),
        'stats': stats,
        'subscription_userinfo': subscription_userinfo or 'upload=0; download=0; total=0; expire=0',
    }

    if not store:
        cache_entry['version'] = build_version
        return cache_entry

    return _store_subscription_cache(cache_type, entity_id, cache_entry, build_version)


@app.after_request
def clear_subscription_cache_after_api_write(response):
    if (
        request.path.startswith('/api/')
        and request.method in {'POST', 'PUT', 'DELETE'}
        and response.status_code < 400
    ):
        _invalidate_subscription_cache(f'{request.method} {request.path}')

    return response


def _dedupe_preserve_order(items):
    """按首次出现顺序去重。"""
    seen = set()
    result = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


CHAIN_LINK_ROLES = ('dialer', 'sources', 'relay')


def _strip_internal_keys(config):
    """去掉以 __ 开头的服务端内部字段（导入/提交的节点不能伪造 __chain_links 等）。"""
    if not isinstance(config, dict):
        return {}
    return {key: value for key, value in config.items() if not str(key).startswith('__')}


def _chain_references(config):
    if not isinstance(config, dict):
        return {'dialer': [], 'sources': [], 'relay': []}
    front = config.get('dialer-proxy')
    sources = config.get('__chain_dependencies')
    relay = config.get('proxies') if config.get('type') == 'relay' else []
    return {
        'dialer': [front] if isinstance(front, str) and front else [],
        'sources': [item for item in sources if isinstance(item, str)] if isinstance(sources, list) else [],
        'relay': [item for item in relay if isinstance(item, str)] if isinstance(relay, list) else [],
    }


def _chain_links_of(config):
    """读取并规范化 __chain_links：只接受 {role: [int|None, ...]}，其它格式一律忽略。"""
    links = config.get('__chain_links') if isinstance(config, dict) else None
    if not isinstance(links, dict):
        return {}
    result = {}
    for role in CHAIN_LINK_ROLES:
        ids = links.get(role)
        if isinstance(ids, list):
            result[role] = [
                item if isinstance(item, int) and not isinstance(item, bool) else None
                for item in ids
            ]
    return result


def _bind_chain_links(config, names=None):
    refs = _chain_references(config)
    if not any(refs.values()) or isinstance(config.get('__chain_links'), dict):
        return config
    if names is None:
        names = _find_nodes_by_name(name for values in refs.values() for name in values)
    config['__chain_links'] = {
        role: [names[name].id if name in names else None for name in values]
        for role, values in refs.items() if values
    }
    return config


def _persist_chain_links():
    legacy = [(node, _safe_json_loads(node.config, {})) for node in Node.query.all()]
    names = _find_nodes_by_name(
        name for _, config in legacy if not isinstance(config.get('__chain_links'), dict)
        for values in _chain_references(config).values()
        for name in values
    )
    for node, config in legacy:
        if not isinstance(config.get('__chain_links'), dict) and any(_chain_references(config).values()):
            node.set_config(_bind_chain_links(config, names))


def _dependent_chain_exists(node_ids):
    _persist_chain_links()
    return any(
        node.id not in node_ids and any(
            node_ids.intersection(ids)
            for ids in _chain_links_of(_safe_json_loads(node.config, {})).values()
        )
        for node in Node.query
    )


def _sync_dialer_proxy_descendants(changed_node):
    all_nodes = Node.query.all()
    pending = [(changed_node, frozenset({changed_node.id}))]
    while pending:
        source, ancestors = pending.pop(0)
        for child in all_nodes:
            if child.id in ancestors:
                continue
            config = _safe_json_loads(child.config, {})
            links = _chain_links_of(config)
            if not any(source.id in ids for ids in links.values()):
                continue

            updated = copy.deepcopy(config)
            dialer = links.get('dialer', [])
            sources = links.get('sources', [])
            if sources and sources[-1] == source.id and (len(sources) > 1 or source.id not in dialer):
                preserved = {key: updated[key] for key in
                             ('name', 'dialer-proxy', '__chain_dependencies', '__chain_links', 'udp', 'disable-udp')
                             if key in updated}
                updated = _strip_internal_keys(source.get_config())
                updated.update(preserved)
                if 'udp' in preserved and 'disable-udp' not in preserved:
                    updated.pop('disable-udp', None)
                elif 'disable-udp' in preserved and 'udp' not in preserved:
                    updated.pop('udp', None)
                child.protocol = source.protocol

            if source.id in dialer:
                updated['dialer-proxy'] = source.name
            references = _chain_references(config)
            for role, field in (('sources', '__chain_dependencies'), ('relay', 'proxies')):
                if role in links:
                    updated[field] = [source.name if ref == source.id else name
                                      for ref, name in zip(links[role], references[role])]
            if updated != config:
                child.set_config(updated)
                pending.append((child, ancestors | {child.id}))


def _dedupe_nodes(nodes):
    """按节点 ID 去重，避免用户聚合多个订阅时重复输出同一节点。"""
    seen = set()
    result = []
    for node in nodes:
        if node.id in seen:
            continue
        seen.add(node.id)
        result.append(node)
    return result


def _find_nodes_by_name(names):
    """按名称查找节点；同名时使用排序最靠前的节点。"""
    ordered_names = _dedupe_preserve_order(names)
    if not ordered_names:
        return {}

    nodes = Node.query.filter(Node.name.in_(ordered_names)).order_by(
        Node.order.asc(),
        Node.id.asc()
    ).all()

    nodes_by_name = {}
    for node in nodes:
        if node.name not in nodes_by_name:
            nodes_by_name[node.name] = node

    return nodes_by_name


def _build_proxy_configs_with_chain_dependencies(nodes):
    visible = _dedupe_nodes(nodes)
    visible_ids = {node.id for node in visible}
    selected = {node.id: _bind_chain_links(_safe_json_loads(node.config, {})) for node in visible}
    pending = list(selected.values())
    while pending:
        config = pending.pop()
        ids = {ref for refs in _chain_links_of(config).values() for ref in refs if ref}
        missing = ids - selected.keys()
        if not missing:
            continue
        for node in Node.query.filter(Node.id.in_(missing)).order_by(Node.id):
            linked_config = _bind_chain_links(_safe_json_loads(node.config, {}))
            selected[node.id] = linked_config
            pending.append(linked_config)

    aliases = {}
    reserved_names = {config.get('name') for config in selected.values()}
    used_names = set()
    for node_id, config in selected.items():
        name = config.get('name')
        if name in used_names:
            name = f'{name} (#{node_id})'
            while name in used_names or name in reserved_names:
                name += '-'
        aliases[node_id] = name
        used_names.add(name)

    for node_id, config in selected.items():
        config['name'] = aliases[node_id]
        links = _chain_links_of(config)
        dialer = links.get('dialer')
        if dialer and dialer[0] in aliases:
            config['dialer-proxy'] = aliases[dialer[0]]
        if 'relay' in links:
            config['proxies'] = [aliases.get(ref, name)
                                 for ref, name in zip(links['relay'], _chain_references(config)['relay'])]
        if node_id not in visible_ids:
            config['__hidden'] = True
    return list(selected.values())


CSRF_HEADER = 'X-CSRF-Token'
CSRF_FAILURE_MESSAGE = '页面已过期，请刷新后重试'
CSRF_SAFE_METHODS = {'GET', 'HEAD', 'OPTIONS'}
LOGIN_FAILURE_LIMIT = 5
LOGIN_FAILURE_WINDOW = 300
LOGIN_IP_FAILURE_LIMIT = 20
_login_failures = {}
_login_failures_lock = threading.Lock()
# 用户名不存在时也执行一次哈希校验，使失败路径耗时接近，避免据此枚举用户名。
_DUMMY_PASSWORD_HASH = None


def _dummy_password_hash():
    global _DUMMY_PASSWORD_HASH
    if _DUMMY_PASSWORD_HASH is None:
        from werkzeug.security import generate_password_hash
        try:
            _DUMMY_PASSWORD_HASH = generate_password_hash(secrets.token_hex(16))
        except (AttributeError, ValueError):  # 部分 Python 构建缺少 hashlib.scrypt
            _DUMMY_PASSWORD_HASH = generate_password_hash(secrets.token_hex(16), method='pbkdf2:sha256')
    return _DUMMY_PASSWORD_HASH


def csrf_token():
    """当前会话的 CSRF Token（模板中通过 {{ csrf_token() }} 使用）。"""
    token = session.get('csrf_token')
    if not token:
        token = secrets.token_urlsafe(32)
        session['csrf_token'] = token
    return token


app.jinja_env.globals['csrf_token'] = csrf_token


def _admin_auth_version(admin):
    """由密码哈希派生的会话版本：修改/重置密码后旧会话自动失效。"""
    return hashlib.sha256((admin.password_hash or '').encode('utf-8')).hexdigest()[:16]


def _current_admin():
    admin_id = session.get('admin_id')
    auth_ver = session.get('auth_ver')
    if not admin_id or not auth_ver:
        return None
    admin = db.session.get(Admin, admin_id)
    if admin is None or not hmac.compare_digest(_admin_auth_version(admin), str(auth_ver)):
        return None
    return admin


def _unauthorized_response():
    session.clear()
    if request.path.startswith('/api/'):
        return jsonify({'success': False, 'message': '请重新登录'}), 401
    return redirect(url_for('login'))


def login_required(f):
    """登录验证装饰器：校验管理员仍存在且会话版本与当前密码一致。"""
    @wraps(f)
    def decorated_function(*args, **kwargs):
        if _current_admin() is None:
            return _unauthorized_response()
        return f(*args, **kwargs)
    return decorated_function


def _allowed_origin_hosts():
    """允许的来源主机：请求 Host；反向代理传入的 X-Forwarded-Host；以及
    CLASHSHARE_ALLOWED_ORIGINS（逗号分隔，如 panel.example.com 或 https://panel.example.com:8443）。"""
    hosts = {request.host.lower()}
    forwarded_host = request.headers.get('X-Forwarded-Host', '').split(',')[0].strip().lower()
    if forwarded_host:
        hosts.add(forwarded_host)
    for item in os.environ.get('CLASHSHARE_ALLOWED_ORIGINS', '').split(','):
        item = item.strip().lower()
        if item:
            hosts.add(urlsplit(item).netloc if '://' in item else item)
    return hosts


def _same_origin(value):
    try:
        parsed = urlsplit(value)
    except ValueError:
        return False
    return bool(parsed.netloc) and parsed.netloc.lower() in _allowed_origin_hosts()


@app.before_request
def _csrf_protect():
    """所有会修改状态的管理请求（/api/*、/login、/logout）都要求同源且携带正确的 CSRF Token。"""
    if request.method in CSRF_SAFE_METHODS:
        return None
    path = request.path
    if not (path.startswith('/api/') or path in ('/login', '/logout')):
        return None
    if path.startswith('/api/') and 'admin_id' not in session:
        return jsonify({'success': False, 'message': '请重新登录'}), 401

    origin = request.headers.get('Origin')
    if origin and origin != 'null' and not _same_origin(origin):
        return jsonify({'success': False, 'message': CSRF_FAILURE_MESSAGE}), 403
    if not origin:
        referer = request.headers.get('Referer')
        if referer and not _same_origin(referer):
            return jsonify({'success': False, 'message': CSRF_FAILURE_MESSAGE}), 403

    expected = session.get('csrf_token')
    provided = request.headers.get(CSRF_HEADER, '')
    if not expected or not provided or not hmac.compare_digest(str(expected), str(provided)):
        return jsonify({'success': False, 'message': CSRF_FAILURE_MESSAGE}), 403
    return None


def _login_rate_keys(username):
    ip = request.remote_addr or 'unknown'
    return ('user', ip, (username or '').strip().lower()), ('ip', ip)


def _prune_failures(entries, now):
    while entries and now - entries[0] > LOGIN_FAILURE_WINDOW:
        entries.popleft()


def _login_rate_limited(username):
    now = time.monotonic()
    user_key, ip_key = _login_rate_keys(username)
    with _login_failures_lock:
        for key, limit in ((user_key, LOGIN_FAILURE_LIMIT), (ip_key, LOGIN_IP_FAILURE_LIMIT)):
            entries = _login_failures.get(key)
            if entries:
                _prune_failures(entries, now)
                if len(entries) >= limit:
                    return True
    return False


def _record_login_failure(username):
    now = time.monotonic()
    with _login_failures_lock:
        if len(_login_failures) > 10000:
            for key in [k for k, v in _login_failures.items() if not v or now - v[-1] > LOGIN_FAILURE_WINDOW]:
                _login_failures.pop(key, None)
        for key in _login_rate_keys(username):
            entries = _login_failures.setdefault(key, deque(maxlen=LOGIN_IP_FAILURE_LIMIT + 1))
            _prune_failures(entries, now)
            entries.append(now)


def _clear_login_failures(username):
    user_key, _ip_key = _login_rate_keys(username)
    with _login_failures_lock:
        _login_failures.pop(user_key, None)


@app.route('/')
def index():
    """首页 - 重定向到管理面板"""
    if _current_admin() is not None:
        return redirect(url_for('dashboard'))
    return redirect(url_for('login'))


@app.route('/login', methods=['GET', 'POST'])
def login():
    """管理员登录"""
    if request.method == 'GET':
        csrf_token()
        return render_template('login.html')

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({'success': False, 'message': '请输入用户名和密码'}), 400
    username = data.get('username')
    password = data.get('password')
    if not isinstance(username, str) or not isinstance(password, str) or not username or not password:
        return jsonify({'success': False, 'message': '请输入用户名和密码'}), 400
    if len(username) > 200 or len(password) > 1024:
        return jsonify({'success': False, 'message': '用户名或密码错误'}), 401

    if _login_rate_limited(username):
        return jsonify({'success': False, 'message': '登录失败次数过多，请 5 分钟后再试'}), 429

    remember = _parse_bool(data.get('remember'), False)
    admin = Admin.query.filter_by(username=username).first()
    if admin is not None:
        password_ok = admin.check_password(password)
    else:
        from werkzeug.security import check_password_hash
        check_password_hash(_dummy_password_hash(), password)
        password_ok = False

    if password_ok:
        _clear_login_failures(username)
        session.clear()
        session['admin_id'] = admin.id
        session['username'] = admin.username
        session['auth_ver'] = _admin_auth_version(admin)
        session.permanent = bool(remember)
        token = csrf_token()
        return jsonify({'success': True, 'csrf_token': token})

    _record_login_failure(username)
    return jsonify({'success': False, 'message': '用户名或密码错误'}), 401


@app.route('/logout', methods=['GET', 'POST'])
def logout():
    """登出（仅接受带 CSRF Token 的 POST；GET 不再登出，直接回到管理面板）。"""
    if request.method == 'GET':
        return redirect(url_for('dashboard'))
    session.clear()
    return jsonify({'success': True})


@app.route('/dashboard')
@login_required
def dashboard():
    """管理面板"""
    return render_template('dashboard.html')


# ============ 订阅管理 API ============

def _serialize_subscription(subscription):
    return {
        'id': subscription.id,
        'name': subscription.name,
        'enabled': bool(subscription.enabled) if subscription.enabled is not None else True,
        'subscription_token': subscription.subscription_token,
        'custom_slug': subscription.custom_slug,
        'custom_slug_enabled': bool(subscription.legacy_slug_enabled),
        'template_id': subscription.template_id,
        'user_names': [u.username for u in subscription.users],
        'user_count': len(subscription.users),
        'node_count': len(subscription.nodes),
        'created_at': subscription.created_at.strftime('%Y-%m-%d %H:%M:%S') if subscription.created_at else None
    }


def _id_list(value, field_name):
    if value in (None, ''):
        return []
    if not isinstance(value, list):
        raise ApiError(f'{field_name} 必须是数组', 400)
    try:
        return _coerce_int_list(value)
    except XuiApiError as error:
        raise ApiError(error.message, 400)


@app.route('/api/subscriptions', methods=['GET', 'POST'])
@login_required
def manage_subscriptions():
    """获取或添加订阅（节点分组）"""
    if request.method == 'GET':
        subs = Subscription.query.options(
            selectinload(Subscription.users), selectinload(Subscription.nodes)
        ).order_by(Subscription.id).all()
        return jsonify([_serialize_subscription(s) for s in subs])

    data = _json_body()
    name = data.get('name')
    user_ids = _id_list(data.get('user_ids'), 'user_ids')

    if not isinstance(name, str) or not name.strip():
        return jsonify({'success': False, 'message': '名称不能为空'}), 400

    sub = Subscription(
        name=name.strip(),
        enabled=_parse_bool(data.get('enabled'), True),
        subscription_token=secrets.token_urlsafe(32)
    )
    if user_ids:
        sub.users = User.query.filter(User.id.in_(user_ids)).all()

    db.session.add(sub)
    db.session.commit()

    return jsonify({
        'success': True,
        'id': sub.id,
        'token': sub.subscription_token,
        'enabled': bool(sub.enabled)
    })


@app.route('/api/subscriptions/<int:sub_id>', methods=['PUT', 'DELETE'])
@login_required
def update_subscription(sub_id):
    """更新或删除订阅分组"""
    sub = db.get_or_404(Subscription, sub_id)

    if request.method == 'DELETE':
        Node.query.filter_by(subscription_id=sub.id).update({'subscription_id': None})
        db.session.delete(sub)
        db.session.commit()
        return jsonify({'success': True})

    data = _json_body()
    if 'name' in data:
        if not isinstance(data['name'], str) or not data['name'].strip():
            return jsonify({'success': False, 'message': '名称不能为空'}), 400
        sub.name = data['name'].strip()
    if 'enabled' in data:
        sub.enabled = _parse_bool(data['enabled'], bool(sub.enabled))
    try:
        _update_custom_subscription_slug(sub, data)
    except ValueError as error:
        return jsonify({'success': False, 'message': str(error)}), 400
    if 'user_ids' in data:
        user_ids = _id_list(data['user_ids'], 'user_ids')
        sub.users = User.query.filter(User.id.in_(user_ids)).all() if user_ids else []

    db.session.commit()
    return jsonify({'success': True, 'subscription': _serialize_subscription(sub)})


@app.route('/api/subscriptions/<int:sub_id>/regenerate-token', methods=['POST'])
@login_required
def regenerate_subscription_token(sub_id):
    """重新生成订阅令牌"""
    sub = db.get_or_404(Subscription, sub_id)
    sub.subscription_token = secrets.token_urlsafe(32)
    sub.legacy_slug_enabled = False
    db.session.commit()

    return jsonify({'success': True, 'token': sub.subscription_token})


@app.route('/api/subscriptions/<int:sub_id>/nodes', methods=['GET', 'POST'])
@login_required
def manage_subscription_nodes(sub_id):
    """获取或设置订阅分组的节点"""
    sub = db.get_or_404(Subscription, sub_id)

    if request.method == 'GET':
        return jsonify([{
            'id': n.id,
            'name': n.name,
            'protocol': n.protocol
        } for n in sub.nodes])

    data = _json_body()
    node_ids = _id_list(data.get('node_ids'), 'node_ids')
    sub.nodes = Node.query.filter(Node.id.in_(node_ids)).all() if node_ids else []
    db.session.commit()

    return jsonify({'success': True, 'count': len(sub.nodes)})


# ============ 节点管理 API ============

def _parse_node_config_input(node_url):
    if not isinstance(node_url, str) or not node_url.strip():
        raise XuiApiError('节点配置不能为空', 400)

    node_url = node_url.strip()
    proxy = None

    if ('type:' in node_url or node_url.startswith('{') or node_url.startswith('- {')):
        yaml_content = node_url
        if yaml_content.startswith('{') and not yaml_content.startswith('- {'):
            yaml_content = '- ' + yaml_content
        try:
            parsed = yaml.safe_load(yaml_content)
        except yaml.YAMLError as e:
            raise XuiApiError(f'YAML 解析失败: {e}', 400)
        if isinstance(parsed, list) and parsed:
            proxy = parsed[0]
        elif isinstance(parsed, dict):
            proxy = parsed
        if not proxy or not isinstance(proxy, dict):
            raise XuiApiError('YAML 格式不正确', 400)
    else:
        proxy = ProxyParser.parse_proxy(node_url)
        if not proxy:
            raise XuiApiError('无法解析节点链接。请使用标准分享链接或 YAML 配置格式。', 400)

    return _validate_node_config(proxy)


def _validate_node_config(proxy, required=('name', 'type')):
    if not proxy or not isinstance(proxy, dict):
        raise XuiApiError('节点配置无效', 400)
    proxy = _strip_internal_keys(proxy)
    for field in required:
        if field not in proxy:
            raise XuiApiError(f'节点配置缺少必要字段（{field}）', 400)
    if not isinstance(proxy.get('name'), str) or not proxy['name'].strip():
        raise XuiApiError('节点名称必须是非空字符串', 400)
    if not isinstance(proxy.get('type'), str) or not proxy['type'].strip():
        raise XuiApiError('节点类型必须是非空字符串', 400)
    proxy['name'] = proxy['name'].strip()
    return proxy


def _next_node_order():
    return (db.session.query(db.func.max(Node.order)).scalar() or 0) + 1


def _resolve_subscription(subscription_id):
    """可选的订阅分组参数：空值返回 None，指定了但不存在时返回 400。"""
    if subscription_id in (None, '', 0, '0'):
        return None
    subscription = db.session.get(Subscription, _int_or_zero(subscription_id))
    if subscription is None:
        raise ApiError('订阅分组不存在', 400)
    return subscription


def _create_node_from_proxy(proxy, custom_name=None, subscription=None, order=None,
                            keep_internal=False, bind_chain=True, chain_names=None):
    """统一的节点创建入口（单个添加、批量导入、手动创建、链式节点、用户弹窗创建共用）。

    keep_internal=False 时会去掉配置中所有以 __ 开头的内部字段，只有服务端自己计算的链式
    依赖（batch-dialer-proxy）才保留。
    """
    config = copy.deepcopy(proxy) if keep_internal else _strip_internal_keys(copy.deepcopy(proxy))
    original_name = config['name']
    node_name = (custom_name.strip() if isinstance(custom_name, str) and custom_name.strip() else None) or original_name
    config['name'] = node_name

    node = Node(
        name=node_name,
        original_name=original_name,
        protocol=str(config['type']),
        subscription_id=None,
        order=_next_node_order() if order is None else order
    )
    node.set_config(_bind_chain_links(config, chain_names) if bind_chain else config)
    db.session.add(node)
    if subscription is not None:
        node.subscriptions.append(subscription)
    return node


def _sanitize_imported_proxies(proxies):
    """来自外部订阅的节点：去掉内部字段；dialer-proxy / relay 只允许引用同一批导入的节点。"""
    candidates = []
    for proxy in proxies or []:
        try:
            candidates.append(_validate_node_config(proxy))
        except XuiApiError:
            continue
    names = {proxy['name'] for proxy in candidates}
    result = []
    for proxy in candidates:
        dialer = proxy.get('dialer-proxy')
        if dialer is not None and (not isinstance(dialer, str) or dialer not in names or dialer == proxy['name']):
            app.logger.warning('导入节点 %s 的 dialer-proxy 指向订阅外节点，已移除', proxy['name'])
            proxy.pop('dialer-proxy', None)
        if str(proxy.get('type')).lower() == 'relay':
            members = proxy.get('proxies')
            if (not isinstance(members, list) or len(members) < 2
                    or any(not isinstance(member, str) or member not in names or member == proxy['name']
                           for member in members)):
                app.logger.warning('导入的 relay 节点 %s 引用了订阅外节点，已跳过', proxy['name'])
                continue
        result.append(proxy)
    return result


SUBSCRIPTION_FETCH_TIMEOUT = 10
SUBSCRIPTION_FETCH_DEADLINE = 30
SUBSCRIPTION_FETCH_MAX_BYTES = 5 * 1024 * 1024
SUBSCRIPTION_FETCH_MAX_REDIRECTS = 3


def _assert_public_destination(url):
    """只允许访问公网 http/https 地址，拒绝内网/回环/链路本地/云元数据等地址（防 SSRF）。"""
    parts = urlsplit(url)
    if parts.scheme not in ('http', 'https'):
        raise ApiError('订阅链接只支持 http/https', 400)
    host = parts.hostname
    if not host:
        raise ApiError('订阅链接缺少主机名', 400)
    try:
        port = parts.port or (443 if parts.scheme == 'https' else 80)
    except ValueError:
        raise ApiError('订阅链接端口不正确', 400)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError):
        raise ApiError('无法解析订阅链接的域名', 400)
    if not infos:
        raise ApiError('无法解析订阅链接的域名', 400)
    for info in infos:
        try:
            address = ipaddress.ip_address(str(info[4][0]).split('%')[0])
        except ValueError:
            raise ApiError('订阅链接解析到无效地址', 400)
        if address.version == 6 and address.ipv4_mapped:
            address = address.ipv4_mapped
        if (not address.is_global or address.is_private or address.is_loopback or address.is_link_local
                or address.is_multicast or address.is_reserved or address.is_unspecified):
            raise ApiError('订阅链接指向内网、本机或保留地址，已拒绝', 400)


def _fetch_subscription_content(url):
    """安全地拉取外部订阅：手动跟随最多 3 次重定向（每跳都校验地址），10 秒超时，5 MB 上限。"""
    if not isinstance(url, str) or not url.strip():
        raise ApiError('订阅链接不能为空', 400)
    current = url.strip()
    started = time.monotonic()
    for _ in range(SUBSCRIPTION_FETCH_MAX_REDIRECTS + 1):
        _assert_public_destination(current)
        try:
            response = req.get(
                current,
                timeout=SUBSCRIPTION_FETCH_TIMEOUT,
                stream=True,
                allow_redirects=False,
                headers={'User-Agent': 'ClashShare/1.0', 'Accept': '*/*'}
            )
        except req.RequestException as error:
            app.logger.warning('拉取订阅失败: %r', error)
            raise ApiError('获取订阅失败：无法连接订阅地址', 502)
        try:
            if response.status_code in (301, 302, 303, 307, 308):
                location = response.headers.get('Location')
                if not location:
                    raise ApiError('订阅地址返回了无效的重定向', 502)
                current = urljoin(current, location)
                continue
            if response.status_code >= 400:
                raise ApiError(f'获取订阅失败：HTTP {response.status_code}', 502)
            chunks = []
            total = 0
            for chunk in response.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                total += len(chunk)
                if total > SUBSCRIPTION_FETCH_MAX_BYTES:
                    raise ApiError('订阅内容超过 5 MB 上限', 400)
                if time.monotonic() - started > SUBSCRIPTION_FETCH_DEADLINE:
                    raise ApiError('获取订阅超时', 502)
                chunks.append(chunk)
            body = b''.join(chunks)
            try:
                return body.decode(response.encoding or 'utf-8', errors='replace')
            except LookupError:
                return body.decode('utf-8', errors='replace')
        except req.RequestException as error:
            app.logger.warning('读取订阅内容失败: %r', error)
            raise ApiError('获取订阅失败：读取内容出错', 502)
        finally:
            response.close()
    raise ApiError('订阅链接重定向次数过多', 400)




def _node_chain_summary(config):
    """节点列表中的链式信息（与详情接口 config 中的 proxies / dialer-proxy 同形，不含凭据）。"""
    relay = config.get('proxies') if config.get('type') == 'relay' else None
    dialer = config.get('dialer-proxy')
    return {
        'proxies': [item for item in relay if isinstance(item, str)] if isinstance(relay, list) else None,
        'dialer-proxy': dialer if isinstance(dialer, str) and dialer else None,
    }


@app.route('/api/nodes', methods=['GET', 'POST'])
@login_required
def manage_nodes():
    """获取或添加节点"""
    if request.method == 'GET':
        nodes = Node.query.options(
            selectinload(Node.subscriptions).selectinload(Subscription.users),
            selectinload(Node.user_assignments).selectinload(UserNode.user),
        ).order_by(Node.order.asc(), Node.id.asc()).all()
        result = []
        for n in nodes:
            config = _safe_json_loads(n.config, {})
            chain = _node_chain_summary(config)
            subscription_user_names = [u.username for s in n.subscriptions for u in s.users]
            direct_user_names = [assignment.user.username for assignment in n.user_assignments if assignment.user]
            result.append({
                'id': n.id,
                'name': n.name,
                'original_name': n.original_name,
                'protocol': n.protocol,
                'subscription_id': n.subscriptions[0].id if n.subscriptions else None,  # 兼容旧前端
                'subscription_name': ', '.join([s.name for s in n.subscriptions]) if n.subscriptions else '手动添加',
                'subscription_names': [s.name for s in n.subscriptions],
                'subscription_ids': [s.id for s in n.subscriptions],
                'user_names': sorted(set(subscription_user_names + direct_user_names)),
                'order': n.order or 0,
                'dialer_proxy': chain['dialer-proxy'],
                'chain': chain,
                'created_at': n.created_at.strftime('%Y-%m-%d %H:%M:%S') if n.created_at else None
            })
        return jsonify(result)

    data = _json_body()
    custom_name = data.get('name')
    if custom_name is not None and not isinstance(custom_name, str):
        return jsonify({'success': False, 'message': '节点名称必须是字符串'}), 400
    try:
        subscription = _resolve_subscription(data.get('subscription_id'))
        proxy = _parse_node_config_input(data.get('url'))
        node = _create_node_from_proxy(proxy, custom_name, subscription)
        db.session.commit()
    except XuiApiError as e:
        db.session.rollback()
        return jsonify({'success': False, 'message': e.message}), e.status_code
    return jsonify({'success': True, 'id': node.id})


@app.route('/api/nodes/batch-import', methods=['POST'])
@login_required
def batch_import_nodes():
    """批量导入节点（从机场订阅URL）"""
    data = _json_body()
    subscription = _resolve_subscription(data.get('subscription_id'))
    db.session.rollback()  # 拉取外部订阅期间不持有数据库事务

    content = _fetch_subscription_content(data.get('url'))
    proxies = _sanitize_imported_proxies(ProxyParser.parse_subscription(content))
    if not proxies:
        return jsonify({'success': False, 'message': '未能解析到任何节点'}), 400

    try:
        subscription = _resolve_subscription(data.get('subscription_id'))
        base_order = _next_node_order()
        nodes = [
            _create_node_from_proxy(proxy, subscription=subscription, order=base_order + index, bind_chain=False)
            for index, proxy in enumerate(proxies)
        ]
        db.session.flush()
        batch_names = {}
        for node in nodes:
            batch_names.setdefault(node.name, node)
        for node in nodes:
            config = node.get_config()
            if any(_chain_references(config).values()):
                node.set_config(_bind_chain_links(config, batch_names))
        db.session.commit()
    except Exception:
        db.session.rollback()
        return _internal_error_response('导入节点失败，请查看服务日志', 'batch import nodes failed')

    return jsonify({'success': True, 'count': len(nodes)})


@app.route('/api/nodes/<int:node_id>', methods=['PUT', 'DELETE'])
@login_required
def update_node(node_id):
    """更新或删除节点"""
    node = db.get_or_404(Node, node_id)

    if request.method == 'DELETE':
        if _dependent_chain_exists({node.id}):
            return jsonify({'success': False, 'message': '该节点仍被链式节点引用'}), 409
        db.session.delete(node)
        db.session.commit()
        return jsonify({'success': True})

    data = _json_body()
    previous_name = node.name
    node_changed = False
    if 'name' in data:
        new_name = data['name']
        if not isinstance(new_name, str) or not new_name.strip():
            return jsonify({'success': False, 'message': '节点名称不能为空'}), 400
        _persist_chain_links()
        node.name = new_name.strip()
        config = node.get_config()
        config['name'] = node.name
        node.set_config(_bind_chain_links(config))
        node_changed = previous_name != node.name
    if 'subscription_ids' in data:
        subscription_ids = _id_list(data['subscription_ids'], 'subscription_ids')
        subscriptions = Subscription.query.filter(Subscription.id.in_(subscription_ids)).all() if subscription_ids else []
        if len(subscriptions) != len(subscription_ids):
            return jsonify({'success': False, 'message': '订阅分组不存在'}), 400
        node.subscriptions = subscriptions
    elif 'subscription_id' in data:
        # 旧字段：设置节点所属的单个订阅分组（写入真实的多对多关系，而非废弃列）。
        subscription = _resolve_subscription(data['subscription_id'])
        node.subscriptions = [subscription] if subscription else []
    if 'order' in data:
        try:
            node.order = int(data['order'])
        except (TypeError, ValueError):
            return jsonify({'success': False, 'message': '排序必须是整数'}), 400

    if node_changed:
        _sync_dialer_proxy_descendants(node)

    db.session.commit()
    return jsonify({'success': True})


@app.route('/api/nodes/reorder', methods=['PUT'])
@login_required
def reorder_nodes():
    """一次性保存全局节点顺序，供管理列表和所有订阅共同使用。"""
    data = request.get_json(silent=True)
    node_ids = data.get('node_ids') if isinstance(data, dict) else None
    if (
        not isinstance(node_ids, list)
        or any(type(node_id) is not int or node_id <= 0 for node_id in node_ids)
        or len(set(node_ids)) != len(node_ids)
    ):
        return jsonify({'success': False, 'message': '节点顺序必须是不重复的节点 ID 列表'}), 400

    nodes_by_id = {node.id: node for node in Node.query.all()}
    if set(node_ids) != set(nodes_by_id):
        return jsonify({'success': False, 'message': '节点列表已变化，请刷新后重新排序'}), 409

    try:
        _persist_chain_links()
        for position, node_id in enumerate(node_ids):
            nodes_by_id[node_id].order = position
        db.session.commit()
    except Exception:
        db.session.rollback()
        app.logger.exception('保存节点排序失败')
        return jsonify({'success': False, 'message': '保存节点排序失败，请重试'}), 500
    return jsonify({'success': True})


@app.route('/api/nodes/batch-delete', methods=['POST'])
@login_required
def batch_delete_nodes():
    """批量删除节点"""
    data = _json_body()
    node_ids = set(_id_list(data.get('node_ids'), 'node_ids'))

    if not node_ids:
        return jsonify({'success': False, 'message': '未选择任何节点'}), 400

    try:
        if _dependent_chain_exists(node_ids):
            return jsonify({'success': False, 'message': '所选节点仍被其他链式节点引用'}), 409
        deleted_count = 0
        for node in Node.query.filter(Node.id.in_(node_ids)).all():
            db.session.delete(node)
            deleted_count += 1

        db.session.commit()

        return jsonify({
            'success': True,
            'count': deleted_count,
            'message': f'成功删除 {deleted_count} 个节点'
        })
    except Exception:
        db.session.rollback()
        return _internal_error_response('批量删除节点失败，请查看服务日志', 'batch delete nodes failed')


@app.route('/api/nodes/<int:node_id>/detail', methods=['GET'])
@login_required
def get_node_detail(node_id):
    """获取节点详细信息"""
    node = db.get_or_404(Node, node_id)

    return jsonify({
        'id': node.id,
        'name': node.name,
        'original_name': node.original_name,
        'protocol': node.protocol,
        'config': _safe_json_loads(node.config, {}),
        'subscription_id': node.subscriptions[0].id if node.subscriptions else None,
        'subscription_ids': [s.id for s in node.subscriptions],
        'created_at': node.created_at.strftime('%Y-%m-%d %H:%M:%S') if node.created_at else None
    })


@app.route('/api/nodes/<int:node_id>/export', methods=['GET'])
@login_required
def export_node(node_id):
    """导出单个节点为可直接导入客户端的分享链接。"""
    node = db.get_or_404(Node, node_id)
    config = _strip_internal_keys(_safe_json_loads(node.config, {}))
    config['name'] = node.name

    try:
        share_url = ProxyParser.to_share_url(config)
    except (TypeError, ValueError) as e:
        return jsonify({'success': False, 'message': str(e)}), 400

    return jsonify({
        'success': True,
        'name': node.name,
        'protocol': node.protocol,
        'url': share_url
    })


@app.route('/api/nodes/<int:node_id>/config', methods=['PUT'])
@login_required
def update_node_config(node_id):
    """更新节点完整配置"""
    node = db.get_or_404(Node, node_id)

    data = _json_body()
    submitted = data.get('config')
    if not submitted or not isinstance(submitted, dict):
        return jsonify({'success': False, 'message': '配置不能为空'}), 400

    try:
        new_config = _validate_node_config(submitted)
    except XuiApiError as e:
        return jsonify({'success': False, 'message': e.message}), 400

    _persist_chain_links()
    old_config = node.get_config()
    # 只有服务端生成的链式依赖可以保留：提交内容与原值一致时沿用原值，其它 __ 字段一律丢弃。
    if '__chain_dependencies' in old_config and submitted.get('__chain_dependencies') == old_config['__chain_dependencies']:
        new_config['__chain_dependencies'] = old_config['__chain_dependencies']
    if _chain_references(new_config) == _chain_references(old_config) and isinstance(old_config.get('__chain_links'), dict):
        new_config['__chain_links'] = old_config['__chain_links']
    node.name = new_config['name']
    node.protocol = new_config['type']
    node.set_config(_bind_chain_links(new_config))
    _sync_dialer_proxy_descendants(node)

    db.session.commit()

    return jsonify({'success': True})


@app.route('/api/nodes/manual-create', methods=['POST'])
@login_required
def manual_create_node():
    """手动创建节点（不通过URL解析）"""
    data = _json_body()
    config = data.get('config')
    if not config or not isinstance(config, dict):
        return jsonify({'success': False, 'message': '配置不能为空'}), 400

    try:
        config = _validate_node_config(config, required=('name', 'type', 'server', 'port'))
    except XuiApiError as e:
        return jsonify({'success': False, 'message': e.message}), 400

    protocol = config['type']
    protocol_required = {
        'ss': ['cipher', 'password'],
        'ssr': ['cipher', 'password', 'protocol', 'obfs'],
        'vmess': ['uuid'],
        'vless': ['uuid'],
        'trojan': ['password'],
        'hysteria2': ['password'],
        'anytls': ['password'],
        'socks5': [],
        'http': []
    }
    for field in protocol_required.get(protocol, []):
        if field not in config or not config[field]:
            return jsonify({'success': False, 'message': f'{protocol.upper()} 协议缺少必要字段: {field}'}), 400

    subscription = _resolve_subscription(data.get('subscription_id'))
    node = _create_node_from_proxy(config, subscription=subscription)
    db.session.commit()

    return jsonify({'success': True, 'id': node.id})


def _validate_relay_config(config):
    config = _validate_node_config(config, required=('name', 'type', 'proxies'))
    if config['type'] != 'relay':
        raise XuiApiError('节点类型必须为 relay', 400)
    members = config.get('proxies')
    if not isinstance(members, list) or len(members) < 2 or not all(isinstance(m, str) and m for m in members):
        raise XuiApiError('至少需要2个代理节点', 400)
    return config


@app.route('/api/nodes/relay', methods=['POST'])
@login_required
def create_relay_node():
    """创建链式代理节点（relay类型）"""
    data = _json_body()
    config = data.get('config')
    if not config or not isinstance(config, dict):
        return jsonify({'success': False, 'message': '配置不能为空'}), 400
    try:
        config = _validate_relay_config(config)
    except XuiApiError as e:
        return jsonify({'success': False, 'message': e.message}), 400

    subscription = _resolve_subscription(data.get('subscription_id'))
    node = _create_node_from_proxy(config, subscription=subscription)
    db.session.commit()

    return jsonify({'success': True, 'id': node.id})


@app.route('/api/nodes/batch-relay', methods=['POST'])
@login_required
def batch_create_relay_nodes():
    """批量创建链式代理节点"""
    data = _json_body()
    configs = data.get('configs', [])
    if not configs:
        return jsonify({'success': False, 'message': '配置列表不能为空'}), 400
    if not isinstance(configs, list):
        return jsonify({'success': False, 'message': '配置必须是列表'}), 400

    subscription = _resolve_subscription(data.get('subscription_id'))
    try:
        base_order = _next_node_order()
        created_count = 0
        for config in configs:
            try:
                config = _validate_relay_config(config)
            except XuiApiError:
                continue
            _create_node_from_proxy(config, subscription=subscription, order=base_order + created_count)
            created_count += 1

        db.session.commit()
        return jsonify({
            'success': True,
            'count': created_count,
            'message': f'成功创建 {created_count} 个链式节点'
        })
    except Exception:
        db.session.rollback()
        return _internal_error_response('批量创建链式节点失败，请查看服务日志', 'batch relay create failed')


@app.route('/api/nodes/batch-dialer-proxy', methods=['POST'])
@login_required
def batch_create_dialer_proxy_nodes():
    """批量创建 dialer-proxy 链式代理节点（新方式）"""
    data = _json_body()
    configs = data.get('configs', [])
    if not configs:
        return jsonify({'success': False, 'message': '配置列表不能为空'}), 400
    if not isinstance(configs, list):
        return jsonify({'success': False, 'message': '配置必须是列表'}), 400

    subscription = _resolve_subscription(data.get('subscription_id'))
    try:
        base_order = _next_node_order()
        created_count = 0
        for config in configs:
            if not isinstance(config, dict):
                continue
            name = config.get('name')
            if not isinstance(name, str) or not name.strip() or 'backNodeId' not in config \
                    or not (config.get('frontNodeId') or config.get('frontNodeName')):
                continue

            back_node = db.session.get(Node, _int_or_zero(config['backNodeId']))
            front_id = config.get('frontNodeId')
            if front_id:
                front_node = db.session.get(Node, _int_or_zero(front_id))
            else:
                matching = Node.query.filter_by(name=config['frontNodeName']).limit(2).all()
                if len(matching) > 1:
                    db.session.rollback()
                    return jsonify({'success': False, 'message': '前置节点重名，请按 ID 选择'}), 400
                front_node = matching[0] if matching else None
            if not back_node or not front_node or back_node.id == front_node.id:
                continue

            new_config = _strip_internal_keys(back_node.get_config())
            new_config['name'] = name.strip()
            new_config['dialer-proxy'] = front_node.name
            # 记录链式依赖：生成订阅时这些节点隐藏写入 proxies，但不放进 proxy-groups。
            new_config['__chain_dependencies'] = [front_node.name, back_node.name]
            new_config['__chain_links'] = {
                'dialer': [front_node.id],
                'sources': [front_node.id, back_node.id],
            }

            if _parse_bool(config.get('enableUdp'), False):
                new_config['udp'] = True
                new_config.pop('disable-udp', None)
            else:
                new_config['disable-udp'] = True
                new_config.pop('udp', None)

            node = _create_node_from_proxy(new_config, subscription=subscription,
                                           order=base_order + created_count, keep_internal=True)
            node.protocol = back_node.protocol
            created_count += 1

        db.session.commit()
        return jsonify({
            'success': True,
            'count': created_count,
            'message': f'成功创建 {created_count} 个 dialer-proxy 链式节点'
        })
    except Exception:
        db.session.rollback()
        return _internal_error_response('批量创建 dialer-proxy 节点失败，请查看服务日志', 'batch dialer-proxy create failed')


# ============ 用户管理 API ============

def _active_user_node_assignments(user):
    now_ms = int(time.time() * 1000)
    active_assignments = []

    for assignment in user.node_assignments:
        if not assignment.node:
            continue
        if assignment.expiry_time and assignment.expiry_time <= now_ms:
            continue
        if assignment.traffic_limit and (assignment.traffic_used or 0) >= assignment.traffic_limit:
            continue
        active_assignments.append(assignment)

    return active_assignments


def _serialize_user_node_assignment(assignment):
    node = assignment.node
    subscription_names = [s.name for s in node.subscriptions] if node and node.subscriptions else []
    return {
        'node_id': assignment.node_id,
        'node_name': node.name if node else '',
        'protocol': node.protocol if node else '',
        'subscription_name': ', '.join(subscription_names) if subscription_names else '手动添加',
        'subscription_names': subscription_names,
        'traffic_limit': assignment.traffic_limit or 0,
        'traffic_limit_gb': _bytes_to_gb(assignment.traffic_limit),
        'traffic_used': assignment.traffic_used or 0,
        'traffic_used_gb': _bytes_to_gb(assignment.traffic_used),
        'expiry_time': assignment.expiry_time or 0,
        'expired': bool(assignment.expiry_time and assignment.expiry_time <= int(time.time() * 1000))
    }


def _user_traffic_used_bytes(user):
    """用户累计已用流量（账本值）。由同步累加 3x-ui 增量，管理员可手动重设。"""
    return max(int(user.traffic_used or 0), 0)


def _serialize_user(user):
    subscription_nodes = []
    for subscription in user.subscriptions:
        subscription_nodes.extend(subscription.nodes)

    direct_assignments = _active_user_node_assignments(user)
    direct_nodes = [assignment.node for assignment in direct_assignments if assignment.node]
    active_xui_clients = _active_user_xui_clients(user)
    visible_nodes = _dedupe_nodes(subscription_nodes + direct_nodes)

    traffic_used = _user_traffic_used_bytes(user)

    return {
        'id': user.id,
        'username': user.username,
        'subscription_token': user.subscription_token,
        'custom_slug': user.custom_slug,
        'custom_slug_enabled': bool(user.legacy_slug_enabled),
        'legacy_slug_enabled': bool(user.legacy_slug_enabled),
        'subscription_count': len(user.subscriptions),
        'subscription_node_count': len(_dedupe_nodes(subscription_nodes)),
        'direct_node_count': len(_dedupe_nodes(direct_nodes)),
        'has_shared_nodes': bool(subscription_nodes or user.node_assignments),
        'direct_node_total_count': len(user.node_assignments),
        'xui_node_count': len(active_xui_clients),
        'xui_node_total_count': len(user.xui_clients),
        'node_count': len(visible_nodes) + len(active_xui_clients),
        'enabled': user.enabled,
        'remark': user.remark or '',
        'template_id': user.template_id,
        'template_name': user.template.name if user.template else None,
        'traffic_limit': user.traffic_limit or 0,
        'traffic_limit_gb': _bytes_to_gb(user.traffic_limit),
        'traffic_used': traffic_used,
        'traffic_used_gb': _bytes_to_gb(traffic_used),
        'created_at': user.created_at.strftime('%Y-%m-%d %H:%M:%S')
    }


def _user_subscription_userinfo(user):
    total = int(user.traffic_limit or 0)
    used = _user_traffic_used_bytes(user)
    upload = min(sum(mapping.traffic_up or 0 for mapping in user.xui_clients), used)
    download = max(used - upload, 0)
    return f'upload={upload}; download={download}; total={total}; expire=0'


@app.route('/api/users', methods=['GET', 'POST'])
@login_required
def manage_users():
    """获取或添加用户（分组）"""
    if request.method == 'GET':
        users = User.query.options(
            selectinload(User.subscriptions).selectinload(Subscription.nodes),
            selectinload(User.node_assignments).selectinload(UserNode.node),
            selectinload(User.xui_clients),
            selectinload(User.template),
        ).order_by(User.id).all()
        return jsonify([_serialize_user(u) for u in users])

    data = _json_body()
    username = data.get('username')
    remark = data.get('remark', '')
    try:
        traffic_limit = _gb_to_bytes(data.get('traffic_limit_gb'), 0)
    except XuiApiError as e:
        return jsonify({'success': False, 'message': e.message}), 400

    if not isinstance(username, str) or not username.strip():
        return jsonify({'success': False, 'message': '名称不能为空'}), 400
    username = username.strip()

    if User.query.filter_by(username=username).first():
        return jsonify({'success': False, 'message': '名称已存在'}), 400

    user = User(
        username=username,
        remark=remark if isinstance(remark, str) else '',
        traffic_limit=traffic_limit,
        subscription_token=secrets.token_urlsafe(32)
    )

    db.session.add(user)
    db.session.commit()

    return jsonify({
        'success': True,
        'id': user.id,
        'token': user.subscription_token
    })


def _xui_remote_client_exists(backend_id, email):
    """通过客户端列表确认远端是否仍存在该客户端；无法确认时抛出 XuiApiError。"""
    clients = _xui_obj(_xui_request('GET', '/panel/api/clients/list', config_id=backend_id))
    if not isinstance(clients, list):
        raise XuiApiError('3x-ui 客户端列表返回格式无效', 502)
    return any(isinstance(item, dict) and item.get('email') == email for item in clients)


def _delete_remote_xui_client(backend_id, email):
    """删除远端客户端。返回 (成功, 失败时的 XuiApiError)。

    3x-ui 对不存在的客户端可能返回 HTTP 200 + success:false，因此删除失败后再查询一次，
    确认客户端已不存在时视为删除成功。
    """
    try:
        _xui_request('POST', f'/panel/api/clients/del/{quote_plus(email)}', config_id=backend_id)
        return True, None
    except XuiApiError as error:
        try:
            if not _xui_remote_client_exists(backend_id, email):
                app.logger.info('3x-ui 客户端 %s 已不存在，按删除成功处理', email)
                return True, None
        except XuiApiError:
            pass
        return False, error


def _request_force_flag():
    return _parse_bool(request.args.get('force'), False)


@app.route('/api/users/<int:user_id>', methods=['PUT', 'DELETE'])
@login_required
def update_user(user_id):
    """更新或删除用户（分组）"""
    user = db.get_or_404(User, user_id)

    if request.method == 'DELETE':
        force = _request_force_flag()
        targets = [(mapping.id, mapping.backend_id, mapping.client_email) for mapping in user.xui_clients]
        db.session.rollback()  # 网络请求期间不持有数据库事务

        results = []
        failed = []
        for mapping_id, backend_id, email in targets:
            ok, error = _delete_remote_xui_client(backend_id, email)
            results.append({
                'mapping_id': mapping_id, 'backend_id': backend_id, 'client_email': email,
                'deleted': ok, 'message': '' if ok else error.message,
            })
            if not ok:
                failed.append((mapping_id, error))

        user = db.get_or_404(User, user_id)
        if failed and not force:
            # 远端已删除的部分同步删除本地映射，避免“远端没了、本地还在”的半状态。
            deleted_ids = {item['mapping_id'] for item in results if item['deleted']}
            for mapping in list(user.xui_clients):
                if mapping.id in deleted_ids:
                    db.session.delete(mapping)
            db.session.commit()
            first_error = failed[0][1]
            status_code = first_error.status_code if first_error.status_code and first_error.status_code < 500 else 502
            return jsonify({
                'success': False,
                'message': f'{len(failed)} 个 3x-ui 客户端删除失败，用户未删除；确认后可强制删除（force=1）',
                'results': results,
            }), status_code

        db.session.delete(user)
        db.session.commit()
        response = {'success': True, 'results': results}
        if failed:
            response['warning'] = f'{len(failed)} 个 3x-ui 客户端删除失败，已按强制删除移除本地数据，请到面板手动清理'
        return jsonify(response)

    data = _json_body()

    if 'username' in data:
        username = data.get('username')
        if not isinstance(username, str) or not username.strip():
            return jsonify({'success': False, 'message': '名称不能为空'}), 400
        existing = User.query.filter(User.username == username.strip(), User.id != user_id).first()
        if existing:
            return jsonify({'success': False, 'message': '名称已存在'}), 400
        user.username = username.strip()

    if 'remark' in data:
        user.remark = data['remark'] if isinstance(data['remark'], str) else ''

    try:
        _update_custom_subscription_slug(user, data)
    except ValueError as error:
        return jsonify({'success': False, 'message': str(error)}), 400

    if 'template_id' in data:
        template_id = data['template_id']
        if template_id:
            if db.session.get(Template, _int_or_zero(template_id)) is None:
                return jsonify({'success': False, 'message': '模板不存在'}), 400
            user.template_id = _int_or_zero(template_id)
        else:
            user.template_id = None

    if 'enabled' in data:
        user.enabled = _parse_bool(data['enabled'], bool(user.enabled))

    if 'traffic_limit_gb' in data:
        try:
            user.traffic_limit = _gb_to_bytes(data.get('traffic_limit_gb'), user.traffic_limit or 0)
        except XuiApiError as e:
            return jsonify({'success': False, 'message': e.message}), 400

    if 'traffic_used_gb' in data:
        # 管理员修改已用流量 = 重设账本基线；之后同步只会在此基础上累加新增流量。
        try:
            user.traffic_used = _gb_to_bytes(data.get('traffic_used_gb'), user.traffic_used or 0)
        except XuiApiError as e:
            return jsonify({'success': False, 'message': e.message}), 400

    db.session.commit()
    return jsonify({'success': True})


@app.route('/api/users/<int:user_id>/xui-clients', methods=['GET', 'POST'])
@login_required
def manage_user_xui_clients(user_id):
    user = db.get_or_404(User, user_id)

    if request.method == 'GET':
        sync_enabled = _parse_bool(request.args.get('sync'), False)
        include_inbounds = _parse_bool(request.args.get('include_inbounds'), True)
        if sync_enabled:
            _sync_user_xui_clients(user)
            db.session.commit()

        backends = XuiConfig.query.order_by(XuiConfig.id.asc()).all()
        selected_backend_id = request.args.get('backend_id')
        if selected_backend_id in (None, '') and backends:
            selected_backend_id = backends[0].id

        inbounds = []
        inbound_error = ''
        if include_inbounds and selected_backend_id not in (None, ''):
            try:
                backend_id = int(selected_backend_id)
                inbound_map, _client_map = _xui_fetch_client_state(backend_id)
                for inbound in inbound_map.values():
                    supported, reason = _xui_inbound_support_status(inbound)
                    item = {key: value for key, value in inbound.items() if not key.startswith('_')}
                    item['subscription_supported'] = supported
                    item['unsupported_reason'] = reason
                    inbounds.append(item)
            except (TypeError, ValueError):
                inbound_error = '后端 ID 不正确'
                selected_backend_id = None
            except XuiApiError as e:
                inbound_error = e.message

        return jsonify({
            'success': True,
            'clients': [_serialize_user_xui_client(item) for item in user.xui_clients],
            'backends': [backend.to_public_dict() for backend in backends],
            'selected_backend_id': _int_or_zero(selected_backend_id) or None,
            'inbounds': sorted(inbounds, key=lambda item: (item.get('remark') or '', item.get('id') or 0)),
            'inbound_error': inbound_error,
            'include_inbounds': include_inbounds
        })

    data = _json_body()
    created_remote = []
    backend_id = None
    try:
        backend_id = _get_xui_backend_id(data)
        backend = _require_xui_config(backend_id)
        backend_id = backend.id
        if not _public_host_from_xui_config(backend):
            raise XuiApiError('请先在 3x-ui 后端配置订阅连接地址', 400)

        inbound_ids = _coerce_int_list(data.get('inbound_ids'))
        if not inbound_ids:
            raise XuiApiError('请选择至少一个 3x-ui 入站', 400)

        # 1) 远端读取 + 本地校验（只读）
        inbound_map, client_map = _xui_fetch_client_state(backend_id)
        plans = []
        reserved_names = set()
        for inbound_id in inbound_ids:
            inbound = inbound_map.get(inbound_id)
            if not inbound:
                raise XuiApiError(f'入站不存在: {inbound_id}', 400)
            plans.append(_plan_user_xui_client(user, backend_id, inbound, data, client_map, reserved_names))
        db.session.rollback()

        # 2) 远端创建（期间不持有数据库事务）
        for plan in plans:
            _execute_user_xui_client_plan(plan, backend_id, created_remote)

        # 3) 短事务写本地映射；失败则补偿删除本次新建的远端客户端
        user = db.session.get(User, user_id)
        created_mappings = [_mapping_from_plan(user, backend_id, plan) for plan in plans]
        db.session.add_all(created_mappings)
        db.session.commit()
        created_ids = [mapping.id for mapping in created_mappings]
    except XuiApiError as e:
        db.session.rollback()
        _cleanup_remote_xui_objects(backend_id, created_remote)
        return _xui_error_response(e)
    except Exception:
        db.session.rollback()
        _cleanup_remote_xui_objects(backend_id, created_remote)
        return _internal_error_response('绑定 3x-ui 入站失败，请查看服务日志', 'bind 3x-ui inbound failed')

    _sync_user_after_change(user_id)
    created = [db.session.get(UserXuiClient, mapping_id) for mapping_id in created_ids]
    return jsonify({
        'success': True,
        'count': len(created),
        'clients': [_serialize_user_xui_client(item) for item in created if item is not None]
    })


@app.route('/api/users/<int:user_id>/xui-clients/create-inbound', methods=['POST'])
@login_required
def create_user_xui_inbound_client(user_id):
    user = db.get_or_404(User, user_id)
    data = _json_body()
    created_remote_emails = []
    created_inbound_id = None
    backend_id = None

    try:
        backend_id = _get_xui_backend_id(data)
        backend = _require_xui_config(backend_id)
        backend_id = backend.id
        if not _public_host_from_xui_config(backend):
            raise XuiApiError('请先在 3x-ui 后端配置订阅连接地址', 400)

        inbound_payload = _build_inbound_payload({
            'inbound_payload': data.get('inbound_payload') or data.get('payload'),
            'preserve_clients': False
        })
        normalized_inbound = _normalize_xui_inbound(inbound_payload)
        supported, reason = _xui_inbound_support_status(normalized_inbound)
        if not supported:
            raise XuiApiError(reason, 400)
        client_data = data.get('client') if isinstance(data.get('client'), dict) else {}
        db.session.rollback()

        before_inbounds = _xui_fetch_inbound_list(backend_id)
        requested_port = int(inbound_payload.get('port') or 0)
        if any(int(item.get('port') or 0) == requested_port for item in before_inbounds):
            raise XuiApiError(f'端口 {requested_port} 已被当前后端入站使用', 400)

        add_response = _xui_request(
            'POST',
            '/panel/api/inbounds/add',
            json_body=inbound_payload,
            config_id=backend_id
        )
        after_inbounds = _xui_fetch_inbound_list(backend_id)
        created_inbound = _find_created_xui_inbound(
            before_inbounds,
            after_inbounds,
            inbound_payload,
            add_response
        )
        created_inbound_id = int(created_inbound.get('id') or 0)
        if created_inbound_id <= 0:
            created_inbound_id = None
            raise XuiApiError('入站已创建，但新入站 ID 不正确', 502)

        inbound_map, client_map = _xui_fetch_client_state(backend_id)
        created_inbound = inbound_map.get(created_inbound_id, created_inbound)
        user = db.session.get(User, user_id)
        plan = _plan_user_xui_client(user, backend_id, created_inbound, client_data, client_map=client_map)
        db.session.rollback()
        _execute_user_xui_client_plan(plan, backend_id, created_remote_emails)

        user = db.session.get(User, user_id)
        mapping = _mapping_from_plan(user, backend_id, plan)
        db.session.add(mapping)
        db.session.commit()
        mapping_id = mapping.id
    except XuiApiError as e:
        db.session.rollback()
        _cleanup_remote_xui_objects(backend_id, created_remote_emails, created_inbound_id)
        return _xui_error_response(e)
    except Exception:
        db.session.rollback()
        _cleanup_remote_xui_objects(backend_id, created_remote_emails, created_inbound_id)
        return _internal_error_response('创建入站并绑定用户失败，请查看服务日志', 'create inbound for user failed')

    _sync_user_after_change(user_id)
    mapping = db.session.get(UserXuiClient, mapping_id)
    return jsonify({
        'success': True,
        'message': '入站节点已创建并挂到用户',
        'inbound': {key: value for key, value in created_inbound.items() if not key.startswith('_')},
        'client': _serialize_user_xui_client(mapping)
    })


@app.route('/api/users/<int:user_id>/xui-clients/sync', methods=['POST'])
@login_required
def sync_user_xui_clients(user_id):
    user = db.get_or_404(User, user_id)
    _sync_user_xui_clients(user)
    db.session.commit()
    return jsonify({
        'success': True,
        'clients': [_serialize_user_xui_client(item) for item in user.xui_clients]
    })


def _normalize_subscription_endpoint_override(data):
    host = (data.get('subscription_host', data.get('host', '')) or '').strip()
    if len(host) > 255:
        raise XuiApiError('订阅地址不能超过 255 个字符', 400)
    if host and re.search(r'\s', host):
        raise XuiApiError('订阅地址不能包含空格', 400)
    if host and (re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*://', host) or any(ch in host for ch in '/?#')):
        raise XuiApiError('订阅地址只填写 IP 或域名，不需要协议和路径', 400)

    raw_port = data.get('subscription_port', data.get('port', 0))
    if raw_port in (None, ''):
        port = 0
    else:
        try:
            port = int(raw_port)
        except (TypeError, ValueError):
            raise XuiApiError('订阅端口必须是数字', 400)
        if port != 0 and not (1 <= port <= 65535):
            raise XuiApiError('订阅端口必须在 1-65535 之间', 400)

    return host, port


@app.route('/api/users/<int:user_id>/xui-clients/<int:mapping_id>/subscription-endpoint', methods=['PUT'])
@login_required
def update_user_xui_subscription_endpoint(user_id, mapping_id):
    user = db.get_or_404(User, user_id)
    mapping = UserXuiClient.query.filter_by(id=mapping_id, user_id=user.id).first_or_404()
    data = _json_body()

    try:
        host, port = _normalize_subscription_endpoint_override(data)
        mapping.subscription_host = host
        mapping.subscription_port = port
        mapping.updated_at = datetime.utcnow()
        db.session.commit()
        return jsonify({
            'success': True,
            'client': _serialize_user_xui_client(mapping)
        })
    except XuiApiError as e:
        db.session.rollback()
        return _xui_error_response(e)


@app.route('/api/users/<int:user_id>/xui-clients/<int:mapping_id>', methods=['PUT', 'DELETE'])
@login_required
def update_user_xui_client(user_id, mapping_id):
    user = db.get_or_404(User, user_id)
    mapping = UserXuiClient.query.filter_by(id=mapping_id, user_id=user.id).first_or_404()
    encoded_email = quote_plus(mapping.client_email)

    if request.method == 'DELETE':
        force = _request_force_flag()
        backend_id, email = mapping.backend_id, mapping.client_email
        db.session.rollback()
        ok, error = _delete_remote_xui_client(backend_id, email)
        if not ok and not force:
            return _xui_error_response(error)
        mapping = UserXuiClient.query.filter_by(id=mapping_id, user_id=user_id).first()
        if mapping is not None:
            # 已计入用户账本的流量保留，删除绑定不会清零用户已用流量。
            db.session.delete(mapping)
            db.session.commit()
        response = {'success': True}
        if not ok:
            response['warning'] = f'3x-ui 客户端删除失败（{error.message}），已按强制删除移除本地绑定，请到面板手动清理'
        return jsonify(response)

    try:
        data = _json_body()
        display_name = None
        if 'display_name' in data:
            display_name = (data.get('display_name') or '').strip() if isinstance(data.get('display_name'), (str, type(None))) else None
            if display_name is None:
                raise XuiApiError('显示名称必须是字符串', 400)
            if display_name and _unique_mapping_display_name(user, display_name, exclude_mapping_id=mapping.id) != display_name:
                raise XuiApiError(f'该用户已有名为“{display_name}”的节点，请换一个名称', 400)

        desired_enabled = _parse_bool(
            data.get('enable'),
            mapping.desired_enabled if mapping.desired_enabled is not None else bool(mapping.enabled)
        )
        allowed = bool(user.enabled) and _user_within_quota(user)
        raw_inbound = _safe_json_loads(mapping.raw_inbound, {})
        inbound_for_credentials = {
            'protocol': mapping.inbound_protocol,
            'settings': _safe_json_loads(raw_inbound.get('settings'), {})
        }
        backend_id, inbound_id, client_email, current_sub_id = (
            mapping.backend_id, mapping.inbound_id, mapping.client_email, mapping.sub_id)
        db.session.rollback()

        current_data = _xui_request('GET', f'/panel/api/clients/get/{encoded_email}', config_id=backend_id)
        current_obj = _xui_obj(current_data) or {}
        current_client = current_obj.get('client') if isinstance(current_obj, dict) else {}
        remote_inbound = _xui_fetch_inbound_by_id(backend_id, inbound_id)
        if remote_inbound and (
            _xui_find_inbound_client(remote_inbound, client_email)
            or not _xui_find_inbound_client(inbound_for_credentials, client_email)
        ):
            inbound_for_credentials = remote_inbound

        applied_enable = desired_enabled and allowed
        payload_data = {**data, 'email': client_email, 'enable': applied_enable}
        if not payload_data.get('sub_id') and current_sub_id:
            payload_data['sub_id'] = current_sub_id
        payload = _build_client_payload(payload_data, current_client if isinstance(current_client, dict) else {})
        _ensure_xui_client_credentials(payload, inbound_for_credentials)
        _xui_request('POST', f'/panel/api/clients/update/{encoded_email}', json_body=payload, config_id=backend_id)

        mapping = UserXuiClient.query.filter_by(id=mapping_id, user_id=user_id).first_or_404()
        # 期望状态已下发则清空；因用户被禁用/超额而未能启用时保留，待恢复后由同步重新启用。
        mapping.desired_enabled = desired_enabled if desired_enabled != applied_enable else None
        if display_name:
            mapping.display_name = display_name
        _cache_user_xui_mapping(mapping, inbound=remote_inbound, client=_normalize_xui_client({
            **payload, 'traffic': {'up': mapping.last_seen_up or 0, 'down': mapping.last_seen_down or 0}
        }))
        db.session.commit()
        return jsonify({'success': True, 'client': _serialize_user_xui_client(mapping)})
    except XuiApiError as e:
        db.session.rollback()
        return _xui_error_response(e)


@app.route('/api/users/<int:user_id>/nodes', methods=['GET', 'POST'])
@login_required
def manage_user_nodes(user_id):
    """Manage nodes directly assigned to a user, including per-node limits."""
    user = db.get_or_404(User, user_id)

    if request.method == 'GET':
        assignments = sorted(
            user.node_assignments,
            key=lambda item: (
                item.node.order if item.node and item.node.order is not None else 0,
                item.node_id
            )
        )
        return jsonify([_serialize_user_node_assignment(assignment) for assignment in assignments])

    data = _json_body()
    raw_assignments = data.get('assignments')
    if raw_assignments is None and 'node_ids' in data:
        raw_assignments = [{'node_id': node_id} for node_id in data.get('node_ids') or []]
    if not isinstance(raw_assignments, list):
        return jsonify({'success': False, 'message': 'assignments 必须是数组'}), 400

    normalized = []
    seen_node_ids = set()
    try:
        for item in raw_assignments:
            if not isinstance(item, dict):
                return jsonify({'success': False, 'message': '节点配置格式不正确'}), 400
            node_id = int(item.get('node_id') or 0)
            if node_id <= 0 or node_id in seen_node_ids:
                continue
            seen_node_ids.add(node_id)
            traffic_used = None
            if 'traffic_used_gb' in item:
                traffic_used = _gb_to_bytes(item.get('traffic_used_gb'), 0)
            elif 'traffic_used' in item:
                traffic_used = int(item.get('traffic_used') or 0)
            normalized.append({
                'node_id': node_id,
                'traffic_limit': _gb_to_bytes(item.get('traffic_limit_gb'), item.get('traffic_limit') or 0),
                'traffic_used': max(0, traffic_used) if traffic_used is not None else None,
                'expiry_time': _coerce_ms_timestamp(item.get('expiry_time'), 0)
            })
    except (TypeError, ValueError):
        return jsonify({'success': False, 'message': '节点 ID 必须是数字'}), 400
    except XuiApiError as e:
        return jsonify({'success': False, 'message': e.message}), 400

    if normalized:
        found_node_ids = {
            node.id for node in Node.query.filter(Node.id.in_([item['node_id'] for item in normalized])).all()
        }
        missing_node_ids = sorted(seen_node_ids - found_node_ids)
        if missing_node_ids:
            return jsonify({
                'success': False,
                'message': f'节点不存在: {", ".join(map(str, missing_node_ids))}'
            }), 400

    existing_usage = {
        assignment.node_id: assignment.traffic_used or 0
        for assignment in UserNode.query.filter_by(user_id=user.id).all()
    }
    UserNode.query.filter_by(user_id=user.id).delete(synchronize_session=False)
    db.session.flush()

    usage_delta = 0
    for item in normalized:
        traffic_used = (
            item['traffic_used']
            if item['traffic_used'] is not None
            else existing_usage.get(item['node_id'], 0)
        )
        usage_delta += int(traffic_used or 0) - int(existing_usage.get(item['node_id'], 0) or 0)
        db.session.add(UserNode(
            user_id=user.id,
            node_id=item['node_id'],
            traffic_limit=item['traffic_limit'],
            traffic_used=traffic_used,
            expiry_time=item['expiry_time']
        ))

    # 账本：只计入手工修改的差额；移除节点分配不会扣减已经发生的用量。
    _adjust_user_traffic(user, usage_delta)
    db.session.commit()

    return jsonify({'success': True, 'count': len(normalized)})


@app.route('/api/users/<int:user_id>/nodes/create', methods=['POST'])
@login_required
def create_user_node(user_id):
    """Create a node from the user modal and assign it to this user."""
    user = db.get_or_404(User, user_id)
    data = _json_body()

    try:
        proxy = _parse_node_config_input(data.get('url'))
        node = _create_node_from_proxy(proxy, data.get('name') or None, None)
        db.session.flush()

        assignment = UserNode(
            user_id=user.id,
            node_id=node.id,
            traffic_limit=_gb_to_bytes(data.get('traffic_limit_gb'), 0),
            traffic_used=_gb_to_bytes(data.get('traffic_used_gb'), 0),
            expiry_time=_coerce_ms_timestamp(data.get('expiry_time'), 0)
        )
        db.session.add(assignment)
        _adjust_user_traffic(user, assignment.traffic_used or 0)
        db.session.commit()
    except XuiApiError as e:
        db.session.rollback()
        return jsonify({'success': False, 'message': e.message}), e.status_code
    except Exception:
        db.session.rollback()
        return _internal_error_response('创建节点失败，请查看服务日志', 'create user node failed')

    return jsonify({
        'success': True,
        'node': {
            'id': node.id,
            'name': node.name,
            'protocol': node.protocol,
            'subscription_name': '手动添加'
        },
        'assignment': _serialize_user_node_assignment(assignment)
    })


@app.route('/api/users/<int:user_id>/subscriptions', methods=['GET', 'POST'])
@login_required
def manage_user_subscriptions(user_id):
    """获取或设置用户的订阅"""
    user = db.get_or_404(User, user_id)

    if request.method == 'GET':
        return jsonify([{
            'id': s.id,
            'name': s.name,
            'enabled': bool(s.enabled) if s.enabled is not None else True,
            'subscription_token': s.subscription_token,
            'node_count': len(s.nodes),
            'created_at': s.created_at.strftime('%Y-%m-%d %H:%M:%S') if s.created_at else None
        } for s in user.subscriptions])

    data = _json_body()
    subscription_ids = _id_list(data.get('subscription_ids'), 'subscription_ids')
    user.subscriptions = Subscription.query.filter(Subscription.id.in_(subscription_ids)).all() if subscription_ids else []
    db.session.commit()

    return jsonify({'success': True, 'count': len(user.subscriptions)})


@app.route('/api/users/<int:user_id>/regenerate-token', methods=['POST'])
@login_required
def regenerate_user_token(user_id):
    """重新生成用户订阅令牌"""
    user = db.get_or_404(User, user_id)
    user.subscription_token = secrets.token_urlsafe(32)
    user.legacy_slug_enabled = False
    db.session.commit()

    return jsonify({'success': True, 'token': user.subscription_token})


# ============ 订阅接口 ============

def _sort_nodes_for_output(nodes):
    return sorted(nodes, key=lambda n: (n.order if n.order is not None else 0, n.id))


def _collect_user_subscription_sources(user):
    """Clash 与 Shadowrocket 共用：用户可见的节点（订阅分组 + 直接分配，去重排序）与 3x-ui 节点。"""
    nodes = []
    for subscription in user.subscriptions:
        nodes.extend(subscription.nodes)
    nodes.extend(assignment.node for assignment in _active_user_node_assignments(user) if assignment.node)
    nodes = _sort_nodes_for_output(_dedupe_nodes(nodes))
    return nodes, _build_xui_subscription_proxies(user)


def _template_content_for(entity):
    if not entity.template_id:
        return None
    template = db.session.get(Template, entity.template_id)
    return template.content if template else None


def _load_subscription_user(token):
    user = _subscription_by_credential(User, token)
    if not user or not user.enabled:
        return None, ("Invalid subscription", 404)
    if not _user_within_quota(user):
        return None, ("Traffic limit exceeded", 403)
    return user, None


@app.route('/sub/user/<token>')
def user_subscription(token):
    """用户订阅接口（支持自定义后缀和系统token）"""
    started_at = time.perf_counter()
    build_version = _current_subscription_cache_version()

    user, error = _load_subscription_user(token)
    if error:
        return error

    use_subscription_cache = not bool(user.node_assignments or user.xui_clients)
    if use_subscription_cache:
        cache_entry = _get_subscription_cache('user', user.id)
        if cache_entry:
            _log_subscription_timing('user', user.username, 'HIT', cache_entry.get('stats', {}), started_at)
            return _make_subscription_response(cache_entry, 'HIT')

    collect_start = time.perf_counter()
    all_nodes, xui_proxies = _collect_user_subscription_sources(user)
    collect_ms = (time.perf_counter() - collect_start) * 1000

    if not all_nodes and not xui_proxies:
        return "No nodes available", 404

    cache_entry = _build_subscription_cache_entry(
        'user',
        user.id,
        user.username,
        f'clash_{user.username}.yaml',
        all_nodes,
        f"🚀 {user.username} 专属",
        _template_content_for(user),
        subscription_userinfo=_user_subscription_userinfo(user),
        extra_proxies=xui_proxies,
        store=use_subscription_cache,
        build_version=build_version
    )
    cache_entry['stats']['collect_ms'] = collect_ms
    _log_subscription_timing('user', user.username, 'MISS', cache_entry['stats'], started_at)

    return _make_subscription_response(cache_entry, 'MISS')


@app.route('/sub/user/<token>/shadowrocket')
def user_shadowrocket_subscription(token):
    """用户 Shadowrocket 订阅接口（Base64 编码的标准分享链接列表）。"""
    started_at = time.perf_counter()
    build_version = _current_subscription_cache_version()

    user, error = _load_subscription_user(token)
    if error:
        return error

    use_subscription_cache = not bool(user.node_assignments or user.xui_clients)
    if use_subscription_cache:
        cache_entry = _get_subscription_cache('shadowrocket-user', user.id)
        if cache_entry:
            _log_subscription_timing('shadowrocket-user', user.username, 'HIT',
                                     cache_entry.get('stats', {}), started_at)
            return _make_shadowrocket_subscription_response(cache_entry, 'HIT')

    collect_start = time.perf_counter()
    all_nodes, xui_proxies = _collect_user_subscription_sources(user)
    # 与 Clash 订阅使用同一套命名（重名节点加后缀），保证两种格式节点名一致。
    proxy_configs = _append_extra_proxies(_build_proxy_configs_with_chain_dependencies(all_nodes), xui_proxies)
    collect_ms = (time.perf_counter() - collect_start) * 1000

    if not proxy_configs:
        return "No nodes available", 404

    generate_start = time.perf_counter()
    body, node_count, skipped_count = _build_shadowrocket_subscription_body(proxy_configs)
    generate_ms = (time.perf_counter() - generate_start) * 1000
    if not node_count:
        return "No Shadowrocket-compatible nodes available", 404

    cache_entry = {
        'body': body,
        'etag': hashlib.sha256(body).hexdigest(),
        'filename': f'shadowrocket_{user.username}.txt',
        'name': user.username,
        'yaml_bytes': len(body),
        'shadowrocket_node_count': node_count,
        'shadowrocket_skipped_count': skipped_count,
        'subscription_userinfo': _user_subscription_userinfo(user),
        'stats': {
            'node_count': len(all_nodes),
            'extra_proxy_count': len(xui_proxies),
            'proxy_count': node_count,
            'yaml_bytes': len(body),
            'collect_ms': collect_ms,
            'deps_ms': 0,
            'generate_ms': generate_ms,
            'yaml_ms': 0,
        }
    }

    if use_subscription_cache:
        cache_entry = _store_subscription_cache('shadowrocket-user', user.id, cache_entry, build_version)
    else:
        cache_entry['version'] = build_version

    _log_subscription_timing('shadowrocket-user', user.username, 'MISS', cache_entry['stats'], started_at)
    return _make_shadowrocket_subscription_response(cache_entry, 'MISS')


@app.route('/sub/subscription/<token>')
def subscription_access(token):
    """订阅分组访问接口（支持自定义后缀和系统token）"""
    started_at = time.perf_counter()
    build_version = _current_subscription_cache_version()

    subscription = _subscription_by_credential(Subscription, token)
    if not subscription or subscription.enabled is False:
        return "Invalid subscription", 404

    cache_entry = _get_subscription_cache('subscription', subscription.id)
    if cache_entry:
        _log_subscription_timing('subscription', subscription.name, 'HIT', cache_entry.get('stats', {}), started_at)
        return _make_subscription_response(cache_entry, 'HIT')

    if not subscription.nodes:
        return "No nodes available", 404

    collect_start = time.perf_counter()
    sorted_nodes = _sort_nodes_for_output(subscription.nodes)
    collect_ms = (time.perf_counter() - collect_start) * 1000

    cache_entry = _build_subscription_cache_entry(
        'subscription',
        subscription.id,
        subscription.name,
        f'clash_{subscription.name}.yaml',
        sorted_nodes,
        f"📡 {subscription.name}",
        _template_content_for(subscription),
        build_version=build_version
    )
    cache_entry['stats']['collect_ms'] = collect_ms
    _log_subscription_timing('subscription', subscription.name, 'MISS', cache_entry['stats'], started_at)

    return _make_subscription_response(cache_entry, 'MISS')


# ============ 模板管理 API ============

def _validate_template_content(content):
    """模板必须是 YAML 映射（顶层是键值对象），否则生成订阅时会出错。"""
    if not isinstance(content, str) or not content.strip():
        raise ApiError('模板内容不能为空', 400)
    try:
        parsed = yaml.safe_load(content)
    except yaml.YAMLError as e:
        raise ApiError(f'YAML格式错误: {e}', 400)
    if not isinstance(parsed, dict):
        raise ApiError('模板内容必须是 YAML 映射（键值对象），不能是列表或纯文本', 400)
    if 'proxy-groups' in parsed and not isinstance(parsed.get('proxy-groups'), list):
        raise ApiError('模板中的 proxy-groups 必须是列表', 400)
    if 'rules' in parsed and parsed.get('rules') is not None and not isinstance(parsed.get('rules'), list):
        raise ApiError('模板中的 rules 必须是列表', 400)
    return parsed


@app.route('/api/templates', methods=['GET', 'POST'])
@login_required
def manage_templates():
    """获取或创建模板"""
    if request.method == 'GET':
        templates = Template.query.options(
            selectinload(Template.subscriptions), selectinload(Template.users)
        ).order_by(Template.id).all()
        return jsonify([{
            'id': t.id,
            'name': t.name,
            'description': t.description,
            'is_default': t.is_default,
            'created_at': t.created_at.strftime('%Y-%m-%d %H:%M:%S') if t.created_at else None,
            'usage_count': len(t.subscriptions) + len(t.users)
        } for t in templates])

    data = _json_body()
    name = data.get('name')
    description = data.get('description', '')
    content = data.get('content')

    if not isinstance(name, str) or not name.strip() or not content:
        return jsonify({'success': False, 'message': '模板名称和内容不能为空'}), 400
    _validate_template_content(content)

    template = Template(
        name=name.strip(),
        description=description if isinstance(description, str) else '',
        content=content,
        is_default=False
    )

    db.session.add(template)
    db.session.commit()

    return jsonify({'success': True, 'id': template.id})


@app.route('/api/templates/<int:template_id>', methods=['GET', 'PUT', 'DELETE'])
@login_required
def manage_template(template_id):
    """获取、更新或删除模板"""
    template = db.get_or_404(Template, template_id)

    if request.method == 'GET':
        return jsonify({
            'id': template.id,
            'name': template.name,
            'description': template.description,
            'content': template.content,
            'is_default': template.is_default,
            'created_at': template.created_at.strftime('%Y-%m-%d %H:%M:%S') if template.created_at else None
        })

    if request.method == 'PUT':
        data = _json_body()
        if 'name' in data:
            if not isinstance(data['name'], str) or not data['name'].strip():
                return jsonify({'success': False, 'message': '模板名称不能为空'}), 400
            template.name = data['name'].strip()
        if 'description' in data:
            template.description = data['description'] if isinstance(data['description'], str) else ''
        if 'content' in data:
            _validate_template_content(data['content'])
            template.content = data['content']

        db.session.commit()
        return jsonify({'success': True})

    if template.subscriptions or template.users:
        return jsonify({
            'success': False,
            'message': f'此模板正在被 {len(template.subscriptions) + len(template.users)} 个订阅/用户使用，无法删除'
        }), 400

    db.session.delete(template)
    db.session.commit()
    return jsonify({'success': True})


@app.route('/api/templates/<int:template_id>/set-default', methods=['POST'])
@login_required
def set_default_template(template_id):
    """设置默认模板"""
    template = db.get_or_404(Template, template_id)
    Template.query.update({'is_default': False})
    template.is_default = True
    db.session.commit()
    return jsonify({'success': True})


@app.route('/api/templates/import', methods=['POST'])
@login_required
def import_template():
    """从YAML配置文件导入模板"""
    data = _json_body()
    name = data.get('name')
    description = data.get('description', '')
    yaml_content = data.get('content')

    if not isinstance(name, str) or not name.strip() or not yaml_content:
        return jsonify({'success': False, 'message': '模板名称和内容不能为空'}), 400

    config = _validate_template_content(yaml_content)

    proxies = config.get('proxies') if isinstance(config.get('proxies'), list) else []
    node_names = {proxy['name'] for proxy in proxies if isinstance(proxy, dict) and isinstance(proxy.get('name'), str)}

    special_policies = {'DIRECT', 'REJECT', 'PASS', 'COMPATIBLE'}
    proxy_groups = config.get('proxy-groups') or []
    group_names = {group['name'] for group in proxy_groups if isinstance(group, dict) and 'name' in group}

    processed_groups = []
    for group in proxy_groups:
        if not isinstance(group, dict):
            continue
        processed_group = group.copy()
        if 'proxies' in processed_group:
            group_proxies = processed_group['proxies'] if isinstance(processed_group['proxies'], list) else []
            # 保留特殊策略和策略组引用；具体节点统一由 PROXY_NODES 占位符替代
            new_proxies = [proxy for proxy in group_proxies
                           if isinstance(proxy, str) and (proxy in special_policies or proxy in group_names)]
            new_proxies.append('PROXY_NODES')
            processed_group['proxies'] = new_proxies
        processed_groups.append(processed_group)

    new_config = {}
    for key, value in config.items():
        if key == 'proxies':
            new_config[key] = []
        elif key == 'proxy-groups':
            new_config[key] = processed_groups
        else:
            new_config[key] = value

    try:
        template_content = yaml.dump(
            new_config,
            Dumper=YamlDumper,
            default_flow_style=False,
            allow_unicode=True,
            sort_keys=False
        )
    except yaml.YAMLError:
        return _internal_error_response('导入失败：无法生成模板内容', 'template import dump failed')

    template = Template(
        name=name.strip(),
        description=description if isinstance(description, str) else '',
        content=template_content,
        is_default=False
    )
    db.session.add(template)
    db.session.commit()

    return jsonify({
        'success': True,
        'id': template.id,
        'replaced_nodes': len(node_names)
    })


# ============ 3x-ui 后端对接 API ============

@app.route('/api/xui/settings', methods=['GET', 'POST'])
@login_required
def xui_settings():
    """兼容旧前端的单后端入口：读取或保存第一条 3x-ui 后端配置。"""
    config = _get_xui_config(create_default=True)

    if request.method == 'GET':
        return jsonify(config.to_public_dict())

    data = _json_body()
    try:
        data.setdefault('name', config.name or '默认后端')
        _apply_xui_config_data(config, data)
    except XuiApiError as e:
        return _xui_error_response(e)

    db.session.commit()
    return jsonify({'success': True, 'settings': config.to_public_dict()})


@app.route('/api/xui/backends', methods=['GET', 'POST'])
@login_required
def xui_backends():
    """获取或新增 3x-ui 后端配置"""
    if request.method == 'GET':
        backends = XuiConfig.query.order_by(XuiConfig.id.asc()).all()
        return jsonify({
            'success': True,
            'backends': [backend.to_public_dict() for backend in backends]
        })

    data = _json_body()
    backend = XuiConfig(name=(data.get('name') or '').strip() or '新后端')
    try:
        _apply_xui_config_data(backend, data)
    except XuiApiError as e:
        return _xui_error_response(e)

    db.session.add(backend)
    db.session.commit()
    return jsonify({'success': True, 'backend': backend.to_public_dict()})


@app.route('/api/xui/backends/test-draft', methods=['POST'])
@login_required
def xui_backend_test_draft():
    """测试尚未保存的 3x-ui 后端配置。

    只有面板地址与已保存配置一致时才复用已保存的密码/Token；地址变化时必须在请求中重新提供，
    防止把已保存凭据发送到任意地址。
    """
    data = _json_body()
    backend_id = data.get('backend_id')
    existing = None
    if backend_id:
        try:
            existing = _get_xui_config(backend_id)
        except XuiApiError as e:
            return _xui_error_response(e)

    reuse_secrets = bool(existing) and (
        'base_url' not in data
        or _normalize_xui_base_url(data.get('base_url')) == _normalize_xui_base_url(existing.base_url)
    )
    backend = XuiConfig(
        name=(existing.name if existing else '测试后端'),
        base_url=(existing.base_url if existing else ''),
        auth_mode=(existing.auth_mode if existing else 'token'),
        username=(existing.username if existing else ''),
        password=(existing.password if reuse_secrets else None),
        api_token=(existing.api_token if reuse_secrets else None),
        verify_ssl=(existing.verify_ssl if existing else True),
        timeout=(existing.timeout if existing else 15)
    )

    try:
        _apply_xui_config_data(backend, data)
        status_data = _xui_request_with_config(backend, 'GET', '/panel/api/server/status')
        return jsonify({
            'success': True,
            'online': True,
            'message': '连接成功',
            'status': _xui_obj(status_data)
        })
    except XuiApiError as e:
        return jsonify({
            'success': False,
            'online': False,
            'message': e.message if reuse_secrets or not existing or 'base_url' not in data
            else f'{e.message}（面板地址已修改，请重新填写密码或 API Token）',
            'payload': e.payload
        }), 200
    finally:
        # 草稿对象不应被写入数据库
        if backend in db.session:
            db.session.expunge(backend)


@app.route('/api/xui/backends/<int:backend_id>', methods=['GET', 'PUT', 'DELETE'])
@login_required
def xui_backend_detail(backend_id):
    """获取、修改或删除一个 3x-ui 后端配置"""
    try:
        backend = _get_xui_config(backend_id)
    except XuiApiError as e:
        return _xui_error_response(e)

    if request.method == 'GET':
        return jsonify({'success': True, 'backend': backend.to_public_dict()})

    if request.method == 'DELETE':
        if UserXuiClient.query.filter_by(backend_id=backend.id).first():
            return jsonify({'success': False, 'message': '请先移除该后端关联的用户客户端'}), 409
        deleted_id = backend.id
        db.session.delete(backend)
        db.session.commit()
        with _xui_session_lock:
            stale_keys = [key for key in _xui_session_cache if key[0] == deleted_id]
        for key in stale_keys:
            _xui_drop_cached_session(key)
        return jsonify({'success': True})

    data = _json_body()
    try:
        _apply_xui_config_data(backend, data)
    except XuiApiError as e:
        return _xui_error_response(e)

    db.session.commit()
    return jsonify({'success': True, 'backend': backend.to_public_dict()})


@app.route('/api/xui/backends/<int:backend_id>/test', methods=['POST'])
@login_required
def xui_backend_test_connection(backend_id):
    """测试指定 3x-ui 后端连接"""
    try:
        data = _xui_request('GET', '/panel/api/server/status', config_id=backend_id)
        status = _xui_obj(data)
        backend = _get_xui_config(backend_id)
        return jsonify({
            'success': True,
            'online': True,
            'message': '连接成功',
            'backend': backend.to_public_dict(),
            'status': status
        })
    except XuiApiError as e:
        return jsonify({
            'success': False,
            'online': False,
            'message': e.message,
            'payload': e.payload
        }), 200


@app.route('/api/xui/test', methods=['POST'])
@login_required
def xui_test_connection():
    """测试 3x-ui 连接"""
    try:
        backend_id = _get_xui_backend_id(_json_body())
        data = _xui_request('GET', '/panel/api/server/status', config_id=backend_id)
        status = _xui_obj(data)
        return jsonify({
            'success': True,
            'online': True,
            'message': '连接成功',
            'status': status
        })
    except XuiApiError as e:
        return jsonify({
            'success': False,
            'online': False,
            'message': e.message,
            'payload': e.payload
        }), 200


@app.route('/api/xui/server/status', methods=['GET'])
@login_required
def xui_server_status():
    """获取 3x-ui 服务器状态"""
    try:
        backend_id = _get_xui_backend_id()
        data = _xui_request('GET', '/panel/api/server/status', config_id=backend_id)
        status = _xui_obj(data) or {}
        backend = _get_xui_config(backend_id)
        return jsonify({
            'success': True,
            'online': True,
            'backend': backend.to_public_dict(),
            'status': status,
            'cpu': status.get('cpu'),
            'load': status.get('load') or {},
            'memory': status.get('mem') or {},
            'swap': status.get('swap') or {},
            'disk': status.get('disk') or {},
            'xray': status.get('xray') or {},
            'tcpCount': status.get('tcpCount')
        })
    except XuiApiError as e:
        return jsonify({
            'success': False,
            'online': False,
            'message': e.message,
            'payload': e.payload
        }), 200


@app.route('/api/xui/server/web-cert-files', methods=['GET'])
@login_required
def xui_server_web_cert_files():
    """获取 3x-ui 面板 Web 证书文件路径。"""
    try:
        backend_id = _get_xui_backend_id()
        data = _xui_request('GET', '/panel/api/server/getWebCertFiles', config_id=backend_id)
        return jsonify({
            'success': True,
            'cert': _xui_obj(data) or {},
            'payload': data
        })
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/server/ech-cert', methods=['POST'])
@login_required
def xui_server_ech_cert():
    """向 3x-ui 请求生成 ECH 证书配置。"""
    try:
        request_data = _json_body()
        backend_id = _get_xui_backend_id(request_data)
        sni = (request_data.get('sni') or request_data.get('serverName') or '').strip()
        if not sni:
            raise XuiApiError('请先填写 SNI', 400)
        data = _xui_request(
            'POST',
            '/panel/api/server/getNewEchCert',
            json_body={'sni': sni, 'serverName': sni, 'domain': sni},
            config_id=backend_id
        )
        return jsonify({
            'success': True,
            'cert': _xui_obj(data) or {},
            'payload': data
        })
    except XuiApiError as e:
        return _xui_error_response(e)


def _xui_server_helper(endpoint, response_key='obj'):
    backend_id = _get_xui_backend_id()
    data = _xui_request('GET', endpoint, config_id=backend_id)
    return jsonify({
        'success': True,
        response_key: _xui_obj(data) or {},
        'payload': data
    })


@app.route('/api/xui/server/x25519-cert', methods=['GET'])
@login_required
def xui_server_x25519_cert():
    """Proxy 3x-ui Reality X25519 keypair generation."""
    try:
        return _xui_server_helper('/panel/api/server/getNewX25519Cert', 'cert')
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/server/mldsa65', methods=['GET'])
@login_required
def xui_server_mldsa65():
    """Proxy 3x-ui ML-DSA-65 seed generation."""
    try:
        return _xui_server_helper('/panel/api/server/getNewmldsa65', 'seed')
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/server/mlkem768', methods=['GET'])
@login_required
def xui_server_mlkem768():
    """Proxy 3x-ui ML-KEM-768 keypair generation."""
    try:
        return _xui_server_helper('/panel/api/server/getNewmlkem768', 'kem')
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/server/vless-auth', methods=['GET'])
@login_required
def xui_server_vless_auth():
    """Proxy 3x-ui VLESS encryption/auth option generation."""
    try:
        return _xui_server_helper('/panel/api/server/getNewVlessEnc', 'auth')
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/inbounds', methods=['GET', 'POST'])
@login_required
def xui_inbounds():
    """查看或新建 3x-ui 入站节点"""
    try:
        request_data = _json_body()
        backend_id = _get_xui_backend_id(request_data)
        if request.method == 'GET':
            data = _xui_request('GET', '/panel/api/inbounds/list', config_id=backend_id)
            inbounds = _xui_obj(data) or []
            return jsonify({
                'success': True,
                'backend': _get_xui_config(backend_id).to_public_dict(),
                'inbounds': [_normalize_xui_inbound(item) for item in inbounds]
            })

        payload = _build_inbound_payload(request_data)
        data = _xui_request('POST', '/panel/api/inbounds/add', json_body=payload, config_id=backend_id)
        return jsonify({'success': True, 'message': _xui_message(data, '入站节点已创建'), 'payload': data})
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/inbounds/<int:inbound_id>', methods=['GET', 'PUT', 'DELETE'])
@login_required
def xui_inbound_detail(inbound_id):
    """获取、修改或删除 3x-ui 入站节点"""
    try:
        request_data = _json_body()
        backend_id = _get_xui_backend_id(request_data)
        if request.method == 'GET':
            data = _xui_request('GET', f'/panel/api/inbounds/get/{inbound_id}', config_id=backend_id)
            inbound = _xui_obj(data) or {}
            return jsonify({'success': True, 'inbound': _normalize_xui_inbound(inbound)})

        if request.method == 'DELETE':
            if backend_id is None:
                raise XuiApiError('删除入站必须指定 backend_id，避免误删其他后端的同号入站', 400)
            _require_xui_config(backend_id)
            db.session.rollback()
            data = _xui_request('POST', f'/panel/api/inbounds/del/{inbound_id}', config_id=backend_id)
            affected_mappings = UserXuiClient.query.filter_by(
                backend_id=backend_id,
                inbound_id=inbound_id
            ).all()
            # 已计入账本的用户流量保留，不随入站删除清零。
            for item in affected_mappings:
                db.session.delete(item)
            db.session.commit()
            return jsonify({
                'success': True,
                'message': _xui_message(data, '入站节点已删除'),
                'payload': data,
                'deleted_mappings': len(affected_mappings)
            })

        current_data = _xui_request('GET', f'/panel/api/inbounds/get/{inbound_id}', config_id=backend_id)
        current = _xui_obj(current_data) or {}
        payload = _build_inbound_payload(request_data, current)
        data = _xui_request('POST', f'/panel/api/inbounds/update/{inbound_id}', json_body=payload, config_id=backend_id)
        return jsonify({'success': True, 'message': _xui_message(data, '入站节点已更新'), 'payload': data})
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/clients', methods=['GET', 'POST'])
@login_required
def xui_clients():
    """查看或新建 3x-ui 客户端"""
    try:
        request_data = _json_body()
        backend_id = _get_xui_backend_id(request_data)
        if request.method == 'GET':
            inbounds_data = _xui_request('GET', '/panel/api/inbounds/options', config_id=backend_id)
            inbound_options = _xui_obj(inbounds_data)
            if not isinstance(inbound_options, list):
                raise XuiApiError('3x-ui 入站列表返回格式无效', 502)
            inbound_map = {item.get('id'): item for item in inbound_options if isinstance(item, dict)}

            clients_data = _xui_request('GET', '/panel/api/clients/list', config_id=backend_id)
            clients = _xui_obj(clients_data)
            if not isinstance(clients, list):
                raise XuiApiError('3x-ui 客户端列表返回格式无效', 502)

            online_emails = set()
            try:
                online_data = _xui_request('POST', '/panel/api/clients/onlines', config_id=backend_id)
                online_obj = _xui_obj(online_data) or []
                if isinstance(online_obj, list):
                    online_emails = set(str(email) for email in online_obj)
            except XuiApiError:
                online_emails = set()

            return jsonify({
                'success': True,
                'backend': _get_xui_config(backend_id).to_public_dict(),
                'clients': [_normalize_xui_client(item, inbound_map, online_emails) for item in clients],
                'inbounds': [_normalize_xui_inbound(item) for item in inbound_options]
            })

        inbound_ids = request_data.get('inbound_ids') or []
        if not inbound_ids:
            raise XuiApiError('请至少选择一个入站节点', 400)

        payload = {
            'client': _build_client_payload(request_data),
            'inboundIds': [int(inbound_id) for inbound_id in inbound_ids]
        }
        response_data = _xui_request('POST', '/panel/api/clients/add', json_body=payload, config_id=backend_id)
        return jsonify({'success': True, 'message': _xui_message(response_data, '客户端已创建'), 'payload': response_data})
    except XuiApiError as e:
        return _xui_error_response(e)


@app.route('/api/xui/clients/<path:email>', methods=['GET', 'PUT', 'DELETE'])
@login_required
def xui_client_detail(email):
    """获取、修改或删除 3x-ui 客户端；受 ClashShare 管理的客户端同步更新本地映射。"""
    encoded_email = quote_plus(email)

    try:
        request_data = _json_body() if request.method != 'GET' else {}
        backend_id = _require_xui_config(_get_xui_backend_id(request_data)).id
        if request.method == 'GET':
            data = _xui_request('GET', f'/panel/api/clients/get/{encoded_email}', config_id=backend_id)
            return jsonify({'success': True, 'client': _xui_obj(data)})

        managed = UserXuiClient.query.filter_by(backend_id=backend_id, client_email=email).first()
        managed_id = managed.id if managed else None
        db.session.rollback()

        if request.method == 'DELETE':
            ok, error = _delete_remote_xui_client(backend_id, email)
            if not ok:
                return _xui_error_response(error)
            deleted_mappings = 0
            if managed_id:
                mapping = db.session.get(UserXuiClient, managed_id)
                if mapping is not None:
                    db.session.delete(mapping)
                    db.session.commit()
                    deleted_mappings = 1
            return jsonify({'success': True, 'message': '客户端已删除', 'deleted_mappings': deleted_mappings})

        if managed_id and request_data.get('email') not in (None, '', email):
            raise XuiApiError('该客户端由 ClashShare 用户绑定管理，不能修改 Email', 400)

        current_data = _xui_request('GET', f'/panel/api/clients/get/{encoded_email}', config_id=backend_id)
        current_obj = _xui_obj(current_data) or {}
        current_client = current_obj.get('client') if isinstance(current_obj, dict) else {}
        payload = _build_client_payload(request_data, current_client if isinstance(current_client, dict) else {})
        response_data = _xui_request('POST', f'/panel/api/clients/update/{encoded_email}', json_body=payload, config_id=backend_id)

        inbound_ids = request_data.get('inbound_ids')
        if inbound_ids is not None and isinstance(current_obj, dict):
            current_ids = set(_coerce_int_list(current_obj.get('inboundIds') or []))
            requested_ids = set(_coerce_int_list(inbound_ids))
            attach_ids = sorted(requested_ids - current_ids)
            detach_ids = sorted(current_ids - requested_ids)
            if attach_ids:
                _xui_request('POST', f'/panel/api/clients/{encoded_email}/attach', json_body={'inboundIds': attach_ids}, config_id=backend_id)
            if detach_ids:
                _xui_request('POST', f'/panel/api/clients/{encoded_email}/detach', json_body={'inboundIds': detach_ids}, config_id=backend_id)

        if managed_id:
            mapping = db.session.get(UserXuiClient, managed_id)
            if mapping is not None:
                _cache_user_xui_mapping(mapping, client=_normalize_xui_client({
                    **payload, 'traffic': {'up': mapping.last_seen_up or 0, 'down': mapping.last_seen_down or 0}
                }))
                # 管理员直接在通用客户端页修改即视为最新期望状态。
                mapping.desired_enabled = None
                if inbound_ids is not None and mapping.inbound_id not in set(_coerce_int_list(inbound_ids)):
                    mapping.enabled = False
                    mapping.last_error = '客户端已从此入站移除'
                db.session.commit()

        return jsonify({'success': True, 'message': _xui_message(response_data, '客户端已更新'), 'payload': response_data})
    except XuiApiError as e:
        db.session.rollback()
        return _xui_error_response(e)


# ============ 统计 API ============

@app.route('/api/stats')
@login_required
def get_stats():
    """获取统计信息"""
    return jsonify({
        'subscriptions': Subscription.query.count(),
        'nodes': Node.query.count(),
        'users': User.query.count(),
        'templates': Template.query.count()
    })


# ============ 管理员设置 API ============

@app.route('/api/admin/profile', methods=['GET'])
@login_required
def get_admin_profile():
    """获取管理员信息"""
    admin = _current_admin()
    return jsonify({
        'username': admin.username,
        'created_at': admin.created_at.strftime('%Y-%m-%d %H:%M:%S') if admin.created_at else None
    })


@app.route('/api/admin/change-password', methods=['POST'])
@login_required
def change_admin_password():
    """修改管理员密码（其他已登录会话随之失效，当前会话保持登录）"""
    data = _json_body()
    current_password = data.get('current_password')
    new_password = data.get('new_password')

    if not isinstance(current_password, str) or not isinstance(new_password, str) \
            or not current_password or not new_password:
        return jsonify({'success': False, 'message': '请填写完整信息'}), 400

    if len(new_password) < 6:
        return jsonify({'success': False, 'message': '新密码至少需要6位'}), 400

    admin = _current_admin()
    if not admin.check_password(current_password):
        return jsonify({'success': False, 'message': '当前密码错误'}), 401

    admin.set_password(new_password)
    db.session.commit()
    session['auth_ver'] = _admin_auth_version(admin)

    return jsonify({'success': True, 'message': '密码修改成功'})


@app.route('/api/admin/change-username', methods=['POST'])
@login_required
def change_admin_username():
    """修改管理员用户名"""
    data = _json_body()
    new_username = data.get('new_username')
    password = data.get('password')

    if not isinstance(new_username, str) or not isinstance(password, str) or not new_username or not password:
        return jsonify({'success': False, 'message': '请填写完整信息'}), 400

    new_username = new_username.strip()
    if len(new_username) < 3:
        return jsonify({'success': False, 'message': '用户名至少需要3位'}), 400

    admin = _current_admin()
    if not admin.check_password(password):
        return jsonify({'success': False, 'message': '密码错误'}), 401

    existing = Admin.query.filter(Admin.username == new_username, Admin.id != admin.id).first()
    if existing:
        return jsonify({'success': False, 'message': '用户名已存在'}), 400

    admin.username = new_username
    session['username'] = new_username
    db.session.commit()

    return jsonify({'success': True, 'message': '用户名修改成功'})


# ============ 数据库版本化迁移 ============
#
# schema_version 表记录已应用的迁移版本。每个迁移函数在独立的 BEGIN IMMEDIATE 事务里执行，
# 且写成幂等形式（先检查列/表再变更），所以“无版本表的旧库”可以安全地从检测出的基线版本继续。
# 有待执行迁移时，先用 SQLite 在线备份 API 备份到 instance/backups/，再变更结构。

SCHEMA_VERSION_TABLE = 'schema_version'
MIGRATION_BACKUP_KEEP = 10


def _table_exists(conn, table):
    return conn.exec_driver_sql(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
    ).first() is not None


def _table_columns(conn, table):
    return {row[1] for row in conn.exec_driver_sql(f'PRAGMA table_info({table})')}


def _migrate_xui_config_columns(conn):
    """为旧数据库补齐多 3x-ui 后端所需字段。"""
    columns = _table_columns(conn, 'xui_configs')
    if not columns:
        return
    if 'name' not in columns:
        conn.exec_driver_sql("ALTER TABLE xui_configs ADD COLUMN name VARCHAR(120)")
    if 'created_at' not in columns:
        conn.exec_driver_sql("ALTER TABLE xui_configs ADD COLUMN created_at DATETIME")
    if 'public_host' not in columns:
        conn.exec_driver_sql("ALTER TABLE xui_configs ADD COLUMN public_host VARCHAR(255)")

    conn.exec_driver_sql(
        "UPDATE xui_configs SET name = '默认后端 ' || id WHERE name IS NULL OR name = ''"
    )
    conn.exec_driver_sql(
        "UPDATE xui_configs SET created_at = COALESCE(updated_at, CURRENT_TIMESTAMP) WHERE created_at IS NULL"
    )
    conn.exec_driver_sql(
        "UPDATE xui_configs "
        "SET public_host = replace(replace(replace(base_url, 'https://', ''), 'http://', ''), '/panel', '') "
        "WHERE (public_host IS NULL OR public_host = '') AND base_url IS NOT NULL AND base_url != ''"
    )


def _migrate_user_limit_columns(conn):
    """为旧数据库补齐用户额度与用户直接节点分配字段。"""
    user_columns = _table_columns(conn, 'users')
    if user_columns:
        if 'traffic_limit' not in user_columns:
            conn.exec_driver_sql("ALTER TABLE users ADD COLUMN traffic_limit BIGINT DEFAULT 0")
        if 'traffic_used' not in user_columns:
            conn.exec_driver_sql("ALTER TABLE users ADD COLUMN traffic_used BIGINT DEFAULT 0")

    node_columns = _table_columns(conn, 'user_nodes')
    for column_name, ddl in {
        'traffic_limit': 'ALTER TABLE user_nodes ADD COLUMN traffic_limit BIGINT DEFAULT 0',
        'traffic_used': 'ALTER TABLE user_nodes ADD COLUMN traffic_used BIGINT DEFAULT 0',
        'expiry_time': 'ALTER TABLE user_nodes ADD COLUMN expiry_time BIGINT DEFAULT 0',
        'created_at': 'ALTER TABLE user_nodes ADD COLUMN created_at DATETIME',
        'updated_at': 'ALTER TABLE user_nodes ADD COLUMN updated_at DATETIME',
    }.items():
        if column_name not in node_columns:
            conn.exec_driver_sql(ddl)


def _migrate_user_xui_client_columns(conn):
    """补齐用户与 3x-ui 客户端映射表的历史字段。"""
    columns = _table_columns(conn, 'user_xui_clients')
    for column_name, ddl in {
        'desired_enabled': 'ALTER TABLE user_xui_clients ADD COLUMN desired_enabled BOOLEAN',
        'inbound_name': 'ALTER TABLE user_xui_clients ADD COLUMN inbound_name VARCHAR(255)',
        'inbound_protocol': 'ALTER TABLE user_xui_clients ADD COLUMN inbound_protocol VARCHAR(40)',
        'sub_id': 'ALTER TABLE user_xui_clients ADD COLUMN sub_id VARCHAR(255)',
        'display_name': 'ALTER TABLE user_xui_clients ADD COLUMN display_name VARCHAR(255)',
        'comment': 'ALTER TABLE user_xui_clients ADD COLUMN comment TEXT',
        'flow': 'ALTER TABLE user_xui_clients ADD COLUMN flow VARCHAR(80)',
        'limit_ip': 'ALTER TABLE user_xui_clients ADD COLUMN limit_ip INTEGER DEFAULT 0',
        'enabled': 'ALTER TABLE user_xui_clients ADD COLUMN enabled BOOLEAN DEFAULT 1',
        'online': 'ALTER TABLE user_xui_clients ADD COLUMN online BOOLEAN DEFAULT 0',
        'traffic_up': 'ALTER TABLE user_xui_clients ADD COLUMN traffic_up BIGINT DEFAULT 0',
        'traffic_down': 'ALTER TABLE user_xui_clients ADD COLUMN traffic_down BIGINT DEFAULT 0',
        'traffic_used': 'ALTER TABLE user_xui_clients ADD COLUMN traffic_used BIGINT DEFAULT 0',
        'traffic_limit': 'ALTER TABLE user_xui_clients ADD COLUMN traffic_limit BIGINT DEFAULT 0',
        'expiry_time': 'ALTER TABLE user_xui_clients ADD COLUMN expiry_time BIGINT DEFAULT 0',
        'subscription_host': "ALTER TABLE user_xui_clients ADD COLUMN subscription_host VARCHAR(255) DEFAULT ''",
        'subscription_port': 'ALTER TABLE user_xui_clients ADD COLUMN subscription_port INTEGER DEFAULT 0',
        'raw_client': 'ALTER TABLE user_xui_clients ADD COLUMN raw_client TEXT',
        'raw_inbound': 'ALTER TABLE user_xui_clients ADD COLUMN raw_inbound TEXT',
        'last_sync_at': 'ALTER TABLE user_xui_clients ADD COLUMN last_sync_at DATETIME',
        'last_error': 'ALTER TABLE user_xui_clients ADD COLUMN last_error TEXT',
        'created_at': 'ALTER TABLE user_xui_clients ADD COLUMN created_at DATETIME',
        'updated_at': 'ALTER TABLE user_xui_clients ADD COLUMN updated_at DATETIME',
    }.items():
        if column_name not in columns:
            conn.exec_driver_sql(ddl)

    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_user_xui_client_backend_email "
        "ON user_xui_clients (backend_id, client_email)"
    )
    conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_user_xui_client_user_id ON user_xui_clients (user_id)")
    conn.exec_driver_sql("CREATE INDEX IF NOT EXISTS ix_user_xui_client_backend_id ON user_xui_clients (backend_id)")


def _migrate_subscription_columns(conn):
    for table in ('users', 'subscriptions'):
        columns = _table_columns(conn, table)
        if table == 'users' and 'password_hash' in columns:
            # 旧版用户表带 NOT NULL 的 password_hash，会阻止新建用户。
            # 迁移前已完成整库备份（instance/backups/），这里才删除该列。
            conn.exec_driver_sql('ALTER TABLE users DROP COLUMN password_hash')
        if table == 'users' and 'remark' not in columns:
            conn.exec_driver_sql('ALTER TABLE users ADD COLUMN remark VARCHAR(255)')
        if 'template_id' not in columns:
            conn.exec_driver_sql(f'ALTER TABLE {table} ADD COLUMN template_id INTEGER REFERENCES templates(id)')
        if 'custom_slug' not in columns:
            conn.exec_driver_sql(f'ALTER TABLE {table} ADD COLUMN custom_slug VARCHAR(100)')
            conn.exec_driver_sql(f'CREATE UNIQUE INDEX IF NOT EXISTS ix_{table}_custom_slug ON {table}(custom_slug)')
        if 'legacy_slug_enabled' not in columns:
            conn.exec_driver_sql(f'ALTER TABLE {table} ADD COLUMN legacy_slug_enabled BOOLEAN NOT NULL DEFAULT 0')
            conn.exec_driver_sql(
                f"UPDATE {table} SET legacy_slug_enabled = 1 WHERE custom_slug IS NOT NULL AND custom_slug <> ''"
            )
    conn.exec_driver_sql(
        'UPDATE nodes SET subscription_id = NULL WHERE subscription_id IS NOT NULL '
        'AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE subscriptions.id = nodes.subscription_id)'
    )


def _migration_1_baseline(conn):
    """基线：把历史上每次启动都会执行的 _ensure_* 补列逻辑固化为版本 1。"""
    db.metadata.create_all(bind=conn)
    _migrate_subscription_columns(conn)
    _migrate_xui_config_columns(conn)
    _migrate_user_limit_columns(conn)
    _migrate_user_xui_client_columns(conn)


def _migration_2_subscription_enabled_and_ledger(conn):
    """订阅分组启停开关 + 3x-ui 流量账本基线。"""
    if 'enabled' not in _table_columns(conn, 'subscriptions'):
        conn.exec_driver_sql('ALTER TABLE subscriptions ADD COLUMN enabled BOOLEAN NOT NULL DEFAULT 1')

    columns = _table_columns(conn, 'user_xui_clients')
    if 'last_seen_up' not in columns:
        conn.exec_driver_sql('ALTER TABLE user_xui_clients ADD COLUMN last_seen_up BIGINT DEFAULT 0')
        # 以当前远端计数作为账本基线：users.traffic_used 已包含这些流量，不能重复计入。
        conn.exec_driver_sql('UPDATE user_xui_clients SET last_seen_up = COALESCE(traffic_up, 0)')
    if 'last_seen_down' not in columns:
        conn.exec_driver_sql('ALTER TABLE user_xui_clients ADD COLUMN last_seen_down BIGINT DEFAULT 0')
        conn.exec_driver_sql('UPDATE user_xui_clients SET last_seen_down = COALESCE(traffic_down, 0)')


def _migration_3_slim_raw_inbound(conn):
    """raw_inbound 缓存只保留本映射自己的客户端，去掉同入站其他客户端的凭据和统计。"""
    rows = conn.exec_driver_sql(
        'SELECT id, client_email, raw_inbound FROM user_xui_clients WHERE raw_inbound IS NOT NULL'
    ).fetchall()
    for mapping_id, email, raw_inbound in rows:
        parsed = _safe_json_loads(raw_inbound, {})
        if not parsed:
            continue
        slim = _json_dump(_slim_inbound_for_cache(parsed, email))
        if slim != raw_inbound:
            conn.exec_driver_sql('UPDATE user_xui_clients SET raw_inbound = ? WHERE id = ?', (slim, mapping_id))


MIGRATIONS = (
    (1, 'baseline schema', _migration_1_baseline),
    (2, 'subscription enabled flag and traffic ledger', _migration_2_subscription_enabled_and_ledger),
    (3, 'slim cached raw_inbound', _migration_3_slim_raw_inbound),
)
LATEST_SCHEMA_VERSION = MIGRATIONS[-1][0]


class SchemaOutdatedError(RuntimeError):
    pass


def _detect_legacy_schema_version(conn):
    """无 schema_version 表的旧库：根据现有结构判断已经处于哪个版本。"""
    if not _table_exists(conn, 'users'):
        return 0
    users = _table_columns(conn, 'users')
    subscriptions = _table_columns(conn, 'subscriptions')
    xui_clients = _table_columns(conn, 'user_xui_clients')
    xui_configs = _table_columns(conn, 'xui_configs')
    baseline = (
        'password_hash' not in users
        and {'remark', 'template_id', 'custom_slug', 'legacy_slug_enabled', 'traffic_limit', 'traffic_used'} <= users
        and {'template_id', 'custom_slug', 'legacy_slug_enabled'} <= subscriptions
        and _table_exists(conn, 'user_nodes')
        and {'desired_enabled', 'subscription_host', 'subscription_port', 'raw_inbound'} <= xui_clients
        and {'name', 'created_at', 'public_host'} <= xui_configs
    )
    if not baseline:
        return 0
    if 'enabled' in subscriptions and {'last_seen_up', 'last_seen_down'} <= xui_clients:
        return 2
    return 1


def _read_schema_version(conn):
    if not _table_exists(conn, SCHEMA_VERSION_TABLE):
        return None
    return conn.exec_driver_sql(f'SELECT MAX(version) FROM {SCHEMA_VERSION_TABLE}').scalar()


def _ensure_schema_version_table(conn):
    conn.exec_driver_sql(
        f'CREATE TABLE IF NOT EXISTS {SCHEMA_VERSION_TABLE} ('
        'version INTEGER NOT NULL PRIMARY KEY, '
        'name VARCHAR(200) NOT NULL, '
        'applied_at DATETIME NOT NULL)'
    )


def _record_schema_version(conn, version, name):
    conn.exec_driver_sql(
        f'INSERT OR REPLACE INTO {SCHEMA_VERSION_TABLE} (version, name, applied_at) VALUES (?, ?, ?)',
        (version, name, datetime.utcnow().strftime('%Y-%m-%d %H:%M:%S'))
    )


def get_schema_version():
    """返回数据库记录的 schema 版本；无版本表时返回 None。需要在 app context 中调用。"""
    with db.engine.connect() as conn:
        return _read_schema_version(conn)


def _database_file_path():
    database = db.engine.url.database
    if not database or database == ':memory:' or database.startswith('file::memory'):
        return None
    path = Path(database)
    return path if path.is_file() else None


def _migration_backup_dir():
    # 备份放在数据库所在目录旁，CLASHSHARE_DB 指向别处时也不会写进代码目录
    return DATABASE_PATH.parent / 'backups'


def _backup_before_migration(from_version):
    source = _database_file_path()
    if source is None:
        return None
    backup_dir = _migration_backup_dir()
    backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    stamp = datetime.utcnow().strftime('%Y%m%dT%H%M%S%fZ')
    destination = backup_dir / f'clash_manager-{stamp}-v{from_version}.db'
    backup_database(destination, source=source)
    backups = sorted(backup_dir.glob('clash_manager-*-v*.db'))
    for stale in backups[:-MIGRATION_BACKUP_KEEP]:
        try:
            stale.unlink()
        except OSError:
            app.logger.warning('无法删除旧迁移备份: %s', stale)
    return destination


def run_migrations(backup=True):
    """执行全部待处理迁移。需要在 app context 中调用。返回执行摘要。"""
    engine = db.engine
    with engine.connect() as conn:
        has_tables = any(_table_exists(conn, table) for table in db.metadata.tables)
        recorded = _read_schema_version(conn)
        detected = _detect_legacy_schema_version(conn) if recorded is None and has_tables else None

    result = {'from_version': recorded, 'to_version': recorded, 'applied': [], 'backup': None}

    if not has_tables:
        with engine.begin() as conn:
            db.metadata.create_all(bind=conn)
            _ensure_schema_version_table(conn)
            _record_schema_version(conn, LATEST_SCHEMA_VERSION, 'fresh install')
        result.update(from_version=0, to_version=LATEST_SCHEMA_VERSION, fresh=True)
        app.logger.info('全新数据库已按 schema v%s 初始化', LATEST_SCHEMA_VERSION)
        return result

    current = recorded if recorded is not None else detected
    if recorded is None:
        with engine.begin() as conn:
            _ensure_schema_version_table(conn)
            if current:
                _record_schema_version(conn, current, 'detected legacy baseline')
        app.logger.info('检测到无版本记录的旧数据库，按结构判定为 schema v%s', current)
    result['from_version'] = current

    pending = [migration for migration in MIGRATIONS if migration[0] > current]
    if not pending:
        result['to_version'] = current
        return result

    if backup:
        result['backup'] = str(_backup_before_migration(current) or '') or None
        if result['backup']:
            app.logger.warning('迁移前数据库已备份到 %s', result['backup'])

    for version, name, migrate in pending:
        with engine.begin() as conn:
            conn.exec_driver_sql('BEGIN IMMEDIATE')
            migrate(conn)
            _record_schema_version(conn, version, name)
        result['applied'].append(version)
        result['to_version'] = version
        app.logger.warning('数据库迁移完成: v%s %s', version, name)
    return result


def require_current_schema():
    """sync-xui 等后台命令使用：数据库落后时给出明确提示而不是 OperationalError。"""
    version = get_schema_version()
    if version is None or version < LATEST_SCHEMA_VERSION:
        raise SchemaOutdatedError(
            f'数据库结构版本为 v{version if version is not None else "未知"}，'
            f'当前程序需要 v{LATEST_SCHEMA_VERSION}；请先运行 `python app.py migrate`（或重启服务自动迁移）。'
        )
    return version


DEFAULT_TEMPLATE_CONTENT = """# Clash Meta 配置模板
# 使用 PROXY_NODES 占位符代表所有节点

mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
external-controller: 127.0.0.1:9090

dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  nameserver:
    - https://doh.pub/dns-query
    - https://dns.alidns.com/dns-query
  fallback:
    - https://1.1.1.1/dns-query
    - https://dns.google/dns-query
  fallback-filter:
    geoip: true
    geoip-code: CN

proxies: []

proxy-groups:
  - name: 🚀 节点选择
    type: select
    proxies:
      - ♻️ 自动选择
      - 🎯 全球直连
      - PROXY_NODES

  - name: ♻️ 自动选择
    type: url-test
    proxies:
      - PROXY_NODES
    url: http://www.gstatic.com/generate_204
    interval: 300

  - name: 📺 流媒体
    type: select
    proxies:
      - 🚀 节点选择
      - ♻️ 自动选择
      - PROXY_NODES

  - name: 🎯 全球直连
    type: select
    proxies:
      - DIRECT

  - name: 🛑 广告拦截
    type: select
    proxies:
      - REJECT
      - DIRECT

  - name: 🐟 漏网之鱼
    type: select
    proxies:
      - 🚀 节点选择
      - 🎯 全球直连
      - ♻️ 自动选择

rules:
  # 广告拦截
  - DOMAIN-KEYWORD,adservice,🛑 广告拦截
  - DOMAIN-KEYWORD,analytics,🛑 广告拦截
  - DOMAIN-SUFFIX,doubleclick.net,🛑 广告拦截
  - DOMAIN-SUFFIX,googleadservices.com,🛑 广告拦截
  
  # 流媒体规则
  - DOMAIN-KEYWORD,youtube,📺 流媒体
  - DOMAIN-KEYWORD,netflix,📺 流媒体
  - DOMAIN-KEYWORD,spotify,📺 流媒体
  - DOMAIN-SUFFIX,youtube.com,📺 流媒体
  - DOMAIN-SUFFIX,googlevideo.com,📺 流媒体
  - DOMAIN-SUFFIX,netflix.com,📺 流媒体
  - DOMAIN-SUFFIX,nflxvideo.net,📺 流媒体
  
  # 国内直连
  - DOMAIN-SUFFIX,cn,🎯 全球直连
  - DOMAIN-KEYWORD,baidu,🎯 全球直连
  - DOMAIN-KEYWORD,alipay,🎯 全球直连
  - DOMAIN-SUFFIX,qq.com,🎯 全球直连
  - DOMAIN-SUFFIX,taobao.com,🎯 全球直连
  - DOMAIN-SUFFIX,bilibili.com,🎯 全球直连
  
  # 常见国外网站走代理
  - DOMAIN-KEYWORD,google,🚀 节点选择
  - DOMAIN-KEYWORD,facebook,🚀 节点选择
  - DOMAIN-KEYWORD,twitter,🚀 节点选择
  - DOMAIN-KEYWORD,github,🚀 节点选择
  - DOMAIN-SUFFIX,google.com,🚀 节点选择
  - DOMAIN-SUFFIX,facebook.com,🚀 节点选择
  - DOMAIN-SUFFIX,twitter.com,🚀 节点选择
  - DOMAIN-SUFFIX,github.com,🚀 节点选择
  - DOMAIN-SUFFIX,telegram.org,🚀 节点选择
  
  # GeoIP 规则
  - GEOIP,CN,🎯 全球直连
  
  # 最终规则
  - MATCH,🐟 漏网之鱼
"""


def init_db(backup=True):
    """执行迁移并补齐默认数据。"""
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with app.app_context():
        result = run_migrations(backup=backup)
        try:
            _persist_chain_links()
            db.session.commit()
            with db.engine.connect() as conn:
                for table in db.metadata.tables.values():
                    conn.execute(table.select().limit(0))
                if conn.exec_driver_sql('PRAGMA foreign_key_check').first():
                    raise RuntimeError('数据库仍存在外键错误，请从备份核对后再启动')

            if not Admin.query.first():
                app.logger.warning('管理员尚未初始化，请运行 python app.py admin-reset')

            if not Template.query.first():
                db.session.add(Template(
                    name='默认模板',
                    description='简单分流模板：国内直连，国外代理，包含流媒体和广告拦截',
                    content=DEFAULT_TEMPLATE_CONTENT,
                    is_default=True
                ))
                db.session.commit()
                app.logger.info('默认配置模板已创建')
        except Exception:
            db.session.rollback()
            raise
    return result


def reset_admin():
    from getpass import getpass

    init_db()
    with app.app_context():
        admin = Admin.query.order_by(Admin.id).first()
        default_name = admin.username if admin else 'admin'
        username = input(f'管理员用户名 [{default_name}]: ').strip() or default_name
        password = getpass('新密码（至少 12 位）: ')
        if len(password) < 12 or password != getpass('再次输入新密码: '):
            raise SystemExit('密码太短或两次输入不一致')
        if admin is None:
            admin = Admin(username=username)
            db.session.add(admin)
        admin.username = username
        admin.set_password(password)  # password_hash 变化 => 旧会话的 auth_ver 失效
        db.session.commit()
        print('管理员凭证已保存，所有已登录会话需要重新登录')


# ============ 后台 3x-ui 同步 ============

SYNC_LOCK_PATH = INSTANCE_DIR / 'sync.lock'
_sync_worker_stop = threading.Event()


@contextmanager
def _exclusive_sync_lock(lock_path=None):
    """跨进程互斥：服务内同步线程与手动 sync-xui 命令同一时刻只运行一个。"""
    if fcntl is None:
        yield True
        return
    lock_path = Path(lock_path or SYNC_LOCK_PATH)
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def run_xui_sync_once(lock_path=None):
    """执行一轮 3x-ui 同步。拿不到锁时返回 None（另一个同步正在运行）。"""
    with _exclusive_sync_lock(lock_path) as acquired:
        if not acquired:
            app.logger.info('另一个 3x-ui 同步任务正在运行，跳过本轮')
            return None
        with app.app_context():
            try:
                return _refresh_managed_clients()
            finally:
                db.session.remove()


def _sync_interval_seconds():
    try:
        interval = int(os.environ.get('CLASHSHARE_SYNC_INTERVAL', '120'))
    except ValueError:
        interval = 120
    return max(30, interval)


def start_sync_worker(interval=None, initial_delay=5):
    interval = max(30, int(interval or _sync_interval_seconds()))

    def loop():
        delay = initial_delay
        while not _sync_worker_stop.wait(delay):
            delay = interval
            try:
                summary = run_xui_sync_once()
                if summary and summary.get('errors'):
                    app.logger.warning('3x-ui 同步完成但有错误: %s', summary)
            except Exception:
                app.logger.exception('3x-ui 后台同步失败')

    worker = threading.Thread(target=loop, name='clashshare-xui-sync', daemon=True)
    worker.start()
    app.logger.info('3x-ui 后台同步线程已启动，间隔 %s 秒', interval)
    return worker


# ============ 命令行入口 ============

def _configure_cli_logging():
    from flask.logging import default_handler

    app.logger.removeHandler(default_handler)  # 统一走根 logger，避免日志重复输出
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(name)s: %(message)s')
    app.logger.setLevel(logging.INFO)


def serve_main():
    if not os.environ.get('SECRET_KEY'):
        raise SystemExit('拒绝启动：未设置 SECRET_KEY 环境变量（用于签名登录会话）。'
                         '请在服务环境文件中配置一个随机值，例如 python3 -c "import secrets; print(secrets.token_hex(32))"')
    if not app.config.get('SESSION_COOKIE_SECURE'):
        app.logger.warning('CLASHSHARE_SECURE_COOKIE 未开启：登录 Cookie 可在 HTTP 明文中传输，'
                           '通过 HTTPS 反向代理访问时请设置 CLASHSHARE_SECURE_COOKIE=1')
    init_db()
    start_sync_worker()

    from waitress import serve

    serve(app, host=os.environ.get('CLASHSHARE_BIND', '127.0.0.1'),
          port=int(os.environ.get('PORT', 5000)))


def main(argv=None):
    import argparse

    parser = argparse.ArgumentParser(description='ClashShare 管理服务')
    parser.add_argument('command', choices=('serve', 'init-db', 'migrate', 'admin-reset', 'sync-xui'),
                        nargs='?', default='serve')
    args = parser.parse_args(argv)
    _configure_cli_logging()

    if args.command == 'admin-reset':
        reset_admin()
        return 0
    if args.command == 'sync-xui':
        with app.app_context():
            try:
                require_current_schema()
            except SchemaOutdatedError as error:
                print(f'错误：{error}', file=sys.stderr)
                return 3
        summary = run_xui_sync_once()
        if summary is None:
            print('另一个同步任务正在运行，本次跳过')
            return 0
        print(json.dumps(summary, ensure_ascii=False))
        return 1 if summary.get('errors') else 0
    if args.command in ('init-db', 'migrate'):
        result = init_db()
        print(f"数据库 schema: v{result.get('from_version')} -> v{result.get('to_version')}"
              f"，已执行迁移: {result.get('applied') or '无'}"
              + (f"，备份: {result['backup']}" if result.get('backup') else ''))
        return 0
    serve_main()
    return 0


if __name__ == '__main__':
    sys.exit(main())
