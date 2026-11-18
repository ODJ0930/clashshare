#!/usr/bin/env bash
#
# ClashShare 安装 / 管理脚本（Linux + systemd）
#
# 用法: sudo bash install.sh [install|update|rollback|uninstall|status|admin-reset|port|start|stop|restart]
# 不带参数且在终端中运行时显示交互菜单；非交互（如管道执行）且不带参数时执行 install。
#
# 可选环境变量:
#   CLASHSHARE_REF            安装/更新的 Git 分支、标签或提交（默认 main）
#   CLASHSHARE_REPO           Git 仓库地址（仅首次安装时使用）
#   CLASHSHARE_PORT           非交互安装时的监听端口（默认 5000）
#   CLASHSHARE_AUTO_ROLLBACK  更新失败时是否自动回滚：1=是，0=否，未设置=交互询问（非交互时自动回滚）

set -Eeuo pipefail
umask 022

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
SERVICE_NAME="clashshare"
SERVICE_USER="clashshare"
INSTALL_DIR="/opt/clashshare"
VENV_DIR="/opt/venvs/clashshare"
ENV_DIR="/etc/clashshare"
ENV_FILE="$ENV_DIR/environment"
UNIT_DIR="/etc/systemd/system"
BACKUP_DIR="/var/backups/clashshare"
STATE_FILE="$BACKUP_DIR/last-update"
MANAGE_CMD="/usr/local/bin/clashshare"
LEGACY_UNITS=(clashshare-sync.timer clashshare-sync.service)
REPO_URL="${CLASHSHARE_REPO:-https://github.com/ODJ0930/clashshare.git}"
TARGET_REF="${CLASHSHARE_REF:-main}"
DEFAULT_PORT=5000
DEFAULT_SYNC_INTERVAL=120
HEALTH_TIMEOUT=20

# 本次运行创建的临时文件，退出时清理
TMP_PATHS=()
# 更新流程进行中（失败退出时提示回滚方法）
UPDATE_IN_PROGRESS=""
RUN_RC=0

if [[ -t 2 ]]; then
    RED=$'\033[0;31m' GREEN=$'\033[0;32m' YELLOW=$'\033[1;33m' BLUE=$'\033[0;34m' NC=$'\033[0m'
else
    RED="" GREEN="" YELLOW="" BLUE="" NC=""
fi

# ---------------------------------------------------------------------------
# 输出与错误处理
# 所有提示信息写 stderr；stdout 只用于函数“返回值”，可安全地用 $(...) 捕获。
# 会在 $(...) 中调用的函数只在真正出错时返回非 0，避免 ERR trap 误报。
# ---------------------------------------------------------------------------
print_info()    { printf '%s[INFO]%s %s\n' "$BLUE" "$NC" "$*" >&2; }
print_success() { printf '%s[ OK ]%s %s\n' "$GREEN" "$NC" "$*" >&2; }
print_warning() { printf '%s[WARN]%s %s\n' "$YELLOW" "$NC" "$*" >&2; }
print_error()   { printf '%s[FAIL]%s %s\n' "$RED" "$NC" "$*" >&2; }
die() { print_error "$*"; exit 1; }

on_error() {
    print_error "命令失败（退出码 $1，install.sh 第 $2 行）：$3"
}

cleanup_temps() {
    local path
    for path in ${TMP_PATHS[@]+"${TMP_PATHS[@]}"}; do
        if [[ -n "$path" && "$path" != "/" ]]; then rm -rf -- "$path"; fi
    done
}

cleanup() {
    local rc=$?
    trap - ERR
    cleanup_temps
    if [[ -n "${CLASHSHARE_SELF_COPY:-}" ]]; then rm -f -- "$CLASHSHARE_SELF_COPY"; fi
    if [[ $rc -ne 0 && -n "$UPDATE_IN_PROGRESS" ]]; then
        print_rollback_hint
    fi
    return "$rc"
}

# 故意使用单引号：$? 等在 trap 触发时才展开
# shellcheck disable=SC2016
ERR_TRAP='on_error $? $LINENO "$BASH_COMMAND"'
# shellcheck disable=SC2064
trap "$ERR_TRAP" ERR
trap cleanup EXIT

run_checked() {
    # 在子 shell 中运行命令并保持 set -e 生效（在 if / || 中调用函数会让 set -e 失效），
    # 退出码写入 RUN_RC。用于“失败后还要继续处理”的步骤（更新失败回滚、菜单项）。
    trap - ERR
    set +e
    (
        # shellcheck disable=SC2064
        trap "$ERR_TRAP" ERR
        trap cleanup_temps EXIT
        set -e
        "$@"
    )
    RUN_RC=$?
    set -e
    # shellcheck disable=SC2064
    trap "$ERR_TRAP" ERR
}

make_temp() {
    # 用法: make_temp 变量名 [目录]；创建临时文件并登记清理（不要在 $(...) 中调用）
    local __var=$1 __dir=${2:-${TMPDIR:-/tmp}} __path
    __path=$(mktemp "$__dir/.clashshare.XXXXXX")
    TMP_PATHS+=("$__path")
    printf -v "$__var" '%s' "$__path"
}

is_interactive() { [[ -t 0 && -t 1 ]]; }

ask_yes_no() {
    # 用法: ask_yes_no "提示" Y|N ；非交互时返回默认值
    local prompt=$1 default=$2 reply=""
    if is_interactive; then
        read -r -p "$prompt" reply || reply=""
    fi
    reply=${reply:-$default}
    [[ "$reply" == [Yy]* ]]
}

