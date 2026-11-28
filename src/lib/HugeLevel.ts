/**
 * Huge-level fast assembly.
 *
 * Level.load() → createTilesCompact() is already compact, but for 67M tiles it
 * still allocates a temporary Int32Array(n) for twirl counts, copies angleData
 * into four full-size typed arrays and runs the relative-angle state machine
 * with a callback/progress event every batch.
 *
 * This module builds the same CompactTileStore directly from an already parsed
 * level:
 *   - direction  ← the Float32Array produced by LargeFileParser (no copy)
 *   - angle/twirl ← one tight O(n) pass, capacity n+1 for the sentinel tile
 *   - actions/decorations ← sparse Maps, Twirl stripped exactly like the library
 *
 * No Level.load(), no intermediate object tiles, no twirlCountAt array.
 */

import { Level, Structure } from 'adofai'
import type { ParsedLevelData } from './LargeFileParser'

const DECORATION_EVENT_TYPES = new Set([
  'AddDecoration',
  'AddText',
  'AddObject',
  'AddParticle',
])

function normalizeAngle(v: number): number {
  return ((v % 360) + 360) % 360
}

class HugeCompactTileStore extends Structure.CompactTileStore {
  constructor(
    length: number,
    direction: Float32Array,
    angle: Float32Array,
    twirl: Uint16Array | Int32Array,
  ) {
    // 只初始化 Map；数组由调用方直接接管，避免 super(length) 先分配再丢弃。
    super(0)
    this.length = length
    this.direction = direction
    this.angle = angle
    // CompactTileStore 的 d.ts 固定为 Int32Array；Uint16 在 Twirl 总数 < 65536
    // 时完全等价（累计计数），可再省一半内存。
    ;(this as unknown as { twirl: Uint16Array | Int32Array }).twirl = twirl
    // lastdir 在 app 中从不读取；为省 268MB 不落盘，getLastdir 按需派生。
    this.lastdir = new Float32Array(0)
  }

  override appendTile(direction: number, angle: number, lastdir: number, twirl: number): number {
    const n = this.length
    if (n + 1 <= this.angle.length && n + 1 <= this.direction.length &&
        n + 1 <= (this.twirl as unknown as ArrayLike<number>).length) {
      this.direction[n] = direction
      this.angle[n] = angle
      ;(this.twirl as unknown as Uint16Array | Int32Array)[n] = twirl
      this.length = n + 1
      return this.length
    }
    return super.appendTile(direction, angle, lastdir, twirl)
  }

  override getLastdir(i: number): number {
    if (i <= 0) return 0
    const v = this.direction[i - 1]
    return Number.isFinite(v) ? v : 0
  }
}

export interface BuildHugeLevelOptions {
  onProgress?: (fraction: number) => void
  /** 每处理多少砖让出一次主线程（0 = 不让出）。 */
  yieldEvery?: number
}

/**
 * 用 LargeFileParser 的 typed angleData 结果直接组装 Level。
 * `parsed.angleData` 必须是 Float32Array（来自 angleDataTyped: true）。
 */
