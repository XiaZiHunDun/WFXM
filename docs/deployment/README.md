# 部署文档

本目录包含 WFXM Butler v5 的部署相关文档。

## 文档列表

- **[DEPLOYMENT.md](DEPLOYMENT.md)** — 当前支持入口：Linux 源码部署、GitHub Release 部署、备份升级
- **[SELF-HOSTING.md](SELF-HOSTING.md)** — 自托管参考（其中 Docker/Postgres 章节已搁置，以 DEPLOYMENT.md 支持矩阵为准）
- **[DEPLOYMENT-ROADMAP.md](DEPLOYMENT-ROADMAP.md)** — 历史路线图；Docker、多平台与多副本计划已搁置
- **[production-hardening.md](production-hardening.md)** — 生产加固指南（secrets + 容器 + 网络）
- **[STABLE-DEPLOYMENT-ASSURANCE.md](STABLE-DEPLOYMENT-ASSURANCE.md)** — 稳定部署保障方案（CI/Release 冒烟、升级回滚、发布后检查）

## 相关

- [SECURITY.md](../../SECURITY.md) — 漏洞披露
- [AGENTS.md](../../AGENTS.md) — 项目约定（含 OSS 手册区）
- [.github/workflows/release.yml](../../.github/workflows/release.yml) — GitHub Release 与 tarball 发布流程
- [.github/dependabot.yml](../../.github/dependabot.yml) — 依赖更新
- [Dockerfile](../../Dockerfile) / [docker-compose.yml](../../docker-compose.yml) — 历史容器文件，非当前支持或发布路径