pause() {
    if is_interactive; then
        read -r -p "按回车键继续..." _ || true
    fi
}

show_banner() {
    if is_interactive; then clear || true; fi
    printf '%s' "$BLUE" >&2
    printf '%s\n' "==============================================" \
                  "      ClashShare 订阅管理系统 - 管理脚本" \
                  "==============================================" >&2
    printf '%s\n' "$NC" >&2
}

# ---------------------------------------------------------------------------
# 环境检查与依赖
# ---------------------------------------------------------------------------
check_root() {
    if [[ $EUID -ne 0 ]]; then
        die "此脚本需要 root 权限，请使用: sudo bash install.sh"
    fi
}

check_systemd() {
    if ! command -v systemctl >/dev/null 2>&1; then
        die "未检测到 systemd（systemctl），此脚本仅支持 systemd 系统；其它环境请使用 Docker。"
    fi
}

OS_ID="unknown"
OS_LIKE=""
detect_system() {
    if [[ -r /etc/os-release ]]; then
        # shellcheck disable=SC1091
        OS_ID=$(. /etc/os-release && printf '%s' "${ID:-unknown}")
        # shellcheck disable=SC1091
        OS_LIKE=$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")
    fi
    print_info "检测到系统: $OS_ID"
}

python_ok() {
    command -v python3 >/dev/null 2>&1 &&
        python3 -c 'import sys, venv, ensurepip; sys.exit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1
}

install_system_packages() {
    print_info "正在安装系统依赖..."
    case " $OS_ID $OS_LIKE " in
        *" debian "*|*" ubuntu "*)
            apt-get update
            DEBIAN_FRONTEND=noninteractive apt-get install -y \
                python3 python3-venv python3-pip git curl sqlite3 ca-certificates
            ;;
        *" rhel "*|*" centos "*|*" fedora "*|*" rocky "*|*" almalinux "*)
            if command -v dnf >/dev/null 2>&1; then
                dnf install -y python3 python3-pip git curl sqlite
            else
                yum install -y python3 python3-pip git curl sqlite
            fi
            ;;
        *)
            die "不支持自动安装依赖的系统: $OS_ID，请手动安装 python3(>=3.10, 含 venv)、git、curl 后重试"
            ;;
    esac
}

check_and_install_dependencies() {
    local missing=""
    python_ok || missing="$missing python3>=3.10(含venv)"
    command -v git >/dev/null 2>&1 || missing="$missing git"
    command -v curl >/dev/null 2>&1 || missing="$missing curl"
    if [[ -z "$missing" ]]; then
        print_success "系统依赖已满足（$(python3 --version 2>&1)）"
        return 0
    fi
    print_warning "缺少依赖:$missing"
    ask_yes_no "是否自动安装？[Y/n] " Y || die "用户取消安装"
    install_system_packages
    python_ok || die "Python 版本仍低于 3.10 或缺少 venv 模块，请手动安装后重试"
}

# ---------------------------------------------------------------------------
# 环境变量文件（/etc/clashshare/environment，唯一的配置来源）
# ---------------------------------------------------------------------------
env_value() {
    # 用法: env_value KEY [文件]；打印值（最后一次出现），不存在时输出空
    local key=$1 file=${2:-$ENV_FILE}
    if [[ ! -r "$file" ]]; then return 0; fi
    awk -v k="$key" '
        index($0, k "=") == 1 { v = substr($0, length(k) + 2) }
        END {
            if (v ~ /^".*"$/ || v ~ /^\047.*\047$/) v = substr(v, 2, length(v) - 2)
            if (v != "") print v
        }' "$file"
}

env_has() {
    local key=$1 file=${2:-$ENV_FILE}
    [[ -r "$file" ]] && grep -q "^$key=" "$file"
}

env_set() {
    # 用法: env_set KEY VALUE [注释]；已存在则替换该行，否则追加（附注释）。原子写入，权限 0600
    local key=$1 value=$2 comment=${3:-} tmp
    make_temp tmp "$ENV_DIR"
    if env_has "$key"; then
        awk -v k="$key" -v line="$key=$value" '
            index($0, k "=") == 1 { if (!done) print line; done = 1; next }
            { print }' "$ENV_FILE" > "$tmp"
    else
        cat "$ENV_FILE" > "$tmp"
        {
            if [[ -n "$comment" ]]; then printf '\n%s\n' "$comment"; fi
            printf '%s=%s\n' "$key" "$value"
        } >> "$tmp"
    fi
    chmod 600 "$tmp"
    if [[ $EUID -eq 0 ]]; then chown root:root "$tmp"; fi
    mv -f "$tmp" "$ENV_FILE"
}

generate_secret() {
    python3 -c 'import secrets; print(secrets.token_hex(32))'
}

