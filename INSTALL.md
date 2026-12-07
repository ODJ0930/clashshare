# ClashShare Linux 安装与运维

`install.sh` 面向带 systemd 的 Linux（Debian/Ubuntu、RHEL/CentOS/Rocky/Alma、Fedora），需要 root 权限、Python 3.10+（生产环境使用 3.13）、git、curl。缺少的依赖脚本会询问后自动安装。其它环境请使用 Docker 或手动运行（见 [README.md](README.md)）。

## 安装

推荐先下载、检查，再执行：

```bash
curl -fsSLo install.sh https://raw.githubusercontent.com/ODJ0930/clashshare/main/install.sh
less install.sh
sudo bash install.sh install
```

安装步骤：检查依赖 → 创建系统用户 `clashshare` → 克隆代码到 `/opt/clashshare` 并切换到 `CLASHSHARE_REF`（默认 `main`）→ 在 `/opt/venvs/clashshare` 安装固定版本依赖 → 询问端口 → 写入 `/etc/clashshare/environment` → 初始化数据库并设置管理员 → 生成并启动 `clashshare.service` → 检查 `http://127.0.0.1:端口/login`。

| 环境变量 | 作用 |
|----------|------|
| `CLASHSHARE_REF` | 安装/更新的分支、标签或提交，默认 `main`。生产环境建议固定标签或提交 |
| `CLASHSHARE_PORT` | 非交互执行时的端口，默认 5000 |
| `CLASHSHARE_REPO` | 首次安装的仓库地址 |
| `CLASHSHARE_AUTO_ROLLBACK` | 更新失败时 `1` 自动回滚、`0` 不回滚；未设置时交互询问（非交互默认回滚） |

> 一行命令 `curl -fsSL .../install.sh | sudo bash` 仍可用，但会以 root 执行未经检查的远程脚本，且非交互模式不会设置管理员，需随后执行 `sudo clashshare admin-reset`。不推荐。

## 文件位置

```
/opt/clashshare/                         代码（Git 工作副本，root 所有，服务只读）
/opt/clashshare/instance/                数据目录（clashshare 用户，0700）
/opt/clashshare/instance/clash_manager.db
/opt/clashshare/instance/backups/        app.py migrate 自动备份
/opt/venvs/clashshare/                   Python 虚拟环境
/etc/clashshare/environment              运行配置（0600 root，含 SECRET_KEY）
/etc/systemd/system/clashshare.service   systemd 服务
/var/backups/clashshare/                 install.sh 生成的更新前/卸载备份
/usr/local/bin/clashshare                管理命令
```

## 配置

`/etc/clashshare/environment` 是唯一配置来源（unit 文件不含 `Environment=`），修改后 `sudo systemctl restart clashshare`。

| 变量 | 默认 | 说明 |
|------|------|------|
| `SECRET_KEY` | 自动生成 | 会话签名密钥；更新时不会覆盖；缺失时 `serve` 拒绝启动 |
| `PORT` | 5000 | 监听端口，用 `sudo clashshare port` 修改 |
| `CLASHSHARE_SECURE_COOKIE` | 1 | 登录 Cookie 只经 HTTPS 发送。仅当通过纯 HTTP 本机访问（如 SSH 隧道）时设为 0 |
| `CLASHSHARE_SYNC_INTERVAL` | 120 | 3x-ui 同步间隔（秒，最小 30），由 `serve` 进程内后台线程执行 |
| `CLASHSHARE_ALLOWED_ORIGINS` | 空 | 后台写操作会校验浏览器 `Origin`。若反代改写了 `Host` 且未传 `X-Forwarded-Host`，填写对外域名（逗号分隔，如 `panel.example.com`） |
| `CLASHSHARE_TRUST_PROXY` | 未设置（=0） | 设为 `1` 信任单层反向代理的 `X-Forwarded-For/Proto/Host`，推荐在反代环境下开启以准确统计登录限速 IP |
| `CLASHSHARE_BIND` | 127.0.0.1 | 监听地址，一般无需修改 |
| `CLASHSHARE_DB` | `/opt/clashshare/instance/clash_manager.db` | 自定义 SQLite 数据库路径；`migrate` 备份也会存放在该数据库同级 `backups/` 目录 |

## HTTPS 反向代理（必需）

服务只监听 `127.0.0.1`。以 Nginx 为例：

