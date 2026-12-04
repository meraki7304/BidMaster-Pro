#!/usr/bin/env bash
set -euo pipefail

COMPOSE_FILE="docker-compose.1panel.yml"
SERVICE="api"
HEALTH_URL="http://127.0.0.1:8000/api/health"
HEALTH_TIMEOUT=60

# 解析脚本真实所在目录（兼容软链接及含空格路径）
resolve_project_dir() {
    local script_path="${BASH_SOURCE[0]}"
    local script_dir link_target
    while [ -L "$script_path" ]; do
        script_dir="$(cd -P "$(dirname "$script_path")" && pwd)"
        link_target="$(readlink "$script_path")"
        case "$link_target" in
            /*) script_path="$link_target" ;;
            *) script_path="$script_dir/$link_target" ;;
        esac
    done
    cd -P "$(dirname "$script_path")" && pwd
}

usage() {
    cat <<'EOF'
用法: ./deploy.sh [选项]

一键拉取最新代码并更新 BidMaster Pro（1Panel Docker Compose）服务。
默认会根据 git pull 变更范围自动选择最轻量的更新方式：
  - 仅后端源码变更（core/services/skills/templates/db） -> restart api（秒级生效）
  - 编排配置变更（docker-compose.1panel.yml）           -> up -d（重载配置）
  - 前端/依赖/Dockerfile 变更或首次部署                 -> up -d --build（重建镜像）
  - 无运行期相关变更且容器正常运行时                    -> 仅做健康检查

选项:
  -b, --build     强制重新构建镜像并启动（docker compose up -d --build）
  -r, --restart   强制仅重启容器（不重建镜像）
      --no-pull   跳过 git pull（修改 .env 后可直接用于重新应用配置）
      --prune     仅在发生镜像重建后清理悬空镜像（docker image prune -f）
  -h, --help      显示本帮助信息
EOF
}

log() {
    printf '[deploy] %s\n' "$*"
}

warn() {
    printf '[deploy] [WARN] %s\n' "$*" >&2
}

die() {
    printf '[deploy] [ERROR] %s\n' "$*" >&2
    exit 1
}

init_compose_cmd() {
    if docker compose version >/dev/null 2>&1; then
        COMPOSE_CMD=(docker compose -f "$COMPOSE_FILE")
    elif command -v docker-compose >/dev/null 2>&1; then
        COMPOSE_CMD=(docker-compose -f "$COMPOSE_FILE")
    else
        die "未检测到 docker compose，请先安装 Docker Compose 插件。"
    fi
}

get_container_id() {
    "${COMPOSE_CMD[@]}" ps -a -q "$SERVICE" 2>/dev/null | head -n 1 || true
}

get_container_status() {
    local cid="$1"
    if [ -z "$cid" ]; then
        printf '%s' "missing"
        return 0
    fi
    docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || printf '%s' "missing"
}

# 根据变更文件列表判定所需动作：build > up > restart > noop
decide_action_from_diff() {
    local changed_files="$1"
    local action="noop"
    local file

    while IFS= read -r file; do
        [ -z "$file" ] && continue
        case "$file" in
            docker/Dockerfile.api|\
            .dockerignore|\
            pyproject.toml|\
            uv.lock|\
            packages/desktop/package.json|\
            packages/desktop/package-lock.json|\
            packages/desktop/tsconfig.json|\
            packages/desktop/vite.config.mts|\
            packages/desktop/scripts/*|\
            packages/desktop/renderer/*)
                action="build"
                break
                ;;
            docker-compose.1panel.yml)
                if [ "$action" != "build" ]; then
                    action="up"
                fi
                ;;
            core/*|services/*|skills/*|templates/*|db/*)
                if [ "$action" = "noop" ]; then
                    action="restart"
                fi
                ;;
        esac
    done <<< "$changed_files"

    printf '%s' "$action"
}

probe_health() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null || return 1
    else
        "${COMPOSE_CMD[@]}" exec -T "$SERVICE" \
            curl -fsS --max-time 3 "http://localhost:8000/api/health" 2>/dev/null || return 1
    fi
}

wait_for_health() {
    local elapsed=0
    local interval=2
    local cid status resp

    log "等待服务健康检查就绪（超时 ${HEALTH_TIMEOUT}s）..."
    while [ "$elapsed" -lt "$HEALTH_TIMEOUT" ]; do
        cid="$(get_container_id)"
        status="$(get_container_status "$cid")"

        case "$status" in
            exited|dead)
                warn "容器启动异常（状态: ${status}），最近日志如下："
                "${COMPOSE_CMD[@]}" logs --tail=60 "$SERVICE" >&2 || true
                return 1
                ;;
        esac

        if [ "$status" = "running" ]; then
            if resp="$(probe_health)"; then
                if printf '%s' "$resp" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"'; then
                    log "健康检查通过: ${resp}"
                    return 0
                fi
            fi
        fi

        sleep "$interval"
        elapsed=$((elapsed + interval))
    done

    warn "等待 ${HEALTH_TIMEOUT}s 后健康检查仍未通过（当前容器状态: ${status:-unknown}），最近日志如下："
    "${COMPOSE_CMD[@]}" logs --tail=60 "$SERVICE" >&2 || true
    return 1
}

main() {
    local force_action=""
    local no_pull=0
    local prune_images=0

    while [ "$#" -gt 0 ]; do
        case "$1" in
            -b|--build)
                [ -n "$force_action" ] && [ "$force_action" != "build" ] && die "--build 与 --restart 不能同时使用。"
                force_action="build"
                ;;
            -r|--restart)
                [ -n "$force_action" ] && [ "$force_action" != "restart" ] && die "--build 与 --restart 不能同时使用。"
                force_action="restart"
                ;;
            --no-pull)
                no_pull=1
                ;;
            --prune)
                prune_images=1
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                die "未知参数: $1（使用 --help 查看用法）"
                ;;
        esac
        shift
    done

    local project_dir
    project_dir="$(resolve_project_dir)"
    cd "$project_dir"

    command -v docker >/dev/null 2>&1 || die "未检测到 docker 命令。"
    init_compose_cmd
    [ -f "$COMPOSE_FILE" ] || die "未找到编排文件: ${project_dir}/${COMPOSE_FILE}"
    [ -f ".env" ] || die "未找到 .env 文件，请先复制 .env.example 为 .env 并完成配置。"

    local old_head="" new_head="" changed_files=""
    if [ "$no_pull" -eq 0 ]; then
        command -v git >/dev/null 2>&1 || die "未检测到 git 命令。"
        old_head="$(git rev-parse HEAD)"
        log "拉取最新代码（git pull --ff-only）..."
        if ! git pull --ff-only; then
            die "git pull 失败，请先排查本地修改或分支冲突后再重试。"
        fi
        new_head="$(git rev-parse HEAD)"

        if [ "$old_head" != "$new_head" ]; then
            changed_files="$(git -c core.quotepath=false diff --name-only "$old_head" "$new_head")"
            log "检测到新提交（${old_head:0:7} -> ${new_head:0:7}）："
            git log --oneline "${old_head}..${new_head}"
            if printf '%s\n' "$changed_files" | grep -qx 'deploy.sh'; then
                warn "deploy.sh 本身有更新，本次仍按当前版本执行。"
            fi
        else
            log "代码已是最新（${new_head:0:7}）。"
        fi
    else
        log "已跳过 git pull（--no-pull）。"
    fi

    local cid status action
    cid="$(get_container_id)"
    status="$(get_container_status "$cid")"

    if [ -n "$force_action" ]; then
        action="$force_action"
        if [ "$action" = "restart" ] && [ "$status" = "missing" ]; then
            log "容器尚未创建，将 --restart 自动切换为首次构建启动。"
            action="build"
        elif [ "$action" = "restart" ] && [ "$status" != "running" ]; then
            log "容器当前未运行（状态: ${status}），改为 up -d 启动。"
            action="up"
        fi
    elif [ "$no_pull" -eq 1 ]; then
        if [ "$status" = "missing" ]; then
            action="build"
        else
            action="up"
        fi
    else
        action="$(decide_action_from_diff "$changed_files")"
        if [ "$status" = "missing" ]; then
            log "未检测到已有容器，执行首次构建并启动。"
            action="build"
        elif [ "$status" != "running" ] && [ "$action" != "build" ]; then
            log "容器当前未运行（状态: ${status}），将通过 up -d 拉起。"
            action="up"
        fi
    fi

    case "$action" in
        build)
            log "执行镜像重建并启动: ${COMPOSE_CMD[*]} up -d --build"
            "${COMPOSE_CMD[@]}" up -d --build
            if [ "$prune_images" -eq 1 ]; then
                log "清理悬空镜像..."
                docker image prune -f
            fi
            ;;
        up)
            log "执行容器更新（不重建镜像）: ${COMPOSE_CMD[*]} up -d"
            "${COMPOSE_CMD[@]}" up -d
            ;;
        restart)
            log "仅后端代码变更，快速重启服务: ${COMPOSE_CMD[*]} restart ${SERVICE}"
            "${COMPOSE_CMD[@]}" restart "$SERVICE"
            ;;
        noop)
            log "无影响服务运行的变更且容器运行中，跳过重启（如需强制重建请执行 ./deploy.sh --build）。"
            ;;
    esac

    wait_for_health
    log "部署完成。"
}

main "$@"; exit $?