ensure_env_file() {
    # 用法: ensure_env_file [端口]；端口为空时保留原值。SECRET_KEY 已存在时永不覆盖。
    local port=${1:-} secret
    install -d -m 700 "$ENV_DIR"
    if [[ ! -f "$ENV_FILE" ]]; then
        (umask 077 && printf '%s\n' \
            "# ClashShare 运行配置（systemd EnvironmentFile）。权限 0600 root，含密钥，请勿外泄。" \
            "# 修改后执行: systemctl restart $SERVICE_NAME" > "$ENV_FILE")
    fi
    chmod 600 "$ENV_FILE"
    if [[ $EUID -eq 0 ]]; then chown root:root "$ENV_DIR" "$ENV_FILE"; fi

    secret=$(env_value SECRET_KEY)
    if [[ -z "$secret" ]]; then
        env_set SECRET_KEY "$(generate_secret)" \
            "# Flask 会话签名密钥（自动生成；更新时不会覆盖；更换会使所有登录失效）"
        print_success "已生成 SECRET_KEY"
    fi
    if [[ -z "$port" ]] && ! valid_port "$(env_value PORT)"; then
        port=$(current_port)   # 兼容旧版：从 .port 或旧 unit 文件迁移端口
    fi
    if [[ -n "$port" ]]; then
        env_set PORT "$port" "# 服务监听端口（默认只监听 127.0.0.1，请通过 HTTPS 反向代理对外提供）"
    fi
    if ! env_has CLASHSHARE_SECURE_COOKIE; then
        env_set CLASHSHARE_SECURE_COOKIE 1 \
"# 1 = 登录 Cookie 只通过 HTTPS 发送（经 HTTPS 反向代理访问时必须为 1）。
# 仅当通过纯 HTTP 在本机访问（如 SSH 隧道到 127.0.0.1）时才改为 0。"
    fi
    if ! env_has CLASHSHARE_SYNC_INTERVAL; then
        env_set CLASHSHARE_SYNC_INTERVAL "$DEFAULT_SYNC_INTERVAL" \
            "# 3x-ui 同步间隔（秒），由 serve 进程内的后台线程执行"
    fi
    if ! env_has CLASHSHARE_ALLOWED_ORIGINS; then
        env_set CLASHSHARE_ALLOWED_ORIGINS "" \
"# 后台写操作会校验浏览器 Origin。若反向代理改写了 Host（如 proxy_set_header Host 127.0.0.1）
# 且未传 X-Forwarded-Host，请在此填写对外访问的域名，逗号分隔，例如 panel.example.com"
    fi
}

export_env_file() {
    # 把环境变量文件导出到当前（子）shell；逐行解析，不执行其中任何代码
    local line key value
    if [[ ! -r "$ENV_FILE" ]]; then return 0; fi
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
            key=${BASH_REMATCH[1]}
            value=${BASH_REMATCH[2]}
            if [[ "$value" =~ ^\"(.*)\"$ ]]; then value=${BASH_REMATCH[1]}; fi
            export "$key=$value"
        fi
    done < "$ENV_FILE"
}

# ---------------------------------------------------------------------------
# 端口
# ---------------------------------------------------------------------------
valid_port() {
    [[ "${1:-}" =~ ^[0-9]{1,5}$ ]] && (( 10#$1 >= 1 && 10#$1 <= 65535 ))
}

current_port() {
    # 依次读取：环境变量文件 → 旧版 .port → 旧版 unit 中的 PORT= → 默认值；只输出数字
    local port
    port=$(env_value PORT)
    if ! valid_port "$port" && [[ -r "$INSTALL_DIR/.port" ]]; then
        port=$(awk 'NR == 1 { gsub(/[^0-9]/, ""); print }' "$INSTALL_DIR/.port")
    fi
    if ! valid_port "$port" && [[ -r "$UNIT_DIR/$SERVICE_NAME.service" ]]; then
        port=$(awk 'match($0, /PORT=[0-9]+/) { print substr($0, RSTART + 5, RLENGTH - 5); exit }' \
            "$UNIT_DIR/$SERVICE_NAME.service")
    fi
    valid_port "$port" || port=$DEFAULT_PORT
    printf '%s\n' "$((10#$port))"
}

setup_port() {
    # 用法: port=$(setup_port 当前端口)；stdout 只输出端口数字，提示信息走 stderr
    local current=${1:-$DEFAULT_PORT} input
    if ! is_interactive; then
        input=${CLASHSHARE_PORT:-$current}
        valid_port "$input" || die "无效的端口号: $input"
        printf '%s\n' "$((10#$input))"
        return 0
    fi
    while true; do
        read -r -p "请输入监听端口 [默认: $current]: " input || input=""
        input=${input:-$current}
        if valid_port "$input"; then
            print_success "端口: $((10#$input))"
            printf '%s\n' "$((10#$input))"
            return 0
        fi
        print_error "无效的端口号: $input（应为 1-65535）"
    done
}

health_host() {
    local bind
    bind=$(env_value CLASHSHARE_BIND)
    case "$bind" in
        ""|0.0.0.0|127.0.0.1|localhost) printf '127.0.0.1\n' ;;
        ::|::1|"[::]"|"[::1]") printf '[::1]\n' ;;
        *:*) printf '[%s]\n' "$bind" ;;
        *) printf '%s\n' "$bind" ;;
    esac
}

# ---------------------------------------------------------------------------
# 数据库（备份/恢复不依赖应用代码）
# ---------------------------------------------------------------------------
database_path() {
    # 与 storage.py 的解析规则一致
    local custom
    custom=$(env_value CLASHSHARE_DB)
    if [[ -n "$custom" ]]; then
        printf '%s\n' "$custom"
    elif [[ -f "$INSTALL_DIR/clash_manager.db" && ! -e "$INSTALL_DIR/instance/clash_manager.db" ]]; then
        printf '%s\n' "$INSTALL_DIR/clash_manager.db"
    else
        printf '%s\n' "$INSTALL_DIR/instance/clash_manager.db"
    fi
}

has_database() { [[ -f "$(database_path)" ]]; }

