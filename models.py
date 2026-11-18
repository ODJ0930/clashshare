"""
数据库模型
"""

from flask_sqlalchemy import SQLAlchemy
from sqlite3 import Connection as SQLiteConnection
from sqlalchemy import event
from sqlalchemy.engine import Engine
from werkzeug.security import generate_password_hash, check_password_hash
from datetime import datetime
import json

db = SQLAlchemy()


SQLITE_BUSY_TIMEOUT_MS = 15000


@event.listens_for(Engine, 'connect')
def enable_sqlite_foreign_keys(connection, _):
    """每个 SQLite 连接：开启外键、WAL 日志与忙等待，降低 "database is locked" 概率。"""
    if isinstance(connection, SQLiteConnection):
        connection.execute('PRAGMA foreign_keys = ON')
        connection.execute(f'PRAGMA busy_timeout = {SQLITE_BUSY_TIMEOUT_MS}')
        try:
            connection.execute('PRAGMA journal_mode = WAL')
        except Exception:
            # 只读/特殊文件系统上可能无法切换 WAL，保持默认日志模式即可。
            pass
        connection.execute('PRAGMA synchronous = NORMAL')

# 用户与订阅的多对多关联表
user_subscription = db.Table('user_subscription',
    db.Column('user_id', db.Integer, db.ForeignKey('users.id'), primary_key=True),
    db.Column('subscription_id', db.Integer, db.ForeignKey('subscriptions.id'), primary_key=True),
    db.Column('created_at', db.DateTime, default=datetime.utcnow)
)

# 订阅与节点的多对多关联表
subscription_node = db.Table('subscription_node',
    db.Column('subscription_id', db.Integer, db.ForeignKey('subscriptions.id'), primary_key=True),
    db.Column('node_id', db.Integer, db.ForeignKey('nodes.id'), primary_key=True),
    db.Column('created_at', db.DateTime, default=datetime.utcnow)
)


class Admin(db.Model):
    """管理员表"""
    __tablename__ = 'admins'
    
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    password_hash = db.Column(db.String(255), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    
    def set_password(self, password):
        """设置密码"""
        try:
            self.password_hash = generate_password_hash(password)
        except (AttributeError, ValueError):  # 部分 Python 构建缺少 hashlib.scrypt
            self.password_hash = generate_password_hash(password, method='pbkdf2:sha256:600000')
    
    def check_password(self, password):
        """验证密码"""
        return check_password_hash(self.password_hash, password)


class Template(db.Model):
    """配置模板表"""
    __tablename__ = 'templates'
    
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(100), nullable=False)
    description = db.Column(db.String(255))  # 模板描述
    content = db.Column(db.Text, nullable=False)  # YAML模板内容
    is_default = db.Column(db.Boolean, default=False)  # 是否为默认模板
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    
    # 关联的订阅分组和用户
    subscriptions = db.relationship('Subscription', backref='template', lazy=True)
    users = db.relationship('User', backref='template', lazy=True)


class Subscription(db.Model):
    """订阅分组表"""
    __tablename__ = 'subscriptions'
    
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(100), nullable=False)
    subscription_token = db.Column(db.String(64), unique=True, nullable=False)  # 订阅令牌
    custom_slug = db.Column(db.String(100), unique=True, nullable=True)  # 自定义后缀
    legacy_slug_enabled = db.Column(db.Boolean, default=False, nullable=False)
    enabled = db.Column(db.Boolean, default=True, nullable=False)  # 停用后分组订阅链接返回 404
    template_id = db.Column(db.Integer, db.ForeignKey('templates.id'), nullable=True)  # 使用的模板
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    
    # 多对多关系：订阅可以包含多个节点，节点也可以属于多个订阅
    nodes = db.relationship('Node', secondary=subscription_node, back_populates='subscriptions', lazy=True)
    
    # 多对多关系：订阅可以被多个用户使用
    users = db.relationship('User', secondary=user_subscription, back_populates='subscriptions')


class Node(db.Model):
    """节点表"""
    __tablename__ = 'nodes'
    
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(100), nullable=False)
    original_name = db.Column(db.String(100))  # 原始名称
    protocol = db.Column(db.String(20), nullable=False)  # ss, vmess, trojan, etc.
    config = db.Column(db.Text, nullable=False)  # JSON格式的节点配置
    subscription_id = db.Column(db.Integer, db.ForeignKey('subscriptions.id'), nullable=True)  # 保留用于兼容性，但不再使用
    order = db.Column(db.Integer, default=0)  # 排序字段，数字越小越靠前
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    
    # 多对多关系：节点可以属于多个订阅
    subscriptions = db.relationship('Subscription', secondary=subscription_node, back_populates='nodes')
    
    def get_config(self):
        """获取节点配置"""
        return json.loads(self.config)
    
    def set_config(self, config_dict):
        """设置节点配置"""
        self.config = json.dumps(config_dict, ensure_ascii=False)


class UserNode(db.Model):
    """用户直接分配节点及其限制配置"""
    __tablename__ = 'user_nodes'

    user_id = db.Column(db.Integer, db.ForeignKey('users.id'), primary_key=True)
    node_id = db.Column(db.Integer, db.ForeignKey('nodes.id'), primary_key=True)
    traffic_limit = db.Column(db.BigInteger, default=0)  # 单节点总流量限制，0 表示不限
    traffic_used = db.Column(db.BigInteger, default=0)  # 预留给后续流量统计
    expiry_time = db.Column(db.BigInteger, default=0)  # 毫秒时间戳，0 表示不过期
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    user = db.relationship('User', back_populates='node_assignments')
    node = db.relationship('Node', backref=db.backref('user_assignments', cascade='all, delete-orphan'))


