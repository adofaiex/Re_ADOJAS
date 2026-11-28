/**
 * One shared index for a level's actions.
 *
 * Before this, Player / TileColorManager / TimelineManager / DecorationManager
 * each re-scanned the full actions array in their constructors. With tens of
 * millions of actions (e.g. a 67M-tile chart, or 11M SetHitsound events) every
 * extra pass is tens of millions of iterations and a lot of GC pressure.
 *
 * The index is built once per Level and stores type -> Uint32Array of action
 * indices (4B/action, not 8B object references). Consumers iterate only their
 * own event types through `forEach` / `getIndices`.
 */

import { isEventActive } from './EventUtils'

export interface ActionIndex {
  readonly actions: readonly any[]
  readonly total: number
  hasType(type: string): boolean
  hasActive(type: string): boolean
  /** Number of actions of this type (including inactive). */
  count(type: string): number
  /** Number of active actions of this type. */
  activeCount(type: string): number
  /** Raw action indices for this type, or null when absent. Do not mutate. */
  getIndices(type: string): Uint32Array | null
  /** Iterate actions of one type without materializing an array. */
  forEach(type: string, cb: (action: any, index: number) => void): void
  /** All event types present (iteration order = first appearance). */
  types(): IterableIterator<string>
}

class ActionIndexImpl implements ActionIndex {
  readonly actions: readonly any[]
  readonly total: number
  private readonly indices: Map<string, Uint32Array>
  private readonly counts: Map<string, number>
  private readonly activeCounts: Map<string, number>

  constructor(
    actions: readonly any[],
    indices: Map<string, Uint32Array>,
    counts: Map<string, number>,
    activeCounts: Map<string, number>,
  ) {
    this.actions = actions
    this.total = actions.length
    this.indices = indices
    this.counts = counts
    this.activeCounts = activeCounts
  }

  hasType(type: string): boolean {
    return (this.counts.get(type) ?? 0) > 0
  }

  hasActive(type: string): boolean {
    return (this.activeCounts.get(type) ?? 0) > 0
  }

  count(type: string): number {
    return this.counts.get(type) ?? 0
  }

  activeCount(type: string): number {
    return this.activeCounts.get(type) ?? 0
  }

  getIndices(type: string): Uint32Array | null {
    return this.indices.get(type) ?? null
  }

  forEach(type: string, cb: (action: any, index: number) => void): void {
    const idx = this.indices.get(type)
    if (!idx) return
    const actions = this.actions
    for (let i = 0; i < idx.length; i++) {
      const actionIndex = idx[i]
      cb(actions[actionIndex], actionIndex)
    }
  }

  types(): IterableIterator<string> {
    return this.counts.keys()
  }
}

/** Build once. Two linear passes: count, then fill typed index arrays. */
export function buildActionIndex(actions: readonly any[] | null | undefined): ActionIndex {
  const list = Array.isArray(actions) ? actions : []
  const counts = new Map<string, number>()
  const activeCounts = new Map<string, number>()

  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (!a || typeof a !== 'object') continue
    const type = a.eventType
    if (typeof type !== 'string' || type.length === 0) continue
    counts.set(type, (counts.get(type) ?? 0) + 1)
    if (isEventActive(a)) activeCounts.set(type, (activeCounts.get(type) ?? 0) + 1)
  }

  const indices = new Map<string, Uint32Array>()
  const cursors = new Map<string, number>()
  for (const [type, n] of counts) {
    indices.set(type, new Uint32Array(n))
    cursors.set(type, 0)
  }

  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (!a || typeof a !== 'object') continue
    const type = a.eventType
    if (typeof type !== 'string' || type.length === 0) continue
    const out = indices.get(type)
    const cursor = cursors.get(type)
    if (!out || cursor === undefined) continue
    out[cursor] = i
    cursors.set(type, cursor + 1)
  }

  return new ActionIndexImpl(list, indices, counts, activeCounts)
}

/**
 * Cache keyed by Level object. Components constructed by Player can obtain the
 * exact same index without threading it through every constructor signature.
 * A WeakMap entry dies with the Level.
 */
const INDEX_CACHE = new WeakMap<object, ActionIndex>()

export function getActionIndex(levelData: any): ActionIndex {
  if (!levelData || (typeof levelData !== 'object' && typeof levelData !== 'function')) {
    return buildActionIndex([])
  }
  const cached = INDEX_CACHE.get(levelData)
  if (cached) return cached
  const index = buildActionIndex(levelData.actions)
  INDEX_CACHE.set(levelData, index)
  return index
}

/** Call after programmatic action edits so the next consumer rebuilds. */
export function invalidateActionIndex(levelData: any): void {
  if (levelData && (typeof levelData === 'object' || typeof levelData === 'function')) {
    INDEX_CACHE.delete(levelData)
  }
}
