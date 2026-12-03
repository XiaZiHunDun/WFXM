# P18-8 基础设施补齐

状态：已完成（图片 OCR；扫描 PDF 需页面渲染，仍为 unsupported）  
依赖：无

## 1. 目标

补齐观测外送、文档 OCR 与浏览器共享 session 三项基础设施缺口。

## 2. 范围

- OTLP 外送：trace 批量导出、失败重试、采样与关闭开关。
- 文档 OCR：图片/扫描 PDF 文本提取，接入附件解析链路。
- 浏览器与 bwrap 共享 session：让任务层浏览器复用登录态，同时保持 sandbox 边界。

## 3. 非目标

- 不自建可观测后端。
- 不做通用 RPA。

## 4. 验收

- OTLP 关闭时零外送；开启后可在本地 collector 看到 trace。
- OCR 失败不阻塞附件入库，状态标记为 unsupported/failed。
- 浏览器 session 不越过 workspace 与网络 allowlist。

## 5. 风险

- OCR 依赖外部二进制/模型，需预检与降级。
- 浏览器登录态涉及凭证，必须加密存储且不可跨项目复用。
