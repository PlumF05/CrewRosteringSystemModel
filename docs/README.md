# CRSM 文档导航

当前产品采用 Vue/TypeScript + Dexie/IndexedDB + Tauri，目标是 Windows 单机离线使用。本文整理阅读入口；功能是否已验证、命令是否通过，以对应日期的运行证据为准。

2026-11-21 范围调整：模板管理已移除，现有六个页面。单个/批量导入固定使用学院网格，单周/多周/历史导出使用标准样式，电话开关保留。合法 v1 旧备份先按原内容校验摘要，再忽略其中已退役的模板配置；新备份不含该配置，不作数据库 schema 迁移。

最新整理与当前版本脱敏说明见 [2026-11-03 发布前审查](reviews/2026-11-03-publish-review.md)，实际命令与验收层级见验证台账 V-033。Git 历史残留单独说明，不把当前文件检查通过等同全历史脱敏。

日常检查入口：`npm run check:repo` 检查仓库候选内容与样例，`npm run typecheck` 检查应用和测试类型，`npm test` 验证行为，`npm run build` 先类型检查再构建。提交前使用 `npm run check:repo -- --staged` 检查完整索引；已知形状检测不能代替人工、图片及历史审查。

## 现行范围与验收

| 文件 | 用途 |
| --- | --- |
| [项目 README](../README.md) | 启动命令、技术栈、目录、隐私和交付边界 |
| [SRS](SRS.md) | 原始 F01～F08 与非功能需求；结合当前完善计划阅读 |
| [原架构完善计划](plans/CRSM-FRONTEND-IMPROVEMENT-PLAN.md) | 当前 S0～S7 范围、FE-01～FE-24 验收目标 |
| [执行目标](plans/CRSM-ZCODE-GOAL.md) | 当前计划的执行约束与完成标准 |
| [保留前端架构的范围决策](adr/0001-retain-frontend-desktop.md) | 为何取消整体后端重构；决策日期不表示当前实现进度 |
| [任务台账](implementation/TASKS.md) | 当前阶段、待办和暂缓内容 |
| [验收矩阵](implementation/ACCEPTANCE.md) | 各项验收状态及证据索引，注意每项记录中的验证层级 |
| [验证台账](implementation/VERIFICATION.md) | 实际命令、结果、时间、运行环境和未验证边界 |
| [决策台账](implementation/DECISIONS.md) | 按日期记录范围变化和清理决定，旧决定不能覆盖后续用户要求 |

干净机器断网安装、系统文件对话框、桌面完整业务流程、覆盖升级/卸载及物理跨机交接尚需最终验收；“上课时间暂未确定”的课程阻断规则仍待用户确定。不要把本机编译、浏览器检查、模拟 IndexedDB 或旧 `verified` 标签推断为以上全部通过。

## 学习与维护

建议顺序：先运行脱敏演示数据的基本流程，再跟一条调用链，最后学习事务、算法约束和打包。

| 文件 | 用途 |
| --- | --- |
| [项目指导书](PROJECT-GUIDE.md) | 初学者的技术概念、七张表、业务调用链与逐文件导读 |
| [学习路线](LEARNING-GUIDE.md) | 按模块阅读和练习；不是待开发清单或逐模块暂停协议 |
| [业务术语](../GLOSSARY.md) | 对齐节次/序号、锁定/来源、缺口/违规、输入快照/命名快照等当前概念；旧 Web 词条见归档 |
| [排障手册](troubleshooting.md) | 历史缺陷的复现、根因、修改与教训 |
| [ADR-001](ADR-001.md)、[ADR-002](ADR-002.md) | 早期选型及后续修订；实现已演进时，以现行源码和最新决策为准 |
| [变更记录](../CHANGELOG.md) | 已记录的版本变更；未提交工作不能只凭此文件判断 |
| [检查记录目录](reviews/) | 按日期保存的检查、修复、截图和目录盘点证据 |

## 历史材料

- [2026-10-26 修改前基线](plans/archive/baseline-2026-10-26/CRSM-BASELINE-AUDIT-2026-10-26.md)、[诊断探针](plans/archive/baseline-2026-10-26/audit-baseline.mjs) 与 [当时输出](plans/archive/baseline-2026-10-26/audit-baseline-results.json)：解释最初发现的问题。探针中的反例不是需要保留的正确行为，旧输出也不是当前测试结果；不要把历史探针当日常验证命令。
- [旧 Web 执行目标](plans/archive/CRSM-ZCODE-GOAL-WEB-2026-10-26.md) 与 [旧任务](implementation/archive/TASKS-WEB-2026-10-26.md)、[旧验收](implementation/archive/ACCEPTANCE-WEB-2026-10-26.md)：已停止执行，保留为设计演变记录。里面提及的后端文件、全栈方案或临时路径可能已经移除，不能照此重新部署后端。
- `reviews/` 的日期报告保留当时状态。例如“依赖仍待同步”可能已被之后的验证记录解决；先查最新任务与验证台账。

## 文档汇编工具（可选）

Markdown 是维护源文件。`scripts/build-learning-html.py` 可按需生成带导航的 HTML，不是应用运行、测试或桌面安装的必需依赖。它只读取仓库中实际存在的资料，不读取 `/tmp` 中的临时材料；生成操作也不会运行业务测试或确认验收完成。

在项目根目录使用已有 Python 3：

```powershell
py -3 scripts/test-build-learning-html.py
py -3 scripts/build-learning-html.py --output D:\exports\crsm-learning.html
```

其他系统可将 `py -3` 换为可用的 Python 3 命令。生成器会按脚本位置定位仓库，不要求在根目录运行；`--output` 省略时写入 `docs/learning-bundle.html`。输出是可再生成的快照，不必纳入源码仓库。回归检查使用临时的小型文档夹具，不会重新生成项目中的学习 HTML。

## 项目文件整理原则

保留业务源码、测试、脱敏样例、锁文件、构建配置、许可、现行文档和有用的历史证据。`node_modules/`、`dist/`、`src-tauri/target/` 是依赖或可再生成产物，不能把它们的体积当作源码规模；仍在开发时是否清理要考虑重装/重建成本和已有安装包。

工具浏览器 profile、修改备份和记忆可能包含用户资料，不能仅凭隐藏目录或 `tmp` 名称认定可无条件删除。系统 Python/MySQL、桌面 WebView 数据和开发浏览器的业务数据库也不属于项目缓存。
