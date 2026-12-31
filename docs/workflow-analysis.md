# 工作流分析：从禅道需求到提交（基于 ~/.codex/skills）

> 数据来源：`~/.codex/skills/*/SKILL.md`（20 个 skill）与 `~/.codex/AGENTS.md` 全局指令。
> 配套机器可读版本见 [workflow.json](./workflow.json)，可直接喂给 showcase 的交互组件。

## 一句话总览

你的真实工作流是一条 **9 阶段流水线**：禅道需求落成文档 → 建文档优先级基线 → 接口对齐多轮闭环 → 按复用优先写 Vue2 代码 → 遇到专项坑位走专项 skill → 过程问题记进 `bugs.md` 树 → 产出肉眼校验 `todo-tree.md` → 对外解释用三层回复 → 按编号规范提交。全程穿插两条常驻规范：**说话写完整句**（speaking-style）与**开发文档是活文档**（doc-priority-baseline 实时回写）。

```
[1] 需求采集 → [2] 文档基线 → [3] 接口对齐 ⇄ [4] 编码实现 → [5] 专项能力(按需)
                                      ↓              ↓
                                 [6] bugs.md 树 ← (发现即记录)
                                      ↓
                                 [7] todo-tree 肉眼校验 → [8] 回复测试 → [9] commit
```

## 阶段详情

### [1] 需求采集：禅道任务 → 需求文档

- **Skill**：`zentao-task-to-reqdoc`
- **触发词**：`禅道需求文档`、`禅道转需求`、`task-view 转需求`、`抓取禅道任务`
- **输入**：禅道任务 URL（`https://zentao.tigermed.net/pro/task-view-<id>.html`）
- **动作**：跑 `scripts/zentao_to_reqdoc.py`（直连失败回退本机 Chrome 缓存）→ 核对 `extraction.json` → 识别并重命名截图 → 按模板整理成简洁需求文档
- **产物**：`CHANGE_LOG/{project}/{需求目录}/需求文档.md`、`图片和附件/`、`extraction.json`
- **门槛**：图片必须落盘且相对路径可解析；待确认项只写前端相关缺口并标注原文出处；删除任务生命周期/进度/优先级等弱相关章节；不臆造规则；不索取账号密码、不用 headless

### [2] 文档基线与冲突裁决

- **Skill**：`doc-priority-baseline`
- **触发词**：`文档优先级`、`以哪个文档为准`、`文档基线`、`文档冲突`、`回写开发文档`
- **输入**：需求文档(P0)、后端文档(P1)、开发文档(P2)、对接文档(P3)
- **动作**：开工先确认四份文档路径 → 输出冲突裁决小表（`冲突点 / 各文档原话 / 采信级别 / 回写动作`）→ 高优先级胜出后回写低优先级文档
- **产物**：裁决小表；开发文档当轮更新 + 变更记录追加一行
- **门槛**：运行时实测最高；需求 > 后端 > 开发 > 对接；四级都覆盖不了就停下提问；开发文档是活文档，同轮回写、单一事实源、废弃结论标「已废弃」不静默删；权限只认 action、接口没返回的字段不能当权限依据

### [3] 前后端接口对齐闭环

- **Skill**：`api-doc-alignment`
- **触发词**：`待后端确认`、`API 文档对齐`、`前后端对接`、`对接/1`、`对接/2`、`我填写了回答，你继续更新`
- **输入**：后端 API 文档 + 前端开发文档 + 前端代码
- **动作**：首轮读两份文档建「页面 → 模块 → 元素」映射，比对前端代码字段/必填/枚举/参数/回显/时间格式/分页/错误提示 → 输出 `待确认v1.md`；之后每轮读答复 → 能落地的改代码 → 未解决项递增加一版
- **产物**：`对接/1/待确认v1.md`；`对接/2/后端确认vN.md`、`待后端确认vN.md`；开发文档同步
- **门槛**：待确认文档只能含未解决项，任何「已落地/已对齐」不许写入；每条能落到具体元素并写「查看路径」；API 超出开发文档范围只进附录不追问；不自行扩展需求；改代码先报「文件路径 + 大致行号」再用 `apply_patch`，改完跑 `npx eslint <文件>`，不启动 dev server

