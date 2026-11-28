import { Vector3 } from 'three';
import { isEventActive, isEnabled } from './EventUtils';
import { Level } from 'adofai';
import type { TileBases } from './TileBases';

// 90% 的 ADOFAI 角度是 0..360 整数：查表比每砖两次 Math.cos/sin 快一个数量级。
const COS_DEG = new Float64Array(361);
const SIN_DEG = new Float64Array(361);
for (let i = 0; i <= 360; i++) {
    const rad = i * Math.PI / 180;
    COS_DEG[i] = Math.cos(rad);
    SIN_DEG[i] = Math.sin(rad);
}

export interface PositionTrackEvent {
    positionOffset?: [number, number] | { x: number; y: number };
    relativeTo?: [number, string];
    rotation?: number;
    scale?: number;
    opacity?: number;
    justThisTile?: boolean;
    editorOnly?: boolean;
    stickToFloors?: boolean | 'Enabled' | 'Disabled';
    disabled?: { [key: string]: boolean };
}

export interface TileTransform {
    position: Vector3;
    rotation: number;
    scale: Vector3;
    opacity: number;
    stickToFloors: boolean;
}

/**
 * PositionTrack 计算器（紧凑版）。
 *
 * 谱面砖数可达百万级（例：Singularity 99.7 万砖），原实现会一次性构造
 * `Map<number, TileTransform>` + 每砖一个 Vector2/Vector3，单次数百 MB。
 * 现在：
 *  - 基础位置/事件结果全部存 Float64Array（位置）、Float32Array（角度/缩放/透明度）、
 *    Uint8Array（stickToFloors）；
 *  - `applyPositionsToTiles()` 把结果写回 `tile.position`（存在则原地写）；
 *  - `getTileTransform(i)` 按需临时组装（只对可见砖/编辑器缓存砖调用）。
 * 语义与旧实现保持一致（含 relativeTo / vector 累积 / disabled / editorOnly）。
 */
export class PositionTrackManager {
    private levelData: any;
    private positionTrackEvents: Map<number, PositionTrackEvent[]>;

    private static TILE_SIZE = 1.0;

    // ── 紧凑数组（tileCount 长度）───────────────────────────────
    /** 应用 PositionTrack 事件后的位置 */
    private workX: Float64Array | null = null;
    private workY: Float64Array | null = null;
    private workRot: Float32Array | null = null;      // 度
    private workScale: Float32Array | null = null;
    private workOpacity: Float32Array | null = null;
    private workStick: Uint8Array | null = null;

    private computed: boolean = false;
    private computedEditorMode: boolean | null = null;
    private tileCount: number = 0;
    /** getTileTransform 的复用对象（调用方均立即读取，不持有引用）。 */
    private _tmpTransform: TileTransform | null = null;
    /** getBases 缓存的访问器（computeTransforms 重算时失效）。 */
    private _bases: TileBases | null = null;
    /** Player 叠加 Hold/ScaleRadius 偏移后的最终砖位（官方 startPos 含偏移）。 */
    private finalX: Float64Array | null = null;
    private finalY: Float64Array | null = null;

    constructor(levelData: Level) {
        this.levelData = levelData;
        this.positionTrackEvents = new Map();
        this.parsePositionTrackEvents();
    }

    private normalizeVec2(v: [number, number] | { x: number; y: number } | undefined): [number, number] {
        if (!v) return [0, 0];
        if (Array.isArray(v)) return [v[0] ?? 0, v[1] ?? 0];
        return [(v as any).x ?? 0, (v as any).y ?? 0];
    }

    private IDFromTile(relativeTo: [number, string], thisTileId: number): number {
        const [offset, relativeToType] = relativeTo;
        const totalTiles = this.levelData.tiles.length;
        let result: number;
        switch (relativeToType) {
            case 'ThisTile':
            case '0':
                result = thisTileId + offset;
                break;
            case 'Start':
            case '1':
                result = offset;
                break;
            case 'End':
            case '2':
                result = totalTiles - 1 + offset;
                break;
            default:
                result = thisTileId + offset;
                break;
        }
        return Math.max(0, Math.min(result, totalTiles - 1));
    }

    private parseStickToFloors(value: boolean | 'Enabled' | 'Disabled' | undefined): boolean {
        if (value === undefined || value === null) {
            return isEnabled(this.levelData.settings?.stickToFloors, true);
        }
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') return value === 'Enabled';
        return true;
    }

