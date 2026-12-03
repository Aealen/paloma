// 细节 01 生命感：眨眼调度 + 视线跟随/漫游，球与岛共用同一张脸。
// 细节 02 拖动：系统级拖动，移动超过阈值才算拖，轻点不算。
// 细节 03 形态：球 / 顶部灵动岛，窗口几何随形态切换。
// 细节 04 转换：球与岛之间用水滴粘连动画过渡（见 morph.ts）。
// 细节 05 吸附：拖到屏幕顶边松手变岛，拖离顶边松手变回球；松手由 Rust 侧结算（drag_settle.rs）。
// 细节 06 穿透与表情：透明区点击穿透由 Rust 侧单一 watcher 判定；六态眼形见 expressions.ts。
// 呼吸与阴影是纯 CSS 动画（见 styles.css），这里只驱动需要随机性与输入的部分。

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { CheckMenuItem, Menu } from '@tauri-apps/api/menu'
import { currentMonitor, getCurrentWindow } from '@tauri-apps/api/window'
import { createExpressionPlayer, EXPRESSIONS, EXPRESSION_COPY, type Expression } from './expressions'
import { morphTo, type Point2 } from './morph'
import { SHAPES, islandWindowRect, type Shape } from './shapes'
import { nativeRect, placeWindow, setInteractionShape } from './native-window'

const GAZE_SMOOTH_MS = 80
const WANDER_IDLE_MS = 5000
const BLINK_MIN_MS = 3200
const BLINK_MAX_MS = 6500
const WANDER_MIN_MS = 4000
const WANDER_MAX_MS = 8000
const DRAG_THRESHOLD_PX = 4
// 拖动结束后系统补出的事件可能被识别成双击，这段时间内的双击不算数
const DOUBLE_CLICK_GUARD_MS = 500
// 岛变回球时，球从岛正下方长出来：球窗口顶 = 岛窗口底 + 这么多物理像素
const BALL_OFF_ISLAND_GAP_PX = 12

// 最近一次拖动开始的时刻，用于挡掉拖动后紧跟的假双击
let lastDragStartedAt = 0
// 下次变回球时的目标位置（窗口左上角，物理像素）
let ballHome: Point2 | null = null
// 转换动画进行中
let morphing = false

// Rust 侧 paloma:drag-settled 事件的载荷（drag_settle.rs 的 DragSettled）
interface DragSettledPayload {
  x: number
  y: number
  snap_top: boolean
}

function setupBlink(stage: HTMLElement): void {
  const schedule = (): void => {
    window.setTimeout(() => {
      stage.classList.add('is-blinking')
      window.setTimeout(() => {
        stage.classList.remove('is-blinking')
        schedule()
      }, 160)
    }, BLINK_MIN_MS + Math.random() * (BLINK_MAX_MS - BLINK_MIN_MS))
  }
  schedule()
}

function setupGaze(stage: HTMLElement): void {
  let target = { x: 0, y: 0 }
  let current = { x: 0, y: 0 }

  const render = (): void => {
    // 80ms 线性平滑，避免眼神瞬移。输出归一化到 -1~1，各形态的偏移幅度由 CSS 决定。
    current.x += (target.x - current.x) * 0.35
    current.y += (target.y - current.y) * 0.35
    stage.style.setProperty('--gaze-nx', current.x.toFixed(3))
    stage.style.setProperty('--gaze-ny', current.y.toFixed(3))
  }
  window.setInterval(render, GAZE_SMOOTH_MS)

  let lastMove = Date.now()
  const clamp = (value: number): number => Math.max(-1, Math.min(1, value))

  // 鼠标在窗口内的相对位置映射为视线方向。
  window.addEventListener('mousemove', (event) => {
    lastMove = Date.now()
    target = {
      x: clamp(event.clientX / window.innerWidth * 2 - 1),
      y: clamp(event.clientY / window.innerHeight * 2 - 1),
    }
  })

  // 无人打扰 5 秒后进入漫游：每 4~8s 随机看一处，三成概率回中。
  const wander = (): void => {
    window.setTimeout(() => {
      if (Date.now() - lastMove >= WANDER_IDLE_MS) {
        target = Math.random() < 0.3
          ? { x: 0, y: 0 }
          : {
              x: (Math.random() * 2 - 1) * 0.75,
              y: (Math.random() * 2 - 1) * 0.75,
            }
      }
      wander()
    }, WANDER_MIN_MS + Math.random() * (WANDER_MAX_MS - WANDER_MIN_MS))
  }
  wander()
}

function setupDrag(el: HTMLElement): void {
  let startX = 0
  let startY = 0
  let suppressClick = false

  // 拖动结束后若补出一次 click，那不是点击。
  const onClickCapture = (event: MouseEvent): void => {
    if (!suppressClick) return
    suppressClick = false
    event.stopPropagation()
    event.preventDefault()
  }
  el.addEventListener('click', onClickCapture, true)

  const onPointerMove = (event: PointerEvent): void => {
    if (Math.hypot(event.clientX - startX, event.clientY - startY) < DRAG_THRESHOLD_PX) return
    suppressClick = true
    lastDragStartedAt = performance.now()
    stopTracking()
    // 交给系统移动循环接管：跟手程度与普通窗口一致，不受 IPC 往返延迟影响。
    void getCurrentWindow().startDragging()
    // 系统拖动期间网页收不到松手，让 Rust 侧轮询左键并结算
    void invoke('begin_drag_watch')
  }

  const stopTracking = (): void => {
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', stopTracking)
    window.removeEventListener('pointercancel', stopTracking)
  }

  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    suppressClick = false
    startX = event.clientX
    startY = event.clientY
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', stopTracking)
    window.addEventListener('pointercancel', stopTracking)
  })
}

