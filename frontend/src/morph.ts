// 形态转换动画：球 ↔ 顶部灵动岛。
// 做法：窗口原地扩大一圈（左上角不动），飞行阶段让窗口跟着球跑，球到达屏幕顶边时
// 窗口左上角恰好落在岛窗口的左上角；之后球在这里压扁、液化成一条贝塞尔曲线画出的身体，
// 经过几个关键帧摊开成岛，最后窗口原地收成岛的尺寸。
// 全程窗口左上角只在飞行中变化，而飞行是连续运动，所以画面不需要藏起来，也就不会闪。
// 曲线的关键帧：压扁的椭圆 → 摊宽 → 两端鼓中间细腰（液桥被拉细）→ 展开 → 岛的精确轮廓，
// 关键帧之间对锚点和控制点插值（见 outline.ts）。回程沿用同一条时间轴倒放。
import { currentMonitor } from '@tauri-apps/api/window'
import { BALL_DIAMETER, SHAPES, ballBodyRect, ballWindowRect, islandWindowRect, type Shape } from './shapes'
import { nativeRect, placeWindow } from './native-window'
import { blend, dumbbell, ellipse, islandOutline, toPath, type Outline } from './outline'

const DURATION_MS = 700
// 飞行期间窗口的尺寸（逻辑像素）：要容得下球在窗口内的偏移范围与拉伸，以及落定前的岛
const FLIGHT_WIDTH = 384
const FLIGHT_HEIGHT = 128

// 时间轴上的关键点（0~1）
const FLY_START = 0.05
const FLY_END = 0.4
const LIQUEFY_START = 0.44
const SQUASH_END = 0.5
const KEY_WIDE = 0.56
const KEY_BRIDGE = 0.64
const KEY_STRETCH = 0.77
const KEY_ISLAND = 0.89
const FACE_START = 0.5
const FACE_END = 0.84
const SETTLE_FADE_START = 0.89
const SETTLE_FADE_END = 0.96

// 撞上屏幕边缘时压扁到的宽高比例
const SQUASH_X = 1.22
const SQUASH_Y = 0.78
// 飞行途中沿运动方向的最大拉伸
const MAX_STRETCH = 0.22
// 关键帧"摊宽"：身体整体先摊开，腰部只是略收（相对球半径的比例）
const WIDE_LOBE = 0.62
const WIDE_WAIST = 0.46
// 关键帧"液桥"：腰部被拉细，两端鼓成圆包
const BRIDGE_LOBE = 0.56
const BRIDGE_WAIST = 0.22
// 关键帧"展开"：两端继续外移，腰部略细于岛
const STRETCH_LOBE = 0.47
const STRETCH_WAIST = 0.32
// 鼓包与液桥交接处相对正上方的角度
const SHOULDER_DEG = 50
// 岛脸中心距岛左缘的距离：与 .island 的左内边距和岛内眼睛尺寸对应
// 20px 左内边距 + 脸半宽 13px（8*2 + 10 gap 的一半）
const ISLAND_FACE_CENTER_X = 33
// 球脸与岛脸的眼睛高度，用于迁移时的缩放
const BALL_EYE_HEIGHT = 28
const ISLAND_EYE_HEIGHT = 16

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value))
const lerp = (from: number, to: number, progress: number): number => from + (to - from) * progress
const easeInQuad = (p: number): number => p * p
const easeOutCubic = (p: number): number => 1 - (1 - p) ** 3
const easeInOutCubic = (p: number): number =>
  p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2
/** 把时间点映射到 [start, end] 区间内的进度 */
const span = (t: number, start: number, end: number): number => clamp01((t - start) / (end - start))

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()))

/** 等到视口尺寸变成目标值：窗口改完尺寸后，网页这边要隔一会儿才跟上来 */
async function waitForViewport(width: number, height: number): Promise<void> {
  const deadline = performance.now() + 300
  while (Math.abs(window.innerWidth - width) > 1 || Math.abs(window.innerHeight - height) > 1) {
    if (performance.now() > deadline) return
    await nextFrame()
  }
}

function required<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector)
  if (!el) throw new Error(`找不到元素 ${selector}`)
  return el
}