### [4] 编码实现（写代码阶段）

- **Skill**：`reuse-first`（先）→ `tiger-vue2`（Tiger 路径合并查）→ `vue2-syntax-contract` → `comment-code` → `frontend-no-dev-server`；联调换 token 用 `tiger-token-apply`
- **触发**：写/改代码自动应用；`换 token` 发送 32 位十六进制串触发 `tiger-token-apply`
- **动作**：爬梯子（需不需要 → 目录结构 → 库依赖 → 已有代码 → 标准写法 → 标准组件 → 一行搞定 → 才写最少代码）→ codegraph 查结构 → 按 Tiger 页面规范落地 → 模板标识符必须在组件实例作用域 → 补三层中文注释 → ESLint 校验
- **产物**：代码改动 + ESLint 通过 + 开发文档回写
- **门槛**：不新装依赖；改动范围最小；不启动 `npm run dev/serve/start/preview` 或 vite；token 只替换当前项目 `src/utils/http.js` 中 `token` 数组第二个元素

### [5] 专项能力（按需触发）

| Skill | 触发场景 | 触发词 |
|---|---|---|
| `tiger-download-export` | 列表页导出/下载（后端导出 `http.download` 或前端导出 `exportExcel`） | 导出、下载、export、download |
| `tiger-linkage-dropdown` | `query_dropdown_singleselect` 联动下拉被清空/中心显示 id | 切换项目中心没重新请求、联动下拉被清空 |
| `tiger-action-permission-diagnosis` | 按钮不显示、不可点、表格行只读等 action 权限问题 | `isAction`、`can(...)`、权限排查 |
| `tiger-route-permission-extract` | 从 `business.route.js` 提取路由与权限清单给后端注册 | 提取路由、提取权限、路由树 |
| `tiger-role-permission-tree` | 结合产品文档与路由权限注册输出角色权限树 md | 角色权限树、按角色拆权限 |
| `tiger-i18n-extract` | 提取 i18n key 输出 `语言.xlsx` | 提取 i18n、语言表 |

### [6] 缺陷与待办树形记录

- **Skill**：`bug-tree-record`
- **触发词**：`记录bug`、`bugs.md`、`补一条bug`、`待确认项`
- **产物**：`CHANGE_LOG/{project}/{需求目录}/bugs/bugs.md`
- **门槛**：锚点固定「页面 → 模块 → 元素」，元素名照抄页面文案，层级按真实 UI 继续嵌套；`[ ]` 未解决 / `[x]` 已解决，父节点由子节点收敛；已修复带 `原因/修复/涉及`；`待确认：` 必须保持 `[ ]`；修复后原地勾选不新建文件

### [7] 前端肉眼校验 todo-tree

- **Skill**：`page-check-tree`
- **触发词**：`校验点`、`页面校验`、`自测清单`、`回归清单`、`todo-tree`、`前端校验`
- **产物**：`CHANGE_LOG/{project}/{需求目录}/todo-tree.md`
- **门槛**：只写需要手动操作 + 肉眼确认的条目（文案/顺序/状态/交互结果）；接口路径、字段 key、network 三元组、权限 action、CSS 数值、代码分支一律删掉；只能靠接口返回值验证的（系数/公式/后端校验/推送）不写

### [8] 对外解释回复

- **Skill**：`reply-test`（叠加 `speaking-style`）
- **触发词**：`回复测试`、`解释文字`、`是否符合需求`、`为什么这么设计`
- **产物**：三层版本——一句话版（20~30 字）→ 加粗要点版（3~5 条）→ 完整依据版（含出处/边界/失败路径）
- **门槛**：依据按「需求文档 → 后端确认/API 文档 → 开发文档 → 代码」顺序取材并标注出处；结论先行；需求与后端有出入时按优先级指出差异

### [9] 提交

