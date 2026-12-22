# Session 控制版本迁移

新增 `Session.controlEpoch INTEGER NOT NULL DEFAULT 0`。既有会话从版本 0 开始；新服务在控制所有者真实变化时，以旧版本和所有者为 CAS 条件原子递增，重复认领不递增。

仅通过正式服务端迁移流程执行；本次开发没有执行生产数据库迁移。上线顺序：数据库添加列、升级服务端、再启用要求 epoch 的 runner/App。先前服务端不会递增该列，因此启用 epoch 后不可混跑旧服务写控制状态。

回滚应用时保留该新增列，不执行 DROP COLUMN，不把已增长的 epoch 归零。若回滚到不支持 epoch 的服务，必须同时停止新 runner 的控制写入准入并明确恢复版本；不能让新客户端继续把旧服务返回的缺省 0 当作有效状态。重新启用前刷新全部连接的控制快照。需要真正删除列时，先停用所有 epoch 消费者并停止控制写入，再人工执行 `ALTER TABLE "Session" DROP COLUMN "controlEpoch"`；这会丢失防陈旧请求的版本历史。

授权边界：控制状态由可信 Server 决定，经现有认证 TLS Socket 获取；加密 RPC 绑定该状态并防止参数重路由，不提供恶意 Server 伪造控制状态的独立证明。准入之后已开始的副作用不承诺撤销。
