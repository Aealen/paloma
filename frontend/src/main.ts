// 细节 01 生命感：眨眼调度 + 视线跟随/漫游，球与岛共用同一张脸。
// 细节 02 拖动：系统级拖动，移动超过阈值才算拖，轻点不算。
// 细节 03 形态：球 / 顶部灵动岛，窗口几何随形态切换。
// 细节 04 转换：球与岛之间用水滴粘连动画过渡（见 morph.ts）。
// 呼吸与阴影是纯 CSS 动画（见 styles.css），这里只驱动需要随机性与输入的部分。

import { LogicalSize, PhysicalPosition } from '@tauri-apps/api/dpi'
import { currentMonitor, getCurrentWindow } from '@tauri-apps/api/window'
import { morphTo } from './morph'
import { SHAPES, islandWindowRect, type Shape } from './shapes'

const GAZE_SMOOTH_MS = 80
const WANDER_IDLE_MS = 5000
const BLINK_MIN_MS = 3200
const BLINK_MAX_MS = 6500
const WANDER_MIN_MS = 4000
const WANDER_MAX_MS = 8000
const DRAG_THRESHOLD_PX = 4
// 拖动结束后系统补出的事件可能被识别成双击，这段时间内的双击不算数
const DOUBLE_CLICK_GUARD_MS = 500

// 最近一次拖动开始的时刻，用于挡掉拖动后紧跟的假双击
let lastDragStartedAt = 0
// 变成岛之前球所在的位置，变回球时回到原处
let ballHome: PhysicalPosition | null = null
// 转换动画进行中
let morphing = false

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
  const win = getCurrentWindow()
  const stage = document.querySelector<HTMLElement>('.stage')
  if (!stage) return
  const box = SHAPES[shape]

  stage.classList.add('is-switching')
  try {
    if (shape === 'island') {
      const monitor = await currentMonitor()
      if (!monitor) return
      await win.setSize(new LogicalSize(box.width, box.height))
      const rect = islandWindowRect(monitor)
      await win.setPosition(new PhysicalPosition(rect.left, rect.top))
    } else {
      await win.setSize(new LogicalSize(box.width, box.height))
      if (ballHome) await win.setPosition(ballHome)
    }
    stage.dataset.shape = shape
  } finally {
    stage.classList.remove('is-switching')
  }
}

async function applyShape(shape: Shape): Promise<void> {
  if (morphing) return
  const win = getCurrentWindow()
  if (shape === 'island') ballHome = await win.outerPosition()
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    await switchInstantly(shape)
    return
  }
  morphing = true
  try {
    await morphTo(shape, ballHome ?? (await win.outerPosition()))
  } finally {
    morphing = false
  }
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

function main(): void {
  const stage = document.querySelector<HTMLElement>('.stage')
  const ball = document.querySelector<HTMLElement>('.ball')
  const island = document.querySelector<HTMLElement>('.island')
  if (!stage || !ball || !island) return
  // 拖动与形态切换是操作不是动效，不受"减少动态效果"影响。
  setupDrag(ball)
  setupDrag(island)
  setupShapeSwitch(ball, island)
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  setupBlink(stage)
  setupGaze(stage)
}

main()