- **Skill**：`tiger-commit`
- **触发词**：`commit`、`commit bug 8921`、`commit feat 3490`、`提交`
- **动作**：解析编号（纯 `commit` 从上下文 `bugs.md` 的 `[x]` 条目匹配 `bug N`）→ 只暂存相关文件 → `git commit -m "type：【reference】中文简述"`
- **产物**：commit（不自动 push）
- **门槛**：编号不确定就问；不提交 `.env*`/密钥/`node_modules`/构建产物；不加 `--no-verify`；不 amend/reset/force push

## 产物目录结构（Tiger 约定）

```
CHANGE_LOG/{project}/{需求目录}/
├─ 需求文档.md                      # [1] 产物（或 【编号】产品文档：{名称}.md）
├─ 图片和附件/                      # [1] 落盘截图
├─ extraction.json                  # [1] 原文/历史/图片结构化追溯
├─ <需求名>开发文档-vN.md            # [2][3][4] 活文档，唯一前端实现基线
├─ 对接/
│  ├─ 1/待确认v1.md                # [3] 首轮差异清单
│  └─ 2/后端确认vN.md               # [3] 后端答复原文要点
│     └─ 待后端确认vN.md            # [3] 仅未解决项
├─ bugs/bugs.md                     # [6] 页面→模块→元素 树
├─ todo-tree.md                     # [7] 肉眼校验清单
└─ 语言.xlsx                        # [5] i18n 提取产物（按需）
```

## 跨阶段常驻规范

| 规范 | 作用范围 | 核心约束 |
|---|---|---|
| `speaking-style` | 所有对用户输出 | 主谓宾完整句，先结论后理由，禁止碎片式术语句 |
| `doc-priority-baseline` | 全程 | 开发文档当轮回写，文档 = 代码 = 实测 现状 |
| `frontend-no-dev-server` | 所有前端改动 | 只读改源码、跑静态检查，不启动服务不截图 |
| `reuse-first` | 所有写代码 | 先爬梯子复用，能少写就少写 |
| `vue2-syntax-contract` | Vue2 组件 | 模板只能用组件实例可访问的标识符 |
| `comment-code` | 写/改代码 | 先总结、后逐块、再逐行三层中文注释 |

## 给 showcase 的交互设计建议

1. **顶部流水线 stepper**：按 10 个阶段从左到右排布（含 UI设计师的界面设计阶段），点任意阶段展开该阶段的 `skills / 触发词 / 输入 / 产物 / 门槛`。
2. **触发词 → 复制提示词**：每个阶段展示常用触发词，点击可复制一句典型 prompt（如 `记录bug`、`对接/2`、`commit bug 8921`），做成"演练"模式。
3. **产物目录演示**：在 stepper 下方渲染 `CHANGE_LOG/{project}/{需求目录}/` 目录树，点阶段高亮对应产物（如阶段 [3] 高亮 `对接/1`、`对接/2`、开发文档）。
4. **门槛 checklist 面板**：把每阶段 `gates` 渲染成可勾选的检查清单，直观展示"什么算通过"。
5. **循环关系可视化**：[3] 对齐 ↔ [4] 实现 反馈闭环、发现即记 [6]、[2] 回写贯穿全程，用虚线箭头表示；主线用实线。
6. **数据驱动**：直接读取 `docs/workflow.json`，所有卡片内容由该 JSON 渲染，后续改 skill 只改 JSON。

## workflow.json 字段说明

```jsonc
{
  "version": 1,
  "stages": [{
    "id": "intake",            // 唯一标识
    "order": 1,                // 管线顺序
    "title": "...",            // 阶段名
    "summary": "...",          // 一句话说明
    "skills": ["..."],         // 使用的 skill
    "triggers": ["..."],       // 用户触发词（可做“复制 prompt”按钮）
    "inputs": ["..."],         // 输入
    "actions": ["..."],        // 动作
    "outputs": ["..."],        // 产物
    "gates": ["..."],          // 硬约束/验收门槛
    "promptExample": "..."     // 典型用户输入示例
  }],
  "artifacts": { "tree": "...", "notes": "..." },
  "crossCutting": [{ "skill": "...", "scope": "...", "rule": "..." }],
  "loops": [{ "from": "alignment", "to": "implement", "label": "答复落地" }],
  "specialties": [ ... ]       // [5] 专项能力表
}
```
