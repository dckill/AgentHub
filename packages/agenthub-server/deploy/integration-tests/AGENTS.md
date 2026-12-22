# 多副本集成测试

仅在隔离的本地 minikube 集群运行。先核对 `kubectl config current-context` 和命名空间。脚本退出时会按名称清理 Server 和 Redis 的端口转发，避免与其他任务共用。

- 已部署时运行 `./run-all.sh --safe-only`，跳过删除 Pod 的场景。
- `--deploy` 会重建镜像、改写 Secret 并执行迁移。省略 `--safe-only` 会删除 Pod。仅在相应操作获授权时使用。
