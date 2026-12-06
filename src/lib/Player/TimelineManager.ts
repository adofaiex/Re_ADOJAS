import { Vector3, Euler, Mesh, ShaderMaterial } from 'three';
import { getEasingFunction } from './WasmEasing';
import { isEventActive, isEnabled, isFieldEnabled } from './EventUtils';
import { debugLog } from './DebugLog';
import type { TileBases } from './TileBases';
import { buildActionIndex } from './ActionIndex';
import type { ActionIndex } from './ActionIndex';

/** 同一时刻的关键帧判定容差：谱面时间经过 BPM/pitch 换算后会有 KEY_EPS 级误差。 */
const KEY_EPS = 1e-6;

export interface Keyframe {
    time: number;
    value: number;
    ease: string | null;
    origDuration?: number;
    origEndValue?: number;
}

/**
 * RepeatEvents 的 "soloTypes"：这些事件重复展开时只应用第一次就 break
 * （原版 scnGame.ApplyEventsToFloors 内的 EditorConstants.soloTypes）。
 * MoveCamera / MoveTrack / MoveDecorations 等**不在**其中 —— 它们的每一次重复都要应用。
 */
const REPEAT_SOLO_TYPES = new Set<string>([
    'Twirl', 'Multitap', 'Checkpoint', 'SetHitsound', 'ChangeTrack', 'ColorTrack',
    'AnimateTrack', 'SetPlanetRotation', 'KillPlayer', 'Hold', 'SetHoldSound',
    'SetConditionalEvents', 'MultiPlanet', 'FreeRoam', 'Pause', 'AutoPlayTiles',
    'Hide', 'ScaleMargin', 'ScaleRadius', 'TileDimensions', 'Bookmark',
]);

/**
 * 复刻原版 scrLevelMaker.CalculateFloorEntryTimes 的 entryBeat 数组：
 *   floors[0].entryBeat = -1（哨兵）；
 *   从 j = 1 起 entryBeat[j] = Σ_{f<j} angleLength_f / π。
 * angleLength_f / π 恰等于该砖时长(秒) × bpm / 60 —— 是**纯几何拍数**，
 * 与 BPM/speed 变化无关。RepeatEvents 的 Floor 模式角偏移正是用它算出来的：
 *   offset = (entryBeat[target] - entryBeat[base]) * 180
 * （原版 scnGame.ApplyEventsToFloors）。
 */
export function computeEntryBeats(
    tileStartTimes: ArrayLike<number>,
    tileBPM: ArrayLike<number>,
    totalTiles: number,
): Float64Array {
    const n = Math.max(0, totalTiles);
    const eb = new Float64Array(n);
    // 原版 listFloors.Count == 1 时提前 return：entryBeat[0] 保持默认 0（不是 -1）。
    if (n <= 1) return eb;
    // 哨兵：floor 0 的 entryBeat 显式置 -1。
    eb[0] = -1;
    // 原版循环 j ∈ [1, count-2]：最后一砖没有出弧，entryBeat 保持默认 0。
    let beats = 0;
    for (let j = 1; j < n - 1; j++) {
        eb[j] = beats;
        const t0 = tileStartTimes[j] ?? 0;
        const t1 = tileStartTimes[j + 1] ?? t0;
        // 本砖时长的"拍数"：duration * bpm / 60 == angleLength / π（纯几何，含 Pause）。
        const bpm = tileBPM[j] || 100;
        beats += ((t1 - t0) * bpm) / 60;
    }
    return eb;
}

export class TimelineManager {
    private timelines: Map<string, Map<string, Keyframe[]>> = new Map();
    private triggerEvents: { time: number; event: any }[] = [];
    private _cameraEvents: { time: number; event: any; floor: number; angleOffset: number }[] = [];
    private lastTriggerIndex: number = -1;

    private _animatedTileIndices: Set<number> = new Set();
    private _mutatedTileProps: Set<string> = new Set();
    private _tileRanges: { tileIdx: number; start: number; end: number }[] = [];
    private _tileRangePrefixMaxEnd: number[] = [];
    private _tileRangesSorted: boolean = false;

    /**
     * 超大物量谱的保护阈值：无 AnimateTrack 事件（纯 settings 全局出场/退场）时，
     * 每块砖的关键帧都是同一套公式；100 万砖逐块建关键帧会产生数百万 Keyframe +
     * 每砖一个时间轴 Map，直接 OOM（实测 Singularity 99.7 万砖）。超过阈值时跳过
     * 全局出场/退场动画（砖直接可见），保证谱面能加载；MoveTrack 等不受影响。
     */
    private static readonly GLOBAL_ANIM_TILE_LIMIT = 100000;
    private _globalTileAnimationSkipped: boolean = false;

    public get globalTileAnimationSkipped(): boolean {
        return this._globalTileAnimationSkipped;
    }

    /**
     * 末端宽限（秒）：动画最后一帧之后再多保留一小段活跃窗口。
     * duration=0 的事件、以及动画末值都是"瞬时落地并保持"，
     * 时间轴上只有一个点；若不宽限，getActiveTileIndicesAt 在 time === end
     * 时已判定为非活跃，那一帧永远不会被应用到（"该动的砖没动"）。
     */
    private static readonly RANGE_GRACE = 0.1;
    private tileStartTimes: ArrayLike<number>;
    private tileBPM: ArrayLike<number>;
    private totalTiles: number;
    // 几何拍数（原版 entryBeat），RepeatEvents Floor 模式角偏移用。
    private entryBeat: Float64Array = new Float64Array(0);
    /** 与 Player 共用的 actions 类型索引（避免每个 handler 重扫全量 actions）。 */
    private readonly actionsIndex: ActionIndex;

    private entryBeatOf(i: number): number {
        const v = this.entryBeat[i];
        return typeof v === 'number' ? v : 0;
    }

    // 离散时间轴：存储 string | boolean | number 的"即时"属性
    // （如 deco 的 visible / depth / decorationImage / maskingType 等）。
    // sampleDiscrete 返回 time<=t 时最新的值，不插值。
    private discreteTimelines: Map<string, Map<string, Array<{ time: number; value: string | boolean | number }>>> = new Map();

    constructor(
        actions: any[],
        tileStartTimes: ArrayLike<number>,
        tileBPM: ArrayLike<number>,
        bases: TileBases,
        totalTiles: number,
        settings?: any,
        actionIndex?: ActionIndex,
    ) {
        this.tileStartTimes = tileStartTimes;
        this.tileBPM = tileBPM;
        this.totalTiles = totalTiles;
        this.actionsIndex = actionIndex ?? buildActionIndex(actions);
        this.build(actions, bases, settings);
    }