/** 屏幕上的点，单位 CSS 像素 */
interface Point {
  x: number
  y: number
}

export interface MorphSession {
  /** 渲染时间轴上 t（0 球、1 岛）时刻的画面 */
  seek(t: number): void
  /** 结束动画，把窗口原地收成目标形态的尺寸 */
  finish(target: Shape, ballWindow?: Point2): Promise<void>
}

/** 物理像素坐标（与 native-window.ts 的读写格式一致） */
export interface Point2 {
  x: number
  y: number
}

/**
 * 进入动画：窗口原地扩大到飞行尺寸，页面切到 morph 形态并停在时间轴起点。
 * @param target 要变成的形态
 * @param ballWindow 球窗口左上角在屏幕上的物理坐标：去岛时是当前位置，回球时是终点位置
 */
export async function prepare(target: Shape, ballWindow?: Point2): Promise<MorphSession> {
  const stage = required<HTMLElement>('.stage')
  const ballEl = required<HTMLElement>('.ball')
  const islandEl = required<HTMLElement>('.island')
  const bodyEl = required<SVGPathElement>('.morph-body')
  const faceEl = required<HTMLElement>('.morph-face')

  const monitor = await currentMonitor()
  if (!monitor) throw new Error('找不到显示器')
  const scale = monitor.scaleFactor
  const cur = await nativeRect()
  const pos = ballWindow ?? cur
  // 岛窗口的实际位置：正向时岛在标准贴顶位；倒放（岛→球）时岛窗口就在当前位置
  // （拖离后松手的地方），不能用标准岛位，否则窗口会先瞬移回屏幕顶部再飞向目标
  const island = target === 'island'
    ? islandWindowRect(monitor)
    : { left: cur.x, top: cur.y, width: cur.width, height: cur.height }
  const ballWindowOnScreen = ballWindowRect(monitor, pos.x, pos.y)
  const ball = ballBodyRect(monitor, ballWindowOnScreen)
  const toCss = (value: number): number => value / scale
  const radius = toCss(ball.width) / 2

  // 球态下球在球窗口里的左上角，以及球窗口、岛窗口在屏幕上的位置（均为 CSS 像素）
  const rest: Point = {
    x: (SHAPES.ball.width - BALL_DIAMETER) / 2,
    y: (SHAPES.ball.height - BALL_DIAMETER) / 2,
  }
  const ballWindowOrigin: Point = { x: toCss(pos.x), y: toCss(pos.y) }
  const islandOrigin: Point = { x: toCss(island.left), y: toCss(island.top) }
  // 球心：球态时的位置，以及撞上屏幕边缘后的位置（岛中心）
  const ballStart: Point = { x: ballWindowOrigin.x + rest.x + radius, y: ballWindowOrigin.y + rest.y + radius }
  const islandCenter: Point = {
    x: islandOrigin.x + toCss(island.width) / 2,
    y: islandOrigin.y + toCss(island.height) / 2,
  }
  const islandCss = { x: 0, y: 0, width: toCss(island.width), height: toCss(island.height) }
  const flyAngle = Math.atan2(islandCenter.y - ballStart.y, islandCenter.x - ballStart.x)
  const islandRadius = Number.parseFloat(getComputedStyle(islandEl).borderBottomLeftRadius)

  // 曲线的几个关键帧：压扁 → 摊宽 → 液桥 → 展开 → 岛。它们只在飞行结束后出场，坐标以岛窗口左上角为原点
  const center: Point = { x: islandCss.width / 2, y: islandCss.height / 2 }
  const wideHalfWidth = radius * 1.66
  const keyframes = {
    squash: ellipse(center.x, center.y, radius * SQUASH_X, radius * SQUASH_Y),
    wide: dumbbell(center.x, center.y, wideHalfWidth, radius * WIDE_LOBE, radius * WIDE_WAIST, SHOULDER_DEG),
    bridge: dumbbell(center.x, center.y, wideHalfWidth, radius * BRIDGE_LOBE, radius * BRIDGE_WAIST, SHOULDER_DEG),
    stretch: dumbbell(
      center.x,
      center.y,
      islandCss.width / 2 - 26,
      radius * STRETCH_LOBE,
      radius * STRETCH_WAIST,
      SHOULDER_DEG,
    ),
    island: islandOutline(islandCss.x, islandCss.y, islandCss.width, islandCss.height, islandRadius),
  }

  /** 时间轴上 t 时刻的曲线 */
  const outlineAt = (t: number, squash: number): Outline => {
    if (t < SQUASH_END) {
      return ellipse(center.x, center.y, radius * lerp(1, SQUASH_X, squash), radius * lerp(1, SQUASH_Y, squash))
    }
    if (t < KEY_WIDE) return blend(keyframes.squash, keyframes.wide, easeOutCubic(span(t, SQUASH_END, KEY_WIDE)))
    if (t < KEY_BRIDGE) return blend(keyframes.wide, keyframes.bridge, easeInOutCubic(span(t, KEY_WIDE, KEY_BRIDGE)))
    if (t < KEY_STRETCH) {
      return blend(keyframes.bridge, keyframes.stretch, easeInOutCubic(span(t, KEY_BRIDGE, KEY_STRETCH)))
    }
    return blend(keyframes.stretch, keyframes.island, easeInOutCubic(span(t, KEY_STRETCH, KEY_ISLAND)))
  }

  // 飞行期间窗口跟着球跑。窗口顶不越过屏幕顶边，除非球一开始就在屏幕外
  const topLimitAt = (fly: number): number => lerp(Math.min(islandOrigin.y, ballWindowOrigin.y), islandOrigin.y, fly)
  let windowAligned = false

  const seek = (t: number): void => {
    // ---- 球：带高光的精确球体，负责飞行与撞击压扁 ----
    const fly = easeInQuad(span(t, FLY_START, FLY_END))
    const squash = easeOutCubic(span(t, FLY_END, SQUASH_END))
    // 球心在屏幕上的位置
    const cx = lerp(ballStart.x, islandCenter.x, fly)
    const cy = lerp(ballStart.y, islandCenter.y, fly)
    // 飞行途中沿运动方向拉伸、体积守恒；起止两端恢复为 1
    const stretch = 1 + MAX_STRETCH * Math.sin(Math.PI * fly)
    // 窗口左上角在屏幕上的位置。横向：球在窗口内从静止位逐渐挪到终点位，窗口因此从球窗口左上角
    // 走到岛窗口左上角；纵向：窗口顶始终比球顶高出一个静止时的留白，好让拉伸后的球不被窗口裁掉
    const offsetX = lerp(rest.x, islandCenter.x - radius - islandOrigin.x, fly)
    const originX = cx - radius - offsetX
    const originY = Math.max(topLimitAt(fly), cy - radius - rest.y - radius * (stretch - 1))
    // 撞击压扁用屏幕坐标（横向变宽），比例与曲线的第一个关键帧一致，液化时两者才对得上
    const squashScaleX = lerp(1, SQUASH_X, squash)
    const squashScaleY = lerp(1, SQUASH_Y, squash)
    // 球副本以静止位为基准摆放，这里把它挪到窗口内的实际位置
    ballEl.style.transform =
      `translate(${cx - radius - originX - rest.x}px, ${cy - radius - originY - rest.y}px) ` +
      `rotate(${flyAngle}rad) scale(${stretch}, ${1 / stretch}) rotate(${-flyAngle}rad) ` +
      `scale(${squashScaleX}, ${squashScaleY})`

    // ---- 窗口跟着球跑。飞完后窗口左上角必须精确落在岛窗口左上角，所以跨过终点时再对一次位 ----
    if (t < FLY_END) {
      windowAligned = false
      void placeWindow(originX * scale, originY * scale)
    } else if (!windowAligned) {
      windowAligned = true
      void placeWindow(island.left, island.top)
    }

    // ---- 透明度：曲线身体垫在底下始终不透明，只让上层的球/岛副本淡入淡出。
    // 两个黑色形状互相交叉淡化会一起变透明，所以不做交叉 ----
    const liquefy = span(t, LIQUEFY_START, SQUASH_END)
    const fade = span(t, SETTLE_FADE_START, SETTLE_FADE_END)
    const liquid = t >= LIQUEFY_START && t < SETTLE_FADE_END
    bodyEl.style.opacity = liquid ? '1' : '0'
    faceEl.style.opacity = liquid ? '1' : '0'
    ballEl.style.opacity = String(1 - liquefy)
    islandEl.style.opacity = String(fade)

    // ---- 曲线身体 ----
    bodyEl.setAttribute('d', toPath(outlineAt(t, squash)))

    // ---- 脸：从球心缩小并滑向岛内左侧 ----
    const faceMove = easeInOutCubic(span(t, FACE_START, FACE_END))
    faceEl.style.setProperty('--face-x', `${lerp(center.x, islandCss.x + ISLAND_FACE_CENTER_X, faceMove)}px`)
    faceEl.style.setProperty('--face-y', `${center.y}px`)
    faceEl.style.setProperty('--face-scale', String(lerp(1, ISLAND_EYE_HEIGHT / BALL_EYE_HEIGHT, faceMove)))
  }

  /** 动画期间写进内联样式的位移与透明度都要清掉，否则会盖住形态自身的样式 */
  const cleanup = (): void => {
    for (const el of [ballEl, islandEl, bodyEl, faceEl]) el.removeAttribute('style')
  }

  const finish = async (to: Shape, targetBallWindow?: Point2): Promise<void> => {
    // 收尾只改尺寸、左上角不动，岛/球副本就不会跳；位置仍然设一次，保证无论从哪个时刻收尾都精确到位
    if (to === 'island') {
      await placeWindow(island.left, island.top, island.width, island.height)
      await waitForViewport(islandCss.width, islandCss.height)
    } else {
      const target = targetBallWindow ?? pos
      await placeWindow(target.x, target.y, ballWindowOnScreen.width, ballWindowOnScreen.height)
      await waitForViewport(SHAPES.ball.width, SHAPES.ball.height)
    }
    cleanup()
    stage.dataset.shape = to
    // 落定：回弹一下，像是挂稳/落稳了
    const landed = to === 'island' ? islandEl : ballEl
    landed.classList.remove('is-landing')
    void landed.offsetWidth
    landed.classList.add('is-landing')
    landed.addEventListener('animationend', () => landed.classList.remove('is-landing'), { once: true })
  }

  // 进入动画：morph 形态下球副本摆在静止位、岛副本铺在左上角，都与原位置重合，所以切换和扩窗都看不出变化
  stage.dataset.shape = 'morph'
  stage.style.setProperty('--ball-x', `${rest.x}px`)
  stage.style.setProperty('--ball-y', `${rest.y}px`)
  stage.style.setProperty('--island-x', `${islandCss.x}px`)
  stage.style.setProperty('--island-y', `${islandCss.y}px`)
  stage.style.setProperty('--island-w', `${islandCss.width}px`)
  stage.style.setProperty('--island-h', `${islandCss.height}px`)
  seek(target === 'island' ? 0 : 1)
  // 窗口原地扩大到飞行尺寸，左上角不动（cur 即 prepare 开头读到的当前位置）
  await placeWindow(cur.x, cur.y, Math.round(FLIGHT_WIDTH * scale), Math.round(FLIGHT_HEIGHT * scale))
  await waitForViewport(FLIGHT_WIDTH, FLIGHT_HEIGHT)
  return { seek, finish }
}

let running = false

/** 完整播放一次转换。动画进行中再次调用会被忽略。 */
export async function morphTo(target: Shape, ballWindow: Point2): Promise<void> {
  if (running) return
  running = true
  try {
    const session = await prepare(target, target === 'island' ? undefined : ballWindow)
    const start = performance.now()
    await new Promise<void>((resolve) => {
      const step = (now: number): void => {
        const t = clamp01((now - start) / DURATION_MS)
        session.seek(target === 'island' ? t : 1 - t)
        if (t < 1) requestAnimationFrame(step)
        else resolve()
      }
      requestAnimationFrame(step)
    })
    await session.finish(target, ballWindow)
  } finally {
    running = false
  }
}

// 开发期可以逐帧检查动画：await __palomaDev.prepare('island') 得到 { seek, finish }
if (import.meta.env.DEV) {
  ;(window as unknown as { __palomaDev: unknown }).__palomaDev = { prepare, DURATION_MS }
}