class UserXuiClient(db.Model):
    """User-owned 3x-ui client mapping and cached traffic state."""
    __tablename__ = 'user_xui_clients'
    __table_args__ = (
        db.UniqueConstraint('backend_id', 'client_email', name='uq_user_xui_client_backend_email'),
    )

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id'), nullable=False, index=True)
    backend_id = db.Column(db.Integer, db.ForeignKey('xui_configs.id'), nullable=False, index=True)
    inbound_id = db.Column(db.Integer, nullable=False)
    inbound_name = db.Column(db.String(255))
    inbound_protocol = db.Column(db.String(40))
    client_email = db.Column(db.String(255), nullable=False)
    sub_id = db.Column(db.String(255))
    display_name = db.Column(db.String(255))
    comment = db.Column(db.Text)
    flow = db.Column(db.String(80))
    limit_ip = db.Column(db.Integer, default=0)
    enabled = db.Column(db.Boolean, default=True)
    online = db.Column(db.Boolean, default=False)
    # ClashShare 期望但尚未成功下发到 3x-ui 的启用状态；下发成功后清空为 NULL，
    # 之后以面板实际状态为准（面板里手动禁用不会被自动重新启用）。
    desired_enabled = db.Column(db.Boolean, nullable=True)
    traffic_up = db.Column(db.BigInteger, default=0)
    traffic_down = db.Column(db.BigInteger, default=0)
    traffic_used = db.Column(db.BigInteger, default=0)
    traffic_limit = db.Column(db.BigInteger, default=0)
    expiry_time = db.Column(db.BigInteger, default=0)
    subscription_host = db.Column(db.String(255), default='')
    subscription_port = db.Column(db.Integer, default=0)
    raw_client = db.Column(db.Text)
    raw_inbound = db.Column(db.Text)
    # 流量账本：上次同步看到的远端累计上/下行，用于计算增量计入 User.traffic_used。
    last_seen_up = db.Column(db.BigInteger, default=0)
    last_seen_down = db.Column(db.BigInteger, default=0)
    last_sync_at = db.Column(db.DateTime)  # 最近一次成功从 3x-ui 同步的时间
    last_error = db.Column(db.Text)  # 最近一次同步失败/状态漂移说明；成功同步后清空
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    user = db.relationship('User', back_populates='xui_clients')
    backend = db.relationship('XuiConfig', backref=db.backref('user_clients', cascade='all, delete-orphan'))


class User(db.Model):
    """用户表（实际上是分组/标签）"""
    __tablename__ = 'users'
    
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    subscription_token = db.Column(db.String(64), unique=True, nullable=False)  # 订阅令牌
    custom_slug = db.Column(db.String(100), unique=True, nullable=True)  # 自定义后缀
    legacy_slug_enabled = db.Column(db.Boolean, default=False, nullable=False)
    enabled = db.Column(db.Boolean, default=True)
    remark = db.Column(db.String(255))  # 备注说明
    template_id = db.Column(db.Integer, db.ForeignKey('templates.id'), nullable=True)  # 使用的模板
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    traffic_limit = db.Column(db.BigInteger, default=0)  # 用户总流量限制，0 表示不限
    traffic_used = db.Column(db.BigInteger, default=0)  # 累计流量账本（3x-ui 增量 + 直连节点手工用量）
    
    # 多对多关系：用户可以使用多个订阅，订阅也可以被多个用户使用
    subscriptions = db.relationship('Subscription', secondary=user_subscription, back_populates='users')
    node_assignments = db.relationship('UserNode', back_populates='user', cascade='all, delete-orphan', lazy=True)
    xui_clients = db.relationship('UserXuiClient', back_populates='user', cascade='all, delete-orphan', lazy=True)


class XuiConfig(db.Model):
    """3x-ui 后端连接配置"""
    __tablename__ = 'xui_configs'

    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(120), nullable=False, default='默认后端')
    base_url = db.Column(db.String(255), nullable=False, default='')
    auth_mode = db.Column(db.String(20), nullable=False, default='token')  # token 或 password
    username = db.Column(db.String(120))
    password = db.Column(db.String(255))
    api_token = db.Column(db.Text)
    public_host = db.Column(db.String(255))
    verify_ssl = db.Column(db.Boolean, default=True)
    timeout = db.Column(db.Integer, default=15)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    def to_public_dict(self):
        """返回给前端的安全配置，不泄露密码和 API Token。"""
        return {
            'id': self.id,
            'name': self.name or f'后端 {self.id}',
            'base_url': self.base_url,
            'public_host': self.public_host or '',
            'auth_mode': self.auth_mode,
            'username': self.username or '',
            'has_password': bool(self.password),
            'has_api_token': bool(self.api_token),
            'verify_ssl': self.verify_ssl,
            'timeout': self.timeout,
            'created_at': self.created_at.strftime('%Y-%m-%d %H:%M:%S') if self.created_at else None,
            'updated_at': self.updated_at.strftime('%Y-%m-%d %H:%M:%S') if self.updated_at else None,
            'configured': bool(self.base_url and (
                (self.auth_mode == 'token' and self.api_token) or
                (self.auth_mode == 'password' and self.username and self.password)
            ))
        }