    private isDisabled(event: PositionTrackEvent, prop: string): boolean {
        return event.disabled?.[prop] === true;
    }

    private parsePositionTrackEvents(): void {
        if (!this.levelData.actions) return;
        for (const action of this.levelData.actions) {
            if (action.eventType !== 'PositionTrack') continue;
            if (!isEventActive(action)) continue;
            const floor = action.floor;
            if (!this.positionTrackEvents.has(floor)) {
                this.positionTrackEvents.set(floor, []);
            }
            this.positionTrackEvents.get(floor)!.push({
                positionOffset: action.positionOffset,
                relativeTo: action.relativeTo,
                rotation: action.rotation,
                scale: action.scale,
                opacity: action.opacity,
                justThisTile: isEnabled(action.justThisTile),
                editorOnly: isEnabled(action.editorOnly),
                stickToFloors: action.stickToFloors,
                disabled: action.disabled,
            });
        }
    }

    /** 是否有任何 PositionTrack 事件（没有的话所有 transform 都是默认值）。 */
    public hasPositionTrackEvents(): boolean {
        return this.positionTrackEvents.size > 0;
    }

    /** 是否有事件改过 stickToFloors（没有则全谱沿用 settings 默认值）。 */
    public hasStickOverrides(): boolean {
        for (const list of this.positionTrackEvents.values()) {
            for (const event of list) {
                if (event.stickToFloors !== undefined) return true;
            }
        }
        return false;
    }