backup_database() {
    # 用法: backup_database 目标文件
    # 优先 sqlite3 .backup，其次 Python 标准库 sqlite3，最后 cp（调用前服务需已停止）
    local dest=$1 db
    db=$(database_path)
    [[ -f "$db" ]] || die "数据库不存在: $db"
    [[ ! -e "$dest" ]] || die "备份文件已存在: $dest"
    install -d -m 700 "$(dirname "$dest")"
    if command -v sqlite3 >/dev/null 2>&1; then
        sqlite3 "$db" ".backup '$dest'"
    elif command -v python3 >/dev/null 2>&1; then
        python3 -I -c '
import pathlib, sqlite3, sys
src = sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
ok = dst.execute("PRAGMA quick_check").fetchone()[0] == "ok"
dst.close()
src.close()
sys.exit(0 if ok else 1)' "$db" "$dest"
    else
        cp -p "$db" "$dest"
        if [[ -f "$db-wal" ]]; then cp -p "$db-wal" "$dest-wal"; fi
    fi
    chmod 600 "$dest"
    print_success "数据库已备份: $dest"
}

restore_database() {
    local src=$1 db
    db=$(database_path)
    [[ -f "$src" ]] || die "备份文件不存在: $src"
    if [[ -f "$db" ]]; then
        install -d -m 700 "$BACKUP_DIR"
        mv -f "$db" "$BACKUP_DIR/failed-$(date -u +%Y%m%dT%H%M%SZ).db"
        print_info "失败版本的数据库已移到 $BACKUP_DIR/"
    fi
    rm -f "$db-wal" "$db-shm"
    install -o "$SERVICE_USER" -g "$SERVICE_USER" -m 600 "$src" "$db"
    if [[ -f "$src-wal" ]]; then
        install -o "$SERVICE_USER" -g "$SERVICE_USER" -m 600 "$src-wal" "$db-wal"
    fi
    print_success "数据库已从备份恢复: $src"
}

# ---------------------------------------------------------------------------
# 代码、虚拟环境、系统用户
# ---------------------------------------------------------------------------
git_dir() { git -C "$INSTALL_DIR" "$@"; }

resolve_ref() {
    # 用法: commit=$(resolve_ref 引用)；先 fetch，再按 远端分支 → 标签 → 提交 的顺序解析
    local ref=$1 candidate
    git_dir fetch --quiet --prune --tags origin >&2
    for candidate in "refs/remotes/origin/$ref" "refs/tags/$ref" "$ref"; do
        if git_dir rev-parse -q --verify "$candidate^{commit}" >/dev/null 2>&1; then
            git_dir rev-parse "$candidate^{commit}"
            return 0
        fi
    done
    die "无法解析版本: $ref（应为分支、标签或提交）"
}

checkout_commit() {
    git_dir -c advice.detachedHead=false checkout --quiet --force --detach "$1"
}

describe_commit() {
    if git_dir rev-parse -q --verify HEAD >/dev/null 2>&1; then
        git_dir log -1 --format='%h %s (%cd)' --date=short
    else
        printf 'unknown\n'
    fi
}

ensure_clean_worktree() {
    local dirty
    dirty=$(git_dir status --porcelain --untracked-files=no)
    if [[ "$dirty" == " M install.sh" ]]; then
        # 旧版脚本会把自身复制进安装目录，导致工作区显示“已修改”
        print_warning "还原被旧版脚本覆盖的 install.sh"
        git_dir checkout --quiet -- install.sh
        dirty=""
    fi
    if [[ -n "$dirty" ]]; then
        print_error "安装目录存在本地代码修改，请先处理后再更新:"
        printf '%s\n' "$dirty" >&2
        return 1
    fi
}

ensure_service_user() {
    if ! id "$SERVICE_USER" >/dev/null 2>&1; then
        useradd --system --user-group --home-dir "$INSTALL_DIR/instance" --no-create-home \
            --shell /usr/sbin/nologin "$SERVICE_USER"
        print_success "已创建系统用户 $SERVICE_USER"
    fi
}

prepare_data_dir() {
    local db
    install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 700 "$INSTALL_DIR/instance"
    db=$(database_path)
    if [[ "$db" == "$INSTALL_DIR/clash_manager.db" ]]; then
        # 旧版数据库位于代码目录（ProtectSystem=strict 下服务无法写入）：复制到 instance/，原文件保留
        print_info "迁移旧版数据库到 $INSTALL_DIR/instance/"
        backup_database "$INSTALL_DIR/instance/clash_manager.db"
    fi
    # 修正所有权，避免以 root 手动运行过 app.py 后服务无权写入
    chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR/instance"
    find "$INSTALL_DIR/instance" -maxdepth 1 -type f -name '*.db*' -exec chmod 600 {} +
}

install_python_dependencies() {
    if [[ ! -x "$VENV_DIR/bin/python" ]]; then
        print_info "创建虚拟环境 $VENV_DIR"
        install -d -m 755 "$(dirname "$VENV_DIR")"
        python3 -m venv "$VENV_DIR"
    fi
    print_info "安装 Python 依赖（requirements.txt 固定版本）..."
    "$VENV_DIR/bin/python" -m pip install --disable-pip-version-check --no-input --quiet \
        -r "$INSTALL_DIR/requirements.txt"
    print_success "Python 依赖已安装（$("$VENV_DIR/bin/python" --version 2>&1)）"
}

run_app() {
    # 以服务用户、与 systemd 相同的环境变量运行 app.py 子命令
    (
        cd "$INSTALL_DIR"
        export_env_file
        exec runuser -u "$SERVICE_USER" -- "$VENV_DIR/bin/python" -B "$INSTALL_DIR/app.py" "$@"
    )
}

