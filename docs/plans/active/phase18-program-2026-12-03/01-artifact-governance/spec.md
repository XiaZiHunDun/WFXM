# P18-1 产物治理 P1

状态：进行中  
依赖：Phase 17 ArtifactService

## 1. 目标

让 Owner 能看到、下载、删除统一产物，并具备基础配额与重复查询能力。

## 2. 范围

- `ArtifactStore`：`list` 增加 `sha256` 过滤；新增 `stats()` 按 source 聚合数量与字节数。
- `ArtifactService`：新增 `list`、`stats`；`save` 读取配额并在超限时拒绝。
- 配额 env（`<=0` 表示不限）：
  - `BUTLER_V5_ARTIFACT_MAX_TOTAL_BYTES`
  - `BUTLER_V5_ARTIFACT_MAX_FILES`
- Owner API（沿用 owner 鉴权）：
  - `GET /v1/owner/artifacts?source=&subject=&sha256=&limit=&offset=`
  - `GET /v1/owner/artifacts/stats`
  - `GET /v1/owner/artifacts/:artifactId`
  - `GET /v1/owner/artifacts/:artifactId/content`
  - `DELETE /v1/owner/artifacts/:artifactId`
- 测试：store 过滤与统计、service 配额、路由鉴权/404/下载/删除。

## 3. 非目标

- 不做自动秒传复用（需要引用计数，单独立项）。
- 不迁移历史附件与 documents 文本产物。
- 不做跨用户权限模型，仍按 owner 鉴权。

## 4. 验收

- 五个接口在鉴权通过时可用，未授权返回既有 owner 错误。
- 配额超限时 `save` 返回 `ok:false`，磁盘与 DB 均不落新记录。
- `stats` 的数量/字节与 `list` 结果一致。
- typecheck、lint、定向测试、全量测试通过。

## 5. 风险与回滚

- 风险：配额统计每次全表聚合。P1 先接受；数据量大后再加缓存或计数表。
- 回滚：删除 Owner 路由与 stats/配额改动即可，不影响已落盘产物。