export async function buildHugeLevel(
  parsed: ParsedLevelData,
  options: BuildHugeLevelOptions = {},
): Promise<Level> {
  const angleView = parsed.angleData as unknown
  if (!(angleView instanceof Float32Array)) {
    throw new Error('[HugeLevel] angleData is not a Float32Array; typed parse required')
  }
  if (!parsed.settings || typeof parsed.settings !== 'object') {
    throw new Error('[HugeLevel] missing settings')
  }

  const n = parsed.angleDataCount ?? (parsed.angleData as unknown as ArrayLike<number>).length
  if (n <= 0) throw new Error('[HugeLevel] empty angleData')

  const full = (parsed.angleDataFull as Float32Array | undefined)
    ?? (() => {
      const arr = new Float32Array(n + 1)
      arr.set(parsed.angleData as unknown as ArrayLike<number>)
      return arr
    })()

  // ── 事件预扫：Twirl 计数、稀疏 actions/decorations ────────────────
  const actions = Array.isArray(parsed.actions) ? parsed.actions : []
  const rootDecorations = Array.isArray(parsed.decorations) ? parsed.decorations.slice() : []
  const keptActions: any[] = []
  const twirlFloors: number[] = []
  const actByFloor = new Map<number, any[]>()
  const decoByFloor = new Map<number, any[]>()

  for (let k = 0; k < actions.length; k++) {
    const a = actions[k]
    if (!a || typeof a !== 'object') continue
    const floorRaw = a.floor
    const floor = typeof floorRaw === 'number' ? Math.floor(floorRaw) : NaN
    const inRange = Number.isFinite(floor) && floor >= 0 && floor < n

    if (a.eventType === 'Twirl') {
      if (inRange) twirlFloors.push(floor)
      continue
    }
    if (DECORATION_EVENT_TYPES.has(a.eventType)) {
      // 与库一致：旧谱面把装饰事件放在 actions 里，先归入根 decorations，
      // 再由下面的统一循环写入 store（只写一次）。
      rootDecorations.push(a)
      continue
    }

    keptActions.push(a)
    if (inRange) {
      const { floor: _f, ...rest } = a
      let list = actByFloor.get(floor)
      if (!list) actByFloor.set(floor, (list = []))
      list.push(rest)
    }
  }

  for (let k = 0; k < rootDecorations.length; k++) {
    const d = rootDecorations[k]
    if (!d || typeof d !== 'object') continue
    const floor = typeof d.floor === 'number' ? Math.floor(d.floor) : NaN
    if (!(floor >= 0 && floor < n)) continue
    // root decorations 用 floor 字段；store 中存去掉 floor 的副本
    const { floor: _f, ...rest } = d
    let list = decoByFloor.get(floor)
    if (!list) decoByFloor.set(floor, (list = []))
    list.push(rest)
  }

  // 排序后的 Twirl floor 列表：O(T log T)，T 通常远小于 n。
  const twirlFloorArr = Uint32Array.from(twirlFloors)
  twirlFloorArr.sort()
  const twirlTotal = twirlFloorArr.length
  const TwirlArray = twirlTotal <= 0xffff ? Uint16Array : Int32Array

  // 容量 n+1：Player.appendExtraTile 可直接写末尾，不再复制 ~1GB typed array。
  const angleArr = new Float32Array(n + 1)
  const twirlArr = new TwirlArray(n + 1)

  const store = new HugeCompactTileStore(n, full, angleArr, twirlArr)
  store.actionsByFloor.clear()
  store.decorationsByFloor.clear()
  for (const [floor, list] of actByFloor) store.actionsByFloor.set(floor, list as never)
  for (const [floor, list] of decoByFloor) store.decorationsByFloor.set(floor, list as never)

  // ── 单遍：Twirl 累计计数 + 相对角状态机 ───────────────────────────
  // 内联 parseAngle 状态机：67M 次函数返回对象会让 GC 成为主要成本。
  let angleDir = 180
  let twirlCount = 0
  let twirlCursor = 0
  let run999 = 0
  const yieldEvery = options.yieldEvery ?? 4_000_000
  const onProgress = options.onProgress
  let lastYield = 0

  for (let i = 0; i < n; i++) {
    if (twirlCursor < twirlTotal) {
      const f = twirlFloorArr[twirlCursor]
      if (f === i) {
        do {
          twirlCount++
          twirlCursor++
        } while (twirlCursor < twirlTotal && twirlFloorArr[twirlCursor] === f)
      }
    }

    let raw = full[i]
    if (!Number.isFinite(raw)) {
      raw = 0
      full[i] = 0
    }

    let prev: number
    if (raw === 555 || raw === 666 || raw === 777 || raw === 888) {
      const offset = raw === 555 ? 72 : raw === 666 ? -72 : raw === 777 ? 52 : -52
      const prevDir = normalizeAngle(angleDir - 180)
      const actualDir = normalizeAngle(prevDir + offset)
      const delta = normalizeAngle(angleDir - actualDir)
      prev = (twirlCount & 1) !== 0 ? normalizeAngle(360 - delta) : delta
      if (prev === 0) prev = 360
      angleDir = normalizeAngle(actualDir + 180)
      run999 = 0
    } else if (raw === 999) {
      run999++
      const realAngle = i - run999 >= 0 ? full[i - run999] : 0
      angleDir = normalizeAngle(realAngle + (run999 - 1) * 180)
      if (isNaN(angleDir)) angleDir = 0
      prev = 0
    } else {
      const delta = normalizeAngle(angleDir - raw)
      prev = (twirlCount & 1) !== 0 ? normalizeAngle(360 - delta) : delta
      if (prev === 0) prev = 360
      angleDir = normalizeAngle(raw + 180)
      run999 = 0
    }

    angleArr[i] = prev
    twirlArr[i] = twirlCount

    if ((i & 0xfffff) === 0) {
      // ~每 100 万砖一次进度回调（节流，避免 React setState 拖慢循环）
      if (onProgress) onProgress(i / n)
    }
    if (yieldEvery > 0 && i - lastYield >= yieldEvery) {
      lastYield = i
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }
  if (onProgress) onProgress(1)

  // 末砖哨兵：appendExtraTile 会写 full[n]/angleArr[n]. 这里预填一次，
  // 保持与库 compact 模式“最后一砖继承出口”的语义一致。
  full[n] = full[n - 1] ?? 0
  angleArr[n] = 180
  twirlArr[n] = twirlCount

  // 直接组装 Level（不调用 load）：公共字段是库的稳定 API。
  const level = new Level({
    settings: parsed.settings,
    angleData: [],
    actions: [],
    decorations: [],
  })
  level.settings = parsed.settings as Record<string, any>
  level.angleData = full.subarray(0, n) as unknown as number[]
  level.actions = keptActions as never
  level.__decorations = rootDecorations as never
  level.tiles = store
  return level
}
