# Clash Meta 订阅管理系统

一个简单而强大的工具，用于将各种代理协议订阅转换为 Clash Meta 配置文件。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="example/dashboard-overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="example/dashboard-overview-light.png">
  <img alt="ClashShare 概览面板" src="example/dashboard-overview-light.png">
</picture>

<details>
<summary>更多界面预览（节点管理 / 用户管理 / 3x-ui 后端）</summary>

#### 节点管理
![节点管理](example/dashboard-nodes.png)

#### 用户管理
![用户管理](example/dashboard-users.png)

#### 3x-ui 后端
![3x-ui 后端](example/dashboard-xui.png)

</details>

## 🚀 Linux 安装（systemd，推荐）

先下载脚本、确认内容，再以 root 运行：

```bash
curl -fsSLo install.sh https://raw.githubusercontent.com/ODJ0930/clashshare/main/install.sh
less install.sh                      # 检查脚本内容
sudo bash install.sh install
```

可选环境变量：`CLASHSHARE_REF=<分支/标签/提交>`（默认 `main`，生产环境建议固定标签或提交）、`CLASHSHARE_PORT=5000`（非交互安装时的端口）。

<details>
<summary>一行命令安装（不推荐）</summary>

```bash
curl -fsSL https://raw.githubusercontent.com/ODJ0930/clashshare/main/install.sh | sudo bash
```

⚠️ 这会以 root 直接执行未经检查的远程脚本；非交互模式下不会设置管理员账号，装完需执行 `sudo clashshare admin-reset`。
</details>

### 安装结果

| 项目 | 位置 |
|------|------|
| 代码（Git 工作副本） | `/opt/clashshare` |
| 虚拟环境 | `/opt/venvs/clashshare` |
| 数据库 | `/opt/clashshare/instance/clash_manager.db` |
| 配置（含 `SECRET_KEY`，0600 root） | `/etc/clashshare/environment` |
| systemd 服务 | `clashshare.service`（以 `clashshare` 用户运行） |
| 更新前备份 | `/var/backups/clashshare/` |

服务只监听 `127.0.0.1:端口`，**必须通过 HTTPS 反向代理**（Nginx / Caddy）对外提供，并建议对 `/sub/` 路径关闭或脱敏访问日志（链接中含订阅令牌）。

`/etc/clashshare/environment` 是唯一配置来源，修改后 `sudo systemctl restart clashshare`：

```ini
SECRET_KEY=...                    # 自动生成，更新时不会覆盖
PORT=5000
CLASHSHARE_SECURE_COOKIE=1        # 仅当通过纯 HTTP 在本机访问（如 SSH 隧道）时改为 0
CLASHSHARE_SYNC_INTERVAL=120      # 3x-ui 同步间隔（秒，最小 30），在 serve 进程内执行
CLASHSHARE_ALLOWED_ORIGINS=       # 反代改写 Host 且未传 X-Forwarded-Host 时填写对外域名（逗号分隔）
```

通过 Nginx / Caddy 反向代理对外服务时，建议同时添加 `CLASHSHARE_TRUST_PROXY=1`（信任单层反代的 `X-Forwarded-*` 头，以便登录限速准确识别真实客户端 IP）。

### 管理命令

```bash
sudo clashshare                # 交互菜单
sudo clashshare update         # 更新（可配合 CLASHSHARE_REF=标签）
sudo clashshare rollback       # 回滚到上次更新前的代码和数据库
sudo clashshare status         # 状态、版本、监听地址
sudo clashshare admin-reset    # 设置/重置管理员账号
sudo clashshare port           # 修改端口
sudo clashshare uninstall      # 卸载（可选保留数据）
journalctl -u clashshare -f    # 查看日志
```

**更新流程**：停止服务 → 备份数据库到 `/var/backups/clashshare/` → 切换代码 → 安装固定版本依赖 → `app.py migrate` → 刷新 systemd 配置 → 启动并检查 `/login`。任一步失败会提示自动回滚（`CLASHSHARE_AUTO_ROLLBACK=1/0` 可预设）。旧版的 `clashshare-sync.timer` 会在更新时自动移除。

📖 详细说明见 [INSTALL.md](INSTALL.md)

## 🐳 Docker

预构建多架构镜像（`linux/amd64`、`linux/arm64`）随 Releases 自动发布至 GitHub Packages：