    /**
     * 计算基础位置与 PositionTrack 事件结果（紧凑数组）。
     * 多次调用会重算（editorMode 影响 editorOnly 事件，语义同旧实现）。
     */
    public computeTransforms(isEditorMode: boolean = false): void {
        // 结果只取决于 angleData/actions/isEditorMode：同一模式下重复调用（例如每次
        // 退出播放的 reapplyPositionTrackTransforms）直接复用，避免百万砖重算 + 36MB
        // typed array 重新分配。setEditorMode 切换模式时才真正重算。
        if (this.computed && this.computedEditorMode === isEditorMode) return;
        this._bases = null;
        const tiles = this.levelData.tiles || [];
        const tileCount = tiles.length;
        const rawAngleData = this.levelData.angleData || [];
        const TILE_SIZE = PositionTrackManager.TILE_SIZE;

        this.tileCount = tileCount;
        const defaultStick = isEnabled(this.levelData.settings?.stickToFloors, true);

        if (tileCount === 0) {
            this.workX = new Float64Array(0);
            this.workY = new Float64Array(0);
            this.workRot = this.workScale = this.workOpacity = null;
            this.workStick = null;
            this.computed = true;
            this.computedEditorMode = isEditorMode;
            return;
        }

        // ── No PositionTrack events: one pass directly into the final arrays ──
        // 旧实现也先建 baseX/baseY/floats 三个 n×f64，再加一份 work；对 67M
        // 砖就是 1.6GB 的临时/常驻数组。这里直接写 work。
        if (this.positionTrackEvents.size === 0) {
            const wx = new Float64Array(tileCount);
            const wy = new Float64Array(tileCount);
            let px = 0, py = 0, float = 0;
            for (let i = 0; i < tileCount; i++) {
                const a = rawAngleData[i];
                if (a === undefined || a === null) float += 180;
                else float = a === 999 ? float + 180 : a;
                wx[i] = px;
                wy[i] = py;
                const fi = float | 0;
                if (float === fi && float >= 0 && float <= 360) {
                    px += COS_DEG[fi] * TILE_SIZE;
                    py += SIN_DEG[fi] * TILE_SIZE;
                } else {
                    const rad = float * Math.PI / 180;
                    px += Math.cos(rad) * TILE_SIZE;
                    py += Math.sin(rad) * TILE_SIZE;
                }
            }
            this.workX = wx;
            this.workY = wy;
            this.workRot = null;
            this.workScale = null;
            this.workOpacity = null;
            this.workStick = null;
            this.computed = true;
            this.computedEditorMode = isEditorMode;
            return;
        }

        // 只分配真正被事件使用的属性数组。没有 rotation/scale/opacity/stick
        // 的 PositionTrack 事件（本谱只有一个 positionOffset）不再为 67M 砖
        // 分配 4 份全量数组（约 870MB）。
        let usesRot = false, usesScale = false, usesOpacity = false, usesStick = false;
        for (const list of this.positionTrackEvents.values()) {
            for (const event of list) {
                if (event.rotation !== undefined && event.rotation !== null) usesRot = true;
                if (event.scale !== undefined && event.scale !== null) usesScale = true;
                if (event.opacity !== undefined && event.opacity !== null) usesOpacity = true;
                if (event.stickToFloors !== undefined) usesStick = true;
            }
        }

        const workX = new Float64Array(tileCount);
        const workY = new Float64Array(tileCount);
        const workRot = usesRot ? new Float32Array(tileCount) : null;
        const workScale = usesScale ? new Float32Array(tileCount) : null;
        const workOpacity = usesOpacity ? new Float32Array(tileCount) : null;
        const workStick = usesStick ? new Uint8Array(tileCount) : null;

        // Sorted event floors: advance a cursor instead of Map.get() per tile.
        const eventFloors: number[] = [];
        for (const floor of this.positionTrackEvents.keys()) {
            if (floor >= 0 && floor < tileCount) eventFloors.push(floor);
        }
        eventFloors.sort((a, b) => a - b);

        // 绝大多数 PositionTrack 使用 `relativeTo: [0, ThisTile]`（只平移本砖及之后），
        // 不需要查询任意 target 的历史位置。此时可以单遍同时算 base+事件结果，
        // 省掉一份 n×Float32 base（67M = 268MB）和整趟第二次循环。
        let needsBasePositions = false;
        for (let k = 0; k < eventFloors.length && !needsBasePositions; k++) {
            const floor = eventFloors[k];
            const list = this.positionTrackEvents.get(floor);
            if (!list) continue;
            for (const event of list) {
                if (!event.relativeTo) continue;
                if (this.IDFromTile(event.relativeTo, floor) !== floor) {
                    needsBasePositions = true;
                    break;
                }
            }
        }

        if (!needsBasePositions) {
            let rangeCurrentX = 0, rangeCurrentY = 0;
            let curScale = 1, curRot = 0, curOpacity = 1, curStick = defaultStick ? 1 : 0;
            let eventCursor = 0;
            let float = 0, px = 0, py = 0;

            for (let floor = 0; floor < tileCount; floor++) {
                let events: PositionTrackEvent[] | undefined;
                if (eventCursor < eventFloors.length && eventFloors[eventCursor] === floor) {
                    events = this.positionTrackEvents.get(floor);
                    eventCursor++;
                }

                let tileScale: number | null = null;
                let tileRot: number | null = null;
                let tileOpacity: number | null = null;
                let tileStick: number | null = null;
                let pointThisX = 0, pointThisY = 0;

                if (events) {
                    for (const event of events) {
                        if (event.editorOnly && !isEditorMode) continue;

                        if (!this.isDisabled(event, 'positionOffset')) {
                            let changeX = 0, changeY = 0;
                            if (event.positionOffset) {
                                const pos = this.normalizeVec2(event.positionOffset);
                                changeX += pos[0] * TILE_SIZE;
                                changeY += pos[1] * TILE_SIZE;
                            }
                            if (event.justThisTile) {
                                pointThisX += changeX;
                                pointThisY += changeY;
                            } else {
                                rangeCurrentX += changeX;
                                rangeCurrentY += changeY;
                            }
                        }

                        if (event.scale !== undefined && event.scale !== null && !this.isDisabled(event, 'scale')) {
                            const s = event.scale / 100;
                            tileScale = s;
                            if (!event.justThisTile) curScale = s;
                        }
                        if (event.rotation !== undefined && event.rotation !== null && !this.isDisabled(event, 'rotation')) {
                            tileRot = event.rotation;
                            if (!event.justThisTile) curRot = event.rotation;
                        }
                        if (event.opacity !== undefined && event.opacity !== null && !this.isDisabled(event, 'opacity')) {
                            const o = event.opacity / 100;
                            tileOpacity = o;
                            if (!event.justThisTile) curOpacity = o;
                        }
                        if (event.stickToFloors !== undefined && !this.isDisabled(event, 'stickToFloors')) {
                            const v = this.parseStickToFloors(event.stickToFloors) ? 1 : 0;
                            tileStick = v;
                            if (!event.justThisTile) curStick = v;
                        }
                    }
                }

                workX[floor] = px + rangeCurrentX + pointThisX;
                workY[floor] = py + rangeCurrentY + pointThisY;
                if (workScale) workScale[floor] = tileScale !== null ? tileScale : curScale;
                if (workRot) workRot[floor] = tileRot !== null ? tileRot : curRot;
                if (workOpacity) workOpacity[floor] = tileOpacity !== null ? tileOpacity : curOpacity;
                if (workStick) workStick[floor] = tileStick !== null ? tileStick : curStick;

                const a = rawAngleData[floor];
                if (a === undefined || a === null) float += 180;
                else float = a === 999 ? float + 180 : a;
                const fi = float | 0;
                if (float === fi && float >= 0 && float <= 360) {
                    px += COS_DEG[fi] * TILE_SIZE;
                    py += SIN_DEG[fi] * TILE_SIZE;
                } else {
                    const rad = float * Math.PI / 180;
                    px += Math.cos(rad) * TILE_SIZE;
                    py += Math.sin(rad) * TILE_SIZE;
                }
            }

            this.workX = workX;
            this.workY = workY;
            this.workRot = workRot;
            this.workScale = workScale;
            this.workOpacity = workOpacity;
            this.workStick = workStick;
            this.computed = true;
            this.computedEditorMode = isEditorMode;
            return;
        }

        // ── Base positions (Float32: enough for track geometry; saves 536MB) ──
        const baseX = new Float32Array(tileCount);
        const baseY = new Float32Array(tileCount);
        {
            let px = 0, py = 0, float = 0;
            for (let i = 0; i < tileCount; i++) {
                const a = rawAngleData[i];
                if (a === undefined || a === null) float += 180;
                else float = a === 999 ? float + 180 : a;
                baseX[i] = px;
                baseY[i] = py;
                const fi = float | 0;
                if (float === fi && float >= 0 && float <= 360) {
                    px += COS_DEG[fi] * TILE_SIZE;
                    py += SIN_DEG[fi] * TILE_SIZE;
                } else {
                    const rad = float * Math.PI / 180;
                    px += Math.cos(rad) * TILE_SIZE;
                    py += Math.sin(rad) * TILE_SIZE;
                }
            }
        }

        // Fenwick over the *events* (not over all tiles): supports relativeTo
        // queries for historical ranges in O(log K). K = number of event floors.
        const K = eventFloors.length;
        const bitX = new Float64Array(K + 1);
        const bitY = new Float64Array(K + 1);
        const floorIndex = new Map<number, number>();
        for (let k = 0; k < K; k++) floorIndex.set(eventFloors[k], k);
        const bitAddAt = (pos: number, dx: number, dy: number): void => {
            for (let i = pos + 1; i <= K; i += i & -i) { bitX[i] += dx; bitY[i] += dy; }
        };
        const bitPrefix = (count: number, arr: Float64Array): number => {
            let s = 0;
            for (let i = count; i > 0; i -= i & -i) s += arr[i];
            return s;
        };
        const rangeQuery = (target: number, arr: Float64Array): number => {
            // Count event floors <= target.
            let lo = 0, hi = K;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (eventFloors[mid] <= target) lo = mid + 1;
                else hi = mid;
            }
            return bitPrefix(lo, arr);
        };
        const pointX = new Map<number, number>();
        const pointY = new Map<number, number>();