# ---------------------------------------------------------------------------
# systemd
# ---------------------------------------------------------------------------
write_systemd_unit() {
    local tmp
    make_temp tmp "$UNIT_DIR"
    # 不写任何 Environment= 行：配置只来自 $ENV_FILE，避免两处不一致
    cat > "$tmp" <<EOF
# 由 install.sh 生成，更新时会被覆盖。自定义请使用: systemctl edit $SERVICE_NAME
[Unit]
Description=ClashShare subscription manager
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$VENV_DIR/bin/python -B $INSTALL_DIR/app.py serve
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
ReadWritePaths=$INSTALL_DIR/instance

[Install]
WantedBy=multi-user.target
EOF
    chmod 644 "$tmp"
    mv -f "$tmp" "$UNIT_DIR/$SERVICE_NAME.service"
}

stop_legacy_sync_units() {
    local unit
    for unit in "${LEGACY_UNITS[@]}"; do
        systemctl stop "$unit" >/dev/null 2>&1 || true
    done
}

remove_legacy_sync_units() {
    # 3x-ui 同步已改为 serve 进程内线程，移除旧版 sync timer/service
    local unit found=0
    for unit in "${LEGACY_UNITS[@]}"; do
        if [[ -e "$UNIT_DIR/$unit" || -e "$UNIT_DIR/$unit.d" ]]; then found=1; fi
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
        rm -f "$UNIT_DIR/$unit" "$UNIT_DIR/$SERVICE_NAME.service.wants/$unit"
        rm -rf "${UNIT_DIR:?}/$unit.d"
        systemctl reset-failed "$unit" >/dev/null 2>&1 || true
    done
    rmdir "$UNIT_DIR/$SERVICE_NAME.service.wants" 2>/dev/null || true
    if [[ $found -eq 1 ]]; then print_success "已移除旧版 clashshare-sync.timer/.service"; fi
}

install_units() {
    remove_legacy_sync_units
    write_systemd_unit
    systemctl daemon-reload
    systemctl enable --quiet "$SERVICE_NAME.service"
}

health_check() {
    # 轮询 /login，最长约 HEALTH_TIMEOUT 秒
    local port url code="" i
    port=$(current_port)
    url="http://$(health_host):$port/login"
    for ((i = 1; i <= HEALTH_TIMEOUT; i++)); do
        code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url" 2>/dev/null) || true
        if [[ "$code" == "200" ]]; then
            print_success "健康检查通过: $url"
            return 0
        fi
        sleep 1
    done
    print_error "健康检查失败: $url（最后状态码: ${code:-无响应}）"
    print_info "查看日志: journalctl -u $SERVICE_NAME -n 100 --no-pager"
    return 1
}

start_service() {
    print_info "启动服务..."
    systemctl restart "$SERVICE_NAME"
    health_check
}

stop_service() {
    if systemctl is-active --quiet "$SERVICE_NAME"; then
        print_info "停止服务..."
        systemctl stop "$SERVICE_NAME"
    fi
}

create_manage_command() {
    cat > "$MANAGE_CMD" <<EOF
#!/usr/bin/env bash
# 由 install.sh 生成：ClashShare 管理命令
if [[ ! -f "$INSTALL_DIR/install.sh" ]]; then
    echo "错误: 找不到 $INSTALL_DIR/install.sh" >&2
    exit 1
fi
exec bash "$INSTALL_DIR/install.sh" "\$@"
EOF
    chmod 755 "$MANAGE_CMD"
}

print_access_info() {
    local port
    port=$(current_port)
    print_info "当前版本: $(describe_commit)"
    print_info "本机监听: http://$(health_host):$port（默认只监听 127.0.0.1，外网无法直接访问）"
    print_info "对外访问请配置 HTTPS 反向代理（Nginx/Caddy）指向上述地址，并对 /sub/ 路径关闭或脱敏访问日志。"
    print_info "配置文件: $ENV_FILE（修改后 systemctl restart $SERVICE_NAME）"
    if [[ "$(env_value CLASHSHARE_SECURE_COOKIE)" == "1" ]]; then
        print_info "CLASHSHARE_SECURE_COOKIE=1：只能通过 HTTPS 登录；纯 HTTP 本地访问需改为 0。"
    fi
}

# ---------------------------------------------------------------------------
# 安装
# ---------------------------------------------------------------------------
initialize_database() {
    if has_database; then
        print_info "执行数据库迁移..."
        run_app migrate
    elif is_interactive; then
        print_info "初始化数据库并设置管理员账号..."
        run_app admin-reset
    else
        print_info "初始化数据库..."
        run_app init-db
        print_warning "尚未设置管理员账号，请在终端执行: sudo clashshare admin-reset"
    fi
}

install_main() {
    show_banner
    if [[ -d "$INSTALL_DIR/.git" ]]; then
        print_info "检测到已安装，转为执行更新"
        update_main
        return
    fi
    if [[ -e "$INSTALL_DIR" ]]; then
        die "$INSTALL_DIR 已存在但不是 Git 工作副本，请执行 update（会转换为 Git 部署）或手动处理"
    fi

    check_and_install_dependencies
    ensure_service_user

    print_info "克隆代码: $REPO_URL（版本: $TARGET_REF）"
    git clone --quiet "$REPO_URL" "$INSTALL_DIR"
    local commit port
    commit=$(resolve_ref "$TARGET_REF")
    checkout_commit "$commit"
    print_success "代码版本: $(describe_commit)"

    install_python_dependencies

    port=$(setup_port "$(current_port)")
    valid_port "$port" || die "端口无效: $port"
    ensure_env_file "$port"
    rm -f "$INSTALL_DIR/.port"

    prepare_data_dir
    initialize_database
    install_units
    create_manage_command

    start_service || die "服务未通过健康检查，请查看日志后重试"
    print_success "================ 安装完成 ================"
    print_access_info
    print_info "管理命令: sudo clashshare [update|rollback|status|admin-reset|port|restart]"
}