```bash
echo "SECRET_KEY=$(openssl rand -hex 32)" > clashshare.env     # 保存好，重启后需保持不变
docker run -d --name clashshare --restart unless-stopped \
  --env-file clashshare.env -p 127.0.0.1:5000:5000 \
  -v clashshare-data:/app/instance \
  ghcr.io/odj0930/clashshare:latest
docker exec -it clashshare python app.py admin-reset
```

生产环境建议固定版本标签（如 `ghcr.io/odj0930/clashshare:2.3.0`，版本列表见 [Releases](https://github.com/ODJ0930/clashshare/releases)）。如需本地自行构建镜像，将上面的镜像名替换为本地构建的 `clashshare`（`docker build -t clashshare .`）即可。

容器默认 `CLASHSHARE_SECURE_COOKIE=1`，请经 HTTPS 反向代理访问（建议同时配置 `-e CLASHSHARE_TRUST_PROXY=1`；若反代改写了 `Host` 且未传 `X-Forwarded-Host`，另设 `CLASHSHARE_ALLOWED_ORIGINS`）；仅本机 HTTP 测试时加 `-e CLASHSHARE_SECURE_COOKIE=0`。升级镜像后服务启动时会自动迁移数据库（升级前建议先备份数据卷）。

---

## 🆕 主要功能

- 🌐 响应式 Web 管理界面（支持自动浅色/暗色主题、数据表视图与概览面板）
- 👤 用户管理系统（支持多用户共享订阅、自定义订阅后缀与令牌轮换）
- 📡 订阅分组管理（支持分组启用/停用与批量导入）
- 🔗 独立的用户订阅接口
- 🚀 同时提供 Clash YAML 与 Shadowrocket Base64 用户订阅
- 📝 配置模板管理（支持上传现有 Clash 配置自动提取模板）
- 🔗 链式代理支持（批量生成与多级代理链展示）
- 🔢 节点多分组、批量删除与自定义排序（拖拽 / 键盘方向键 / 指定位置）
- 🔌 3x-ui 多后端对接、入站/客户端管理与故障隔离后台同步
- ⚡ 用户目录快捷新建 3x-ui 入站并自动挂载到用户订阅
- 🧭 支持按用户覆盖订阅节点的 IP/域名和端口，适配外部转发场景
- 📊 用户总流量累计账本（母限制）与单个 3x-ui 入站节点限制（子限制）分离管理
- 🛡️ 内置安全防护（每会话 CSRF + Origin 校验、登录限速、导入防 SSRF、全量转义防 XSS）

---

## 📦 系统要求

- **Linux 脚本安装**：systemd 发行版（Debian/Ubuntu、RHEL/CentOS/Rocky/Alma、Fedora），Python 3.10+（生产环境使用 3.13），root 权限
- **手动运行 / 开发**：Python 3.10+，Windows / Linux / macOS
- **网络**：能访问机场订阅链接；对外服务需要域名和 HTTPS 反向代理

---

## 🛠️ 手动运行（开发 / Windows / macOS）

```bash
git clone https://github.com/ODJ0930/clashshare.git
cd clashshare
python3 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r requirements.txt      # 版本已固定

export SECRET_KEY=$(python3 -c 'import secrets; print(secrets.token_hex(32))')   # 必需，生产环境请固定保存
python app.py admin-reset            # 初始化数据库并设置管理员
python app.py serve                  # 启动，默认 http://127.0.0.1:5000
```

常用环境变量：`PORT`（端口）、`CLASHSHARE_BIND`（监听地址，默认 `127.0.0.1`）、`CLASHSHARE_SECURE_COOKIE`（`1` 时 Cookie 只走 HTTPS）、`CLASHSHARE_SYNC_INTERVAL`（3x-ui 同步间隔秒数，默认 120，最小 30）、`CLASHSHARE_TRUST_PROXY`（`1` 时信任单层反代头）、`CLASHSHARE_ALLOWED_ORIGINS`（允许的外部 Origin 域名，逗号分隔）、`CLASHSHARE_DB`（自定义 SQLite 路径）。

升级代码后执行 `python app.py migrate`（先自动备份到数据库所在目录旁的 `backups/`，默认 `instance/backups/`，再执行版本化迁移）；`serve` 启动时也会自动迁移。

---

## 📖 快速使用指南

### 1. 添加订阅分组
1. 在左侧导航点击“订阅分组”
2. 点击右上角“创建分组”
3. 输入分组名称（如：香港节点）；后续可在列表随时切换分组的启用/停用状态（停用后分组订阅链接返回 404）

### 2. 批量导入节点
1. 点击“节点管理”
2. 点击右上角“批量导入”
3. 粘贴机场订阅链接（仅允许 `http/https` 公网地址，内置防 SSRF 校验）
4. 选择归属分组并点击导入

### 3. 创建用户
1. 点击“用户管理”
2. 点击右上角“添加用户”，输入名称和备注
3. 在用户行点击“管理订阅分组”图标按钮为用户分配分组

### 4. 获取用户订阅链接
- 用户行“订阅链接”列默认展示 Clash YAML 订阅地址并提供一键复制按钮，导入 Clash Meta 客户端即可使用。
- 点击行尾 `⋯`（更多操作）菜单可复制 **Shadowrocket Base64 订阅链接**、启停订阅、更换订阅链接或删除用户。
- 两种订阅格式共用同一个链接后缀。可在「用户管理 → 编辑用户」启用自定义订阅后缀；保存新后缀会替换原自定义地址，关闭后恢复显示随机链接。点击「更换订阅链接」会撤销原令牌和旧自定义链接，客户端需更新地址。Shadowrocket 订阅会自动跳过链式代理和无标准分享链接格式的节点。

### 5. 对接 3x-ui 后端
1. 点击“3x-ui 后端”
2. 点击右上角“新增后端”，填写 3x-ui 面板地址、认证方式和订阅连接地址
3. 点击“测试连接”确认接口可用后，点击“确认保存”
4. 可在该页面查看各后端在线状态、同步入站、管理客户端、编辑或删除远端入站

### 6. 为用户挂载 3x-ui 节点
1. 点击“用户管理”
2. 在用户行点击“管理 3x-ui 节点”图标按钮
3. 可选择已有 3x-ui 入站并创建用户客户端
4. 也可点击“快捷新建入站”，按默认 `VLESS + TCP + 无 TLS + 随机端口` 快速创建
5. 创建成功后，该入站会立即进入当前用户的专属订阅

### 7. 覆盖用户订阅节点地址
在“用户管理”列表行首点击展开按钮（`>`）打开用户 3x-ui 节点详情，可为单个用户节点设置订阅 IP/域名和订阅端口。

该覆盖只影响用户订阅中生成的实际连接地址，适用于外部端口转发、反代入口、隧道入口等场景；3x-ui 原入站不会被修改，用户流量按专属 3x-ui 客户端统计。

---

## 🛠️ 故障排除

- **服务启动失败**：`journalctl -u clashshare -n 100 --no-pager`。缺少 `SECRET_KEY` 时 `serve` 会拒绝启动，检查 `/etc/clashshare/environment`。
- **No module named 'xxx'**：脚本安装执行 `sudo clashshare update`；手动运行时在虚拟环境中 `pip install -r requirements.txt`。
- **端口被占用**：`sudo clashshare port` 修改端口（写入 `/etc/clashshare/environment`），并同步修改反向代理上游；手动运行时设置 `PORT` 环境变量。
- **能打开页面但无法登录**：`CLASHSHARE_SECURE_COOKIE=1` 时只能通过 HTTPS 登录；纯 HTTP 本地访问需设为 `0`。
- **写操作返回 403 / 提示来源或 CSRF 校验失败**：确认反向代理传递了正确的 `Host` 或 `X-Forwarded-Host`；若反代改写了 `Host`，请在环境变量中配置 `CLASHSHARE_ALLOWED_ORIGINS=你的域名` 并重启服务。
- **登录提示请求过于频繁（429）**：同一 IP+用户名 5 分钟内失败 5 次或同 IP 20 次会触发限速，等待 5 分钟后重试；反代场景请配置 `CLASHSHARE_TRUST_PROXY=1` 并透传 `X-Forwarded-For`，避免所有请求被识别为 `127.0.0.1`。
- **更新后异常**：`sudo clashshare rollback` 回到更新前的代码和数据库；手动恢复备份见 [INSTALL.md](INSTALL.md#回滚)。
- **外网无法访问**：服务默认只监听 `127.0.0.1`，这是预期行为，请配置 HTTPS 反向代理。

---

## 支持的协议

- Shadowsocks (SS)
- ShadowsocksR (SSR)
- VMess
- VLESS (包括 Reality)
- Hysteria2
- AnyTLS
- Trojan
- HTTP/HTTPS
- SOCKS4/SOCKS5

## ✨ 功能特性

### Web 管理功能
- 🌐 **响应式界面与暗色主题**：固定侧栏（宽屏可折叠、窄屏为抽屉）、概览仪表盘（协议分布、接近流量上限的用户、3x-ui 后端在线状态），跟随系统自动切换浅色/暗色主题
- 👤 **多用户管理**：多个用户可以共享同一个订阅分组，支持启停、自定义后缀与换链接
- 📡 **订阅分组管理**：支持创建分组、批量管理节点与分组启停开关
- 🔗 **独立订阅**：每个用户有独立的订阅链接
- 🚀 **多客户端格式**：同一用户可获取 Clash YAML 和 Shadowrocket Base64 订阅
- 📝 **模板管理**：自定义 Clash 配置模板，支持从现有 YAML 配置导入
- 🔗 **链式代理**：支持批量创建多级代理节点
- 🔢 **节点排序**：支持拖拽、键盘方向键与指定位置调整节点输出顺序
- ✏️ **节点编辑**：手动创建、批量删除或编辑节点配置
- 🛡️ **安全加固**：每会话 CSRF Token 与同源校验、登录限速、修改密码自动失效旧会话、全量转义防 XSS 与无内联脚本（兼容严格 CSP）

### 3x-ui 对接功能
- 🔌 **多后端管理**：可配置多个 3x-ui 后端，支持会话复用、连接测试与 15 秒状态轮询（页面隐藏自动暂停）
- 🌐 **入站管理**：支持同步、查看、新建、编辑和删除 3x-ui 入站节点
- 👥 **用户客户端挂载**：为用户在指定入站下创建独立客户端（随机 `subId`），自动进入用户订阅；远端删除失败时支持选择“仅删除本地记录”
- ⚡ **快捷新建入站**：在用户目录中快速创建可订阅协议入站，并同步创建用户客户端
- 🧭 **订阅地址覆盖**：支持按用户节点覆盖订阅输出的 IP/域名和端口，不影响远端入站
- 📊 **流量累计账本**：按增量累计用户已用流量，远端重置或删建绑定不会清零总用量
- 🧱 **母子限额分离**：用户总流量限制作为母限制；单个入站节点的总流量/到期/重置作为子限制

### 协议支持
- ✅ 支持多种主流代理协议（见上方列表）
- ✅ 自动解析订阅链接和单节点分享链接
- ✅ 国内外智能分流（中国直连，国外走代理）
- ✅ 生成适配 Clash Meta 的配置文件
- ✅ 支持自定义配置选项

---

## 💻 命令行模式（可选）

如果你只想使用命令行转换订阅，无需启动 Web 界面：

### 基本用法

```bash
# 从订阅链接转换
python converter.py --url "https://your-subscription-url" --output clash_config.yaml

# 从本地文件读取订阅
python converter.py --file subscription.txt --output clash_config.yaml

# 混合模式：既有订阅又有单节点
python converter.py --url "https://sub-url" --nodes "vmess://xxx" "ss://yyy" --output config.yaml
```

### 参数说明

- `--url`: 订阅链接 URL
- `--file`: 本地订阅文件路径
- `--nodes`: 单个节点分享链接（可以多个）
- `--output`: 输出的 YAML 配置文件路径（默认：clash_config.yaml）
- `--proxy-group`: 代理组名称（默认：🚀 节点选择）

## 配置说明

生成的配置文件包含以下分流规则：

- 🎯 **国内直连**：中国大陆的域名和 IP 直接连接
- 🚀 **代理访问**：国外网站通过代理访问
- 📺 **流媒体优化**：常见流媒体平台规则
- 🛑 **广告拦截**：拦截常见广告域名

## 示例

### 输入订阅内容示例

```
vmess://eyJ2IjoiMiIsInBzIjoi5rWL6K+V6IqC54K5IiwiYWRkIjoiZXhhbXBsZS5jb20iLCJwb3J0IjoiNDQzIiwiaWQiOiJ1dWlkLXN0cmluZyIsImFpZCI6IjAiLCJuZXQiOiJ3cyIsInR5cGUiOiJub25lIiwiaG9zdCI6ImV4YW1wbGUuY29tIiwicGF0aCI6Ii9wYXRoIiwidGxzIjoidGxzIn0=
ss://YWVzLTI1Ni1nY206cGFzc3dvcmRAMTkyLjE2OC4xLjE6ODM4OA==#测试节点
```

### 输出配置示例

生成的 YAML 配置文件将包含完整的 Clash Meta 配置结构。

---

## 📚 更多文档

- [启动说明.md](启动说明.md) - 详细的启动和配置说明
- [INSTALL.md](INSTALL.md) - Linux 安装、更新、回滚与卸载

---

## ⚠️ 注意事项

1. **安全性**：
   - 安装时设置管理员密码，对外访问使用 HTTPS
   - 不要与他人分享管理员账号
   - 定期备份数据库文件 `instance/clash_manager.db`

2. **网络要求**：
   - 批量导入时需要能够访问机场订阅链接
   - 用户访问订阅时需要能够访问你的服务器

3. **Clash 兼容性**：
   - 生成的配置文件适用于 Clash Meta 核心
   - 建议使用最新版本的 Clash Meta 客户端

4. **性能优化**：
   - 建议定期清理无用节点
   - 大量节点时可以使用订阅分组分类管理

5. **3x-ui 用户目录与同步说明**：
   - 停用用户会立即关闭订阅下载。后台同步会在 3x-ui 停用该用户的专属客户端，并根据用量执行用户总流量限制。
   - 共享节点凭证由代理后端管理，已发放的共享凭证需要在对应后端撤销。
   - 用户页按专属客户端执行流量上限、到期和删除。全局 3x-ui 管理页维护入站设置。
   - 3x-ui 同步由 `serve` 进程内的后台线程每 `CLASHSHARE_SYNC_INTERVAL` 秒（默认 120，最小 30）执行，并通过 `instance/sync.lock` 文件锁与手动 `sync-xui` 互斥，不再需要 systemd 定时器。
   - 当 3x-ui 后端暂时不可达时，订阅会继续使用最近一次同步成功的本地快照，不会因此丢弃节点；仅在远端明确删除、禁用、到期或超额时排除。
   - 用户已用流量按累计账本记录（基于增量统计），远端流量重置或删建绑定不会清零用户总用量；管理员手动修改已用流量时会同步重设账本基线。

---

## 🔄 更新日志

### v2.3.0 (2026-12-07)
- 🎨 **管理界面重构**：引入设计令牌统一样式表（`app.css`），支持自动浅色/暗色主题、响应式侧栏与数据表、概览面板（协议分布/接近上限用户/3x-ui 后端状态），直接输出 SVG 图标与本地国旗
- ✨ **前端交互与安全重构**：全量 HTML 转义防 XSS、去除内联事件适配严格 CSP、统一 `api()` 请求层与防重复提交、Toast/无障碍对话框、二维拖拽/键盘/指定位置节点排序、订阅分组启停开关、远端删除失败时支持“仅删除本地记录”
- 🛡️ **后端与会话安全加固**：每会话 CSRF Token + Origin/Referer 校验、登录限速（429）、改密自动失效旧会话、启动强制校验 `SECRET_KEY`、批量导入防 SSRF（仅 `http/https`、拒绝内网/元数据地址、限制重定向与大小）
- 🔄 **3x-ui 同步与数据库可靠性升级**：SQLite 启用 WAL 模式与版本化自动备份迁移（`app.py migrate`）、三阶段故障隔离同步、后端不可达保留上次成功快照、用户流量累计账本、客户端随机 `subId` 轮换与连接会话复用
- 🚀 **运维与工程化**：重写 `install.sh` 支持一键更新与回滚、新增 `Dockerfile` 与 GitHub Actions 测试/镜像发布工作流（Python + Node + ShellCheck）

### v2.2 (2026-06-29)
- ✅ 新增 3x-ui 后端对接、入站管理和用户客户端挂载
- ✅ 新增用户目录快捷新建 3x-ui 入站并自动进入用户订阅
- ✅ 新增用户节点订阅 IP/域名和端口覆盖，支持外部转发场景
- ✅ 区分用户总流量母限制和单个入站节点子限制
- ✅ 优化用户节点弹窗打开速度，支持本地缓存快速展示
- ✅ 删除用户目录远端节点时同步删除对应 3x-ui 入站及本地映射

### v2.1 (2025-10-09)
- ✅ 新增节点自定义排序功能
- ✅ 修复多用户共享订阅的问题
- ✅ 优化前端界面显示
- ✅ 增强自动刷新功能

### v2.0
- ✅ 完整的 Web 管理界面
- ✅ 多用户管理系统
- ✅ 配置模板功能
- ✅ 链式代理支持

---

## 📞 支持

如果遇到问题：
1. 查看上方的"故障排除"章节
2. 查看详细文档 [启动说明.md](启动说明.md)
3. 检查控制台错误信息

---

## 📄 许可证

MIT License
