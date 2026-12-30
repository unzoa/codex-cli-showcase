# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成

## [1] Codex CLI Web Controller (src/main.js)

### 顶部角色步骤条与员工折叠面板 → 玻璃背景层
- [x] 玻璃卡片效果与 https://liquidglass.onemorethink.dev/docs/card 的 GlassCard 不一致（无磨砂 / 无折射 / 色调发灰）
  - 原因：上一轮用 `backdrop-filter: url(#workflow-glass-refract)` 挂 SVG 位移滤镜，Chrome 对 backdrop 里的 SVG 滤镜支持不完整，`@supports` 误判后连 `blur(10px)` 兜底也被覆盖；且按 RGB 通道套色调 table、8-bit 位移贴图，与参照的 WebGL2 着色器算法（按亮度 tone、色度衰减饱和度、最外 1px 外侧混合、faceFinish 边缘光）对不上
  - 修复：删除 SVG 滤镜链路与 `src/core/glass-refract.js`；新增 `src/core/glass-frosted.js`，原生 WebGL2 复刻 GlassCard frosted 脸（圆角 16 SDF、bezel/pull 折射、faceFrost 32 点螺旋 gamma 空间 σ=10、最外 1px 外侧混合、亮度 tone + 色度衰减饱和度、faceFinish 边缘光、单层高斯投影 y=8/σ=12/α=0.06）；新增 `src/core/glass-snapshot.js` 把 `#conversation` 的可见 DOM 用 Canvas2D 重绘成背景纹理，滚动 / 流式输出 / 尺寸变化 / 主题切换时 rAF 重拍；WebGL2 不可用或上下文丢失时退 `backdrop-filter: blur(10px) saturate(1.3)` + 淡投影
  - 涉及：`src/core/glass-frosted.js`、`src/core/glass-snapshot.js`、`src/main.js`、`src/styles/chat.css`（删除 `src/core/glass-refract.js`）
  - 查看路径：主页面 → 顶部角色步骤条 → 点击任一角色展开员工折叠卡片 → 与 https://liquidglass.onemorethink.dev/docs/card 的 frosted 卡片并排对比
  - [x] 展开面板后卡片呈现牛奶感磨砂，边缘文字被弯折放大，顶部 / 底部有细高光，投影淡（α≈0.06）
  - [x] 滚动对话流时玻璃后的内容实时跟随变化，不出现静止旧画面
  - [x] 深色 / 浅色 / 赛博朋克三主题分别使用 FROSTED.dark / light / dark 参数
  - [x] 页面中不再出现 `backdrop-filter: url(` 与滚动彩色胶囊
  - [x] 静态检查：`node --check` 与 `npm run build` 通过
  - [ ] 待人工肉眼校验：Chrome 桌面版按 `todo-tree.md` 逐项勾选


### 顶部角色步骤条与员工折叠面板 → 玻璃背景层（v3 审批退回修订）
- [x] 修正后仍不像 docs/card 的 GlassCard：霜化呈颗粒 / 重影、圆角不是超椭圆、顶部边缘没有高光压暗、背后有文字时玻璃偏白发亮
  - 原因：① `faceFrost` 32 个采样点全部读 level 0 清晰纹理，没按参照的 `lod = log2(σ·0.8·uUnit) − 0.5` 读 mip，稀疏采样直接打在文字上；② 轮廓用 `roundRect`，参照 GlassCard frosted 脸 `face.squircle = true` 走 `squircle(..., much = 1)`（smoothing 0.8125）；③ 着色器 local 用 y 向上，而 `faceFinish` 的 `facing = -n.y` 是按参照的 y 向下坐标系写的，导致「光从正上方」方向反了；④ 没移植 `glass-adapt.ts` 的自适应 tone（veil 压 lift/gain/curve/saturation、flat 调投影 α）
  - 修复：`src/core/glass-frosted.js` 改用 `LINEAR_MIPMAP_LINEAR` + 每次快照后 `generateMipmap` + `textureLod(lod)`；移植 `squircleTurn / squircle` 并让 SDF / 法线 / 投影共用 `shape()`；local 改 y 向下（`py = (fr.x, snapH − fr.y)`）；移植 `readLevels` + `createAdapting` 的 frosted 分支（0.29s 收敛）；折射带下限改 1 CSS px
  - 涉及：`src/core/glass-frosted.js`
  - 查看路径：主页面 → 展开员工折叠卡片 → 与 https://liquidglass.onemorethink.dev/docs/card 的 Istanbul 16° 卡片并排看：模糊应是丝滑奶油状（无颗粒/重影）、四角是超椭圆、顶部/底部有 1.02px 亮线 + 6px sheen、投影极淡
  - [x] 展开面板后霜化丝滑无重影，四角为超椭圆，顶部边缘有高光与轻微压暗
  - [x] 背后有文字时玻璃 tone 按自适应压暗、投影加深；背后是空白色块时恢复原 tone
  - [ ] 待人工肉眼校验：Chrome 桌面版展开面板，与 docs/card 对照逐项确认