# ---------------------------------------------------------------------------
# 更新与回滚
# ---------------------------------------------------------------------------
read_state() {
    env_value "$1" "$STATE_FILE"
}

print_rollback_hint() {
    local prev backup prev_dir
    prev=$(read_state PREV_COMMIT)
    backup=$(read_state BACKUP_FILE)
    prev_dir=$(read_state PREV_DIR)
    print_warning "更新未完成。可执行 sudo clashshare rollback 自动回滚，或手动执行："
    {
        printf '  systemctl stop %s\n' "$SERVICE_NAME"
        if [[ -n "$prev_dir" ]]; then
            printf '  mv %s %s.failed && mv %s %s\n' "$INSTALL_DIR" "$INSTALL_DIR" "$prev_dir" "$INSTALL_DIR"
        elif [[ -n "$prev" ]]; then
            printf '  git -C %s checkout --force --detach %s\n' "$INSTALL_DIR" "$prev"
            printf '  %s/bin/python -m pip install -r %s/requirements.txt\n' "$VENV_DIR" "$INSTALL_DIR"
        fi
        if [[ -n "$backup" && -f "$backup" ]]; then
            printf '  install -o %s -g %s -m 600 %s %s\n' "$SERVICE_USER" "$SERVICE_USER" "$backup" "$(database_path)"
        fi
        printf '  systemctl start %s\n' "$SERVICE_NAME"
    } >&2
}

convert_to_git_checkout() {
    # 旧部署不是 Git 工作副本：原目录整体保留用于回滚，克隆新代码并复制数据
    local prev_dir=$1
    print_warning "$INSTALL_DIR 不是 Git 工作副本，将改为 Git 部署，原目录保留为 $prev_dir"
    mv "$INSTALL_DIR" "$prev_dir"
    git clone --quiet "$REPO_URL" "$INSTALL_DIR"
    if [[ -d "$prev_dir/instance" ]]; then
        cp -a "$prev_dir/instance" "$INSTALL_DIR/instance"
    fi
    if [[ -f "$prev_dir/clash_manager.db" ]]; then
        cp -p "$prev_dir/clash_manager.db" "$INSTALL_DIR/clash_manager.db"
    fi
    if [[ -f "$prev_dir/.port" ]]; then
        cp -p "$prev_dir/.port" "$INSTALL_DIR/.port"
    fi
}

apply_update() {
    # 通过 run_checked 在子 shell 中执行：任一步骤失败即中止，由调用方决定是否回滚
    local target=$1 backup=$2 prev_dir=$3

    print_info "[1/7] 停止旧版同步定时器和服务"
    stop_legacy_sync_units
    stop_service

    print_info "[2/7] 备份数据库"
    if has_database; then
        backup_database "$backup"
    else
        print_warning "未找到数据库，跳过备份"
    fi

    print_info "[3/7] 切换代码版本"
    if [[ -n "$prev_dir" ]]; then
        convert_to_git_checkout "$prev_dir"
        target=$(resolve_ref "$TARGET_REF")
    fi
    checkout_commit "$target"
    print_success "代码版本: $(describe_commit)"

    print_info "[4/7] 安装 Python 依赖"
    install_python_dependencies

    print_info "[5/7] 数据库迁移"
    ensure_env_file ""
    rm -f "$INSTALL_DIR/.port"
    prepare_data_dir
    if has_database; then
        run_app migrate
    else
        run_app init-db
    fi

    print_info "[6/7] 刷新 systemd 配置"
    install_units
    create_manage_command

    print_info "[7/7] 启动服务并检查健康状态"
    start_service
}

rollback_to() {
    local prev=$1 backup=$2 prev_dir=$3
    print_warning "开始回滚..."
    systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
    if [[ -n "$prev_dir" ]]; then
        [[ -d "$prev_dir" ]] || die "原安装目录不存在: $prev_dir"
        if [[ -e "$INSTALL_DIR" ]]; then
            mv "$INSTALL_DIR" "$INSTALL_DIR.failed-$(date -u +%Y%m%dT%H%M%SZ)"
        fi
        mv "$prev_dir" "$INSTALL_DIR"
    elif [[ -n "$prev" ]]; then
        checkout_commit "$prev"
    else
        die "没有可回滚的版本信息"
    fi
    print_info "代码已回到: $(describe_commit)"
    install_python_dependencies
    if [[ -n "$backup" && -f "$backup" ]]; then
        restore_database "$backup"
    fi
    write_systemd_unit
    systemctl daemon-reload
    start_service
    print_success "回滚完成"
}

run_rollback_from_state() {
    # 结果写入 RUN_RC
    [[ -r "$STATE_FILE" ]] || die "没有找到更新记录（$STATE_FILE），无法自动回滚"
    run_checked rollback_to "$(read_state PREV_COMMIT)" "$(read_state BACKUP_FILE)" "$(read_state PREV_DIR)"
    if [[ $RUN_RC -eq 0 ]]; then
        rm -f "$STATE_FILE"
        UPDATE_IN_PROGRESS=""
    fi
}