/** 不播动画直接切换：窗口改尺寸、挪位置，页面换形态 */
async function switchInstantly(shape: Shape): Promise<void> {
  const stage = document.querySelector<HTMLElement>('.stage')
  if (!stage) return
  const box = SHAPES[shape]

  stage.classList.add('is-switching')
  try {
    const monitor = await currentMonitor()
    if (!monitor) return
    const scale = monitor.scaleFactor
    const width = Math.round(box.width * scale)
    const height = Math.round(box.height * scale)
    if (shape === 'island') {
      const rect = islandWindowRect(monitor)
      await placeWindow(rect.left, rect.top, rect.width, rect.height)
    } else if (ballHome) {
      await placeWindow(ballHome.x, ballHome.y, width, height)
    } else {
      const cur = await nativeRect()
      await placeWindow(cur.x, cur.y, width, height)
    }
    stage.dataset.shape = shape
    await setInteractionShape(shape)
  } finally {
    stage.classList.remove('is-switching')
  }
}

/** 播放转换动画；系统开启"减少动态效果"时直接切换 */
async function playShape(shape: Shape, targetBallWindow?: Point2): Promise<void> {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    await switchInstantly(shape)
    return
  }
  // 过渡画布覆盖大片透明区域，期间整窗穿透，动画结束再按目标形态恢复命中
  await setInteractionShape('morph')
  morphing = true
  try {
    await morphTo(shape, targetBallWindow ?? ballHome ?? (await nativeRect()))
  } finally {
    morphing = false
    await setInteractionShape(shape)
  }
}

async function applyShape(shape: Shape): Promise<void> {
  if (morphing) return
  if (shape === 'island') ballHome = await nativeRect()
  await playShape(shape)
}

function setupShapeSwitch(ball: HTMLElement, island: HTMLElement): void {
  const to =
    (shape: Shape) =>
    (): void => {
      if (performance.now() - lastDragStartedAt < DOUBLE_CLICK_GUARD_MS) return
      void applyShape(shape)
    }
  ball.addEventListener('dblclick', to('island'))
  island.addEventListener('dblclick', to('ball'))
}

/** 拖动结算：按当前形态和松手位置决定吸附变岛、离开变回球，还是原地不动 */
async function settleDrag(payload: DragSettledPayload): Promise<void> {
  const stage = document.querySelector<HTMLElement>('.stage')
  if (!stage || morphing) return
  const shape = stage.dataset.shape as Shape
  const where: Point2 = { x: payload.x, y: payload.y }

  if (shape === 'ball') {
    // 球停在松手处；贴顶则从这里起飞变岛
    ballHome = where
    if (payload.snap_top) await playShape('island')
    return
  }
  if (shape === 'island') {
    if (payload.snap_top) return
    // 岛被拖离顶边：球从岛正下方长出来
    const monitor = await currentMonitor()
    if (!monitor) return
    const scale = monitor.scaleFactor
    const island = islandWindowRect(monitor)
    const ballWidth = Math.round(SHAPES.ball.width * scale)
    const target: Point2 = {
      x: payload.x + Math.round((island.width - ballWidth) / 2),
      y: payload.y + island.height + BALL_OFF_ISLAND_GAP_PX,
    }
    ballHome = target
    await playShape('ball', target)
  }
}

function setupDragSettle(): void {
  void listen<DragSettledPayload>('paloma:drag-settled', (event) => {
    void settleDrag(event.payload)
  })
}

const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** 右键球或岛弹出原生菜单，预览六种表情；不占用左键拖动与双击 */
async function setupExpressionMenu(
  player: ReturnType<typeof createExpressionPlayer>,
  targets: HTMLElement[],
): Promise<void> {
  const items = await Promise.all(
    EXPRESSIONS.map((name) =>
      CheckMenuItem.new({
        id: `paloma:expression:${name}`,
        text: EXPRESSION_COPY[name].label,
        checked: name === 'idle',
        action: () => setExpression(name),
      }),
    ),
  )
  const menu = await Menu.new({ items })

  function setExpression(name: Expression): void {
    player.set(name, reducedMotion())
    items.forEach((item, index) => {
      void item.setChecked(EXPRESSIONS[index] === name)
    })
  }

  const onContextMenu = (event: Event): void => {
    event.preventDefault()
    void menu.popup()
  }
  for (const el of targets) el.addEventListener('contextmenu', onContextMenu)
}

function main(): void {
  const stage = document.querySelector<HTMLElement>('.stage')
  const ball = document.querySelector<HTMLElement>('.ball')
  const island = document.querySelector<HTMLElement>('.island')
  if (!stage || !ball || !island) return
  const player = createExpressionPlayer(stage)
  // 拖动与形态切换是操作不是动效，不受"减少动态效果"影响。
  setupDrag(ball)
  setupDrag(island)
  setupShapeSwitch(ball, island)
  setupDragSettle()
  void setupExpressionMenu(player, [ball, island])
  // 启动时按球形态做命中判定
  void setInteractionShape('ball')
  // 程序化验证拖动结算与表情用：把窗口挪到指定物理坐标后立刻结算；直接切表情
  // （左键没按着时 Rust 第一轮轮询就通过，等于"拖完松手"）
  if (import.meta.env.DEV) {
    const hooks = (window as unknown as { __palomaDev?: object }).__palomaDev
    if (hooks) {
      Object.assign(hooks, {
        fakeSettle: async (x: number, y: number): Promise<void> => {
          await placeWindow(x, y)
          await invoke('begin_drag_watch')
        },
        setExpression: (name: Expression): void => player.set(name, false),
      })
    }
  }
  if (reducedMotion()) return
  setupBlink(stage)
  setupGaze(stage)
}

main()
