// 六态表情与共享眼形插值。眼槽的宽高/gap由CSS固定；这里只改变眼睛内部路径，
// 不碰 .face 的 gaze/morph transform，也不碰 .eye 的眨眼 transform。
export const EXPRESSIONS = ['idle', 'working', 'thinking', 'waiting', 'done', 'error'] as const
export type Expression = (typeof EXPRESSIONS)[number]

export const EXPRESSION_COPY: Record<Expression, { label: string; color: string; text: string }> = {
  idle: { label: '待机', color: '#8e8e93', text: '待机中' },
  working: { label: '工作中', color: '#30d158', text: '工作中' },
  thinking: { label: '思考', color: '#64d2ff', text: '思考中' },
  waiting: { label: '等待确认', color: '#ffd60a', text: '等待确认' },
  done: { label: '已完成', color: '#30d158', text: '已完成' },
  error: { label: '异常', color: '#ff453a', text: '遇到问题' },
}

interface EyeShape {
  /** SVG path: 每态使用同一组三次曲线命令，可逐点插值 */
  d: string
}

// 单只眼睛 40×80 viewBox，靠 preserveAspectRatio="none" 拉伸到 11×22（球）/ 7×14（岛），
// 所以 viewBox 里的宽高比就是真实显示比例。
// 尺寸基准对齐第一版的饱满度（待机 36×76），区分度靠"形状语言"而不是把眼睛整体缩小：
//   待机    瘦高椭圆  36×76（9.9×20.9）——基准尺寸
//   工作中  扁横条    38×20（10.5×5.5）——横向撑满、纵向压扁
//   思考    小圆+眯   32×32（8.8×8.8）——小一圈 + 大小眼 + 微斜
//   等待    大圆      38×40（10.5×11.0）——睁到最大
//   完成    笑眼      36×32（9.9×8.8）——上弯月牙
//   异常    窄条+歪   24×68（6.6×18.7）——比待机窄得多 + 外八
// 每态固定 M + 4 段 C 共 26 个数字，保证可以逐点插值。
const SHAPES: Record<Expression, EyeShape> = {
  idle: { d: 'M20 2 C31 2 38 18 38 40 C38 62 31 78 20 78 C9 78 2 62 2 40 C2 18 9 2 20 2 Z' },
  working: { d: 'M20 30 C32 30 39 34 39 40 C39 46 32 50 20 50 C8 50 1 46 1 40 C1 34 8 30 20 30 Z' },
  thinking: { d: 'M20 24 C30 24 36 31 36 40 C36 49 30 56 20 56 C10 56 4 49 4 40 C4 31 10 24 20 24 Z' },
  waiting: { d: 'M20 20 C31 20 39 28 39 40 C39 52 31 60 20 60 C9 60 1 52 1 40 C1 28 9 20 20 20 Z' },
  done: { d: 'M2 44 C7 24 14 18 20 18 C26 18 33 24 38 44 C33 38 26 34 20 34 C14 34 7 38 2 44 Z' },
  error: { d: 'M20 10 C25 10 31 24 31 40 C31 56 25 70 20 70 C15 70 9 56 9 40 C9 24 15 10 20 10 Z' },
}

// path string 中数字顺序一致（M x y C x y x y x y ...），一次解析成控制点向量，插值时复用。
const pathValues = (path: string): number[] => path.match(/-?\d+(?:\.\d+)?/g)!.map(Number)
const PATHS = Object.fromEntries(EXPRESSIONS.map((name) => [name, pathValues(SHAPES[name].d)])) as Record<Expression, number[]>

// 所有形态共用同一段结构：M + 4 段 C（每段 3 个控制点），共 26 个数字。
// 这里按段数动态拼接，避免手写索引时漏段导致插值出残缺路径。
const SEGMENTS = 4
const EXPECTED = 2 + SEGMENTS * 6

for (const name of EXPRESSIONS) {
  if (PATHS[name].length !== EXPECTED) {
    throw new Error(`表情 ${name} 的控制点数量是 ${PATHS[name].length}，应为 ${EXPECTED}`)
  }
}

function formatPath(values: number[]): string {
  let out = `M${values[0].toFixed(2)} ${values[1].toFixed(2)}`
  for (let s = 0; s < SEGMENTS; s++) {
    const i = 2 + s * 6
    out += ` C${values[i].toFixed(2)} ${values[i + 1].toFixed(2)} ${values[i + 2].toFixed(2)} ${values[i + 3].toFixed(2)} ${values[i + 4].toFixed(2)} ${values[i + 5].toFixed(2)}`
  }
  return `${out} Z`
}

const easeInOut = (t: number): number => t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2

export interface ExpressionPlayer {
  set(expression: Expression, reducedMotion?: boolean): void
  destroy(): void
}

/** 单一 RAF 同步三张脸的六只眼睛；只写 path d 和 data 属性，不碰 morph 拥有的 inline style */
export function createExpressionPlayer(root: HTMLElement): ExpressionPlayer {
  const eyes = [...root.querySelectorAll<SVGPathElement>('.eye-shape')]
  const text = root.querySelector<HTMLElement>('.status-text')
  let current: Expression = (EXPRESSIONS.find((name) => name === root.dataset.expression) ?? 'idle') as Expression
  // 眼睛当前实际形状（插值中的中间态），下次切换从它续接，避免快速连点回弹
  let rendered: number[] = PATHS[current].slice()
  let from: number[] = rendered
  let to: Expression = current
  let started = 0
  let frame = 0

  /** 状态点颜色与岛文案立即生效；眼形由插值慢慢跟上 */
  const paintMeta = (expression: Expression): void => {
    root.dataset.expression = expression
    root.style.setProperty('--expression-color', EXPRESSION_COPY[expression].color)
    if (text) text.textContent = EXPRESSION_COPY[expression].text
  }

  const setEyes = (d: string): void => {
    for (const eye of eyes) eye.setAttribute('d', d)
  }

  const tick = (now: number): void => {
    const progress = Math.min(1, (now - started) / 240)
    const values = from.map((value, i) => value + (PATHS[to][i] - value) * easeInOut(progress))
    rendered = values
    setEyes(formatPath(values))
    if (progress < 1) {
      frame = requestAnimationFrame(tick)
      return
    }
    current = to
    rendered = PATHS[current].slice()
    setEyes(SHAPES[current].d)
    frame = 0
    if (current === 'done') {
      root.classList.remove('is-done-pulse')
      void root.offsetWidth
      root.classList.add('is-done-pulse')
    }
  }

  paintMeta(current)
  setEyes(SHAPES[current].d)
  return {
    set(expression, reducedMotion = false) {
      if (!EXPRESSIONS.includes(expression)) return
      root.classList.remove('is-done-pulse')
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      paintMeta(expression)
      if (reducedMotion || expression === current) {
        current = expression
        rendered = PATHS[current].slice()
        setEyes(SHAPES[current].d)
        return
      }
      // 从当前实际形状出发（可能是上一段插值的中间态），不做视觉回弹
      from = rendered.slice()
      to = expression
      started = performance.now()
      frame = requestAnimationFrame(tick)
    },
    destroy() {
      if (frame) cancelAnimationFrame(frame)
      root.classList.remove('is-done-pulse')
    },
  }
}