want_auto_rollback() {
    case "${CLASHSHARE_AUTO_ROLLBACK:-}" in
        1|yes|true) return 0 ;;
        0|no|false) return 1 ;;
    esac
    ask_yes_no "更新失败，是否自动回滚到更新前的代码和数据库？[Y/n] " Y
}

update_main() {
    show_banner
    [[ -d "$INSTALL_DIR" ]] || die "未检测到已安装的程序，请先执行安装"
    check_and_install_dependencies
    ensure_service_user

    local stamp prev="" prev_dir="" target="" backup
    stamp=$(date -u +%Y%m%dT%H%M%SZ)

    if [[ -d "$INSTALL_DIR/.git" ]]; then
        ensure_clean_worktree
        prev=$(git_dir rev-parse HEAD)
        # 只下载对象、不改动工作区：此时服务仍在运行旧代码
        target=$(resolve_ref "$TARGET_REF")
        print_info "当前版本: $(describe_commit)"
        print_info "目标版本: $(git_dir log -1 --format='%h %s (%cd)' --date=short "$target") [$TARGET_REF]"
        if [[ "$prev" == "$target" ]]; then
            print_info "代码已是目标版本，仍会刷新依赖、迁移和 systemd 配置"
        fi
    else
        prev_dir="$INSTALL_DIR.pre-git-$stamp"
        ask_yes_no "$INSTALL_DIR 不是 Git 工作副本，将转换为 Git 部署（原目录保留），继续？[Y/n] " Y ||
            die "用户取消"
    fi

    backup="$BACKUP_DIR/pre-update-$stamp${prev:+-${prev:0:12}}.db"
    install -d -m 700 "$BACKUP_DIR"
    (umask 077 && printf 'PREV_COMMIT=%s\nPREV_DIR=%s\nBACKUP_FILE=%s\nTARGET_REF=%s\nSTARTED_AT=%s\n' \
        "$prev" "$prev_dir" "$backup" "$TARGET_REF" "$stamp" > "$STATE_FILE")
    UPDATE_IN_PROGRESS=1

    run_checked apply_update "$target" "$backup" "$prev_dir"
    if [[ $RUN_RC -eq 0 ]]; then
        UPDATE_IN_PROGRESS=""
        print_success "================ 更新完成 ================"
        print_access_info
        if [[ -f "$backup" ]]; then print_info "更新前数据库备份: $backup"; fi
        if [[ -n "$prev_dir" ]]; then print_info "确认无误后可删除旧目录: rm -rf $prev_dir"; fi
        print_info "如需回滚: sudo clashshare rollback"
        return 0
    fi

    print_error "更新失败（退出码 $RUN_RC）"
    if want_auto_rollback; then
        run_rollback_from_state
        if [[ $RUN_RC -eq 0 ]]; then
            die "更新失败，已回滚到更新前的代码和数据库"
        fi
        print_error "自动回滚失败"
    fi
    UPDATE_IN_PROGRESS=""
    print_rollback_hint
    exit 1
}

rollback_main() {
    show_banner
    [[ -r "$STATE_FILE" ]] || die "没有找到更新记录（$STATE_FILE）"
    print_info "将回滚到: $(read_state PREV_COMMIT)$(read_state PREV_DIR)"
    print_info "数据库备份: $(read_state BACKUP_FILE)（备份之后写入的数据会丢失）"
    ask_yes_no "确认回滚？[y/N] " N || die "用户取消"
    run_rollback_from_state
    if [[ $RUN_RC -ne 0 ]]; then
        print_rollback_hint
        die "回滚失败"
    fi
}

# ---------------------------------------------------------------------------
# 卸载
# ---------------------------------------------------------------------------
uninstall_main() {
    show_banner
    is_interactive || die "卸载需要在终端中交互确认"
    print_warning "即将卸载 ClashShare"
    local keep_data=0 remove_user=0 backup
    if ask_yes_no "是否保留数据（备份数据库并保留 $ENV_DIR）？[Y/n] " Y; then keep_data=1; fi
    if ask_yes_no "是否删除系统用户 $SERVICE_USER？[y/N] " N; then remove_user=1; fi
    if ! ask_yes_no "确定要卸载吗？[y/N] " N; then
        print_info "已取消"
        return 0
    fi

    systemctl disable --now "$SERVICE_NAME.service" >/dev/null 2>&1 || true
    remove_legacy_sync_units

    if [[ $keep_data -eq 1 ]]; then
        backup="$BACKUP_DIR/uninstall-$(date -u +%Y%m%dT%H%M%SZ).db"
        if has_database; then
            backup_database "$backup"
            print_success "数据库已保存到: $backup"
        else
            print_warning "未找到数据库，未生成备份"
        fi
    fi

    rm -f "$UNIT_DIR/$SERVICE_NAME.service" "$UNIT_DIR/multi-user.target.wants/$SERVICE_NAME.service"
    rm -rf "${UNIT_DIR:?}/$SERVICE_NAME.service.d" "${UNIT_DIR:?}/$SERVICE_NAME.service.wants"
    systemctl daemon-reload
    systemctl reset-failed "$SERVICE_NAME.service" >/dev/null 2>&1 || true

    rm -f "$MANAGE_CMD"
    rm -rf "${VENV_DIR:?}"
    rmdir "$(dirname "$VENV_DIR")" 2>/dev/null || true
    rm -rf "${INSTALL_DIR:?}"

    if [[ $keep_data -eq 1 ]]; then
        print_info "已保留 $ENV_DIR（含 SECRET_KEY），不再需要时请手动删除"
    else
        rm -rf "${ENV_DIR:?}"
    fi
    if [[ $remove_user -eq 1 ]] && id "$SERVICE_USER" >/dev/null 2>&1; then
        userdel "$SERVICE_USER" || print_warning "删除用户 $SERVICE_USER 失败"
        if getent group "$SERVICE_USER" >/dev/null 2>&1; then groupdel "$SERVICE_USER" || true; fi
    fi
    if [[ -d "$BACKUP_DIR" ]]; then
        print_info "历史备份仍在 $BACKUP_DIR（含订阅数据），不需要时请手动删除"
    fi
    print_success "================ 卸载完成 ================"
}

