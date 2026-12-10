# 本地工作状态

0.7.2 保留底部按钮并新增逐条回答右键菜单；保存子笔记同时包含用户问题和回答，标题与边框清晰分隔。项目采用 Apache License 2.0。

- 安装包：`dist/zotagent-0.7.2.xpi`。
- 修改说明：[CHANGELOG](../CHANGELOG.md)；发布和验证记录见 [版本历史](VERSION-HISTORY.md)。
- Zotero 实际界面中的右键菜单、光标插入及笔记显示尚未实测。

## 0.8.0：DSH、桌面安装发现与图表提取（本地构建，尚未发布；0.7.3 未发布，并入本版本）

- 接入第四个 Agent：DeepSeek Harness，通过 ACP 执行请求和续接会话，复用提问、全文、归档及回答操作。
- 用户确认 DSH 使用“打开 DSH 原生界面”，启动原生 Web 服务；原生界面新增消息不自动归档。
- 增加 Windows 桌面应用内置 CLI 的自动发现；仅有 GUI 不代表可接入，登录和历史不保证共享。实际桌面发行版仍需验证。
- 已验证本机 DSH 0.2.0-rc.2 的真实文本回答、会话续接及 Web 启动。当前 ACP 配置声明不支持图片；截图会明确提示，不静默丢弃。
- DSH 专项测试 6 项通过；0.7.3 全量测试 196 项，195 通过、1 跳过、0 失败；构建及校验通过。Zotero 实际界面交互尚未实测。
- 新版安装包：`dist/zotagent-0.7.3.xpi`。旧版 `dist/zotagent-0.7.2.xpi` 从 GitHub 正式发布取回保留；原先同名开发包另存为 `dist/zotagent-0.7.2-development.xpi`。
- 0.8.0 发布到 GitHub Releases（`v0.8.0`），附 `zotagent-0.8.0.xpi`；更新清单由 Publish Zotero update feed 工作流更新。
- 新增图表提取（移植 zotero-figure），许可证改为 AGPL-3.0-or-later。检测框与 zotero-figure 参考结果一致（bilal-2015 共 25 个框全部匹配，IoU 中位数 0.965）；0.8.0：图表改为 PDF 选区上方的一排缩略图（分类标签、左右滚动按钮），支持单选和多选；所选图表保存到 Agent 工作目录 `zotagent-figures/` 供制作 PPT；导出 PDF 文本时插入对应图注之前；设置页检测按钮可换行。`/v1/run` 为多图 `images`（协议 9）。19 项专项测试通过，全量 215 项中 214 通过、1 跳过。缩略图尺寸已在 Zotero 中确认正常（此前未生效的原因判断为旧样式表缓存，现已改为内联尺寸并给样式表加版本参数）；设置页按钮换行、导出插图和 PPT 文件保存尚未在 Zotero 中实测。实测 9 页论文约 12 秒。Zotero 实际界面与 Windows 下的 WASM 运行尚未实测。