    private build(
        actions: any[],
        bases: TileBases,
        settings?: any,
    ): void {
        const perTileMoveTrack: Map<number, {
            time: number; duration: number; event: any; floor: number
        }[]> = new Map();

        // crotchet = 60/(bpm*pitch*speed)：时长要含 song pitch。
        const pitch = this.getSongPitch(settings);

        // 几何拍数（原版 entryBeat）：RepeatEvents Floor 模式算角偏移用，
        // 与 BPM/speed 变化无关（见 computeEntryBeats 注释）。
        // 没有 Floor 模式 RepeatEvents 时不要分配 n×f64（67M 砖 = 536MB）。
        let needsEntryBeat = false;
        this.actionsIndex.forEach('RepeatEvents', (a) => {
            if (isEventActive(a) && (a.repeatType ?? 'Beat') !== 'Beat') needsEntryBeat = true;
        });
        this.entryBeat = needsEntryBeat
            ? computeEntryBeats(this.tileStartTimes, this.tileBPM, this.totalTiles)
            : new Float64Array(0);

        const triggerEntries: { time: number; event: any }[] = [];

        // Collect MoveTrack events per floor, then sort by id to match apply order
        const perFloorMoveTrack: Map<number, any[]> = new Map();
        this.actionsIndex.forEach('MoveTrack', (action) => {
            if (!isEventActive(action)) return;
            const floor = action.floor ?? 0;
            if (!perFloorMoveTrack.has(floor)) perFloorMoveTrack.set(floor, []);
            perFloorMoveTrack.get(floor)!.push(action);
        });
        for (const [, evts] of perFloorMoveTrack) {
            evts.sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity));
        }

        const zeroOffsetTracker: Map<number, number> = new Map();

        // ── Build RepeatEvent table ──────────────────────────────
        // dict[floor][tag] → { repetitions, interval, executeOnCurrentFloor, gapLength }
        const repeatTable: Map<number, Map<string, {
            repetitions: number; interval: number; executeOnCurrentFloor: boolean; gapLength: number;
        }>> = new Map();
        this.actionsIndex.forEach('RepeatEvents', (action) => {
            if (!isEventActive(action)) return;
            const floor = action.floor ?? 0;
            if (!repeatTable.has(floor)) repeatTable.set(floor, new Map());
            const sub = repeatTable.get(floor)!;
            // repeatType 缺省时为枚举 0 = Beat（原版 PropertyInfo：无 default 时 Enum 取 0）。
            const isBeat = (action.repeatType ?? 'Beat') === 'Beat';
            const repetitions = isBeat ? (action.repetitions ?? 0) : (action.floorCount ?? 0);
            // 原版 `item2 = flag9 ? GetFloat("interval") : -1f`。GetFloat 的兜底是 0，
            // 但正常谱面 Decode 会用 LevelEditorProperties 里 interval 的默认值(1)补全；
            // 兜成 0 会让缺省 interval 的 Beat 事件变成 Floor 语义，故沿用 1。
            const interval = isBeat ? (action.interval ?? 1) : -1;
            const executeOnCurrentFloor = isEnabled(action.executeOnCurrentFloor, false);
            const gapLength = action.gapLength ?? 1;
            const tags = (action.tag ?? '').split(' ').filter((t: string) => t);
            for (const tag of tags) {
                sub.set(tag, { repetitions, interval, executeOnCurrentFloor, gapLength });
            }
        });

        for (const action of actions) {
            if (!isEventActive(action)) continue;
            if (action.eventType === 'RepeatEvents') continue;

            // ── Expand repeated events ────────────────────────────
            const eventsToProcess: { event: any; floor: number; angleOffset: number }[] = [];

            // eventTag 是**空格分隔的多个 tag**：原版把事件的 eventTag 拆开后逐个在
            // RepeatEvents 表里查，命中第一个就 break（不是拿整串去比较）。
            // 整串比较会导致 `eventTag: "cam1 move"` 这类事件永远匹配不到重复表。
            let repeatInfo: { repetitions: number; interval: number; executeOnCurrentFloor: boolean; gapLength: number } | undefined;
            const repeatSub = repeatTable.get(action.floor ?? 0);
            if (repeatSub) {
                const tagList = (action.eventTag ?? '').split(' ').filter((t: string) => t);
                for (const tg of tagList) {
                    const found = repeatSub.get(tg);
                    if (found) { repeatInfo = found; break; }
                }
            }

            if (repeatInfo) {
                const info = repeatInfo;
                const baseFloor = action.floor ?? 0;
                // 原版 `flag11 = num33 > 0f`，即 interval > 0 才是 Beat 模式
                // （不是看 repeatType：repeatType 只决定取 repetitions 还是 floorCount）。
                const isBeatMode = info.interval > 0;

                for (let rep = 0; rep <= info.repetitions; rep++) {
                    // Beats 模式目标砖恒为基砖（seqID + 0）；仅 Floor 模式按 gapLength 前进。
                    // 用 baseFloor + rep*gapLength 做边界检查会误判 Beats 模式在谱尾提前 break。
                    const targetFloor = isBeatMode ? baseFloor : baseFloor + rep * info.gapLength;
                    if (targetFloor >= this.totalTiles) break;

                    let repAngleOffset: number;
                    let epFloor: number;
                    if (isBeatMode) {
                        // Beat mode: event stays on original floor, angle offset shifts time
                        epFloor = baseFloor;
                        repAngleOffset = info.interval * rep * 180;
                    } else {
                        // Floor mode
                        if (info.executeOnCurrentFloor) {
                            // Event moves to target floor
                            epFloor = targetFloor;
                            repAngleOffset = 0;
                        } else {
                            // Event stays on original floor，偏移量用**几何拍差**（原版 entryBeat），
                            // 与路径上的 BPM/speed 变化无关；用时间差 ÷ 基砖 BPM 会在变速段算错。
                            epFloor = baseFloor;
                            repAngleOffset =
                                (this.entryBeatOf(targetFloor) - this.entryBeatOf(baseFloor)) * 180;
                        }
                    }

                    eventsToProcess.push({
                        event: action,
                        floor: epFloor,
                        angleOffset: (action.angleOffset || 0) + repAngleOffset,
                    });
                    // soloTypes 只应用第一次就 break（原版行为）：Twirl/Pause/Hide/…
                    if (REPEAT_SOLO_TYPES.has(action.eventType)) break;
                }
            } else {
                eventsToProcess.push({
                    event: action,
                    floor: action.floor ?? 0,
                    angleOffset: action.angleOffset || 0,
                });
            }

            for (const ep of eventsToProcess) {
                const floor = ep.floor;
                const bpm = this.tileBPM[floor] || 100;
                const secPerBeat = 60 / bpm;
                const startTime = this.tileStartTimes[floor] || 0;
                const angleOffset = ep.angleOffset;
                let timeOffset = (angleOffset / 180) * secPerBeat;

                // tileStartTimes 即 songposition 时间线（timeInLevel 0 = countdown 开始），
                // floor 0 事件天然在 countdown 开始触发（songposition 0）。
                const eventTime = startTime + timeOffset;

            if (action.eventType === 'MoveTrack') {
                const startTile = this.parseTileReference(action.startTile, floor);
                const endTile = this.parseTileReference(action.endTile, floor);
                const start = Math.min(startTile, endTile);
                const end = Math.max(startTile, endTile);
                const gapLength = action.gapLength || 0;
                // crotchet = 60/(bpm*pitch*speed)；tileBPM 只含 speed，故再 /pitch。
                // 不再用 `|| 1` 兜底：duration=0 走零时长（瞬时），
                // 兜成 1 会把它变成 1 秒 tween。
                const duration = ((action.duration ?? 1) * secPerBeat) / pitch;

                for (let i = start; i <= end; i += 1 + gapLength) {
                    if (i < 0 || i >= this.totalTiles) continue;
                    if (!perTileMoveTrack.has(i)) perTileMoveTrack.set(i, []);
                    perTileMoveTrack.get(i)!.push({
                        time: eventTime, duration, event: action, floor,
                    });
                }
                // 诊断：MoveTrack 事件的宿主 floor / 触发时间 / 覆盖范围（对照关卡实际意图）
                debugLog('[MoveTrack] id=' + (action.id ?? '?') + ' host=' + floor
                    + ' rawFloor=' + (action.floor ?? 0)
                    + ' t=' + eventTime.toFixed(3)
                    + ' (' + (this.tileStartTimes[floor] ?? 0).toFixed(3) + '+off)'
                    + ' range=[' + start + '..' + end + '] gap=' + gapLength
                    + ' dur=' + duration.toFixed(3) + ' ease=' + (action.ease || 'Linear')
                    + ' ao=' + (ep.angleOffset ?? 0)
                    + ' tStart=' + (this.tileStartTimes[start] ?? 0).toFixed(3)
                    + ' tEnd=' + (this.tileStartTimes[end] ?? 0).toFixed(3)
                    + ' startTile=' + JSON.stringify(action.startTile)
                    + ' endTile=' + JSON.stringify(action.endTile));
            } else if (action.eventType === 'MoveCamera') {
                this._cameraEvents.push({ time: eventTime, event: action, floor: ep.floor, angleOffset: ep.angleOffset });
            } else if (action.eventType !== 'SetHitsound' &&
                       action.eventType !== 'PlayHitsound') {
                triggerEntries.push({ time: eventTime, event: action });
            }
        } // end for eventsToProcess
        } // end for actions

        triggerEntries.sort((a, b) => {
            const dt = a.time - b.time;
            return Math.abs(dt) < 0.0001
                ? ((a.event.id ?? Infinity) - (b.event.id ?? Infinity))
                : (dt > 0 ? 1 : -1);
        });
        this.triggerEvents = triggerEntries;

        this._cameraEvents.sort((a, b) => {
            const dt = a.time - b.time;
            if (Math.abs(dt) < 0.0001) return (a.event.id ?? Infinity) - (b.event.id ?? Infinity);
            return dt > 0 ? 1 : -1;
        });

        // Build MoveTrack keyframes FIRST, then AnimateTrack (appear/disappear)
        // SECOND so AnimateTrack wins on conflicts (matching apply priority).
        // 应用顺序（ApplyEventsToFloors）：floor 升序，同 floor 按 id 升序。
        // 后处理的事件覆盖先处理的（RemoveKeyframes 删冲突区间）。
        for (const [tileIdx, events] of perTileMoveTrack) {
            // 必须按实际触发时间排，而不是只按 floor/id。MoveTrack 的
            // angleOffset 会把同 floor 的零时长事件放到 duration 事件之前：
            // 例如 Arche 结尾的「duration=4 opacity=0 + angleOffset=-1
            // duration=0 opacity=30」；若按 id 把 reset 放在 fade 之后，
            // reset 的 Kill(complete) 会删掉 fade 的 tween，轨道就不会消失。
            events.sort((a, b) => {
                const dt = a.time - b.time;
                if (Math.abs(dt) > KEY_EPS) return dt;
                return (a.event.id ?? Infinity) - (b.event.id ?? Infinity);
            });
            this.buildTileMoveTrack(tileIdx, events, bases, tileIdx < this.tileStartTimes.length ? this.tileStartTimes[tileIdx] : 0);
        }

        // Build Appear/Disappear keyframes AFTER MoveTrack so AnimateTrack wins on conflicts.
        this.buildAnimateTrackKeyframes(bases, settings, pitch);

        this._animatedTileIndices = this.computeAnimatedTileIndices();
        this.buildTileRanges();
    }

    private computeAnimatedTileIndices(): Set<number> {
        const indices = new Set<number>();
        for (const [entity, props] of this.timelines) {
            if (!entity.startsWith('tile:')) continue;
            const tileIdx = parseInt(entity.slice(5), 10);
            if (isNaN(tileIdx)) continue;
            for (const [propName, kfs] of props) {
                // >1 关键帧 = 该属性真的有关键帧变化（buildTileMoveTrack 写下的 time-0
                // base 初值只有 1 帧）。若 t <= 0 的 duration=0 事件覆盖了 time-0 初值，
                // 也会留下 1 帧，此时由 _mutatedTileProps 标明它确实被 MoveTrack 改过。
                if (kfs.length > 1 || (kfs.length === 1 && this._mutatedTileProps.has(`${tileIdx}:${propName}`))) {
                    indices.add(tileIdx);
                    break;
                }
            }
        }
        return indices;
    }

    /**
     * Pre-compute time ranges for each animated tile.
     * Used to avoid iterating ALL animated tiles per frame — we only process tiles
     * whose animation time window covers the current game time.
     */
    private buildTileRanges(): void {
        this._tileRanges = [];
        for (const tileIdx of this._animatedTileIndices) {
            const props = this.timelines.get(`tile:${tileIdx}`);
            if (!props) continue;
            let start = Infinity, end = -Infinity;
            for (const [propName, kfs] of props) {
                const n = kfs.length;
                if (n === 0) continue;
                const mutatedSingle = n === 1 && this._mutatedTileProps.has(`${tileIdx}:${propName}`);
                const firstAnim = kfs[0].ease != null
                    ? kfs[0].time
                    : (n > 1 ? kfs[1].time : (mutatedSingle ? kfs[0].time : Infinity));
                if (firstAnim === Infinity) continue;
                if (firstAnim < start) start = firstAnim;
                const last = kfs[n - 1].time;
                if (last > end) end = last;
            }
            if (end === -Infinity) continue;
            // 末端 +RANGE_GRACE：保证最后一帧之后至少再采样到一次（duration=0 瞬时事件 /
            // 动画末值落地），随后由 MoveTrackManager.pendingFinalApply 收官。
            this._tileRanges.push({ tileIdx, start, end: end + TimelineManager.RANGE_GRACE });
        }
        // Sort by START so "currently active" (start <= time < end) can be found
        // by binary-searching the started prefix, then scanning backwards.
        // (Previously sorted by end; that made every future tile under a global
        // appear animation report as active forever, i.e. O(n) work per frame.)
        this._tileRanges.sort((a, b) => a.start - b.start);
        // prefixMaxEnd[i] = max(end[0..i]) → lets the backward scan stop as soon
        // as no earlier range can still be unfinished.
        const prefix: number[] = new Array(this._tileRanges.length);
        let runningMax = -Infinity;
        for (let i = 0; i < this._tileRanges.length; i++) {
            if (this._tileRanges[i].end > runningMax) runningMax = this._tileRanges[i].end;
            prefix[i] = runningMax;
        }
        this._tileRangePrefixMaxEnd = prefix;
        this._tileRangesSorted = true;
    }

    /**
     * Returns tile indices whose animation is CURRENTLY running at `time`,
     * i.e. `start <= time < end`.
     *
     * Previously this returned every tile whose last keyframe was after `time`
     * ("unfinished"), which under a global Appear animation (`trackAnimation`
     * != None) meant ALL future tiles were "active" every frame — O(n) per
     * frame. Tiles that haven't started yet keep their pre-appear state and
     * need no per-frame work.
     *
     * `_tileRanges` is sorted by `start`; binary-search the started prefix,
     * then scan backwards and stop once no earlier range can still be running
     * (`prefixMaxEnd[i] <= time`).
     */
    public getActiveTileIndicesAt(time: number): number[] {
        if (!this._tileRangesSorted || this._tileRanges.length === 0) {
            return Array.from(this._animatedTileIndices);
        }
        const ranges = this._tileRanges;
        const prefixMax = this._tileRangePrefixMaxEnd;
        // First index with start > time.
        let lo = 0, hi = ranges.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (ranges[mid].start <= time) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        // Walk the started ranges backwards, keeping the still-running ones.
        const result: number[] = [];
        for (let i = lo - 1; i >= 0; i--) {
            if (prefixMax[i] <= time) break;
            if (ranges[i].end > time) {
                result.push(ranges[i].tileIdx);
            }
        }
        return result;
    }

    /**
     * Returns tile indices whose animation window overlaps `[min(fromTime, toTime), max(fromTime, toTime)]`.
     * Prevents short (e.g. duration=0 with RANGE_GRACE) MoveTrack animations from being
     * skipped completely during low-FPS frames or fast camera sweeps.
     */
    public getActiveTileIndicesInWindow(fromTime: number, toTime: number): number[] {
        if (!this._tileRangesSorted || this._tileRanges.length === 0) {
            return Array.from(this._animatedTileIndices);
        }
        const minT = Math.min(fromTime, toTime);
        const maxT = Math.max(fromTime, toTime);
        const ranges = this._tileRanges;
        const prefixMax = this._tileRangePrefixMaxEnd;
        let lo = 0, hi = ranges.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (ranges[mid].start <= maxT) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        const result: number[] = [];
        for (let i = lo - 1; i >= 0; i--) {
            if (prefixMax[i] < minT) break;
            if (ranges[i].end >= minT) {
                result.push(ranges[i].tileIdx);
            }
        }
        return result;
    }

    private buildTileMoveTrack(
        tileIdx: number,
        events: { time: number; duration: number; event: any; floor: number }[],
        bases: TileBases,
        tileStartTime: number,
    ): void {
        const inRange = tileIdx >= 0 && tileIdx < bases.count;
        const baseX = inRange ? (bases.posX[tileIdx] as number) : 0;
        const baseY = inRange ? (bases.posY[tileIdx] as number) : 0;
        const baseRot = inRange ? bases.rotRad(tileIdx) : 0;
        const baseSX = inRange ? bases.scaleX(tileIdx) : 1;
        const baseSY = inRange ? bases.scaleY(tileIdx) : 1;
        const baseOp = inRange ? bases.opacity(tileIdx) : 1;

        // base keyframes 在 time 0（songposition 0 = countdown 开始）。
        // 负时间（countdown 期间）事件会 removeAfter 删除它们，startVal 归零渐现。
        this.addKeyframe(`tile:${tileIdx}`, 'positionX', 0, baseX, null);
        this.addKeyframe(`tile:${tileIdx}`, 'positionY', 0, baseY, null);
        this.addKeyframe(`tile:${tileIdx}`, 'rotation', 0, baseRot, null);
        this.addKeyframe(`tile:${tileIdx}`, 'scaleX', 0, baseSX, null);
        this.addKeyframe(`tile:${tileIdx}`, 'scaleY', 0, baseSY, null);
        this.addKeyframe(`tile:${tileIdx}`, 'opacity', 0, baseOp, null);

        let accX = baseX, accY = baseY, accRot = baseRot, accSX = baseSX, accSY = baseSY, accOp = baseOp;

        for (const entry of events) {
            const { event, time: eventTime, duration: eventDuration, floor } = entry;

            // 不 clamp 到 0：负时间（countdown 期间）动画正常触发，
            // 与 songposition 时间线（timeInLevel - cd）一致。
            const clampedTime = eventTime;

            const positionUsed = event.positionOffset !== undefined && isFieldEnabled(event, 'positionOffset');
            const rotationUsed = event.rotationOffset !== undefined && isFieldEnabled(event, 'rotationOffset');
            const scaleUsed = event.scale !== undefined && isFieldEnabled(event, 'scale');
            const opacityUsed = event.opacity != null && isFieldEnabled(event, 'opacity');

            const ease = event.ease || 'Linear.easeNone';

            const offsetX = positionUsed && event.positionOffset[0] != null ? event.positionOffset[0] : null;
            const offsetY = positionUsed && event.positionOffset[1] != null ? event.positionOffset[1] : null;

            let rotationOffset: number | null = null;
            if (rotationUsed) rotationOffset = (event.rotationOffset || 0) * Math.PI / 180;

            let scaleX: number | null = null, scaleY: number | null = null;
            if (scaleUsed && event.scale != null) {
                if (Array.isArray(event.scale)) {
                    scaleX = event.scale[0] != null ? event.scale[0] / 100 : null;
                    scaleY = event.scale[1] != null ? event.scale[1] / 100 : null;
                } else {
                    // targetScaleV2 = scale / 100f（含 0）：`if (event.scale)` 会把
                    // scale=0（缩到不可见）当假值跳过，导致"该动的砖没动"。
                    scaleX = scaleY = event.scale / 100;
                }
            }

            const opacity = opacityUsed ? event.opacity / 100 : null;

            const targetX = offsetX != null ? baseX + offsetX : accX;
            const targetY = offsetY != null ? baseY + offsetY : accY;
            // MoveFloor: 目标 = target.startRot + rotationOffset，而
            // startRot 只在建地板时取过一次（identity → 0），PositionTrack 的
            // SetRotation 不会刷新它 ⇒ MoveTrack 的旋转是【绝对 rotationOffset】，
            // 会覆盖砖块自身旋转。（写成 baseRot + rotationOffset 会多转一份。）
            const targetRot = rotationOffset != null ? rotationOffset : accRot;
            const targetSX = scaleX != null ? scaleX : accSX;
            const targetSY = scaleY != null ? scaleY : accSY;
            const targetOp = opacity != null ? opacity : accOp;

            const props: [string, number][] = [];
            if (offsetX != null) props.push(['positionX', targetX]);
            if (offsetY != null) props.push(['positionY', targetY]);
            if (rotationOffset != null) props.push(['rotation', targetRot]);
            if (scaleX != null) props.push(['scaleX', targetSX]);
            if (scaleY != null) props.push(['scaleY', targetSY]);
            if (opacity != null) props.push(['opacity', targetOp]);

            for (const [prop, target] of props) {
                this._mutatedTileProps.add(`${tileIdx}:${prop}`);
                const kfs0 = this.timelines.get(`tile:${tileIdx}`)!.get(prop)!;
                const fallback = kfs0.length > 0 ? kfs0[0].value : 0;
                if (eventDuration <= 0) {
                    // duration=0：先 Kill(complete:true)（旧 tween 立即跳到它自己的
                    // 终点），再以零时长 tween 瞬间置新值。
                    this.addTweenKillComplete(`tile:${tileIdx}`, prop, clampedTime, clampedTime, fallback, target, ease);
                } else {
                    // MoveFloor: floors share one moveTweens dict, and a
                    // new event Kill(complete:true)s the previous tween of the same
                    // property — the old tween instantly jumps to ITS end value at
                    // clampedTime and the new tween eases from there.
                    this.addTweenKillComplete(`tile:${tileIdx}`, prop, clampedTime, clampedTime + eventDuration, fallback, target, ease);
                }
            }

            if (offsetX != null) accX = targetX;
            if (offsetY != null) accY = targetY;
            if (rotationOffset != null) accRot = targetRot;
            if (scaleX != null) accSX = targetSX;
            if (scaleY != null) accSY = targetSY;
            if (opacity != null) accOp = targetOp;
        }
    }

    private ensureTimeline(entity: string, property: string): Keyframe[] {
        let props = this.timelines.get(entity);
        if (!props) {
            props = new Map();
            this.timelines.set(entity, props);
        }
        let kfs = props.get(property);
        if (!kfs) {
            kfs = [];
            props.set(property, kfs);
        }
        return kfs;
    }

    private captureSeveredTail(kfs: Keyframe[], time: number): Keyframe | null {
        let lastBeforeIdx = this.findKeyframeIndex(kfs, time - KEY_EPS);
        while (lastBeforeIdx >= 0 && kfs[lastBeforeIdx].time >= time - KEY_EPS) {
            lastBeforeIdx--;
        }
        if (lastBeforeIdx >= 0 && lastBeforeIdx + 1 < kfs.length) {
            const left = kfs[lastBeforeIdx];
            const right = kfs[lastBeforeIdx + 1];
            if (left.ease !== null) {
                left.origDuration = left.origDuration ?? (right.time - left.time);
                left.origEndValue = left.origEndValue ?? right.value;
                return {
                    time,
                    value: this.interpolateTimelinePair(left, right, time),
                    ease: null,
                };
            }
        }
        return null;
    }

    private instantKeyframe(entity: string, property: string, time: number, value: number): void {
        const kfs = this.ensureTimeline(entity, property);
        const severedTail = this.captureSeveredTail(kfs, time);

        // Kill(complete:true) semantics: wipe any keyframe within ±KEY_EPS and later,
        // so floating-point ties across floors never leave a ghost endpoint after `time`.
        this.removeAfter(kfs, time - KEY_EPS);
        if (severedTail) kfs.push(severedTail);
        kfs.push({ time, value, ease: null });
    }

    private removeAfter(kfs: Keyframe[], time: number): void {
        for (let i = kfs.length - 1; i >= 0; i--) {
            if (kfs[i].time >= time) kfs.splice(i, 1);
        }
    }

    /**
     * 最后一个 time <= 目标时间的下标（无则 -1）。
     * 同一时刻可能有多个关键帧：duration=0 的 MoveTrack 事件（先 Kill-complete 再瞬置）
     * 与紧随其后的 tween 起点会压在同一时刻，必须取**最后一个**作为"当前状态"。
     * 取到同刻的旧 key 会让后续 tween 的起始值退回旧状态 —— 典型表现：长按/生长动画
     * 的 scale 变成 1→1、位置不移动（只有 opacity 这种恰好以 0 结尾的属性看起来正常）。
     */
    private findKeyframeIndex(kfs: Keyframe[], time: number): number {
        let lo = 0, hi = kfs.length - 1, idx = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (kfs[mid].time <= time) { idx = mid; lo = mid + 1; }
            else hi = mid - 1;
        }
        return idx;
    }

    /* ── 公开 API ────────────────────────────────────────────────── */

    public sample(entity: string, property: string, time: number): number | undefined {
        const kfs = this.timelines.get(entity)?.get(property);
        if (!kfs || kfs.length === 0) return undefined;

        // Before the first keyframe there is no state yet: return undefined so the
        // caller falls back to the entity's base value. (Matches sampleDiscrete.)
        const idx = this.findKeyframeIndex(kfs, time);
        if (idx < 0) return undefined;
        if (idx >= kfs.length - 1) return kfs[kfs.length - 1].value;

        const left = kfs[idx];
        const right = kfs[idx + 1];
        return this.interpolateTimelinePair(left, right, time);
    }

    public sampleStep(entity: string, property: string, time: number): number | undefined {
        const kfs = this.timelines.get(entity)?.get(property);
        if (!kfs || kfs.length === 0) return undefined;
        const idx = this.findKeyframeIndex(kfs, time);
        if (idx < 0) return undefined; // before first keyframe: no state yet
        return kfs[idx].value;
    }

    /* ── 离散时间轴（即时属性 / 字符串 / 布尔） ─────────────────── */

    public ensureDiscreteTimeline(entity: string, property: string): Array<{ time: number; value: string | boolean | number }> {
        let props = this.discreteTimelines.get(entity);
        if (!props) {
            props = new Map();
            this.discreteTimelines.set(entity, props);
        }
        let kfs = props.get(property);
        if (!kfs) {
            kfs = [];
            props.set(property, kfs);
        }
        return kfs;
    }

    public addDiscreteKeyframe(entity: string, property: string, time: number, value: string | boolean | number): void {
        const kfs = this.ensureDiscreteTimeline(entity, property);
        // 同时间覆盖
        for (let i = 0; i < kfs.length; i++) {
            if (Math.abs(kfs[i].time - time) < KEY_EPS) {
                kfs[i].value = value;
                return;
            }
        }
        kfs.push({ time, value });
        if (kfs.length > 1) kfs.sort((a, b) => a.time - b.time);
    }

    public sampleDiscrete(entity: string, property: string, time: number): string | boolean | number | undefined {
        const kfs = this.discreteTimelines.get(entity)?.get(property);
        if (!kfs || kfs.length === 0) return undefined;
        // 二分找 <= time 的最新
        let lo = 0, hi = kfs.length - 1, idx = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (kfs[mid].time <= time) { idx = mid; lo = mid + 1; }
            else hi = mid - 1;
        }
        if (idx < 0) return undefined; // time 早于第一条 → 无状态
        return kfs[idx].value;
    }

    public hasDiscreteTimeline(entity: string, property: string): boolean {
        return !!this.discreteTimelines.get(entity)?.has(property);
    }

    /**
     * 取某离散通道的全部关键帧（只读）。逐帧贴图序列预取用：
     * 播放头之后若干帧的贴图要提前请求，否则 6fps 级别的逐帧动画会因按需加载掉帧。
     */
    public getDiscreteKeyframes(entity: string, property: string): ReadonlyArray<{ time: number; value: string | boolean | number }> | undefined {
        return this.discreteTimelines.get(entity)?.get(property);
    }

    public samplePosition(entity: string, time: number): { x: number; y: number } | null {
        const x = this.sample(entity, 'positionX', time);
        const y = this.sample(entity, 'positionY', time);
        if (x === undefined || y === undefined) return null;
        return { x, y };
    }

    private interpolateTimeline(kfs: Keyframe[], idx: number, time: number): number {
        const left = kfs[idx];
        if (idx >= kfs.length - 1) return left.value;
        return this.interpolateTimelinePair(left, kfs[idx + 1], time);
    }

    private interpolateTimelinePair(left: Keyframe, right: Keyframe, time: number): number {
        // 右端点优先判定：同一时刻存在被切断的旧曲线尾与 snap 新起点两个 key 时
        // （kill-complete 语义），必须取右（新）值——在事件时刻立即跳变。
        if (time >= right.time) return right.value;
        if (time <= left.time) return left.value;

        const range = right.time - left.time;
        if (range <= 1e-12) return right.value;

        // ease=null marks an instant (zero-duration) keyframe: the value snaps at
        // left.time and holds until the next event. MoveDecorations/MoveCamera
        // with duration 0 set the target immediately, so never interpolate from one.
        if (left.ease == null) return left.value;

        const dur = (left.origDuration && left.origDuration > 1e-12) ? left.origDuration : range;
        const endVal = left.origEndValue !== undefined ? left.origEndValue : right.value;
        let progress = Math.min(1, Math.max(0, (time - left.time) / dur));
        if (left.ease !== 'Linear.easeNone' && left.ease !== 'Linear') {
            const fn = getEasingFunction(left.ease);
            progress = fn(progress);
        }

        return left.value + (endVal - left.value) * progress;
    }

    public *sampleAllPosition(time: number): IterableIterator<[number, { x: number; y: number }]> {
        for (const [entity, props] of this.timelines) {
            if (!entity.startsWith('tile:')) continue;
            const tileIdx = parseInt(entity.slice(5), 10);
            if (isNaN(tileIdx)) continue;
            const pos = this.samplePosition(entity, time);
            if (pos) yield [tileIdx, pos];
        }
    }

    public isRewound(time: number): boolean {
        return this.lastTriggerIndex >= 0 &&
               time < this.triggerEvents[this.lastTriggerIndex]?.time;
    }

    public getTriggered(time: number): any[] {
        if (this.isRewound(time)) {
            this.reset();
            return [];
        }
        const result: any[] = [];
        while (
            this.lastTriggerIndex + 1 < this.triggerEvents.length &&
            this.triggerEvents[this.lastTriggerIndex + 1].time <= time
        ) {
            this.lastTriggerIndex++;
            result.push(this.triggerEvents[this.lastTriggerIndex].event);
        }
        return result;
    }

    public hasTimeline(entity: string, property: string): boolean {
        return !!this.timelines.get(entity)?.has(property);
    }

    public hasAnyTimeline(entity: string): boolean {
        return this.timelines.has(entity) || this.discreteTimelines.has(entity);
    }

    /**
     * 该实体实际拥有时间轴的属性集合（连续 + 离散）。
     * 供装饰物逐帧采样时跳过不存在的属性，避免每帧数十次无用的 Map 查找/二分。
     */
    public getProperties(entity: string): Set<string> {
        const out = new Set<string>();
        const cont = this.timelines.get(entity);
        if (cont) for (const k of cont.keys()) out.add(k);
        const disc = this.discreteTimelines.get(entity);
        if (disc) for (const k of disc.keys()) out.add(k);
        return out;
    }

    public reset(): void {
        this.lastTriggerIndex = -1;
    }

    /**
     * 诊断用：列出某实体的全部关键帧（连续 + 离散轨）。
     * 用于排查"某装饰该消失/该换图却一直不变"这类问题。
     */
    public debugKeyframes(entity: string): string {
        const parts: string[] = [];
        const cont = this.timelines.get(entity);
        if (cont) for (const [p, kfs] of cont) parts.push(p + ':' + kfs.map(k => k.time.toFixed(2) + '@' + k.value).join('|'));
        const disc = this.discreteTimelines.get(entity);
        if (disc) for (const [p, kfs] of disc) parts.push(p + ':' + kfs.map(k => k.time.toFixed(2) + '@' + String(k.value)).join('|'));
        return parts.join(' ');
    }

    public getAllTileIndices(): Set<number> {
        const indices = new Set<number>();
        for (const entity of this.timelines.keys()) {
            if (!entity.startsWith('tile:')) continue;
            const idx = parseInt(entity.slice(5), 10);
            if (!isNaN(idx)) indices.add(idx);
        }
        return indices;
    }

    public getAnimatedTileIndices(): Set<number> {
        return this._animatedTileIndices;
    }

    /**
     * Returns true if any property of this tile has keyframes that span
     * across the given time — meaning the tile's values can change at this time.
     * If all keyframes are entirely before or after `time`, the tile is static.
     */
    public isTileActive(tileIdx: number, time: number): boolean {
        const props = this.timelines.get(`tile:${tileIdx}`);
        if (!props) return false;
        for (const kfs of props.values()) {
            if (kfs.length < 2) continue;
            if (time < kfs[kfs.length - 1].time) return true;
        }
        return false;
    }

    /* ── 通用 keyframe 添加（给 Camera/Decoration 用） ────────────── */

    public addKeyframe(entity: string, property: string, time: number, value: number, ease: string | null): void {
        const kfs = this.ensureTimeline(entity, property);
        const prevIdx = this.findKeyframeIndex(kfs, time);
        if (prevIdx >= 0 && Math.abs(kfs[prevIdx].time - time) < KEY_EPS) {
            kfs[prevIdx].value = value;
            kfs[prevIdx].ease = ease;
            delete kfs[prevIdx].origDuration;
            delete kfs[prevIdx].origEndValue;
            return;
        }
        kfs.push({ time, value, ease });
        if (kfs.length > 1) kfs.sort((a, b) => a.time - b.time);
    }

    public addTween(entity: string, property: string, startTime: number, endTime: number, startValue: number, endValue: number, ease: string): void {
        const kfs = this.ensureTimeline(entity, property);
        const prevIdx = this.findKeyframeIndex(kfs, startTime);
        const actualStart = prevIdx >= 0
            ? this.interpolateTimeline(kfs, prevIdx, startTime)
            : (kfs[0]?.value ?? startValue);
        this.removeAfter(kfs, startTime + KEY_EPS);
        kfs.push({ time: startTime, value: actualStart, ease });
        kfs.push({ time: endTime, value: endValue, ease: null });
        if (kfs.length > 1) kfs.sort((a, b) => a.time - b.time);
    }

    /**
     * Instant event landing on a float timeline (zero-duration semantics for
     * zero-duration MoveDecorations fields): the previous ACTIVE tween of this
     * property is killed with complete:true (its end value is applied), then the
     * new value is set immediately and holds. Everything after `time` is wiped,
     * so a superseded tween's endpoint can never "resurrect" later.
     */
    public addInstantEvent(entity: string, property: string, time: number, value: number): void {
        this.instantKeyframe(entity, property, time, value);
    }

    /**
     * Tween entry with MoveDecorations tweening semantics:
     * before creating the new tween, the previous tween of the same property is
     * killed with complete:true — it INSTANTLY jumps to its own end value at
     * `startTime`, and the new tween eases FROM that value (a visible mid-flight
     * discontinuity, unlike a smooth takeover).
     * The old curve is preserved up to startTime (severed there), then the snap
     * and the new eased segment follow.
     */
    public addTweenKillComplete(entity: string, property: string, startTime: number, endTime: number, fallbackStart: number, endValue: number, ease: string): void {
        const kfs = this.ensureTimeline(entity, property);
        const idx = this.findKeyframeIndex(kfs, startTime + KEY_EPS);

        let actualStart: number;
        if (idx >= 0 && idx < kfs.length - 1) {
            const left = kfs[idx];
            const right = kfs[idx + 1];
            const insideActive = left.ease !== null
                && left.time <= startTime + KEY_EPS
                && right.time > startTime + KEY_EPS;
            if (insideActive) {
                // Kill(complete:true): old tween jumps to its end at startTime.
                actualStart = left.origEndValue ?? right.value;
            } else {
                actualStart = Math.abs(left.time - startTime) <= KEY_EPS
                    ? left.value
                    : this.interpolateTimeline(kfs, idx, startTime);
            }
        } else if (idx >= 0) {
            actualStart = kfs[idx].value;
        } else {
            actualStart = kfs[0]?.value ?? fallbackStart;
        }

        const severedTail = this.captureSeveredTail(kfs, startTime);

        this.removeAfter(kfs, startTime - KEY_EPS);
        if (severedTail) kfs.push(severedTail);
        if (endTime <= startTime + 1e-12) {
            kfs.push({ time: startTime, value: endValue, ease: null });
        } else {
            kfs.push({ time: startTime, value: actualStart, ease });
            kfs.push({ time: endTime, value: endValue, ease: null });
        }
    }

    /**
     * Like addTween but does NOT remove keyframes after endTime.
     * Only removes keyframes BETWEEN startTime and endTime, preserving
     * existing keyframes after endTime (e.g. MoveTrack keyframes that
     * should take effect after a disappear animation completes).
     */
    private pushTween(entity: string, property: string, startTime: number, endTime: number, endValue: number, ease: string, fallbackStart: number): void {
        const kfs = this.ensureTimeline(entity, property);
        const prevIdx = this.findKeyframeIndex(kfs, startTime);
        const actualStart = prevIdx >= 0
            ? this.interpolateTimeline(kfs, prevIdx, startTime)
            : (kfs[0]?.value ?? fallbackStart);

        // Only remove keyframes strictly between start and end
        for (let i = kfs.length - 1; i >= 0; i--) {
            if (kfs[i].time > startTime + KEY_EPS && kfs[i].time < endTime - KEY_EPS) {
                kfs.splice(i, 1);
            }
        }

        this.addKeyframe(entity, property, startTime, actualStart, ease);
        // If an outgoing tween starts right at endTime, insert our endpoint keyframe
        // immediately BEFORE it instead of overwriting its `ease` with `null`.
        const endIdx = this.findKeyframeIndex(kfs, endTime);
        if (endIdx >= 0 && Math.abs(kfs[endIdx].time - endTime) < KEY_EPS && kfs[endIdx].ease !== null) {
            kfs.splice(endIdx, 0, { time: endTime, value: endValue, ease: null });
        } else {
            this.addKeyframe(entity, property, endTime, endValue, null);
        }
    }

    private removeBetween(kfs: Keyframe[], start: number, end: number): void {
        for (let i = kfs.length - 1; i >= 0; i--) {
            if (kfs[i].time > start && kfs[i].time < end) {
                kfs.splice(i, 1);
            }
        }
    }

    /* ── 查询所有 entity 类型 ─────────────────────────────────────── */

    public get cameraEvents(): { time: number; event: any; floor: number; angleOffset: number }[] {
        return this._cameraEvents;
    }

    public getTriggerEvents(): { time: number; event: any }[] {
        return this.triggerEvents;
    }

    public getAllEntitiesByPrefix(prefix: string): string[] {
        const result: string[] = [];
        for (const entity of this.timelines.keys()) {
            if (entity.startsWith(prefix)) result.push(entity);
        }
        return result;
    }

    /* ── 工具 ────────────────────────────────────────────────────── */

    private parseTileReference(ref: any, currentFloor: number): number {
        // IDFromTile：把结果 Clamp 到 [0, floors.Count - 1]。
        // 不 clamp 时 `(n, End)` / 越界偏移会把 MoveTrack 应用到不存在的砖上，
        // 表现为"动的范围不对"。
        let result: number;
        if (Array.isArray(ref) && ref.length >= 2) {
            const offset = Number(ref[0]) || 0;
            const relativeTo = ref[1];
            if (relativeTo === 'Start' || relativeTo === 1) {
                result = offset;
            } else if (relativeTo === 'End' || relativeTo === 2) {
                result = (this.totalTiles - 1) + offset;
            } else {
                result = currentFloor + offset;
            }
        } else {
            result = Number(ref) || currentFloor;
        }
        if (!Number.isFinite(result)) result = currentFloor;
        return Math.max(0, Math.min(result, this.totalTiles - 1));
    }

    /**
     * 关卡歌曲 pitch（settings.pitch 是百分比，默认 1）。
     * 时长 = beats * 60 / (bpm * pitch * floor.speed)
     * （crotchet），而触发时刻 SetStartTime 不含 pitch。
     * 复刻的 tileBPM 只含 speed，所以时长要额外 /pitch。
     */
    private getSongPitch(settings: any): number {
        const p = settings?.pitch;
        return p != null && Number.isFinite(p) ? Math.max(0.1, p / 100) : 1;
    }

    /* ── 批量应用到 mesh ─────────────────────────────────────────── */

    public applyToTileMesh(tileIdx: number, mesh: Mesh, time: number): boolean {
        const entity = `tile:${tileIdx}`;
        let dirty = false;

        const x = this.sample(entity, 'positionX', time);
        const y = this.sample(entity, 'positionY', time);
        const rot = this.sample(entity, 'rotation', time);
        const sx = this.sample(entity, 'scaleX', time);
        const sy = this.sample(entity, 'scaleY', time);
        const op = this.sample(entity, 'opacity', time);

        if (x !== undefined) { mesh.position.x = x; dirty = true; }
        if (y !== undefined) { mesh.position.y = y; dirty = true; }
        if (rot !== undefined) { mesh.rotation.z = rot; dirty = true; }
        if (sx !== undefined) { mesh.scale.x = sx; dirty = true; }
        if (sy !== undefined) { mesh.scale.y = sy; dirty = true; }
        if (op !== undefined) {
            mesh.userData.opacity = op;
            // 合成轨道颜色 alpha（#RRGGBBAA）：material 直接渲染路径也要带上
            const effectiveOpacity = op * ((mesh.userData as any).trackColorOpacity ?? 1);
            if (mesh.material) {
                if (mesh.material instanceof ShaderMaterial && mesh.material.uniforms?.opacity) {
                    mesh.material.uniforms.opacity.value = effectiveOpacity;
                } else {
                    (mesh.material as any).opacity = effectiveOpacity;
                }
                (mesh.material as any).transparent = effectiveOpacity < 0.999;
            }
            mesh.visible = op > 0.001;
            mesh.traverse((child) => {
                if (child !== mesh && (child as any).material?.opacity !== undefined) {
                    (child as any).material.opacity = effectiveOpacity;
                }
            });
            dirty = true;
        }

        return dirty;
    }

    /* ── AnimateTrack (Appear/Disappear) ─────────────────────────── */

    private buildAnimateTrackKeyframes(
        bases: TileBases,
        settings: any,
        pitch: number,
    ): void {
        const animateTrackEvents: { floor: number; event: any; id: number }[] = [];
        this.actionsIndex.forEach('AnimateTrack', (action) => {
            if (!isEventActive(action)) return;
            animateTrackEvents.push({
                floor: action.floor ?? 0,
                event: action,
                id: action.id ?? Infinity,
            });
        });
        animateTrackEvents.sort((a, b) => {
            if (a.floor !== b.floor) return a.floor - b.floor;
            return a.id - b.id;
        });

        let appearType: string = settings?.trackAnimation || 'None';
        let disappearType: string = settings?.trackDisappearAnimation || 'None';
        let beatsAhead: number = settings?.beatsAhead ?? 3;
        let beatsBehind: number = settings?.beatsBehind ?? 4;

        // ApplyEventsToFloors speed ratio tracking (num5/num6)
        // num5 = tileBPM at the AT event before the most recent
        // num6 = tileBPM at the most recent AT event
        // flag2 = whether the most recent AT event had trackAnimation enabled
        const baseTileBPM = this.tileBPM[0] || 100;
        let num5 = baseTileBPM;
        let num6 = baseTileBPM;
        let flag2 = false;

        // 超大物量 + 纯 settings 全局动画：见 GLOBAL_ANIM_TILE_LIMIT 注释。
        if (animateTrackEvents.length === 0 && this.totalTiles > TimelineManager.GLOBAL_ANIM_TILE_LIMIT) {
            this._globalTileAnimationSkipped = true;
            debugLog('[TimelineManager] global tile animation skipped: tiles=' + this.totalTiles
                + ' appear=' + appearType + ' disappear=' + disappearType);
            return;
        }

        let eventIdx = 0;
        for (let floor = 0; floor < this.totalTiles; floor++) {
            let hadAnimateTrack = false;
            let floorFlag2 = false;

            while (eventIdx < animateTrackEvents.length && animateTrackEvents[eventIdx].floor === floor) {
                const evt = animateTrackEvents[eventIdx].event;
                // appear：缺失 trackAnimation = 继承上一个事件（修复 5649/7464 段不出现）。
                // disappear：缺失 trackDisappearAnimation = None（10/4 行为），
                // 避免只写了 beatsBehind 的事件继续继承上一段的 Fade/0 而提前消失。
                const hasTrackAnim = evt.trackAnimation !== undefined;
                const hasTrackDisappear = isFieldEnabled(evt, 'trackDisappearAnimation');

                if (hasTrackAnim) {
                    appearType = evt.trackAnimation || 'None';
                    // 字段存在但 beatsAhead 缺失：沿用上一个事件（与 10/4 一致）
                    if (evt.beatsAhead != null) beatsAhead = evt.beatsAhead;
                }
                if (hasTrackDisappear) {
                    // 缺失 trackDisappearAnimation 时按 None 处理（10/4 行为）。
                    // 这类事件通常只写了 beatsBehind，不应继续继承上一段的 disappear。
                    disappearType = evt.trackDisappearAnimation || 'None';
                    if (evt.beatsBehind != null) beatsBehind = evt.beatsBehind;
                }

                // Update flag2 from this AT event (always)
                floorFlag2 = hasTrackAnim;
                hadAnimateTrack = true;
                eventIdx++;
            }

            if (hadAnimateTrack) {
                num5 = num6;
                num6 = this.tileBPM[floor] || baseTileBPM;
                flag2 = floorFlag2;
            }

            // Speed ratio scaling: beatsAhead *= speed / (flag2 ? num6 : num5)
            const speed = this.tileBPM[floor] || baseTileBPM;
            const refBPM = flag2 ? num6 : num5;
            const speedRatio = speed / refBPM;
            const scaledBeatsAhead = beatsAhead * speedRatio;
            const scaledBeatsBehind = beatsBehind * speedRatio;

            // beatsAhead=0 只对 Fade 保留（MCCXVI 需要从 entry 开始淡入）。
            // Assemble/Grow 等在 0 时会把已经生成的砖拉回随机偏移再重播，
            // 表现为“成型轨道闪回/缺一格”，所以直接跳过。
            if (appearType !== 'None' && (scaledBeatsAhead > 0 || appearType === 'Fade')) {
                this.buildAppearKeyframes(floor, appearType, scaledBeatsAhead, bases, pitch);
            }
            // 缺失 trackDisappearAnimation 的事件已把类型设为 None；
            // 因此这里可以应用 behind=0：开头的全局 Shrink 与显式 Fade/0 都需要。
            if (disappearType !== 'None' && floor < this.totalTiles - 1) {
                const nextEntryTime = this.tileStartTimes[floor + 1] ?? 0;
                this.buildDisappearKeyframes(floor, disappearType, scaledBeatsBehind, nextEntryTime, bases, pitch);
            }
        }
    }

    private buildAppearKeyframes(
        floor: number,
        animType: string,
        beatsAhead: number,
        bases: TileBases,
        pitch: number,
    ): void {
        const entryTime = this.tileStartTimes[floor] || 0;
        const bpm = this.tileBPM[floor] || 100;
        const secPerBeat = 60 / bpm;

        const isDropOrRise = animType === 'Drop' || animType === 'Rise';
        const tiles = isDropOrRise ? beatsAhead * 2 : beatsAhead;
        // duration = num / pitch * ...（Drop/Rise = num/pitch*tilesAhead，
        // 其它 = min(num/pitch*0.5, 0.5)）。
        const appearDuration = isDropOrRise
            ? (secPerBeat * beatsAhead) / pitch
            : Math.min((secPerBeat * 0.5) / pitch, 0.5);

        const appearStartTime = Math.max(entryTime - tiles * secPerBeat, 0);
        const appearEndTime = appearStartTime + appearDuration;

        const baseX = bases.posX[floor] ?? 0;
        const baseY = bases.posY[floor] ?? 0;
        const baseRot = bases.rotRad(floor);
        const baseSX = bases.scaleX(floor);
        const baseSY = bases.scaleY(floor);
        const baseOp = bases.opacity(floor);

        const entity = `tile:${floor}`;
        // 出现动画的缓动：Extend/Assemble*/Grow_Spin 的旋转 = OutSine；Grow 的缩放与
        // Drop/Rise 的缩放用默认 OutQuad；Drop/Rise 的位移 = Linear；Fade = Linear。
        const ease = isDropOrRise ? 'Linear.easeNone' : 'Quad.easeOut';
        const sineOut = 'Sine.easeOut';

        switch (animType) {
            case 'Extend': {
                const prevX = floor > 0 ? (bases.posX[floor - 1] ?? baseX) : baseX;
                const prevY = floor > 0 ? (bases.posY[floor - 1] ?? baseY) : baseY;
                // Set initial state at time 0 and appearStartTime without removing
                // subsequent keyframes — MoveTrack keyframes after the appear
                // animation must be preserved (was: instantKeyframe + addTween
                // wiped them out, so MoveTrack never took effect after appear).
                this.addKeyframe(entity, 'positionX', 0, prevX, null);
                this.addKeyframe(entity, 'positionY', 0, prevY, null);
                this.addKeyframe(entity, 'scaleX', 0, 0, null);
                this.addKeyframe(entity, 'scaleY', 0, 0, null);
                this.addKeyframe(entity, 'positionX', appearStartTime, prevX, null);
                this.addKeyframe(entity, 'positionY', appearStartTime, prevY, null);
                this.addKeyframe(entity, 'scaleX', appearStartTime, 0, null);
                this.addKeyframe(entity, 'scaleY', appearStartTime, 0, null);
                this.pushTween(entity, 'positionX', appearStartTime, appearEndTime, baseX, sineOut, baseX);
                this.pushTween(entity, 'positionY', appearStartTime, appearEndTime, baseY, sineOut, baseY);
                this.pushTween(entity, 'scaleX', appearStartTime, appearEndTime, baseSX, sineOut, baseSX);
                this.pushTween(entity, 'scaleY', appearStartTime, appearEndTime, baseSY, sineOut, baseSY);
                break;
            }
            case 'Assemble':
            case 'Assemble_Far': {
                const range = animType === 'Assemble_Far' ? 8 : 4;
                const rotRange = 75;
                const seed = floor * 7919;
                const dx = this.seededRandom(seed) * range * 2 - range;
                const dy = this.seededRandom(seed + 1) * range * 2 - range;
                const dr = (this.seededRandom(seed + 2) * rotRange * 2 - rotRange) * Math.PI / 180;
                this.addKeyframe(entity, 'positionX', 0, baseX + dx, null);
                this.addKeyframe(entity, 'positionY', 0, baseY + dy, null);
                this.addKeyframe(entity, 'rotation', 0, baseRot + dr, null);
                this.addKeyframe(entity, 'positionX', appearStartTime, baseX + dx, null);
                this.addKeyframe(entity, 'positionY', appearStartTime, baseY + dy, null);
                this.addKeyframe(entity, 'rotation', appearStartTime, baseRot + dr, null);
                this.pushTween(entity, 'positionX', appearStartTime, appearEndTime, baseX, sineOut, baseX);
                this.pushTween(entity, 'positionY', appearStartTime, appearEndTime, baseY, sineOut, baseY);
                this.pushTween(entity, 'rotation', appearStartTime, appearEndTime, baseRot, sineOut, baseRot);
                break;
            }
            case 'Grow': {
                this.addKeyframe(entity, 'scaleX', 0, 0, null);
                this.addKeyframe(entity, 'scaleY', 0, 0, null);
                this.addKeyframe(entity, 'scaleX', appearStartTime, 0, null);
                this.addKeyframe(entity, 'scaleY', appearStartTime, 0, null);
                this.pushTween(entity, 'scaleX', appearStartTime, appearEndTime, baseSX, ease, baseSX);
                this.pushTween(entity, 'scaleY', appearStartTime, appearEndTime, baseSY, ease, baseSY);
                break;
            }
            case 'Grow_Spin': {
                this.addKeyframe(entity, 'scaleX', 0, 0, null);
                this.addKeyframe(entity, 'scaleY', 0, 0, null);
                this.addKeyframe(entity, 'rotation', 0, baseRot - Math.PI, null);
                this.addKeyframe(entity, 'scaleX', appearStartTime, 0, null);
                this.addKeyframe(entity, 'scaleY', appearStartTime, 0, null);
                this.addKeyframe(entity, 'rotation', appearStartTime, baseRot - Math.PI, null);
                this.pushTween(entity, 'scaleX', appearStartTime, appearEndTime, baseSX, ease, baseSX);
                this.pushTween(entity, 'scaleY', appearStartTime, appearEndTime, baseSY, ease, baseSY);
                this.pushTween(entity, 'rotation', appearStartTime, appearEndTime, baseRot, sineOut, baseRot);
                break;
            }
            case 'Fade': {
                this.addKeyframe(entity, 'opacity', 0, 0, null);
                this.addKeyframe(entity, 'opacity', appearStartTime, 0, null);
                this.pushTween(entity, 'opacity', appearStartTime, appearEndTime, baseOp, 'Linear', baseOp);
                break;
            }
            case 'Drop': {
                const scaleDur = appearDuration / 8;
                this.addKeyframe(entity, 'positionY', 0, baseY + 8, null);
                this.addKeyframe(entity, 'scaleX', 0, 0, null);
                this.addKeyframe(entity, 'scaleY', 0, 0, null);
                this.addKeyframe(entity, 'positionY', appearStartTime, baseY + 8, null);
                this.addKeyframe(entity, 'scaleX', appearStartTime, 0, null);
                this.addKeyframe(entity, 'scaleY', appearStartTime, 0, null);
                this.pushTween(entity, 'positionY', appearStartTime, appearEndTime, baseY, ease, baseY);
                this.pushTween(entity, 'scaleX', appearStartTime, appearStartTime + scaleDur, baseSX, 'Quad.easeOut', baseSX);
                this.pushTween(entity, 'scaleY', appearStartTime, appearStartTime + scaleDur, baseSY, 'Quad.easeOut', baseSY);
                break;
            }
            case 'Rise': {
                const scaleDur = appearDuration / 8;
                this.addKeyframe(entity, 'positionY', 0, baseY - 8, null);
                this.addKeyframe(entity, 'scaleX', 0, 0, null);
                this.addKeyframe(entity, 'scaleY', 0, 0, null);
                this.addKeyframe(entity, 'positionY', appearStartTime, baseY - 8, null);
                this.addKeyframe(entity, 'scaleX', appearStartTime, 0, null);
                this.addKeyframe(entity, 'scaleY', appearStartTime, 0, null);
                this.pushTween(entity, 'positionY', appearStartTime, appearEndTime, baseY, ease, baseY);
                this.pushTween(entity, 'scaleX', appearStartTime, appearStartTime + scaleDur, baseSX, 'Quad.easeOut', baseSX);
                this.pushTween(entity, 'scaleY', appearStartTime, appearStartTime + scaleDur, baseSY, 'Quad.easeOut', baseSY);
                break;
            }
        }
    }

    private buildDisappearKeyframes(
        floor: number,
        animType: string,
        beatsBehind: number,
        nextEntryTime: number,
        bases: TileBases,
        pitch: number,
    ): void {
        const bpm = this.tileBPM[floor] || 100;
        const secPerBeat = 60 / bpm;
        const disappearStartTime = nextEntryTime + beatsBehind * secPerBeat;
        // SetStartTime：duration = min(num/pitch*0.5, 0.5)
        const disappearDuration = Math.min((secPerBeat * 0.5) / pitch, 0.5);
        const disappearEndTime = disappearStartTime + disappearDuration;

        const baseX = bases.posX[floor] ?? 0;
        const baseY = bases.posY[floor] ?? 0;
        const baseRot = bases.rotRad(floor);
        const baseSX = bases.scaleX(floor);
        const baseSY = bases.scaleY(floor);
        const baseOp = bases.opacity(floor);

        const entity = `tile:${floor}`;
        // 缓动：位移/缩放/旋转 = OutSine；Fade = Linear。
        const sineOut = 'Sine.easeOut';

        switch (animType) {
            case 'Scatter':
            case 'Scatter_Far': {
                const range = animType === 'Scatter_Far' ? 8 : 4;
                const seed = floor * 3571 + 1000;
                const dx = this.seededRandom(seed) * range * 2 - range;
                const dy = this.seededRandom(seed + 1) * range * 2 - range;
                const dr = (this.seededRandom(seed + 2) * 150 - 75) * Math.PI / 180;
                this.pushTween(entity, 'positionX', disappearStartTime, disappearEndTime, baseX + dx, sineOut, baseX);
                this.pushTween(entity, 'positionY', disappearStartTime, disappearEndTime, baseY + dy, sineOut, baseY);
                this.pushTween(entity, 'rotation', disappearStartTime, disappearEndTime, baseRot + dr, sineOut, baseRot);
                break;
            }
            case 'Retract': {
                const nextX = bases.posX[floor + 1] ?? baseX;
                const nextY = bases.posY[floor + 1] ?? baseY;
                this.pushTween(entity, 'positionX', disappearStartTime, disappearEndTime, nextX, sineOut, baseX);
                this.pushTween(entity, 'positionY', disappearStartTime, disappearEndTime, nextY, sineOut, baseY);
                this.pushTween(entity, 'scaleX', disappearStartTime, disappearEndTime, 0, sineOut, baseSX);
                this.pushTween(entity, 'scaleY', disappearStartTime, disappearEndTime, 0, sineOut, baseSY);
                break;
            }
            case 'Shrink': {
                this.pushTween(entity, 'scaleX', disappearStartTime, disappearEndTime, 0, sineOut, baseSX);
                this.pushTween(entity, 'scaleY', disappearStartTime, disappearEndTime, 0, sineOut, baseSY);
                break;
            }
            case 'Shrink_Spin': {
                this.pushTween(entity, 'scaleX', disappearStartTime, disappearEndTime, 0, sineOut, baseSX);
                this.pushTween(entity, 'scaleY', disappearStartTime, disappearEndTime, 0, sineOut, baseSY);
                this.pushTween(entity, 'rotation', disappearStartTime, disappearEndTime, baseRot - Math.PI, sineOut, baseRot);
                break;
            }
            case 'Fade': {
                this.pushTween(entity, 'opacity', disappearStartTime, disappearEndTime, 0, 'Linear', baseOp);
                break;
            }
        }
    }

    private seededRandom(seed: number): number {
        const x = Math.sin(seed * 12.9898 + seed * 78.233) * 43758.5453;
        return x - Math.floor(x);
    }
}
