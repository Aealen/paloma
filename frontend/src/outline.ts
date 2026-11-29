// 贝塞尔轮廓：一圈固定 8 个锚点的闭合曲线，用来在关键帧之间做形变。
// 所有形状都用同一组锚点（从顶中起顺时针），插值时锚点与控制点一一对应，形变才不会乱。
//
//   0 顶中    1 右上    2 右端    3 右下    4 底中    5 左下    6 左端    7 左上

export type Pt = readonly [number, number]

export interface Anchor {
  /** 锚点 */
  at: Pt
  /** 进入这个锚点的控制点 */
  in: Pt
  /** 离开这个锚点的控制点 */
  out: Pt
}

export type Outline = readonly Anchor[]

/** 三次贝塞尔逼近 90° 圆弧时，控制点到端点的距离系数 */
const ARC_K = 0.5522847498

/** 圆弧每段跨度为 deg 度时，控制点到端点的距离系数（相对半径） */
const arcK = (deg: number): number => (4 / 3) * Math.tan(((deg * Math.PI) / 180) / 4)

const lerpPt = (a: Pt, b: Pt, p: number): Pt => [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p]

/** 两圈轮廓之间的插值：锚点与控制点各自走各自的 */
export function blend(from: Outline, to: Outline, p: number): Outline {
  return from.map((a, i) => {
    const b = to[i]
    return { at: lerpPt(a.at, b.at, p), in: lerpPt(a.in, b.in, p), out: lerpPt(a.out, b.out, p) }
  })
}

/** 椭圆：8 个锚点每 45° 一个，从顶中起顺时针。a 半宽，b 半高 */
export function ellipse(cx: number, cy: number, a: number, b: number): Outline {
  const k = arcK(45)
  return Array.from({ length: 8 }, (_, i) => {
    const sin = Math.sin((i * Math.PI) / 4)
    const cos = Math.cos((i * Math.PI) / 4)
    return {
      at: [cx + a * sin, cy - b * cos],
      in: [cx + a * (sin - k * cos), cy - b * (cos + k * sin)],
      out: [cx + a * (sin + k * cos), cy - b * (cos - k * sin)],
    }
  })
}

/**
 * 哑铃：两端圆鼓、中间收成细腰，用来表现水滴被拉开时的液桥。
 * a 半宽，rEnd 端部鼓包的半径，waist 腰部半高，shoulderDeg 鼓包与液桥交接处相对正上方的角度。
 */
export function dumbbell(
  cx: number,
  cy: number,
  a: number,
  rEnd: number,
  waist: number,
  shoulderDeg: number,
): Outline {
  const ex = a - rEnd
  const sin = Math.sin((shoulderDeg * Math.PI) / 180)
  const cos = Math.cos((shoulderDeg * Math.PI) / 180)
  const lobeK = arcK(90 - shoulderDeg) * rEnd
  // 液桥两端的控制点：沿鼓包切线并进/离开鼓包，曲线在交接处与鼓包相切
  const bridgeK = rEnd * 0.55
  // 液桥从腰出发时水平走多远，决定液桥中段有多平
  const run = ex * 0.45

  const top: Pt = [cx, cy - waist]
  const bottom: Pt = [cx, cy + waist]
  const right: Pt = [cx + a, cy]
  const up: Pt = [cx + ex + rEnd * sin, cy - rEnd * cos]
  const low: Pt = [cx + ex + rEnd * sin, cy + rEnd * cos]
  const mirror = (p: Pt): Pt => [2 * cx - p[0], p[1]]

  return [
    { at: top, in: [top[0] - run, top[1]], out: [top[0] + run, top[1]] },
    {
      at: up,
      in: [up[0] - cos * bridgeK, up[1] - sin * bridgeK],
      out: [up[0] + cos * lobeK, up[1] + sin * lobeK],
    },
    { at: right, in: [right[0], right[1] - lobeK], out: [right[0], right[1] + lobeK] },
    {
      at: low,
      in: [low[0] + cos * lobeK, low[1] - sin * lobeK],
      out: [low[0] - cos * bridgeK, low[1] + sin * bridgeK],
    },
    { at: bottom, in: [bottom[0] + run, bottom[1]], out: [bottom[0] - run, bottom[1]] },
    {
      at: mirror(low),
      in: [2 * cx - (low[0] - cos * bridgeK), low[1] + sin * bridgeK],
      out: [2 * cx - (low[0] + cos * lobeK), low[1] - sin * lobeK],
    },
    { at: mirror(right), in: [cx - a, cy + lobeK], out: [cx - a, cy - lobeK] },
    {
      at: mirror(up),
      in: [2 * cx - (up[0] + cos * lobeK), up[1] + sin * lobeK],
      out: [2 * cx - (up[0] - cos * bridgeK), up[1] - sin * bridgeK],
    },
  ]
}

/** 岛的轮廓：上沿两角是直角（贴着屏幕边），下沿两角是圆角 */
export function islandOutline(x: number, y: number, w: number, h: number, r: number): Outline {
  const cx = x + w / 2
  const right = x + w
  const bottom = y + h
  const k = ARC_K * r
  // 直线段上的控制点：取线段上任意位置即可，这里统一取靠起点三分之一处
  const towards = (p: number, q: number): number => p + (q - p) / 3
  return [
    { at: [cx, y], in: [towards(x, cx), y], out: [towards(right, cx), y] },
    { at: [right, y], in: [towards(cx, right), y], out: [right, towards(bottom - r, y)] },
    { at: [right, bottom - r], in: [right, towards(y, bottom - r)], out: [right, bottom - r + k] },
    { at: [right - r, bottom], in: [right - r + k, bottom], out: [towards(cx, right - r), bottom] },
    { at: [cx, bottom], in: [towards(right - r, cx), bottom], out: [towards(x + r, cx), bottom] },
    { at: [x + r, bottom], in: [towards(cx, x + r), bottom], out: [x + r - k, bottom] },
    { at: [x, bottom - r], in: [x, bottom - r + k], out: [x, towards(y, bottom - r)] },
    { at: [x, y], in: [x, towards(bottom - r, y)], out: [towards(cx, x), y] },
  ]
}

/** 输出成 SVG 路径 */
export function toPath(outline: Outline): string {
  const f = (n: number): string => n.toFixed(2)
  let d = `M${f(outline[0].at[0])} ${f(outline[0].at[1])}`
  for (let i = 0; i < outline.length; i++) {
    const cur = outline[i]
    const next = outline[(i + 1) % outline.length]
    d += `C${f(cur.out[0])} ${f(cur.out[1])} ${f(next.in[0])} ${f(next.in[1])} ${f(next.at[0])} ${f(next.at[1])}`
  }
  return `${d}Z`
}