# ---------------------------------------------------------------------------
# 状态、端口、管理员
# ---------------------------------------------------------------------------
show_status() {
    show_banner
    [[ -d "$INSTALL_DIR" ]] || die "未检测到已安装的程序"
    if systemctl is-active --quiet "$SERVICE_NAME"; then
        print_success "服务状态: 运行中"
    else
        print_error "服务状态: 未运行"
    fi
    print_access_info
    local interval db unit
    interval=$(env_value CLASHSHARE_SYNC_INTERVAL)
    print_info "3x-ui 同步间隔: ${interval:-$DEFAULT_SYNC_INTERVAL} 秒（serve 进程内执行）"
    db=$(database_path)
    if [[ -f "$db" ]]; then
        print_info "数据库: $db（$(du -h "$db" | cut -f1)）"
    fi
    for unit in "${LEGACY_UNITS[@]}"; do
        if [[ -e "$UNIT_DIR/$unit" ]]; then
            print_warning "检测到旧版 $unit，执行一次 update 会将其移除"
        fi
    done
    print_info "日志: journalctl -u $SERVICE_NAME -f"
}

change_port() {
    show_banner
    [[ -f "$ENV_FILE" ]] || die "未检测到已安装的程序"
    local port
    port=$(setup_port "$(current_port)")
    valid_port "$port" || die "端口无效: $port"
    env_set PORT "$port"
    rm -f "$INSTALL_DIR/.port"
    print_success "端口已写入 $ENV_FILE"
    print_warning "如有反向代理，请同步修改其上游端口"
    start_service
}

reset_admin_password() {
    [[ -f "$ENV_FILE" ]] || die "未检测到已安装的程序"
    is_interactive || die "重置管理员需要在终端中运行"
    if has_database; then
        backup_database "$BACKUP_DIR/admin-reset-$(date -u +%Y%m%dT%H%M%SZ).db"
    fi
    run_app admin-reset
}

# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------
show_menu() {
    show_banner
    printf '%s\n' \
        "  1) 安装" "  2) 更新" "  3) 回滚到上次更新前" "  4) 卸载" \
        "  5) 重置管理员密码" "  6) 修改端口" "  7) 查看状态" \
        "  8) 启动服务" "  9) 停止服务" " 10) 重启服务" "  0) 退出" "" >&2
}

run_menu_action() {
    # 菜单项在子 shell 中执行：失败（die）后回到菜单而不是退出脚本
    run_checked "$@"
    if [[ $RUN_RC -ne 0 ]]; then print_error "操作失败（退出码 $RUN_RC）"; fi
    pause
}

menu_loop() {
    local choice
    while true; do
        show_menu
        read -r -p "请输入选项 [0-10]: " choice || exit 0
        case "$choice" in
            1) run_menu_action install_main ;;
            2) run_menu_action update_main ;;
            3) run_menu_action rollback_main ;;
            4) uninstall_main; exit 0 ;;
            5) run_menu_action reset_admin_password ;;
            6) run_menu_action change_port ;;
            7) run_menu_action show_status ;;
            8|10) run_menu_action start_service ;;
            9) run_menu_action stop_service ;;
            0) exit 0 ;;
            *) print_error "无效的选项" ;;
        esac
    done
}

reexec_outside_install_dir() {
    # 从安装目录运行（clashshare 命令）时，先复制到临时文件再执行，避免更新代码时改写正在执行的脚本
    local self copy
    if [[ -n "${CLASHSHARE_SELF_COPY:-}" || -z "${BASH_SOURCE[0]:-}" ]]; then return 0; fi
    self=$(readlink -f "${BASH_SOURCE[0]}")
    if [[ "$self" != "$INSTALL_DIR"/* ]]; then return 0; fi
    copy=$(mktemp "${TMPDIR:-/tmp}/clashshare-install.XXXXXX")
    cp "$self" "$copy"
    CLASHSHARE_SELF_COPY=$copy exec bash "$copy" "$@"
}

usage() {
    printf '用法: %s [install|update|rollback|uninstall|status|admin-reset|port|start|stop|restart]\n' "${BASH_SOURCE[0]:-install.sh}" >&2
}

main() {
    local action=${1:-}
    case "$action" in
        -h|--help|help) usage; return 0 ;;
    esac
    check_root
    check_systemd
    reexec_outside_install_dir "$@"
    detect_system
    case "$action" in
        "")
            if is_interactive; then
                menu_loop
            else
                print_info "非交互执行，开始安装..."
                install_main
            fi
            ;;
        install) install_main ;;
        update) update_main ;;
        rollback) rollback_main ;;
        uninstall) uninstall_main ;;
        status) show_status ;;
        admin-reset) reset_admin_password ;;
        port) change_port ;;
        start|restart) start_service ;;
        stop) stop_service ;;
        *) usage; return 1 ;;
    esac
}

# 被 source 时（测试）只加载函数；通过管道执行时 BASH_SOURCE 为空
if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
    exit $?
fi