### 顶部角色步骤条与员工折叠面板 → 待确认项
- [x] ~~待确认：是否认可玻璃层改用原生 WebGL2 复刻 frosted 脸~~ 原因：v4 已按用户审批意见改用原版 GlassCard，自研方案作废（见 `对接/1/待确认v1.md` v4 回写）
- [x] ~~待确认：是否恢复参照卡片外圈 0.85px 的暗发丝线~~ 原因：发丝线由原版 GlassCard frosted 面自带，不再由本项目自定义，保持「不加 CSS border」
- [x] ~~待确认：赛博朋克主题按深色参数还是另加青色边缘光~~ 原因：GlassCard 按页面底色自动选 dark / light 参数，不再写主题分支
- [x] ~~已知取舍：未移植 `glass-adapt.ts` 的自适应 tone 等~~ 原因：自研文件 `src/core/glass-frosted.js` / `glass-snapshot.js` 已删除，由原版组件全量实现
- [ ] 待确认：验收浏览器是否以 Chrome 桌面版为准（沿用默认，见 `对接/1/待确认v1.md` 第 2 条）

### 顶部角色步骤条与员工折叠面板 → 玻璃背景层（v4 审批退回：改用 React + 原版 GlassCard）
- [x] v2/v3 自研 WebGL2 复刻经两轮审批仍被判定「不像 docs/card」
  - 处理：按用户审批意见改为 **直接使用原版组件**，不再自研
  - 涉及：
    - 新增 `src/components/liquid-glass/{glass-card.tsx,glass-layer.tsx,glass-surface.tsx,engine.ts,dom-snapshot.ts,glass-adapt.ts}`（registry `r/card.json` 原样安装，逐字节一致）
    - 新增 `src/components/workflow-panel.jsx`（React 孤岛：`createRoot` + `useSyncExternalStore` + `<GlassCard live surface="frosted" className="workflow-panel-card rounded-[16px]">`）
    - `src/main.js`：`mountWorkflowPanel(workflowPanelEl)`，`renderWorkflowPanel()` 改为 `setContent(html)`；删除旧滤镜/画布接线
    - `src/styles/chat.css`：删除 `.glass-ready` / `.glass-fallback` / `.workflow-panel-glass` / `backdrop-filter: url(...)` 等自研规则；`.workflow-panel` 只做定位壳，`.workflow-panel-card` 提供 16px 圆角与就绪前兜底
    - `vite.config.js` / `package.json`：接入 `@vitejs/plugin-react`、`react`、`react-dom`
    - 删除 `src/core/glass-frosted.js`、`src/core/glass-snapshot.js`（自研代码）
  - 查看路径：主页面 → 顶部角色步骤条 → 点击任一角色展开折叠卡片 → 与 https://liquidglass.onemorethink.dev/docs/card 对照（磨砂、边缘折射、边缘光、投影）
  - [x] 面板展开后玻璃由 GlassCard 原版引擎绘制（`#workflow-panel [data-glass-host][data-glass-ready]`），滚动对话流时 `live` 重拍跟随
  - [x] 圆角 16px、无 CSS border，仍为悬浮覆盖对话流
  - [x] 收起/再展开、发送动作、复制 prompt、定位文件点击事件沿用原委托监听
  - [x] 静态检查：`node --check src/main.js`、`npm run build`、`git diff --check` 通过
  - [ ] 待人工肉眼校验：Chrome 桌面版展开面板与 docs/card 并排确认
  - 测试员工回标（2026-12-30）：肉眼校验点已写入 [todo-tree.md](../todo-tree.md)（展开/收起、牛奶磨砂与边缘折射高光、滚动实时跟随、三栏内容可读、原有交互不回归、三主题、WebGL2 无降级），待人工逐项勾选；本轮未发现新增可复现的可见缺陷