        // ADOFAI's `vector`: accumulated non-justThisTile offset, used for relativeTo
        let vectorX = 0, vectorY = 0;
        let rangeCurrentX = 0, rangeCurrentY = 0;

        // 持续状态（对应旧实现里"fill 到结尾"的效果）
        let curScale = 1, curRot = 0, curOpacity = 1, curStick = defaultStick ? 1 : 0;
        let eventCursor = 0;

        for (let floor = 0; floor < tileCount; floor++) {
            let events: PositionTrackEvent[] | undefined;
            if (eventCursor < K && eventFloors[eventCursor] === floor) {
                events = this.positionTrackEvents.get(floor);
                eventCursor++;
            }

            let tileScale: number | null = null;
            let tileRot: number | null = null;
            let tileOpacity: number | null = null;
            let tileStick: number | null = null;
            let pointThisX = 0, pointThisY = 0;

            if (events) {
                for (const event of events) {
                    if (event.editorOnly && !isEditorMode) continue;

                    // ── positionOffset + relativeTo ─────────────────────
                    if (!this.isDisabled(event, 'positionOffset')) {
                        let changeX = 0, changeY = 0;

                        let targetTileId = floor;
                        if (event.relativeTo) {
                            targetTileId = this.IDFromTile(event.relativeTo, floor);
                        }

                        if (event.positionOffset) {
                            const pos = this.normalizeVec2(event.positionOffset);
                            changeX += pos[0] * TILE_SIZE;
                            changeY += pos[1] * TILE_SIZE;
                        }

                        if (targetTileId !== floor && targetTileId < tileCount) {
                            const targetX = baseX[targetTileId] + rangeQuery(targetTileId, bitX) + (pointX.get(targetTileId) ?? 0);
                            const targetY = baseY[targetTileId] + rangeQuery(targetTileId, bitY) + (pointY.get(targetTileId) ?? 0);
                            changeX += targetX - (baseX[floor] + vectorX);
                            changeY += targetY - (baseY[floor] + vectorY);
                        }

                        if (event.justThisTile) {
                            pointThisX += changeX;
                            pointThisY += changeY;
                            pointX.set(floor, pointThisX);
                            pointY.set(floor, pointThisY);
                        } else {
                            rangeCurrentX += changeX;
                            rangeCurrentY += changeY;
                            const pos = floorIndex.get(floor);
                            if (pos !== undefined) bitAddAt(pos, changeX, changeY);
                            vectorX = rangeCurrentX + pointThisX;
                            vectorY = rangeCurrentY + pointThisY;
                        }
                    }

                    // ── scale ───────────────────────────────────────────
                    if (event.scale !== undefined && event.scale !== null && !this.isDisabled(event, 'scale')) {
                        const s = event.scale / 100;
                        tileScale = s;
                        if (!event.justThisTile) curScale = s;
                    }

                    // ── rotation ────────────────────────────────────────
                    if (event.rotation !== undefined && event.rotation !== null && !this.isDisabled(event, 'rotation')) {
                        tileRot = event.rotation;
                        if (!event.justThisTile) curRot = event.rotation;
                    }

                    // ── opacity ─────────────────────────────────────────
                    if (event.opacity !== undefined && event.opacity !== null && !this.isDisabled(event, 'opacity')) {
                        const o = event.opacity / 100;
                        tileOpacity = o;
                        if (!event.justThisTile) curOpacity = o;
                    }

                    // ── stickToFloors ───────────────────────────────────
                    if (event.stickToFloors !== undefined && !this.isDisabled(event, 'stickToFloors')) {
                        const v = this.parseStickToFloors(event.stickToFloors) ? 1 : 0;
                        tileStick = v;
                        if (!event.justThisTile) curStick = v;
                    }
                }
            }

            workX[floor] = baseX[floor] + rangeCurrentX + pointThisX;
            workY[floor] = baseY[floor] + rangeCurrentY + pointThisY;

            // 当前砖的值：事件直接赋值优先（同 floor 后写覆盖），否则用持续状态
            if (workScale) workScale[floor] = tileScale !== null ? tileScale : curScale;
            if (workRot) workRot[floor] = tileRot !== null ? tileRot : curRot;
            if (workOpacity) workOpacity[floor] = tileOpacity !== null ? tileOpacity : curOpacity;
            if (workStick) workStick[floor] = tileStick !== null ? tileStick : curStick;
        }