```nginx
server {
    listen 443 ssl http2;
    server_name sub.example.com;
    # ssl_certificate / ssl_certificate_key ...

    location /sub/ {
        access_log off;                  # 链接中含订阅令牌
        proxy_pass http://127.0.0.1:5000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Caddy：`sub.example.com { reverse_proxy 127.0.0.1:5000 }`（同样建议关闭 `/sub/` 的访问日志）。配置好反向代理后，建议在 `/etc/clashshare/environment` 中添加 `CLASHSHARE_TRUST_PROXY=1` 并重启服务。

## 管理命令

```bash
sudo clashshare                # 交互菜单
sudo clashshare status         # 服务状态、当前提交、监听地址、数据库大小
sudo clashshare update         # 更新
sudo clashshare rollback       # 回滚到上次更新前
sudo clashshare admin-reset    # 设置/重置管理员（会先备份数据库）
sudo clashshare port           # 修改端口
sudo clashshare restart        # 重启并做健康检查
sudo clashshare uninstall      # 卸载
journalctl -u clashshare -f    # 日志
```

## 更新

```bash
sudo clashshare update                              # 更新到 main
sudo CLASHSHARE_REF=<标签或提交> clashshare update   # 更新到指定版本
```

从旧版本升级时，先按“安装”一节下载最新 `install.sh`，再执行 `sudo bash install.sh update`。

更新顺序：

1. 拉取 Git 对象并解析目标版本（不改动工作区，服务仍在运行）
2. 停止旧版 `clashshare-sync.timer` 和 `clashshare.service`
3. 备份数据库到 `/var/backups/clashshare/pre-update-<时间>-<旧提交>.db`
4. 切换代码到目标提交
5. 安装 `requirements.txt` 中的固定版本依赖
6. 以 `clashshare` 用户执行 `app.py migrate`
7. 重新生成 unit，删除旧版 sync timer/service，`daemon-reload`
8. 启动服务，在约 20 秒内检查 `/login` 返回 200

任一步骤失败都会询问是否自动回滚。工作区有本地修改时更新会中止。如果 `/opt/clashshare` 不是 Git 工作副本，更新会把它整体改名为 `/opt/clashshare.pre-git-<时间>` 保留，再克隆新代码并复制 `instance/`。

## 回滚

自动：`sudo clashshare rollback`。它会停止服务，切回更新前的提交（或恢复改名保留的旧目录），重新安装依赖，用更新前备份覆盖数据库，再启动服务。**备份之后写入的数据会丢失。**

手动：

```bash
sudo systemctl stop clashshare
sudo git -C /opt/clashshare checkout --force --detach <旧提交>
sudo /opt/venvs/clashshare/bin/python -m pip install -r /opt/clashshare/requirements.txt
sudo install -o clashshare -g clashshare -m 600 \
    /var/backups/clashshare/pre-update-<时间>-<旧提交>.db /opt/clashshare/instance/clash_manager.db
sudo rm -f /opt/clashshare/instance/clash_manager.db-wal /opt/clashshare/instance/clash_manager.db-shm
sudo systemctl start clashshare
```

旧提交和备份路径记录在 `/var/backups/clashshare/last-update`。

## 卸载

`sudo clashshare uninstall` 会询问：

- **是否保留数据**（默认是）：数据库备份到 `/var/backups/clashshare/uninstall-<时间>.db`，并保留 `/etc/clashshare`（含 `SECRET_KEY`）；选否则删除 `/etc/clashshare`
- **是否删除系统用户 `clashshare`**（默认否）

始终删除：`clashshare.service` 及其 drop-in 目录、旧版 `clashshare-sync.service/.timer`、`/opt/clashshare`、`/opt/venvs/clashshare`、`/usr/local/bin/clashshare`。`/var/backups/clashshare/` 中的历史备份不会自动删除，不需要时请手动清理。系统软件包（Python、git 等）不会被卸载。

## 故障排查

```bash
sudo systemctl status clashshare
sudo journalctl -u clashshare -n 100 --no-pager
sudo clashshare status
```

- 启动即退出：多为缺少 `SECRET_KEY` 或数据库迁移失败，查看日志
- 健康检查失败但服务在运行：确认 `PORT` 与 `CLASHSHARE_BIND`，`curl -i http://127.0.0.1:<端口>/login`
- 页面能打开但无法登录：通过 HTTPS 访问，或在纯 HTTP 本机访问时把 `CLASHSHARE_SECURE_COOKIE` 设为 0
- 写操作返回 403 / 提示来源或 CSRF 校验失败：确认反向代理透传了 `Host` 或 `X-Forwarded-Host`，或在 `/etc/clashshare/environment` 中设置 `CLASHSHARE_ALLOWED_ORIGINS=你的域名` 后重启服务
- 登录返回 429（请求过于频繁）：触发登录限速（同 IP+账号 5 次/5 分钟，同 IP 20 次），请等待 5 分钟后重试；若经反代访问请开启 `CLASHSHARE_TRUST_PROXY=1`
- 手动运行 `app.py sync-xui` 退出码为 3：数据库结构落后于当前代码，先按下方命令执行 `app.py migrate`
- 手动执行应用命令请使用服务用户和同一配置：

```bash
cd /opt/clashshare
sudo bash -c 'set -a; . /etc/clashshare/environment; set +a; exec runuser -u clashshare -- /opt/venvs/clashshare/bin/python -B app.py migrate'
```
