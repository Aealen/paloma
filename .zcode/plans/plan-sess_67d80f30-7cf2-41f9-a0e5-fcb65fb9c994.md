## Context
当前 Paloma 已有球、顶部岛、拖动吸附和贝塞尔转换动画，但整个透明无边框窗口仍拦住其轮廓以外的鼠标点击；双眼也只有统一的胶囊形态。老大希望接下来先完成**点击穿透**与**表情体系**，继续暂缓 Agent 接入，并遵守“一次细节一轮验收”的节奏。

## 推荐方案
### 1. 透明区域点击穿透：Rust 原生命中检测 + 可去重的光标事件切换
不裁剪窗口 Region，避免硬裁边缘、改坏球体渐变或在 morph 过程中同步复杂轮廓。由 Rust 在原生侧轮询屏幕光标位置，按当前形态判断光标是否落在可见图形内；只在状态变化时切换 Tauri 的 `set_ignore_cursor_events`：
- 球态：只接收球体椭圆范围内的鼠标事件。
- 岛态：只接收岛的圆角轮廓范围内事件。
- 拖动中：保持事件可接收，直到 Rust 的拖动结算完成，避免移动循环期间误开启穿透。
- 形态转换中：窗口过渡画布暂时穿透，动画结束后按最终形态恢复命中区域。

命中检测与已有 `drag_settle.rs` 状态合并，避免多套轮询相互争抢窗口输入状态；使用 `GetCursorPos`、已有物理窗口矩形和形态参数计算命中，配置短暂边界迟滞并对 ignore 状态去重，减少边缘抖动。Tauri Rust API 文档有 `set_ignore_cursor_events(bool)`；实现阶段先验证目标 Windows/WebView2 组合是否确实将事件交给底层窗口，再接入完整轮询。透明区重入依赖原生轮询，不依赖已被穿透掉的 DOM `pointermove`。

### 2. 表情体系：六态、共享眼形、原生右键预览
不增加嘴、腮红、眉毛或第三方包；保留碳黑球/岛和白色双眼。状态先定为 `idle / working / thinking / waiting / done / error`，岛上的文字与状态点同步切换。眼形建议：
- idle：当前放松的竖向胶囊。
- working：更专注、略收窄的目光。
- thinking：半眯眼，并带轻微偏向的视线。
- waiting：更睁开的眼形，轻柔停留脉冲。
- done：弯月式满足眼形，短促轻弹只作用于眼睛。
- error：略倾斜、紧张的眼形；岛状态文字及指示点同步提示。

在每个现有 `.eye` 槽位内部放同一拓扑的 SVG 眼形路径，通过单一状态源插值更新；现有 `.face` 继续独占视线和 morph 定位/缩放，外层 `.eye` 继续独占眨眼缩放。路径状态不改变眼槽宽高、间距、face 尺寸或岛 padding，避免撞上 `morph.ts` 中现有的脸中心、基准尺寸和比例交接常量。状态保存在 `.stage[data-expression]`，不写入 `morph.ts` 收尾会清理掉的元素内联 `style`。所有三份脸（球、岛、morph）使用同一状态和动画时钟。

预览使用现有 `@tauri-apps/api/menu` 的原生右键勾选菜单，提供六种状态。静态核对确认现有 `core:default` 包含菜单创建、弹出和勾选权限；右键仅绑定球/岛的可见区域，不抢占左键拖动。暴露一个内部 `setExpression()` 更新入口，未来 Agent 接入可以调用它，但本轮不接 Agent。

## 实施步骤
1. 在 `drag_settle.rs` 扩展一个统一交互状态和原生 cursor-watch 生命周期；启动时按球态工作，拖动/结算/morph 时明确锁定输入模式，普通状态下按椭圆或岛圆角命中测试切换事件忽略状态。
2. 在 `main.rs` 初始化交互状态和单一 watcher；扩展前端状态命令或事件，确保球↔岛↔morph 转换前后同步 hit-test 形态，拖动期间不被穿透逻辑打断。
3. 新增 `expressions.ts`（状态定义、标签/颜色映射、六个同拓扑 SVG 眼形路径及单一可取消插值动画）；扩展 `index.html` 三份 face 的 eye 内部结构，修改 `styles.css` 眼形状态、岛状态文案视觉和 reduced-motion 静态表达。
4. 在 `main.ts` 订阅/设置表达状态，并创建可复用的 Tauri 原生右键预览菜单；菜单勾选状态与 stage、岛文案同步，菜单关闭和状态快速切换不遗留动画/事件处理器。
5. 先验证输入控制，再验表情：前端 `pnpm build`、Rust `cargo check`；启动开发版本检查控制台与命中状态；实机手测球/岛透明区穿透和重新进入、右键菜单可用、左键拖动/边缘吸附/morph 不受干扰；逐一检查六种眼形在球、岛、水滴转换三处同步且眨眼/视线仍可叠加。

## 关键文件
- Rust：`src-tauri/src/drag_settle.rs`、`src-tauri/src/main.rs`、必要时 `src-tauri/Cargo.toml`。
- UI/状态：`frontend/index.html`、`frontend/src/styles.css`、`frontend/src/main.ts`，新增 `frontend/src/expressions.ts`。
- 几何复用：`frontend/src/native-window.ts` 的真实物理窗口矩形、`frontend/src/shapes.ts` 的球/岛尺寸与几何；转换关键帧继续复用 `frontend/src/morph.ts`，不重写水滴身体。

## 验证与验收
- 编译：`pnpm build` 与 `cargo check`。
- 穿透：球外与岛外角点击应到达底层应用；移回球/岛轮廓内后，右键菜单、左键拖动应恢复；手测主屏及副屏；拖动和 morph 阶段不能被穿透 watcher 中断。
- 表情：用右键菜单逐一切换六态，检查岛文案/状态点、球/岛/morph 三份脸一致，眨眼与 gaze 不互相覆盖；完成/错误等状态快速连续选择后不发生旧动画回写；系统减少动态效果开启时，状态仍有清晰静态区别。
- 按老大之前的偏好，不用自动化脚本合成或控制鼠标；涉及真实点击穿透与拖动的最后验收由老大手测。