        this.workX = workX;
        this.workY = workY;
        this.workRot = workRot;
        this.workScale = workScale;
        this.workOpacity = workOpacity;
        this.workStick = workStick;
        this.computed = true;
        this.computedEditorMode = isEditorMode;
    }

    private ensureComputed(): void {
        if (!this.computed) this.computeTransforms(false);
    }

    /** 把最终坐标拷贝到外部位置存储（紧凑模式用；不建对象）。 */
    public copyTo(pos: { x: Float64Array; y: Float64Array }): void {
        this.ensureComputed();
        const wx = this.workX, wy = this.workY;
        if (!wx || !wy) return;
        // 共享引用（不拷贝）：computeTransforms 重算时会生成新的 work 数组，
        // 调用方在每次重算后都会再调 copyTo，引用保持最新 —— 省一份
        // 6.7M×2×8B 的常驻拷贝。
        pos.x = wx;
        pos.y = wy;
    }

    /**
     * copyTo 是共享引用；调用方若要在位置上原地叠加偏移（Hold/ScaleRadius），
     * 必须先据此判断并分离出私有副本，否则偏移会写进缓存 work 数组，
     * 退出播放重算时被重复叠加（砖位错乱）。
     */
    public sharesPositionArrays(x: Float64Array, y: Float64Array): boolean {
        return this.workX === x && this.workY === y;
    }

    /**
     * 记录 Player 叠加 Hold/ScaleRadius 偏移后的最终砖位。
     * MoveTrack/appear 动画都以"含偏移的最终位置"为基准，因此 getBases() 优先使用这里的引用。
     */
    public setFinalPositions(x: Float64Array, y: Float64Array): void {
        this.finalX = x;
        this.finalY = y;
        if (this._bases) {
            this._bases.posX = x;
            this._bases.posY = y;
        }
    }

    /** 把最终位置写回 tiles[i].position（存在数组则原地写，避免再造 100 万个数组）。 */
    public applyPositionsToTiles(tiles: any[]): void {
        this.ensureComputed();
        const wx = this.workX, wy = this.workY;
        if (!wx || !wy) return;
        const n = Math.min(tiles.length, wx.length);
        for (let i = 0; i < n; i++) {
            const t = tiles[i];
            if (!t) continue;
            const arr = t.position;
            if (Array.isArray(arr)) {
                arr[0] = wx[i];
                arr[1] = wy[i];
            } else {
                t.position = [wx[i], wy[i]];
            }
        }
    }

    /** 基础位置（角度递推、不含事件），供需要"原始起点"的逻辑使用。 */
    public getBasePosition(index: number): { x: number; y: number } | undefined {
        this.ensureComputed();
        if (!this.workX || !this.workY) return undefined;
        if (index < 0 || index >= this.workX.length) return undefined;
        return { x: this.workX[index], y: this.workY[index] };
    }

    public getRotationDeg(index: number): number {
        this.ensureComputed();
        return this.workRot ? this.workRot[index] : 0;
    }

    public getScale(index: number): number {
        this.ensureComputed();
        return this.workScale ? this.workScale[index] : 1;
    }

    public getOpacity(index: number): number {
        this.ensureComputed();
        return this.workOpacity ? this.workOpacity[index] : 1;
    }

    public getStickToFloors(index: number): boolean {
        this.ensureComputed();
        if (!this.workStick) {
            return isEnabled(this.levelData.settings?.stickToFloors, true);
        }
        return this.workStick[index] !== 0;
    }

    /**
     * 按需组装单个砖块的 TileTransform（只应在可见砖/编辑器缓存砖上调用）。
     * 没有 PositionTrack 事件时返回 undefined —— 调用方按基础值处理。
     */
    public getTileTransform(tileIndex: number): TileTransform | undefined {
        this.ensureComputed();
        if (this.positionTrackEvents.size === 0) return undefined;
        if (tileIndex < 0 || tileIndex >= this.tileCount) return undefined;
        const x = this.workX ? this.workX[tileIndex] : 0;
        const y = this.workY ? this.workY[tileIndex] : 0;
        const rot = this.workRot ? this.workRot[tileIndex] : 0;
        const s = this.workScale ? this.workScale[tileIndex] : 1;
        const op = this.workOpacity ? this.workOpacity[tileIndex] : 1;
        // 复用单个对象：所有调用方都是"取到后立即读取/拷贝"，没有持有引用的场景。
        // 高速段每帧创建数百个砖时，避免每砖 2 个 Vector3 的 GC 压力。
        const t = this._tmpTransform
            ?? (this._tmpTransform = {
                position: new Vector3(),
                rotation: 0,
                scale: new Vector3(),
                opacity: 1,
                stickToFloors: true,
            });
        t.position.set(x, y, 0);
        t.rotation = rot;
        t.scale.set(s, s, s);
        t.opacity = op;
        t.stickToFloors = this.getStickToFloors(tileIndex);
        return t;
    }

    /**
     * 只读"基础值"访问器：位置直接引用 work Float64Array，旋转/缩放/透明度按需读取。
     * 取代以前按砖构造的 Vector2[] base 数组（百万砖下省数百 MB）。
     */
    public getBases(): TileBases {
        this.ensureComputed();
        if (!this._bases) {
            const wx = this.finalX ?? this.workX!;
            const wy = this.finalY ?? this.workY!;
            const wr = this.workRot;
            const ws = this.workScale;
            const wo = this.workOpacity;
            this._bases = {
                count: this.tileCount,
                posX: wx,
                posY: wy,
                rotRad: (i: number) => (wr ? wr[i] : 0) * Math.PI / 180,
                scaleX: (i: number) => (ws ? ws[i] : 1),
                scaleY: (i: number) => (ws ? ws[i] : 1),
                opacity: (i: number) => (wo ? wo[i] : 1),
            };
        }
        return this._bases;
    }

    public dispose(): void {
        this.positionTrackEvents.clear();
        this.workX = this.workY = null;
        this.workRot = this.workScale = this.workOpacity = null;
        this.workStick = null;
        this.computed = false;
        this._bases = null;
    }
}
