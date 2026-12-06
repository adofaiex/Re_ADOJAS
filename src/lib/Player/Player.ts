import { Scene, Group, OrthographicCamera, WebGLRenderer, Mesh, Vector3, Texture, BufferGeometry, WebGLRenderTarget, Color, Vector2, DirectionalLight, Float32BufferAttribute, Euler, Material, MeshBasicMaterial, TextureLoader, SRGBColorSpace, NearestFilter, LinearFilter, PlaneGeometry, BufferAttribute, Sprite, SpriteMaterial, RepeatWrapping, ClampToEdgeWrapping, LinearMipmapLinearFilter, VideoTexture, DoubleSide, Raycaster, Intersection } from 'three';
import {WebGPURenderer} from 'three/webgpu';
import { IPlayer, ILevelData, IMusic, TargetFramerateType, RenderScaleType, AntialiasModeType, InputMethodType, InputQueue } from './types';
import { Planet } from './Planet';
import { HitsoundManager, HitsoundType, TimestampGroup, HitsoundSynthStatus } from './HitsoundManager';
import { isCompactTiles, tileCount as tileCountOf, tileAngle, tileAngleOr, tileDirection, tileTwirl, tileActions, TilePositions } from './TileAccess';
import { BloomEffect } from './BloomEffect';
import { FilterManager } from '../Filters';
import { BLOOM_FILTER_ORDER } from '../Filters/FilterCatalog';
import { GENERATED_FILTER_SOURCES } from '../Filters/generated';
import { HallOfMirrors } from '../ScreenEffects/HallOfMirrors';
import { FlashEffect } from './FlashEffect';
import { BlitPass } from './BackdropBlend';
import createTrackMesh, { baseFrustumSizeForShape } from '../Geo/mesh_reserve';
import { EasingFunctions } from './Easing';
import { HTMLAudioMusic, getSharedAudioContext } from './HTMLAudioMusic';
import tileTextureUrl from '@/assets/texture.json';
import floorTopGlowUrl from '@/assets/tile/floor-top-glow.json';
import trackEdgeUrls from '@/assets/tile/track-edge.json';
import { TileColorManager, TileColorConfig, parseHexAlpha } from './TileColorManager';
import { isEnabled, isEventActive } from './EventUtils';
import { loadCompressedTexture } from './TextureCompress';
import { getEasingFunction } from './WasmEasing';
import { CameraController, CameraTimelineEntry } from './CameraController';
import { DecorationManager, DecPlacementType, DecorationRuntimeContext } from './DecorationManager';
import type { DecorationEditorInfo, DecorationEditorPatch } from './DecorationManager';
import { MoveTrackManager } from './MoveTrackManager';
import { PositionTrackManager } from './PositionTrackManager';
import { InstancedMeshManager } from './InstancedMeshManager';
import { TimelineManager } from './TimelineManager';
import { OverlayHUD } from './OverlayHUD';
import { ShakeScreen } from './effects/ShakeScreen';
import { AsyncInputManager } from './AsyncInputManager';
import { WorkerInputManager } from './WorkerInputManager';
import { debugLog } from './DebugLog';
import {
  HitMargin, HitMarginLimit, Difficulty,
  getHitMarginFromErrorMs, isValidHit, getBoundariesInDeg, JudgeConfig,
} from './Judge';
import { JudgmentDisplay } from './JudgmentDisplay';
import { HitErrorMeter } from './HitErrorMeter';
import { HoldRenderer } from './HoldRenderer';
import { MultiPlanetIndicator } from './MultiPlanetIndicator';
import { PlanetRing } from './PlanetRing';
import { getIconTypeIndex, getTwirlTexture, getSetSpeedTexture, IconType, buildIconAtlas, ICON_ATLAS_SIZE, ICON_TYPES, iconScaleForIndex, isDlcEventIconIndex, getPlanetTexture, getTintedPlanetTexture, ensureTintedPlanetTexture, getHoldTexture } from './IconLoader';
import Stats from 'three/examples/jsm/libs/stats.module.js';
import type { Bloom, Flash, RecolorTrack } from 'adofai/event';
import { Level } from 'adofai';
import { HITSOUND_SYNTH_TILE_LIMIT, HUGE_TILE_THRESHOLD, SPATIAL_INDEX_TILE_LIMIT } from '../PerfLimits';
import { getActionIndex } from './ActionIndex';
import type { ActionIndex } from './ActionIndex';

/** 全屏背景（图/视频）相对视口的外扩余量，避免边缘接缝。 */
const BG_OVERSCAN = 1.02;

/**
 * 逐砖 hitsound 表 hsTypeId 的"无"标记。同名的合法 hitsound 只会占用 0..254 的
 * 表下标，所以 255 留作哨兵值。
 */
const HS_NO_TYPE = 255;

/**
 * 砖块辉度（topGlow）总开关。该叠加层随砖一起显隐、且不受轨道透明度影响，行为错误，
 * 故全局禁用（代码保留，置 true 即可恢复；InstancedMeshManager 侧另有 TOP_GLOW_ENABLED 闸门）。
 * 官方语义：玩家经过的砖会叠加一层柔光，alpha = min(floorOpacity*glow/100*0.8, colorAlpha)。
 */
let _tileGlowEnabled = false;

export class Player implements IPlayer {
  private container: HTMLElement | null = null;
  private scene: Scene;
  private camera: OrthographicCamera;
  private renderer!: WebGLRenderer | WebGPURenderer;
  private rendererType: 'webgl' | 'webgpu' = 'webgpu';
  private renderMethod: 'sync' | 'async' = 'sync';
  private showTrail: boolean = false;
  /** 拖尾采样率模式（见 setTrailSampleMode）。 */
  private trailSampleMode: 'fixed' | 'bpm' = 'fixed';
  /** 逐砖坐标（取代每砖一个 [x, y] 小数组；紧凑模式下是唯一的坐标来源）。 */
  private readonly tilePositions: TilePositions = new TilePositions(0);
  private targetFramerate: TargetFramerateType = 'auto';
  private renderScale: RenderScaleType = '1.5';
  /** 抗锯齿模式：auto = 桌面开 / 移动关（tiler GPU 上 MSAA 是带宽大户），on/off 强制。 */
  private antialiasMode: AntialiasModeType = 'auto';

  // updateDecorations 每帧复用的临时对象，避免逐帧分配（options 字面量 + Vector2）。
  private _decRedPos = new Vector2();
  private _decBluePos = new Vector2();
  private _decGreenPos = new Vector2();
  private _decPlayerPos = new Vector2();
  private _decPlanetPositions: NonNullable<DecorationRuntimeContext['planetPositions']> = {
    [DecPlacementType.RedPlanet]: this._decRedPos,
    [DecPlacementType.BluePlanet]: this._decBluePos,
    [DecPlacementType.GreenPlanet]: this._decGreenPos,
  };
  private _decOptions: DecorationRuntimeContext = {
    viewportWidth: 0,
    viewportHeight: 0,
    editorWheelZoom: 1,
    paused: false,
    planetPositions: this._decPlanetPositions,
  };
  private animationId: number | null = null;
  private lastFrameTime: number = 0;
  private frameInterval: number = 0; // milliseconds between frames
  /**
   * 谱面 SetFrameRate 事件的渲染限速（毫秒）。只用来跳过"渲染"，
   * 不跳 updatePlayer —— 判定/球位/时钟仍按真实 delta 推进，
   * 所以是纯视觉降帧，不会让谱面变慢变卡手。
   * 0 = 不限速（事件未开启或已 enabled:false）。
   */
  private frameRateEventInterval: number = 0;
  /** 上一次真正渲染的时刻（ms），SetFrameRate 的限速基准。 */
  private lastFrameRenderTime: number = 0;
  private stats: Stats | null = null;

  // Lightweight per-frame timing breakdown (logged via debugLog every ~2s).
  private _perf: Record<string, number> = {};
  /** 本窗口内各阶段的单帧最大值（区分持续慢 vs 周期卡顿）。 */
  private _perfMax: Record<string, number> = {};
  private _perfSamples: number = 0;
  private _perfLastLog: number = 0;
  /** 上一帧 rAF 时间戳（frameGap 探针）。 */
  private _lastAnimateTime: number = 0;
  private perfAdd(name: string, ms: number): void {
    this._perf[name] = (this._perf[name] ?? 0) + ms;
    if (ms > (this._perfMax[name] ?? 0)) this._perfMax[name] = ms;
  }
  private perfTick(nowMs: number): void {
    this._perfSamples++;
    if (this._perfLastLog === 0) { this._perfLastLog = nowMs; return; }
    if (nowMs - this._perfLastLog < 2000) return;
    // 只按 2 秒归零本窗口的累计值（快照由 __adojasPerf() 读取）；
    // 不再 debugLog 打印，避免刷屏。需要看数值时手动调 __adojasPerf()。
    this._perf = {};
    this._perfMax = {};
    this._perfSamples = 0;
    this._perfLastLog = nowMs;
  }
  
  private levelData: ILevelData;
  private planetRed: Planet | null = null;
  private planetBlue: Planet | null = null;
  /** 全部行星按颜色 id（0..7）缓存；MultiPlanet 时 N>2 会创建额外行星。 */
  private planetsById: (Planet | null)[] = new Array(8).fill(null);
  /** 行星虚线环（按颜色 id 缓存；仅选中星显示）。 */
  private planetRingsById: (PlanetRing | null)[] = new Array(8).fill(null);
  /** 行星虚线环显示开关（设置项）。 */
  private showPlanetRing: boolean = true;
  /** 行星环旋转累计时间与上一帧时刻（不受暂停/seek 影响，只按真实帧推进）。 */
  private _ringLastMs = 0;
  private _ringSpin = 0;
  /** 当前激活的行星颜色 id 列表（默认 [红, 蓝]）。 */
  private activePlanetIds: number[] = [0, 1];
  /** 最近一次应用的行星列表 ref，避免每帧重复增删场景对象。 */
  private _appliedPlanetListRef: number = -1;
  /** 官方行星配色（红/蓝/绿/黄/紫/粉/橙/青）。 */
  private static readonly PLANET_DEFS: { color: number; texture: string | null }[] = [
    { color: 0xff0000, texture: 'DefaultRed' },
    { color: 0x0000ff, texture: 'DefaultBlue' },
    { color: 0x4db300, texture: null },
    { color: 0xffcc00, texture: null },
    { color: 0xb31aff, texture: null },
    { color: 0xff1ab3, texture: null },
    { color: 0xff661a, texture: null },
    { color: 0x1acce6, texture: null },
  ];
  /** 定位用：本帧每颗行星的目标位置。 */
  private _layoutX: Float64Array = new Float64Array(8);
  private _layoutY: Float64Array = new Float64Array(8);
  private currentPivotPosition: { x: number; y: number } = { x: 0, y: 0 };
  /** 长按期间摄像机跟随偏移（滑动圆心 − 砖心）。 */
  private holdSlideOffset: { x: number; y: number } = { x: 0, y: 0 };

  // Tile Management
  private tiles: Map<string, Mesh> = new Map();
  private visibleTiles: Set<string> = new Set();
  /** 上一帧还没建完可见砖：即使相机静止也要继续补，否则永远只显示 256 块。 */
  private _visibleRefreshPending = false;
  private tileVisible: Uint8Array = new Uint8Array(0); // O(1) visibility check, avoids string allocation
  private lastAnimatedCamRotation: number = 0; // cache to skip sprite rotation when camera hasn't turned
  private _tilesWithAnimatedColor: Set<number> | null = null; // tiles needing per-frame color update
  /** 超大静态谱面的全局动画色（Glow/Rainbow…）：所有砖同色，不建 67M 元素 Set。 */
  private _allTilesAnimatedColor = false;
  /** 超大谱面的 Glow/Rainbow 逐帧更新节流（每 2 帧一次，肉眼无差）。 */
  private _animatedColorFrame = 0;
  private _anyTileHasSpriteChild: boolean = false; // fast skip when no tiles have sprites
  private tileLimit: number = 0;

  // Dirty tile tracking: only tiles in this set get their instanced mesh synced.
  // Most tiles are static each frame — this avoids iterating all visible tiles.
  private dirtyTiles: Set<number> = new Set();
  /** 纯实例快路径创建的砖（离开视野时必须 removeTile，否则实例表无限增长）。 */
  private fastTileIndices: Set<number> = new Set();
  // 超大谱面快速实例化路径的临时对象（不建每砖 Mesh）。
  private _fastPos = new Vector3();
  private _fastRot = new Euler();
  private _fastScale = new Vector3(1, 1, 1);
  private _fastDefaultConfig: TileColorConfig | null = null;
  private _fastDefaultColor: { color: string; secondaryColor: string } | null = null;
  private _fastUsesPositionTransform = false;
  /** 被 MoveTrack/PositionTrack 移动过的砖块（原始位置可能不在视野内，需按当前位置单独判定可见性） */
  private _movedTiles: Set<number> = new Set();

  // Spatial indexing for fast visibility checks
  private spatialGrid: Map<number, number[]> = new Map();
  /** 空间网格是否已构建（播放路径不需要网格；编辑/预览首次查询时惰性构建）。 */
  private _spatialGridBuilt = false;
  private spatialGridSize: number = 5; // Grid cell size in world units
  // Hitsound
  private hitsoundManager: HitsoundManager;
  
  // Playback state
  private isPlaying: boolean = false;
  private isPaused: boolean = false;
  private startTime: number = 0;
  private pauseTime: number = 0;
  private elapsedTime: number = 0;
  private musicStartDelay: number = 0; // Music start delay in seconds
  private musicStartOffset: number = 0; // Music start position in seconds (separateCountdownTime → 0)
  private hitsoundStartDelay: number = 0; // Hitsound start delay in seconds
  private musicDelayMs: number = 0;       // 音乐播放延迟补偿（ms，独立于谱面 offset，用于校准音频输出延迟）
  private audioDriftSynced: boolean = false; // whether one-shot audio sync has been applied
  private _musicScheduled: boolean = false;  // whether playScheduled has been issued (once per startPlay)
  
  private currentTileIndex: number = 0;
  /** 砖块辉度（topGlow）：玩家已经过的最新砖块 index。仅播放中生效，-1 = 无。 */
  private _litThroughFloorIndex: number = -1;

  // ── 手动游玩 / 判定 ──────────────────────────────────────────
  private manualMode: boolean = false;          // false = autoplay
  private noFail: boolean = false;              // 不死模式（miss 自动矫正）
  private songPitch: number = 1;                // 歌曲 pitch（默认 1）
  private judgeDifficulty: Difficulty = 'Normal';
  private judgeSpeedTrial: number = 1;
  private judgeHitMarginCounted: number = 60;
  private judgeHitMarginLimit: HitMarginLimit = HitMarginLimit.None;
  private inputQueue: InputQueue = new AsyncInputManager();
  private inputMethod: InputMethodType = 'sync';
  private inputAttached: boolean = false;
  private judgmentDisplay: JudgmentDisplay | null = new JudgmentDisplay();
  private hitErrorMeter: HitErrorMeter | null = null; // 准度条
  /** Hold 长按带：每块 Hold 砖一个 mesh（一次性构建，逐帧只改 uniform）。 */
  private holdRenderers: Map<number, HoldRenderer> = new Map();
  /** MultiPlanet 变多砖的虚线多边形指示器（按砖索引）。 */
  private mpIndicators: Map<number, MultiPlanetIndicator> = new Map();
  /** 指示器顶点上的灰色占位行星贴图（异步染色，解码前先用纯色）。 */
  private mpMarkerTexture: Texture | null = null;
  /** 占位球构建记录（诊断用）：floor → 顶点/贴轨/占位球明细。 */
  private mpMarkerDebug: Map<number, {
    n: number; verts: { x: number; y: number }[]; onTrack: number[]; markers: number[];
  }> = new Map();
  /** Hold 带构建时起点砖的位置（用于跟随起点砖的运行时移动：MoveTrack 时整体平移）。 */
  private holdStartBase: Map<number, { x: number; y: number }> = new Map();
  /** 设置项：是否显示准度条（创建时应用，运行中实时切换）。 */
  private showHitErrorMeter: boolean = true;
  /** 设置项：录制模式（隐藏判定统计等次要 HUD）。 */
  private recordingMode: boolean = false;
  private _judgeLastCorrectedTile: number = -1; // 防重复矫正
  private _judgeHitsoundPlayed: number = -1;    // 防重复 hitsound
  private _manualDead: boolean = false;         // 手动模式下玩家已死亡
  private _consecMisses: number = 0;            // 连续空敲/太慢数（累计达阈值杀）
  private _keysDown: number = 0;                // 手动模式当前按住的键数（down/up 计数，长按判定用）
  private _lastAutoJudgedTile: number = -1;     // 自动播放：已展示判定的砖块
  private countdownText: string = '';           // 倒计时 HUD 文本（3/2/1/GO）
  private _lastCountdownTick: number = -1;      // 已播 sndHat 的 tick 计数
  private _countdownHatBuffer: AudioBuffer | null = null; // 缓存的 hihat 噪声 buffer
  // 从非开头启动（手打选中中间砖块播放）时的预启动倒计时状态
  private preStartHoldMs: number = 0;           // 预启动倒计时剩余时间（ms）
  private preStartHoldTotal: number = 0;        // 预启动倒计时总时长（ms）
  private preStartHatTick: number = -1;         // 预启动倒计时已播 sndHat 的 tick 计数
  private preStartTileIndex: number = -1;       // 起始砖块索引（-1 = 未启用）
  private preStartFrozenMs: number = 0;         // 倒计时数字阶段冻结的 elapsedTime（= 起始时刻，ms）
  private preStartMusicStarted: boolean = false; // GO 阶段是否已启动音乐/打拍音
  private marginCounts: number[] = new Array(12).fill(0); // 各判定等级计数（按 HitMargin 索引）
  private judgeDeadTiles: number = 0;           // 死亡次数（XAcc 权重）
  private deaths: number = 0;                   // 死亡次数（HUD 显示）
  private tileMarginScales: Float32Array = new Float32Array(0);       // 各砖块判定窗口倍率（ScaleMargin 事件）
  private tileHideJudgment: Uint8Array = new Uint8Array(0);            // Hide 事件：隐藏判定文字（逐砖继承）
  private tileHideIcon: Uint8Array = new Uint8Array(0);                // Hide 事件：隐藏砖块图标（逐砖继承）
  /** ScalePlanets：每个行星当前缩放（应用于 Planet.setRadius，拖尾随之缩放）。 */
  private planetScaleApplied: number[] = new Array(8).fill(1);
  private scalePlanetEvents: { start: number; duration: number; target: number; ids: number[]; ease: string }[] = [];
  /** ScaleRadius：每砖轨道半径比例（继承，默认 1）+ 叠加到砖位的累积偏移。 */
  private tileRadiusScale: Float32Array = new Float32Array(0);
  private radiusOffsetX: Float64Array = new Float64Array(0);
  private radiusOffsetY: Float64Array = new Float64Array(0);
  /** 砖位偏移（ScaleRadius/Hold）是否已叠加；防止同一次 copyTo 之后重复叠加。 */
  private _tileOffsetsApplied: boolean = false;
  /** Hold：每砖 holdLength（-1 = 非 hold；>=0 = hold，值为额外圈数；官方 scnGame 1297） */
  private tileHoldLength: Int16Array = new Int16Array(0);
  /** Hold：holdDistance（砖位偏移量，官方 scnGame 618）与 distanceMultiplier（%→比例）。 */
  private tileHoldDistance: Float32Array = new Float32Array(0);
  private tileHoldMult: Float32Array = new Float32Array(0);
  private hitErrorSamples: number[] = [];        // 手打有效命中的按键时机偏移（ms，正=晚/慢，负=早/快）

  // Camera settings
  private zoom: number = 1;
  private zoomMultiplier: number = 1.0;
  private adoZoom: number = 100;
  private cameraPosition: Vector3 = new Vector3(0, 0, 0);
  
  // Interaction state
  private isDragging: boolean = false;
  private previousMousePosition: { x: number; y: number } = { x: 0, y: 0 };
  private mouseDownPos: { x: number; y: number } = { x: 0, y: 0 };
  private raycaster: Raycaster = new Raycaster();
  public selectedTileIndex: number | null = null;
  /** 编辑器装饰模式：开启后点击画布优先选中图片/文字/物件装饰。 */
  public decorationSelectionEnabled = false;
  public selectedDecorationId: string | null = null;
  public onDecorationSelected: ((id: string | null) => void) | null = null;
  /** 装饰 gizmo/panel 正在拖拽：吃掉随后可能落在 Canvas 上的 mouseup/click。 */
  private editorInteractionActive = false;
  private selectionTime: number = 0;
  private _targetCamPos: Vector3 | null = null;
  private initialPinchDistance: number = 0;
  private initialZoom: number = 0;
  
  private boundHandlers: { [key: string]: EventListenerOrEventListenerObject } = {};

  // Overlay HUD (2D canvas, replaces DOM stats)
  public overlayHUD: OverlayHUD | null = null;

  // Stats callback
  private onStatsUpdate: ((stats: { fps: number; time: number; tileIndex: number; tileBPM: ArrayLike<number>; tileStartTimes: ArrayLike<number>; totalTiles: number }) => void) | null = null;
  private frameCount: number = 0;
  private lastTime: number = 0;

  // 手动模式事件回调（UI：otto 表情等）
  private onManualHit: (() => void) | null = null;
  private onManualFail: (() => void) | null = null;
  private onManualCorrect: (() => void) | null = null;

  // Precalculated rotations and timing
  private totalLevelRotation: number = 0;

  private tileStartTimes: Float64Array = new Float64Array(0);

  // Cached resolved absolute directions (angleData with 999s resolved via backtracking)
  private resolvedTileDirections: Float32Array | null = null;
  private tileDurations: Float32Array = new Float32Array(0);
  private tileExtraRotations: Float32Array = new Float32Array(0);
  private tileIsCW: Uint8Array = new Uint8Array(0);
  private tileBPM: Float32Array = new Float32Array(0);
  private tileStartAngle: Float32Array = new Float32Array(0);
  private tileStickToFloors: Uint8Array = new Uint8Array(0); // Whether planet follows each tile
  private tileTotalAngle: Float32Array = new Float32Array(0);
  private tileStartDist: Float32Array = new Float32Array(0);
  private tileEndDist: Float32Array = new Float32Array(0);
  private tileAuto: Uint8Array = new Uint8Array(0);
  /**
   * 每砖行星数量（MultiPlanet 事件逐砖继承；默认 2）。
   * 官方 SetNumPlanets 允许 **2..8**（>3 属"未发布"但可运行），我们同样支持到 8。
   */
  private tileNumPlanets: Uint8Array = new Uint8Array(0);
  /**
   * 每砖"枢轴行星"颜色 id（0红 1蓝 2绿 3黄 4紫 5粉 6橙 7青）：
   * 该砖 → 下一砖的旋转以它为中心（移动星 = 列表里的下一颗）。
   * 由官方 SetNumPlanets 的增/删星规则（在 chosen 索引处插/删）模拟得到。
   */
  private tilePivotPlanetId: Int8Array = new Int8Array(0);
  /** 每砖的行星列表（`planetListTable` 下标）与枢轴在列表中的位置。 */
  private tilePlanetListRef: Int16Array = new Int16Array(0);
  private tilePivotPos: Int8Array = new Int8Array(0);
  /** 去重后的行星列表表（列表 → 颜色 id 数组）。 */
  private planetListTable: number[][] = [];
  // SetPlanetRotation（星球缓速）：逐砖继承的 ease/easeParts/easePartBehavior
  private tilePlanetEase: string[] = [];
  private tilePlanetEaseParts: Float32Array = new Float32Array(0);
  private tilePlanetEaseBehavior: string[] = [];
  private planetEaseDefault: string = 'Linear';
  private planetEasePartsDefault: number = 1;
  private planetEaseBehaviorDefault: string = 'Mirror';
  // Pause 事件的“角度校准”（隐性缓速）：校准偏移（弧度）与缓入时长（秒）
  private tilePauseOffset: Float32Array = new Float32Array(0);
  private tilePauseTweenDuration: Float32Array = new Float32Array(0);
  private tileEvents: Map<number, any[]> = new Map();
  private tileCameraEvents: Map<number, any[]> = new Map();
  private tilePlayHitsoundEvents: Map<number, any[]> = new Map();
  /**
   * Twirl 事件位图。百万砖谱面里 Twirl 往往每砖一条（如 605 万条），
   * 进 tileEvents Map 会变成数百万个 Map 项 + 数组；而它只表示"该砖翻转方向"，
   * 一个 Uint8 位图即可，方向在 calculateCumulativeRotations 中逐砖翻转。
   */
  private twirlAt: Uint8Array = new Uint8Array(0);
  /**
   * 每砖图标相关事件顺序（Twirl / SetSpeed / Hold / MultiPlanet）：
   * 同一块砖上按事件顺序，最先出现的图标获胜。
   */
  private tileIconOrder: Map<number, string[]> = new Map();
  private timelineManager: TimelineManager;

  /**
   * 每砖有效 hitsound，用扁平 TypedArray 表示（type 走字符串表下标，volume 走 f32）。
   *
   * SetHitsound 是逐砖高频事件——1100 万砖的谱面里几乎每砖一条。原先用
   * `Map<number, {type, volume}>` 存，1100 万项要 1.3GB；再加上按 floor 分桶的
   * `tileSetHitsoundEvents`（Map 项 + 每项一个数组）更是 2.4GB。两张 u8+f32 表
   * 只要 55MB。
   *
   * `hsTypeId[i] === HS_NO_TYPE` 表示该砖没有 SetHitsound（用默认音）。
   */
  private hsTypeId: Uint8Array = new Uint8Array(0);
  private hsVolume: Float32Array = new Float32Array(0);
  /** hitsound 字符串表（下标即 hsTypeId 的取值），按需增长以容纳非枚举名字。 */
  private hsTypeTable: HitsoundType[] = [];
  private hsTypeIndex: Map<string, number> = new Map();
  /**
   * hitsoundAt() 返回的复用对象。两个调用点都只读 `.type` / `.volume` 并立刻
   * 拷进新对象，不持有引用——所以逐砖复用同一个对象即可，避免百万级分配。
   */
  private hsScratch: { type: HitsoundType; volume: number } = { type: 'Kick', volume: 100 };

  // 拖尾完全由时间轴 seek 计算（对窗口内每个采样时刻求球坐标再连线），
  // 不缓存砖块逐帧位置、也不做头部对齐。下面这份逐帧球位置仅作极端兜底。

  // 逐帧球位置历史（环形缓冲）
  private static readonly TRAIL_HIST_MAX = 256;
  /** 每颗行星（按颜色 id）逐帧位置历史；MultiPlanet 段拖尾直接用真实轨迹。 */
  private _trailHistById: (Float64Array | null)[] = new Array(8).fill(null);
  /** 每颗行星开始记录历史的 head（-1 = 未激活）。 */
  private _trailHistStart: number[] = new Array(8).fill(-1);
  private _trailHistTime: Float64Array = new Float64Array(Player.TRAIL_HIST_MAX);
  private _trailHistHead: number = 0;
  private _trailHistCount: number = 0;
  /** 上一帧的 level 时间（拖尾诊断用，算实际帧间隔）。 */
  private _lastTrailFrameMs: number = -1;

  // Camera Controller
  private cameraController: CameraController;
  
  // Tile Color Manager
  private tileColorManager: TileColorManager;
  
  // Decoration Manager
  private decorationManager: DecorationManager | null = null;
  /** 装饰物是否已完成创建与时间轴构建（延迟加载时为 false） */
  private _decorationsBuilt = false;

  // MoveTrack Manager
  private moveTrackManager: MoveTrackManager | null = null;

  // PositionTrack Manager
  private positionTrackManager: PositionTrackManager | null = null;
  private instancedMeshManager: InstancedMeshManager | null = null;
  private isEditorMode: boolean = false; // Whether we're in editor preview mode

  // Bloom Effect
  private bloomEffect: BloomEffect | null = null;
  /** SetFilter 后处理；实现全部在 src/lib/Filters，不混入 Player。 */
  private filterManager: FilterManager | null = null;
  /** plane="Background" 的后处理链（仅作用于背景图/背景装饰，不遮挡轨道与球）。 */
  private bgFilterManager: FilterManager | null = null;
  /** HallOfMirrors 屏幕效果；实现全部在 src/lib/ScreenEffects。 */
  private hallOfMirrors: HallOfMirrors | null = null;
  private homEnabled = false;
  private homEverUsed = false;
  private bloomEnabled: boolean = false;
  private bloomThreshold: number = 50;
  private bloomIntensity: number = 100;
  private bloomColor: string = 'ffffff';
  private bloomTween: {
    startTime: number;
    duration: number;
    ease: string;
    startThreshold: number;
    targetThreshold: number;
    startIntensity: number;
    targetIntensity: number;
    startColor: [number, number, number];
    targetColor: [number, number, number];
  } | null = null;
  
  // Flash Effect
  private flashEffect: FlashEffect | null = null;

  // Shake Screen Effect
  private shakeScreen: ShakeScreen | null = null;
  
  // Custom Background (SetCustomBG event)
  private customBGMesh: Mesh | null = null;
  /** 上次按相机 zoom 重算视频背景尺寸时的 zoom（避免每帧重算）。 */
  private lastVideoSizeZoom: number = -1;
  private customBGTexture: Texture | null = null;
  private customBGImages: Map<string, string> = new Map(); // filename -> URL
  /** 最近一次 CustomBackground 事件（图片后到/手动载入时重放用） */
  private _lastCustomBGEvent: any = null;
  
  // Shared Renderer Resources
  private geometryCache: Map<string, BufferGeometry> = new Map();
  private maxCachedTiles: number = 2000; // Only keep this many meshes in memory
  /**
   * 播放时"可见索引窗口"（砖数）：只渲染 currentTileIndex ± 该值的砖。
   * 路径自我重叠的谱面（同一片区域反复绕）里，网格单元会堆几万块历史砖；
   * 旧圈数的砖要么已被越过、要么与当前路径视觉重叠，跳过可把每帧工作量有界化。
   * 编辑/预览模式下不启用（Infinity），保证任意 seek 都能看到轨道。
   */
  private static readonly VISIBLE_INDEX_WINDOW = 4096;
  /** 超大谱面（直线段可能同时有上万块砖）放宽索引窗口；仍有上限避免重叠谱面爆炸。 */
  private static readonly HUGE_VISIBLE_INDEX_WINDOW = 32768;
  /** 每帧最多新建多少块砖的 mesh（超出顺延到下一帧；高速段肉眼不可见）。 */
  private static readonly MAX_NEW_TILES_PER_FRAME = 256;
  /** 实例化模式（大物量）下每帧的硬上限；实际还受 8ms 时间预算约束。 */
  private static readonly MAX_NEW_TILES_PER_FRAME_INSTANCED = 8192;
  /** 上次执行砖缓存清理的时间戳（限流用；超高速段不必每帧清理）。 */
  private _lastTileCacheCleanup: number = 0;
  /** 实例化模式下所有砖共用的隐藏材质（砖 mesh 本身不渲染，只作状态载体/编辑器拾取）。 */
  private instancedTileMaterial: MeshBasicMaterial | null = null;

  // Video Background
  private videoElement: HTMLVideoElement | null = null;
  private videoTexture: Texture | null = null;
  private videoMesh: Mesh | null = null;
  private videoOffset: number = 0; // ms

  // Render target for post-processing
  private renderTarget: WebGLRenderTarget | null = null;
  /** Overlay/SoftLight 装饰的 backdrop pass：主场景先渲染到这里，再单独叠这些装饰。 */
  private backdropRT: WebGLRenderTarget | null = null;
  private blitPass: BlitPass | null = null;
  private blitCamera: OrthographicCamera | null = null;
  /** 背景层独立 pass：背景图/视频 + depth>=0 装饰先合成，再画主场景。 */
  private backgroundBaseScene: Scene = new Scene();
  private backgroundBaseGroup: Group = new Group();
  private backgroundBaseRT: WebGLRenderTarget | null = null;
  private backgroundFinalRT: WebGLRenderTarget | null = null;
  private backgroundFilteredRT: WebGLRenderTarget | null = null;
  private backgroundPassEnabled = false;
  private _drawBufSize: Vector2 = new Vector2();

  // Renderer state
  private isRestoringContext: boolean = false;
  private webgpuSupported: boolean | null = null; // null = not checked, true = supported, false = not supported
  private rendererInitialized: boolean = false;

  private music: IMusic = new HTMLAudioMusic();

  private readonly actionIndex: ActionIndex;
  /** 超大谱面：跳过若干"每砖都要跑一遍"但随后会被 PositionTrackManager 覆盖的计算。 */
  private readonly isHugeLevel: boolean;

  constructor(levelData: Level, rendererType: 'webgl' | 'webgpu' = 'webgpu', opts?: { deferDecorations?: boolean }) {
    this.rendererType = rendererType;
    this.levelData = levelData;
    const __perfTiles = levelData.tiles?.length ?? 0;
    this.isHugeLevel = __perfTiles > HUGE_TILE_THRESHOLD;
    const __perfT0 = performance.now();
    const __perfMark = (label: string): void => {
      if (__perfTiles > HUGE_TILE_THRESHOLD) {
        console.log(`[Player:load] ${label} +${Math.round(performance.now() - __perfT0)}ms`);
      }
    };
    __perfMark('start');
    // 所有 handler 共用一次 actions 扫描结果（类型 -> Uint32Array 索引）。
    this.actionIndex = getActionIndex(levelData);
    __perfMark('actionIndex');

    // Song pitch drives camera follow speed and judging (settings.pitch is percent).
    if (levelData.settings?.pitch !== undefined) {
      this.songPitch = Math.max(0.1, levelData.settings.pitch / 100);
    }

    // Convert pathData to tiles if needed
    this.convertPathDataToTiles();

    // Initialize camera from settings
    this.cameraController = new CameraController(levelData, [], [], this.tilePositions);
    this.cameraController.resetCameraState();
    
    // Initialize tile color manager
    this.tileColorManager = new TileColorManager(levelData);
    __perfMark('tileColorManager');

    // Calculate basic tile positions (without PositionTrack) first
    // This is needed because we skipped ADOFAI-JS's calculateTilePosition()
    // 超大谱面跳过：PositionTrackManager.computeTransforms 稍后会一次性写入
    // 最终位置（含 base + 事件），这里再算一遍 base 纯属重复 67M 循环。
    if (!this.isHugeLevel) this.calculateBasicTilePositions();
    __perfMark('basicPositions');

    // 解析 ScaleMargin 事件：判定窗口倍率（floor.marginScale = scale/100，从事件 floor 起继承）
    this.buildTileMarginScales();
    // 解析 Hide 事件：隐藏判定/图标（继承态；官方 scnGame 718-720）
    this.buildHideFlags();
    // 解析 ScaleRadius 事件：轨道半径比例（继承态；官方 scnGame 1294/1380）
    this.buildTileRadiusScales();
    // 解析 Hold 事件：每砖 holdLength（官方 scnGame 1297）
    this.buildHoldLengths();
    __perfMark('tileFlags');

    // Initialize position track manager
    this.positionTrackManager = new PositionTrackManager(levelData);

    // Parse actions if available
    if (this.levelData.actions) {
      const tileCount = this.levelData.tiles?.length ?? 0;
      this.twirlAt = new Uint8Array(tileCount);
      // 逐砖 hitsound 表：只有谱面真的含 SetHitsound 时才分配。
      // 67M 砖的谱面若没有该事件，两份表（67MB+268MB）完全是常量。
      const hasSetHitsound = this.actionIndex.hasType('SetHitsound');
      if (hasSetHitsound) {
        this.hsTypeId = new Uint8Array(tileCount).fill(HS_NO_TYPE);
        this.hsVolume = new Float32Array(tileCount);
      } else {
        this.hsTypeId = new Uint8Array(0);
        this.hsVolume = new Float32Array(0);
      }
      const compactTilesForTwirl = isCompactTiles(this.levelData.tiles);
      if (compactTilesForTwirl) {
        // 紧凑模式：库已把 Twirl 事件剥离（省几百 MB），方向信息在 store.twirl 差分里。
        // bit0 = 该砖有 Twirl（显示图标）；bit1 = 净翻转奇数次（实际改变方向）。
        const t = this.levelData.tiles;
        for (let i = 0; i < this.twirlAt.length; i++) {
          const cur = t.getTwirl(i);
          const prev = i > 0 ? t.getTwirl(i - 1) : 0;
          const delta = cur - prev;
          if (delta > 0) this.twirlAt[i] = 1 | ((delta & 1) ? 2 : 0);
        }
      }
      this.levelData.actions.forEach(action => {
        const floor = action.floor;
        // 图标优先级顺序：需要 Twirl（它不进 tileEvents），所以在这里按文件顺序单独记一份。
        if (typeof floor === 'number' && floor >= 0 && isEventActive(action) &&
            (action.eventType === 'Twirl' || action.eventType === 'SetSpeed' ||
             action.eventType === 'Hold' || action.eventType === 'MultiPlanet')) {
            let order = this.tileIconOrder.get(floor);
            if (!order) { order = []; this.tileIconOrder.set(floor, order); }
            order.push(action.eventType);
        }
        if (action.eventType === 'MoveCamera') {
            if (!this.tileCameraEvents.has(floor)) {
                this.tileCameraEvents.set(floor, []);
            }
            this.tileCameraEvents.get(floor)!.push(action);
        } else if (action.eventType === 'Twirl') {
            // 对象模式：每个 Twirl 事件翻转一次方向（bit1 异或），并标记图标。
            // 紧凑模式的事件已被库剥离，这里跳过（上面差分已填好）。
            if (!compactTilesForTwirl && floor >= 0 && floor < this.twirlAt.length) {
                this.twirlAt[floor] = (this.twirlAt[floor] | 1) ^ 2;
            }
        } else if (action.eventType === 'MoveTrack') {
            // handled by TimelineManager during build
        } else if (action.eventType === 'SetHitsound') {
            // 直接落进逐砖表；同一 floor 出现多次时后写的覆盖先写的（与原先 Map 行为一致）。
            if (floor >= 0 && floor < this.hsTypeId.length) {
                const hsType = (action.hitsound || 'ReverbClack') as HitsoundType;
                this.hsTypeId[floor] = this.hitsoundTypeId(hsType);
                this.hsVolume[floor] = action.hitsoundVolume != null ? action.hitsoundVolume : 100;
            }
        } else if (action.eventType === 'PlayHitsound') {
            if (!this.tilePlayHitsoundEvents.has(floor)) {
                this.tilePlayHitsoundEvents.set(floor, []);
            }
            this.tilePlayHitsoundEvents.get(floor)!.push(action);
        } else {
            if (!this.tileEvents.has(floor)) {
                this.tileEvents.set(floor, []);
            }
            this.tileEvents.get(floor)!.push(action);
        }
      });
    }

    __perfMark('actionsLoop');

    // SetPlanetRotation：解析逐砖继承的星球旋转缓速（ease/easeParts/easePartBehavior）
    this.buildTilePlanetEase();
    __perfMark('planetEase');

    // Initialize HitsoundManager
    // Default type is used as fallback when no per-tile override exists
    const rawHitsound = this.levelData.settings?.hitsound;
    const defaultHitsoundType = (!rawHitsound || rawHitsound === 'None' ? 'Kick' : rawHitsound) as HitsoundType;
    console.log('[Player] Initializing HitsoundManager, default type:', defaultHitsoundType);
    this.hitsoundManager = new HitsoundManager(defaultHitsoundType, 100);
    __perfMark('hitsoundManager');

    // Initialize Three.js components
    this.scene = new Scene();
    this.backgroundBaseGroup.name = 'BackgroundBaseGroup';
    this.backgroundBaseScene.add(this.backgroundBaseGroup);
    this.judgmentDisplay?.setScene(this.scene);

    // Initialize InstancedMeshManager
    this.instancedMeshManager = new InstancedMeshManager(
      this.scene,
      (shapeKey: string) => this.generateGeometryFromShapeKey(shapeKey),
      true // Enable instancing
    );
    __perfMark('instancedManager');

    // Load tile texture overlay (used for Standard track style)
    this.loadTileTexture();

    // Initialize icon atlas for UV-based floor icons
    buildIconAtlas().then(atlas => {
        if (this.instancedMeshManager) {
            // 图标尺寸保持 0.44；新增事件图标通过逐实例 iIconScale 放大（1.5×）
            this.instancedMeshManager.setIconAtlas(atlas, ICON_TYPES.length, 0.44);
        }
    }).catch(e => console.warn('[Player] Icon atlas build failed:', e));
    __perfMark('textures');

    // Set background color from level settings
    const bgColor = this.levelData.settings?.backgroundColor || '000000';
    this.scene.background = new Color(this.formatHexColor(bgColor));

    // ADOUAC ScreenTimeline.UsesHallOfMirrors：谱面里只要出现（启用的）HOM 事件，
    // 从第一帧起就要持续 CaptureHistory，不能等到事件真正生效才开始存。
    this.homEverUsed = this.actionIndex.hasActive('HallOfMirrors');
    
    // Initialize video settings
    this.videoOffset = this.levelData.settings?.vidOffset || 0;

    // Append extra tile at the end
    this.appendExtraTile();
    __perfMark('appendExtra');

    // Re-initialize position track manager with updated tiles (including extra tile)
    this.positionTrackManager = new PositionTrackManager(levelData);
    __perfMark('ptmConstruct');

    // Update levelData.tiles with final positions (including PositionTrack offsets).
    // 紧凑版：结果在 typed array 里，原地写回 tile.position，避免 100 万级 Map/Vector。
    this.positionTrackManager.computeTransforms(this.isEditorMode);
    __perfMark('ptmCompute');
    this.positionTrackManager.copyTo(this.tilePositions);
    this._tileOffsetsApplied = false;
    if (!isCompactTiles(this.levelData.tiles)) {
      this.positionTrackManager.applyPositionsToTiles(this.levelData.tiles);
    }
    __perfMark('positionTrack');

    // Initialize tile colors from settings (now after appendExtraTile)
    this.tileColorManager.initTileColors();
    __perfMark('initTileColors');
    if (this.tileColorManager.isHugeMode()) {
      this._fastDefaultConfig = this.tileColorManager.getDefaultRecolorConfig();
      this._fastDefaultColor = this.tileColorManager.getTileColor(0) ?? null;
    }
    this.actionIndex.forEach('PositionTrack', (a) => {
      if (a.rotation !== undefined && a.rotation !== null) this._fastUsesPositionTransform = true;
      if (a.scale !== undefined && a.scale !== null) this._fastUsesPositionTransform = true;
      if (a.opacity !== undefined && a.opacity !== null) this._fastUsesPositionTransform = true;
      if (a.stickToFloors !== undefined) this._fastUsesPositionTransform = true;
    });

    // Pre-compute which tiles have animated color types (avoids visibleTiles iteration)
    this._tilesWithAnimatedColor = new Set<number>();
    this._allTilesAnimatedColor = false;
    const animConfigs = this.tileColorManager.getTileRecolorConfigs();
    const defaultAnimatedCfg = this.tileColorManager.getDefaultRecolorConfig();
    if (this.tileColorManager.isHugeMode() && defaultAnimatedCfg &&
        ['Glow', 'Blink', 'Rainbow', 'Volume'].includes(defaultAnimatedCfg.trackColorType)) {
      // 67M 砖逐个 Set.add 会直接触发 "Set maximum size exceeded"。
      this._allTilesAnimatedColor = true;
    } else {
      for (let i = 0; i < animConfigs.length; i++) {
        const c = animConfigs[i];
        if (c && ['Glow', 'Blink', 'Rainbow', 'Volume'].includes(c.trackColorType)) {
          this._tilesWithAnimatedColor.add(i);
        }
      }
    }

    // Calculate cumulative rotations
    this.calculateCumulativeRotations();
    __perfMark('cumulative');
    // Pause 角度校准必须在 calculateCumulativeRotations 之后：
    // buildPauseTweens 要读 tileStartAngle / tileTotalAngle / tileIsCW / tileBPM，
    // 之前提前调用时这些数组还都是空的，算出的回正量全是 0（表现为球不校准/偏角）。
    this.buildPauseTweens();
    // ScalePlanets（时间轴）：预计算事件列表（需要 tileStartTimes / tileBPM）
    this.buildScalePlanetEvents();
    // ScaleRadius：把累积偏移叠加到砖位（需要 entryangle = tileStartAngle）
    this.applyRadiusScaleOffsets();
    // Hold：为每块 Hold 砖建长按带（一次性；进度逐帧改 uniform）
    this.buildHoldRenderers();
    // MultiPlanet：为球数变多的砖建流动虚线多边形（到达后淡出）
    this.buildMultiPlanetIndicators();
    __perfMark('eventBuilders');
    // 顶点灰色占位行星用灰色染色的行星贴图；解码完成后重建指示器换上贴图
    void ensureTintedPlanetTexture(0x808080).then((tex) => {
      if (!this.levelData) return;
      this.mpMarkerTexture = tex;
      this.buildMultiPlanetIndicators();
    });

    // 基础值访问器：位置直接引用 PositionTrackManager 的 typed array；
    // 旋转/缩放/透明度按需读取 —— 不再按砖构造 Vector2[] base 数组。
    const bases = this.positionTrackManager.getBases();

    // Initialize Timeline Manager (unified timelines for all event types)
    // 事件时间轴与判定/打拍音/球共用 tileStartTimes（timeInLevel 时间线），完全同步：
    // tile0 事件在球走弧起点（timeInLevel 0）触发，tile1 事件与打拍音同时。
    this.timelineManager = new TimelineManager(
      this.levelData.actions || [],
      this.tileStartTimes,
      this.tileBPM,
      bases,
      this.levelData.tiles.length,
      this.levelData.settings,
      this.actionIndex,
    );
    __perfMark('timeline');

    // Update camera controller with calculated values
    this.cameraController = new CameraController(levelData, this.tileStartTimes, this.tileBPM, this.tilePositions);
    this.cameraController.resetCameraState();
    
    // Build Camera Timeline from repeat-expanded events
    const expandedCamera = this.timelineManager.cameraEvents.map(e => ({
        time: e.time,
        event: { ...e.event, floor: e.floor, angleOffset: e.angleOffset },
    }));
    this.cameraController.loadCameraTimeline(expandedCamera);

    // Initialize Decoration Manager
    this.decorationManager = new DecorationManager(
      this.scene,
      this.levelData,
      this.tileStartTimes,
      this.tileBPM,
      this.tilePositions
    );
    __perfMark('decorationManager');
    // Object(Floor) 装饰的颜色类型/脉冲复用主 TileColorManager 的颜色模型
    this.decorationManager.tileColorManager = this.tileColorManager;
    // Object(Floor) 的旋转图标（Swirl/Twirl）朝向复用普通砖的图标逻辑
    this.decorationManager.tileTwirlIconInfoProvider = (floor: number) => this.getTileTwirlIconInfo(floor);
    // Overlay/SoftLight 需要采样背景，走独立的 backdrop pass（仅 WebGL 路径支持）
    this.decorationManager.backdropBlendEnabled = (this.rendererType === 'webgl');

    // 装饰检查（我们版 UnityExplorer，控制台可用）：
    //   __adojasDeco()                     → 当前可见装饰的状态快照
    //   __adojasDeco({visibleOnly:false})  → 全部装饰
    //   __adojasDecoFind('tag 名')         → 按任意字段过滤（tag/图片名/id…），全部装饰里找
    (window as any).__adojasDeco = (opts?: any) =>
        this.decorationManager?.debugSnapshot(opts) ?? [];
    (window as any).__adojasDecoFind = (needle: string) =>
        (this.decorationManager?.debugSnapshot({ visibleOnly: false, limit: 100000 }) ?? [])
            .filter(x => JSON.stringify(x).includes(needle));
    // 砖块检查：__adojasTileInfo(index?) → 该砖当前时刻的样式/颜色/辉度（省略 index 取当前砖）
    //   用来一锤定音确认"灰填充"到底是 NeonLight(halfColor) 还是 Neon(应黑) —— 或辉光造成。
    (window as any).__adojasTileInfo = (index?: number) => {
        const i = index ?? this.currentTileIndex;
        const inst = this.instancedMeshManager?.getTileInstance(i) as any;
        return {
            index: i,
            currentTileIndex: this.currentTileIndex,
            isPlaying: this.isPlaying,
            litThroughFloorIndex: this._litThroughFloorIndex,
            lit: i <= this._litThroughFloorIndex,
            glow: this.computeTileGlow(i, i <= this._litThroughFloorIndex),
            tileGlowEnabled: _tileGlowEnabled,
            recolorConfig: this.tileColorManager?.getTileRecolorConfig(i) ?? null,
            tileColor: this.tileColorManager?.getTileColor(i) ?? null,
            instanced: inst ? {
                shapeKey: inst.shapeKey,
                fill: '#' + inst.color.getHexString(),
                border: '#' + inst.bgColor.getHexString(),
                opacity: inst.opacity,
                texSeed: inst.texSeed,
                glow: inst.glow,
                visible: inst.visible,
            } : null,
            // 样式渐变条现场状态（是否生效 / 取色基 / 是否与轨道色一致）
            style: inst ? this.instancedMeshManager?.debugShapeStyle(inst.shapeKey) ?? null : null,
        };
    };
    // 砖块动画探针：__adojasTileAnim(floor)
    //   → 该砖 entryTime、时间轴关键帧、附近事件，以及入场前后的采样值。
    //   用来区分"出现窗口本身就晚"和"MoveTrack 覆盖了出现动画"。
    (window as any).__adojasTileAnim = (floor?: number) => {
        const tm: any = this.timelineManager;
        if (!tm) return null;
        const i = floor ?? this.currentTileIndex;
        const entry = this.tileStartTimes[i] ?? 0;

        const props = ['opacity', 'scaleX', 'scaleY', 'positionX', 'positionY', 'rotation'];
        const keyframes: Record<string, string> = {};
        const lo = entry - 16;
        const hi = entry + 8;
        for (const p of props) {
            const kfs = tm.timelines?.get(`tile:${i}`)?.get(p) as any[] | undefined;
            if (kfs && kfs.length) {
                const near = kfs.filter((k: any) => k.time >= lo && k.time <= hi);
                keyframes[p] = `${near.length}/${kfs.length} in [${lo.toFixed(2)}, ${hi.toFixed(2)}]: ` +
                    near
                        .map((k: any) => `${Number(k.time).toFixed(3)}@${Number(k.value).toFixed(4)}${k.ease ? '/' + k.ease : ''}`)
                        .join(' | ');
            }
        }

        const offsets = [-1, -0.5, -0.25, 0, 0.1, 0.25, 0.5, 1, 2, 4, 6, 8];
        const samples = offsets.map((dt) => {
            const t = entry + dt;
            return {
                t: Number(t.toFixed(3)),
                dt,
                opacity: tm.sample(`tile:${i}`, 'opacity', t),
                scaleX: tm.sample(`tile:${i}`, 'scaleX', t),
                scaleY: tm.sample(`tile:${i}`, 'scaleY', t),
                x: tm.sample(`tile:${i}`, 'positionX', t),
                y: tm.sample(`tile:${i}`, 'positionY', t),
                rot: tm.sample(`tile:${i}`, 'rotation', t),
            };
        });

        const actions = (this.levelData?.actions ?? []) as any[];
        const recentAT = actions
            .filter((a) => a?.eventType === 'AnimateTrack' && typeof a.floor === 'number' && a.floor <= i)
            .slice(-6);
        const nearby = actions.filter((a) =>
            typeof a.floor === 'number' &&
            a.floor >= i - 32 && a.floor <= i + 8 &&
            (a.eventType === 'MoveTrack' || a.eventType === 'SetSpeed')
        );
        const events = [...recentAT, ...nearby]
            .sort((a, b) => a.floor - b.floor)
            .map((a) => ({
                floor: a.floor,
                id: a.id,
                eventType: a.eventType,
                active: a.active,
                disabled: a.disabled,
                startTile: a.startTile,
                endTile: a.endTile,
                gapLength: a.gapLength,
                ease: a.ease,
                trackAnimation: a.trackAnimation,
                trackDisappearAnimation: a.trackDisappearAnimation,
                beatsAhead: a.beatsAhead,
                beatsBehind: a.beatsBehind,
                duration: a.duration,
                positionOffset: a.positionOffset,
                rotationOffset: a.rotationOffset,
                scale: a.scale,
                opacity: a.opacity,
                easing: a.easing,
            }));

        return {
            floor: i,
            entryTime: Number(entry.toFixed(3)),
            bpm: this.tileBPM[i] ?? null,
            keyframes,
            events,
            samples,
        };
    };
    // AnimateTrack 总览：__adojasAT() → 全局设置 + 所有 AnimateTrack 的字段。
    // 用来确认 beatsAhead/beatsBehind 是显式写死，还是缺省后继承。
    (window as any).__adojasAT = () => {
        const s = this.levelData?.settings ?? {};
        const actions = (this.levelData?.actions ?? []) as any[];
        return {
            settings: {
                trackAnimation: s.trackAnimation,
                trackDisappearAnimation: s.trackDisappearAnimation,
                beatsAhead: s.beatsAhead,
                beatsBehind: s.beatsBehind,
            },
            events: actions
                .filter((a) => a?.eventType === 'AnimateTrack')
                .map((a) => ({
                    floor: a.floor,
                    id: a.id,
                    trackAnimation: a.trackAnimation,
                    beatsAhead: a.beatsAhead,
                    trackDisappearAnimation: a.trackDisappearAnimation,
                    beatsBehind: a.beatsBehind,
                    disabled: a.disabled,
                })),
        };
    };
    // 运行期开关/查询：__adojasBloom(false) 关泛光；__adojasBloom() 查询当前 bloom 参数。
    (window as any).__adojasBloom = (on?: boolean) => {
        if (on !== undefined) {
            this.bloomEnabled = on;
            this.bloomEffect?.setEnabled(on);
        }
        return {
            enabled: this.bloomEnabled,
            threshold: this.bloomThreshold,
            intensity: this.bloomIntensity,
            color: this.bloomColor,
            mediumAmount: this.bloomEffect?.getMediumAmount?.() ?? null,
        };
    };
    // Bloom 强度定标：__adojasBloomAmount(0.28) → 改 VideoBloom.MediumAmount。
    // 合成 = 原图 + tint × mediumBloom × (0.5 × intensity/100 × MediumAmount)；
    // 默认 MediumAmount = 0.28。
    (window as any).__adojasBloomAmount = (amount?: number) => {
        if (typeof amount === 'number' && Number.isFinite(amount)) this.bloomEffect?.setMediumAmount?.(amount);
        return this.bloomEffect?.getMediumAmount?.() ?? null;
    };
    // 贴图预算查询：__adojasTexBudget() → 本关装饰贴图的最大边长（<2048 说明被降采样，
    // 高对比剪影的边缘会出现锯齿；锯齿程度随该值变小而变明显）。
    (window as any).__adojasTexBudget = () => {
        const store = (this.decorationManager as any)?.textures;
        return {
            maxDim: store?.maxDim ?? null,
            maxAllowed: 2048,
            note: 'maxDim < 2048 表示贴图被降采样（保显存）。预算常量在 src/lib/Player/DecorationTextures.ts。',
        };
    };
    // Flash 探针：__adojasFlash() → 两条 plane（FG/BG）的过渡状态与材质实际色/透明度。
    // 判定"屏幕全白"：看 bg.active/材料 opacity 是否停在起始的 100% 白。
    (window as any).__adojasFlash = () => this.flashEffect?.debugSnapshot?.() ?? null;
    // 滤镜调试：__adojasFilter('Grayscale', 100, 0) / __adojasFilterState()
    (window as any).__adojasFilter = (
        filter: string = 'Grayscale',
        intensity: number = 100,
        duration: number = 0,
        enabled: boolean = true,
    ) => {
        const now = this.elapsedTime / 1000;
        this.filterManager?.handleEvent(
            { eventType: 'SetFilter', filter, intensity, duration, enabled, ease: 'Linear' },
            now,
            0.1,
        );
        this.filterManager?.update(now);
        return this.filterManager?.debugSnapshot?.() ?? null;
    };
    (window as any).__adojasFilterState = () => this.filterManager?.debugSnapshot?.() ?? null;
    (window as any).__adojasFilterInfo = (name: string) => this.filterManager?.resolveFilterInfo?.(name) ?? null;
    // 编译探针：验证 ADOUAC HLSL 自动生成的 GLSL 是否全部能被 WebGL2 接受。
    (window as any).__adojasCompileGeneratedFilters = () => {
      if (this.rendererType !== 'webgl' || !this.renderer) return { error: 'not webgl' };
      const gl = (this.renderer as WebGLRenderer).getContext();
      const errors: Array<{ name: string; log: string; line?: number; at?: string }> = [];
      let ok = 0;
      const names = Object.keys(GENERATED_FILTER_SOURCES);
      for (const name of names) {
        const sh = gl.createShader(gl.FRAGMENT_SHADER);
        if (!sh) { errors.push({ name, log: 'createShader failed' }); continue; }
        gl.shaderSource(sh, '#version 300 es\n' + GENERATED_FILTER_SOURCES[name]);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          const log = gl.getShaderInfoLog(sh) ?? '';
          const line = Number(log.match(/0:(\d+):/)?.[1] ?? 0);
          const at = line > 0 ? (GENERATED_FILTER_SOURCES[name].split('\n')[line - 2] ?? '') : '';
          errors.push({ name, log, line, at });
        } else ok++;
        gl.deleteShader(sh);
      }
      return { total: names.length, ok, errors: errors.slice(0, 30) };
    };
    // 全局滤镜 wet/dry 强度：__adojasFilterScale(0.3) / __adojasFilterScale()
    (window as any).__adojasFilterScale = (scale?: number) => {
        if (scale !== undefined) this.filterManager?.setEffectScale(scale);
        return this.filterManager?.effectScale ?? null;
    };
    // 打拍音探针：__adojasHitsound() → 分块模式/缓存/活跃音源/最近各块峰值。
    (window as any).__adojasHitsound = () => this.hitsoundManager?.debugSnapshot?.() ?? null;
    // MultiPlanet 探针：
    //   __adojasMultiPlanet()      → 全谱统计（各 N 的砖数 + 所有 MultiPlanet 事件）
    //   __adojasMultiPlanet(i)     → 第 i 砖的 { numPlanets, pivotPlanetId, pivotPos, ids }
    (window as any).__adojasMultiPlanet = (i?: number) => {
      if (typeof i === 'number') {
        const ref = this.tilePlanetListRef[i] ?? -1;
        return {
          numPlanets: this.tileNumPlanets[i] ?? 0,
          pivotPlanetId: this.tilePivotPlanetId[i] ?? -1,
          pivotPos: this.tilePivotPos[i] ?? -1,
          listRef: ref,
          ids: ref >= 0 && ref < this.planetListTable.length ? this.planetListTable[ref] : null,
        };
      }
      const counts: Record<number, number> = {};
      for (let k = 0; k < this.tileNumPlanets.length; k++) {
        const np = this.tileNumPlanets[k];
        counts[np] = (counts[np] || 0) + 1;
      }
      const events: { floor: number; planets: unknown; keys?: string[] }[] = [];
      for (const [floor, list] of this.tileEvents) {
        for (const e of list) {
          if (e.eventType === 'MultiPlanet') {
            events.push({ floor, planets: e.planets, keys: Object.keys(e) });
          }
        }
      }
      events.sort((a, b) => a.floor - b.floor);
      return { totalTiles: this.tileNumPlanets.length, counts, multiPlanetEvents: events };
    };
    // 行星状态探针：__adojasPlanets() → 每颗行星的存活/在场/贴图/拖尾/坐标
    (window as any).__adojasPlanets = () => this.planetsById.map((planet, id) => {
      if (!planet) return { id, exists: false };
      const material = planet.mesh.material as unknown as { map?: unknown };
      return {
        id,
        exists: true,
        inScene: this.scene.children.includes(planet.mesh),
        textured: !!material.map,
        trail: !!planet.trail,
        x: Math.round(planet.position.x * 100) / 100,
        y: Math.round(planet.position.y * 100) / 100,
      };
    });
    // Hold 探针：__adojasHold() → 每个 Hold 砖的长度/偏移/角度/端点（对照官方 _EntryAngle/_AngleLength/_EndPosition）
    (window as any).__adojasHold = () => {
      const out: any[] = [];
      for (const [floor] of this.holdRenderers) {
        out.push({
          floor,
          holdLength: this.tileHoldLength[floor],
          holdDistance: +(this.tileHoldDistance[floor] ?? 0).toFixed(4),
          radiusStart: this.tileRadiusScale[floor],
          radiusTail: this.tileRadiusScale[floor + 1],
          entry: +(this.tileStartAngle[floor] ?? 0).toFixed(4),
          total: +(this.tileTotalAngle[floor] ?? 0).toFixed(4),
          start: [+this.tilePositions.getX(floor).toFixed(3), +this.tilePositions.getY(floor).toFixed(3)],
          tail: [+this.tilePositions.getX(floor + 1).toFixed(3), +this.tilePositions.getY(floor + 1).toFixed(3)],
        });
      }
      return out;
    };
    // 拖尾诊断：__adojasTrail() → 路径分派 + 每颗星的点数/缓冲统计
    // 用来定位"MultiPlanet 下拖尾消失"：看清是走了哪条路径、点数为多少、
    // 以及是不是被 n<2 清空的。
    (window as any).__adojasTrail = () => {
      const TRAIL_DURATION = 0.74;
      const now = this.currentLevelTimeForDiag();
      const curInfo = this.getTilePlanetInfo(this.currentTileIndex);
      const winIdx = this.getTileIndexAtLevelTime(now - TRAIL_DURATION);
      const winInfo = this.getTilePlanetInfo(winIdx);
      const useHistory = curInfo.ids.length > 2 || winInfo.ids.length > 2;
      const lastIdx = (this._trailHistHead - 1 + Player.TRAIL_HIST_MAX) % Player.TRAIL_HIST_MAX;
      const minT = now - TRAIL_DURATION;
      const perPlanet = this.activePlanetIds.map((id) => {
        const hist = this._trailHistById[id];
        let n = 0;
        if (hist) {
          for (let i = 0; i < this._trailHistCount && n < 120; i++) {
            const idx = (lastIdx - i + Player.TRAIL_HIST_MAX) % Player.TRAIL_HIST_MAX;
            if (this._trailHistTime[idx] < minT) break;
            n++;
            if (this._trailHistStart[id] >= 0 && idx === this._trailHistStart[id]) break;
          }
        }
        const p = this.planetsById[id];
        return {
          id,
          hasHist: !!hist,
          points: n,
          startIdx: this._trailHistStart[id],
          trailMesh: !!p?.trail,
          visible: p?.trail?.mesh ? p.trail.mesh.visible : null,
        };
      });
      return {
        showTrail: this.showTrail,
        path: useHistory ? 'history' : 'analytic',
        curN: curInfo.ids.length,
        winN: winInfo.ids.length,
        winTile: winIdx,
        curTile: this.currentTileIndex,
        frameGapMs: this._lastTrailFrameMs > 0 ? (now - this._lastTrailFrameMs) * 1000 : -1,
        histCount: this._trailHistCount,
        histHead: this._trailHistHead,
        perPlanet,
      };
    };
    // MultiPlanet 占位球探针：__adojasMpMarker([floor]) → 顶点/贴轨/占位球明细 + 该砖真实行星
    // 用来确认"多出来的灰球"数量与位置是否正确（以及画面上多出来的球到底是灰球还是真实行星）。
    (window as any).__adojasMpMarker = (floor?: number) => {
      let floors: number[];
      if (floor !== undefined) {
        // 指定砖没有指示器时（行星数未变），回退到最近的、真的有指示器的砖
        if (this.mpMarkerDebug.has(floor)) {
          floors = [floor];
        } else {
          const near = [...this.mpMarkerDebug.keys()].sort(
            (a, b) => Math.abs(a - floor) - Math.abs(b - floor)
          );
          floors = near.length ? [near[0]] : [];
        }
      } else {
        floors = [...this.mpMarkerDebug.keys()].sort((a, b) => a - b);
      }
      return floors.slice(0, 40).map((f) => {
        const d = this.mpMarkerDebug.get(f);
        // 砖心 / 下一砖心：轨道线段两端
        const px = this.tilePositions.getX(f), py = this.tilePositions.getY(f);
        const qx = this.tilePositions.getX(f + 1), qy = this.tilePositions.getY(f + 1);
        const info = this.getTilePlanetInfo(f);
        const real = info.ids.map((id, i) => ({
          id,
          role: i === info.pivotPos ? 'pivot' : i === (info.pivotPos + 1) % info.ids.length ? 'mover' : 'extra',
          x: +this._layoutX[id].toFixed(3),
          y: +this._layoutY[id].toFixed(3),
        }));
        return {
          floor: f,
          hasIndicator: !!d,
          n: d?.n ?? 0,
          track: [[+px.toFixed(3), +py.toFixed(3)], [+qx.toFixed(3), +qy.toFixed(3)]],
          onTrack: d?.onTrack ?? [],
          markers: d?.markers ?? [],
          markerCount: d?.markers.length ?? 0,
          // 期望值：总行星数减去已有的两颗
          expect: (d?.n ?? 0) - 2,
          ok: (d?.markers.length ?? 0) === (d?.n ?? 0) - 2,
          verts: (d?.verts ?? []).map((p) => [+p.x.toFixed(3), +p.y.toFixed(3)]),
          realPlanets: real,
        };
      });
    };
    // 若 flips === storeFlips（且尾部状态在变），说明 Player 已拿到全部旋转数据，问题只可能在渲染/观感。
    (window as any).__adojasTwirl = (from: number = 0, to: number = 20) => {
      const n = this.twirlAt.length;
      const a = Math.max(0, Math.min(Math.floor(from), n));
      const b = Math.max(a, Math.min(Math.floor(to), n));
      let flips = 0;
      for (let i = a; i < b; i++) if (this.twirlAt[i] & 2) flips++;
      const tiles: any = this.levelData.tiles;
      let storeFlips = 0;
      if (tiles && typeof tiles.getTwirl === 'function') {
        let prev = a > 0 ? (tiles.getTwirl(a - 1) ?? 0) : 0;
        for (let i = a; i < b; i++) {
          const cur = tiles.getTwirl(i) ?? 0;
          if (cur !== prev) storeFlips += ((cur - prev) & 1);
          prev = cur;
        }
      }
      const tailStart = Math.max(0, n - 20);
      const tail: any[] = [];
      for (let i = tailStart; i < n; i++) {
        tail.push({
          i,
          hasTwirl: (this.twirlAt[i] & 1) === 1,
          flipsDir: (this.twirlAt[i] & 2) === 2,
          cw: this.tileIsCW[i] ? 1 : 0,
        });
      }
      return { totalTiles: n, from: a, to: b, flips, storeFlips, tail };
    };
    // 性能/泄漏探针：__adojasPerf() → 各阶段耗时（每秒平均）+ 场景/资源计数。
    // 用法：刚开局跑一次，掉帧后再跑一次；**持续增长**的那个计数就是"越来越卡"的元凶。
    (window as any).__adojasPerf = () => {
        const n = this._perfSamples || 1;
        const perf: Record<string, number> = {};
        for (const k of Object.keys(this._perf)) perf[k] = +(this._perf[k] / n).toFixed(2);
        const perfMax: Record<string, number> = {};
        for (const k of Object.keys(this._perfMax)) perfMax[k] = +this._perfMax[k].toFixed(1);
        const r: any = this.renderer;
        const dm: any = this.decorationManager;
        return {
            perfAvgMs: perf,
            perfMaxMs: perfMax,
            sceneChildren: this.scene?.children.length ?? 0,
            tiles: this.tiles?.size ?? 0,
            visibleTiles: this.visibleTiles?.size ?? 0,
            instancedShapes: this.instancedMeshManager ? (this.instancedMeshManager as any).instancedMeshes?.size ?? 0 : 0,
            timelineAnimatedTiles: this.timelineManager?.getAnimatedTileIndices?.()?.size ?? 0,
            moveTrackActive: (this.moveTrackManager as any)?.activeTileIndices?.size ?? 0,
            decorations: dm?.decoList?.length ?? 0,
            animatedDecorations: dm?._animatedDecos?.length ?? 0,
            decoBatches: dm?.instancedRenderer?.batches?.size ?? 0,
            decoTextures: dm?.textures?.cache?.size ?? 0,
            decoStatic: dm?._staticDecos?.length ?? 0,
            decoDynamic: dm?._dynamicDecos?.length ?? 0,
            // three 的资源计数：纹理/几何只增不减就是泄漏
            gpuGeometries: r?.info?.memory?.geometries ?? null,
            gpuTextures: r?.info?.memory?.textures ?? null,
            programs: r?.info?.programs?.length ?? null,
            drawCalls: r?.info?.render?.calls ?? null,
            triangles: r?.info?.render?.triangles ?? null,
            jsHeapMB: (performance as any).memory
                ? +(((performance as any).memory.usedJSHeapSize as number) / 1048576).toFixed(1)
                : null,
            video: this.videoElement ? {
                currentTime: +this.videoElement.currentTime.toFixed(3),
                paused: this.videoElement.paused,
                playbackRate: this.videoElement.playbackRate,
                readyState: this.videoElement.readyState,
            } : null,
        };
    };
    // FG 平面层级现场切换：__adojasFlashPlane('behind') / ('front')。
    // 有些谱把 plane:Foreground 当背景幕布用（FG 白/黑会长期糊住轨道）→ 切 'behind' 即刻可判。
    (window as any).__adojasFlashPlane = (mode?: 'front' | 'behind') => {
        if (mode === 'front' || mode === 'behind') this.flashEffect?.setFgPlaneMode?.(mode);
        return this.flashEffect?.getFgPlaneMode?.() ?? null;
    };
    // 运行时状态快照（排查 canvas 卡死）：冻结时在控制台执行 __adojasState()。
    (window as any).__adojasState = () => this.debugState();
    (window as any).__adojasTiming = (from = 0, to = 10) => {
      const lo = Math.max(0, Math.floor(from));
      const hi = Math.min(this.tileStartTimes.length - 1, Math.floor(to));
      const out: any[] = [];
      for (let i = lo; i <= hi; i++) {
        out.push({
          i,
          start: this.tileStartTimes[i],
          dur: this.tileDurations[i],
          bpm: this.tileBPM[i],
          cw: this.tileIsCW[i],
          relAngle: tileAngleOr(this.levelData.tiles, i, 180),
          totalAngle: this.tileTotalAngle[i],
          extra: this.tileExtraRotations[i],
          startAngle: this.tileStartAngle[i],
          pauseOff: this.tilePauseOffset[i],
          pauseDur: this.tilePauseTweenDuration[i],
        });
      }
      return out;
    };
    (window as any).__adojasTileTimeline = (index: number) => ({
      keys: this.timelineManager?.debugKeyframes(`tile:${index}`) ?? '',
      start: this.tileStartTimes[index] ?? null,
      bpm: this.tileBPM[index] ?? null,
    });
    (window as any).__adojasTileSample = (index: number, property: string, time: number) =>
      this.timelineManager?.sample(`tile:${index}`, property, time) ?? null;
    // 调试跳转：__adojasSeekFloor(1925) 定位到某砖，主要用于核对装饰可见性/粒子起始。
    (window as any).__adojasSeekFloor = (floor: number, visualOnly = true) => {
      const i = Math.max(0, Math.min(this.tileCount - 1, Math.floor(Number(floor) || 0)));
      const timeMs = this.getTileTimeMs(i);
      this.seekTo(timeMs, visualOnly);
      return { floor: i, timeMs, elapsedMs: this.elapsedTime };
    };
    // 调试：直接跳到某砖并开始播放（观察高速段可见砖/帧率）。
    (window as any).__adojasPlayFloor = (floor: number) => {
      const i = Math.max(0, Math.min(this.tileCount - 1, Math.floor(Number(floor) || 0)));
      const timeMs = this.getTileTimeMs(i);
      this.seekTo(timeMs, false);
      this.startPlay(timeMs);
      return { floor: i, timeMs };
    };
    (window as any).__adojasBG = () => ({
      enabled: this.backgroundPassEnabled,
      hasDecorations: this.decorationManager?.hasBackgroundDecorations() ?? false,
      baseRT: this.backgroundBaseRT ? [this.backgroundBaseRT.width, this.backgroundBaseRT.height] : null,
      finalRT: this.backgroundFinalRT ? [this.backgroundFinalRT.width, this.backgroundFinalRT.height] : null,
    });
    (window as any).__adojasHOM = (on?: boolean) => {
      if (typeof on === 'boolean') this.homEnabled = on;
      return {
        enabled: this.homEnabled,
        used: this.homEverUsed,
        captured: this.hallOfMirrors?.hasHistory() ?? false,
      };
    };
    // 长帧归因：__adojasSpikes() → 最近的长帧记录，按耗时降序。
    // 自动记录（帧尾），不需要在卡顿当时操作 DevTools。
    (window as any).__adojasSpikes = () => {
      const list = [...this._spikes].sort((a: any, b: any) => b.ms - a.ms);
      return {
        count: list.length,
        // 哪个阶段最该负责：把所有条目的 stages 按阶段累加
        stageTotals: (() => {
          const t: Record<string, number> = {};
          for (const s of list) {
            for (const [k, v] of Object.entries((s as any).stages ?? {})) {
              t[k] = +((t[k] ?? 0) + (v as number)).toFixed(1);
            }
          }
          return t;
        })(),
        worst: list.slice(0, 10),
      };
    };
    if (opts?.deferDecorations) {
      // 装饰物分帧/异步创建（加载界面显示进度）——见 buildDecorationsAsync()
      this.decorationManager.collectDecoSources();
      this._decorationsBuilt = false;
    } else {
      this.decorationManager.init();
      // Build decoration keyframes into TimelineManager for unified seeking
      this.decorationManager.buildTimelineKeyframes(this.timelineManager);
      (this.decorationManager as any)._timelineManager = this.timelineManager;
      // 预算「哪些装饰有动画」，让每帧更新只遍历这一小撮
      this.decorationManager.refreshAnimatedDecos();
      this._decorationsBuilt = true;
      this._idleDecorSig = ''; // 装饰重建：强制下一次静止帧重采样
    }

    // Initialize MoveTrack Manager with TimelineManager
    this.moveTrackManager = new MoveTrackManager(this.timelineManager);
    this.moveTrackManager.setTilesReference(this.tiles);
    this.moveTrackManager.setBases(bases);

    // Sync MoveTrack animations to InstancedMeshManager (when instanced rendering is active,
    // individual tile meshes are hidden and only the InstancedMesh is visible)
    // opacity 参数语义固定为 MoveTrack 透明度；颜色 hex 的 #RRGGBBAA alpha 在此统一合成，
    // 否则 MoveTrack 每帧覆盖 iOpacity 时会吞掉轨道颜色透明度。
    this.moveTrackManager.tileTransformChanged = (tileIndex, position, rotation, scale, opacity) => {
      const mesh = this.tiles.get(tileIndex.toString());
      // 砖块被移动到新位置：同步逻辑 mesh 位置，并登记为"移动过"，使其能按新位置重新判定可见性
      if (mesh) mesh.position.copy(position);
      this._movedTiles.add(tileIndex);
      this.lastVisibleCheckPos.set(Infinity, Infinity, Infinity);
      const colorOpacity = mesh?.userData.trackColorOpacity ?? 1;
      const effectiveOpacity = opacity * colorOpacity;
      if (this.instancedMeshManager) {
        this.instancedMeshManager.updateTileTransform(tileIndex, position, rotation, scale, effectiveOpacity);
      }
      if (mesh) {
        if (this.instancedMeshManager) {
          this.instancedMeshManager.setTileVisibility(tileIndex, mesh.visible && effectiveOpacity > 0.001);
        }
        this.updateTileChildSpriteRotations(mesh, this.camera.rotation.z);
      }
    };

    // Add lights
    const directionalLight = new DirectionalLight(0xffffff, 1.0);
    directionalLight.position.set(10, 10, 15);
    this.scene.add(directionalLight);
    
    // Default camera setup - will be updated on resize/init
    this.camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
    this.camera.position.z = 10;
    this.scene.add(this.camera);
    
    this.initRenderer();
    
    // 空间网格改为按需构建（编辑/预览首次查询时）；播放路径直接扫描索引窗口，
    // 不再为 677 万砖建 Map/索引数组（省约 200MB，加载也少一遍全谱循环）。
    this._spatialGridBuilt = false;
    
    // Apply base state to any tiles already created (appear keyframes set initial state
    // at time 0, but preview should show full tiles)
    this.applyBaseStateToAllTiles();
    
    // Hitsounds will be synthesized during loading process with progress display
  }

  // ── 手动游玩 API ──────────────────────────────────────────────

  public enableManualPlay(config?: Partial<{
    noFail: boolean;
    difficulty: Difficulty;
    speedTrial: number;
    hitMarginCounted: number;
    hitMarginLimit: HitMarginLimit;
  }>): void {
    this.manualMode = true;
    if (config?.noFail !== undefined) this.noFail = config.noFail;
    if (config?.difficulty) this.judgeDifficulty = config.difficulty;
    if (config?.speedTrial) this.judgeSpeedTrial = config.speedTrial;
    if (config?.hitMarginCounted) this.judgeHitMarginCounted = config.hitMarginCounted;
    if (config?.hitMarginLimit !== undefined) this.judgeHitMarginLimit = config.hitMarginLimit;
    this._manualDead = false;
    this._consecMisses = 0;
    this._keysDown = 0;
    this.inputQueue.attach();
    this.inputAttached = true;
    this.judgmentDisplay?.clear();
    // 手动模式：停止整关连续 hitsound（命中音效改由 playHitForTile 单发）
    this.hitsoundManager?.stop();
  }

  public disableManualPlay(): void {
    this.manualMode = false;
    this._manualDead = false;
    this._consecMisses = 0;
    this._keysDown = 0;
    this.inputQueue.detach();
    this.inputQueue.clear();
    this.inputAttached = false;
    this.judgmentDisplay?.clear();
  }

  public setManualNoFail(noFail: boolean): void {
    this.noFail = noFail;
  }

  /** 设置手动模式事件回调（UI：otto 表情等）。 */
  public setManualEventCallbacks(callbacks: {
    onHit?: () => void;
    onFail?: () => void;
    onCorrect?: () => void;
  }): void {
    this.onManualHit = callbacks.onHit ?? null;
    this.onManualFail = callbacks.onFail ?? null;
    this.onManualCorrect = callbacks.onCorrect ?? null;
  }

  /**
   * 根据本次手打的按键时机偏移，估算当前设备最优的音乐延迟补偿（ms）。
   * 算法：IQR 剔除极端值后取均值；偏差 = 均值误差 - 当前补偿，取反得建议补偿。
   * 样本过少返回 null（不推荐）。
   */
  public getSuggestedAudioDelayMs(): number | null {
    const samples = this.hitErrorSamples;
    if (samples.length < 5) return null;

    const sorted = [...samples].sort((a, b) => a - b);
    const q1 = sorted[Math.floor(sorted.length * 0.25)];
    const q3 = sorted[Math.floor(sorted.length * 0.75)];
    const iqr = q3 - q1;
    const lo = q1 - 1.5 * iqr;
    const hi = q3 + 1.5 * iqr;
    const kept = sorted.filter(x => x >= lo && x <= hi);
    if (kept.length === 0) return null;

    const meanErr = kept.reduce((s, x) => s + x, 0) / kept.length;
    // errorMs = musicDelayMs + 输出延迟 → 输出延迟 = errorMs - musicDelayMs
    // 最优补偿 = -输出延迟 = musicDelayMs - errorMs
    const suggested = this.musicDelayMs - meanErr;
    const clamped = Math.max(-500, Math.min(500, Math.round(suggested)));
    return clamped;
  }

  public isManualDead(): boolean {
    return this._manualDead;
  }

  /** 死亡后完整重开：清死亡状态、回到开头、音乐/打拍音重播。 */
  public retryManual(): void {
    this.inputQueue.clear(); // 官方状态切换时 ClearKeys：重开后旧事件不能参与新一局判定
    this._manualDead = false;
    this._consecMisses = 0;
    this._keysDown = 0;
    this.deaths = 0;
    this._judgeLastCorrectedTile = -1;
    this._judgeHitsoundPlayed = -1;
    this._lastAutoJudgedTile = -1;
    this.judgmentDisplay?.clear();
    this.resetMarginStats();
    this.resetTrailHistory();
    this.hitErrorSamples = [];
    this.currentTileIndex = 0;
    this._litThroughFloorIndex = -1;
    this.isPaused = false;
    this.audioDriftSynced = false;
    this.useAudioContextTime = false;
    // 清掉谱面 SetFrameRate 的渲染限速，避免上一轮的限制带进下一次播放
    this.frameRateEventInterval = 0;
    this._updateErrors = 0;
    this.preStartHoldMs = 0;
    this.preStartHoldTotal = 0;
    this.preStartHatTick = -1;
    this.preStartTileIndex = -1;
    this.preStartFrozenMs = 0;
    this.preStartMusicStarted = false;
    this.countdownText = '';
    this._lastCountdownTick = -1;
    this.elapsedTime = 0;
    this.startTime = performance.now();
    // 音乐从 0 重播
    if (this.music.hasAudio) {
      this.music.seek(0);
      this.music.resume();
    }
    // 打拍音从 0 重播（独立时间线，死亡不影响其播放）
    if (this.hitsoundManager && this.hitsoundManager.isSynthesized()) {
      this.hitsoundManager.startAtOffset(0);
    }
  }

  /** 注入 i18n 给判定文本使用。 */
  public setJudgmentI18n(i18n: any): void {
    this.judgmentDisplay?.setI18n(i18n);
  }

  public setSongPitch(pitch: number): void {
    this.songPitch = Math.max(0.1, pitch);
  }

  /** 设置音乐播放延迟补偿（ms）。正值=音乐相对游戏时间线延后播放，负值=提前。播放中修改立即生效。 */
  public setMusicDelayMs(ms: number): void {
    const clamped = Math.round(ms);
    if (clamped === this.musicDelayMs) return;
    const deltaSec = (clamped - this.musicDelayMs) / 1000;
    this.musicDelayMs = clamped;
    // 保持 musicStartDelay 与最新补偿一致（startPlay 之外用 seekTo 定位音乐也需要正确值）
    this.musicStartDelay += deltaSec;

    // 播放中立即生效：保持游戏时间线不变，把音乐重新定位，使可听节拍整体偏移
    if (this.isPlaying && !this.isPaused && this.music.hasAudio && this.music.isPlaying) {
      const cur = this.music.audio?.currentTime;
      if (typeof cur === 'number' && !isNaN(cur)) {
        this.music.seek(Math.max(0, cur - deltaSec));
      }
    }
  }

  /** 当前音乐延迟补偿（ms）。 */
  public getMusicDelayMs(): number {
    return this.musicDelayMs;
  }

  /** 切换判定难度：Lenient（宽）/ Normal（标）/ Strict（严）。 */
  public setJudgeDifficulty(difficulty: Difficulty): void {
    this.judgeDifficulty = difficulty;
  }

  public getJudgeDifficulty(): Difficulty {
    return this.judgeDifficulty;
  }

  /** 当前砖块的 BPM（otto 一拍时长等 UI 逻辑用）。 */
  public getCurrentBPM(): number {
    return this.tileBPM[this.currentTileIndex] || this.levelData.settings?.bpm || 100;
  }

  /** 全关最高 BPM（高速关卡 otto 红色/紧张表情用）。 */
  public getHighestBPM(): number {
    let max = 0;
    for (const b of this.tileBPM) if (b > max) max = b;
    return max;
  }

  /** 记录一次判定（统计用）。 */
  public recordMargin(margin: HitMargin): void {
    this.marginCounts[margin]++;
  }

  public getMarginCount(margin: HitMargin): number {
    return this.marginCounts[margin] ?? 0;
  }

  /**
   * XAcc 公式（CalculatePercentAcc）：
   * (1.0×Perfect/Auto + 0.75×(EP+LP) + 0.4×(VE+VL) + 0.2×(TE+TL) + 0.2×dead) / (总判定 + dead)
   */
  public getXAcc(): number {
    const c = this.marginCounts;
    const p = c[HitMargin.Perfect] + c[HitMargin.Auto];
    const ep = c[HitMargin.EarlyPerfect] + c[HitMargin.LatePerfect];
    const ve = c[HitMargin.VeryEarly] + c[HitMargin.VeryLate];
    const te = c[HitMargin.TooEarly] + c[HitMargin.TooLate];
    let total = 0;
    for (let i = 0; i < c.length; i++) total += c[i];
    const dead = this.judgeDeadTiles;
    const denom = total + dead;
    if (denom === 0) return 1;
    const x = (1.0 * p + 0.75 * ep + 0.4 * ve + 0.2 * te + 0.2 * dead) / denom;
    return x * Math.pow(0.9875, 0); // checkpointsUsed=0
  }

  public getMarginCounts(): number[] {
    return this.marginCounts;
  }

  public resetMarginStats(): void {
    this.marginCounts = new Array(12).fill(0);
    this.judgeDeadTiles = 0;
  }

  public getManualMode(): boolean {
    return this.manualMode;
  }

  private judgeConfig(): JudgeConfig {
    return {
      difficulty: this.judgeDifficulty,
      speedTrial: this.judgeSpeedTrial,
      hitMarginCounted: this.judgeHitMarginCounted,
      hitMarginLimit: this.judgeHitMarginLimit,
      mobile: false,
    };
  }

  /** 该砖块当前的 marginScale（ScaleMargin 事件，scale/100，从事件 floor 起继承）。 */
  private buildTileMarginScales(): void {
    const n = this.levelData.tiles?.length ?? 0;
    const actions = this.levelData.actions;
    // 按 floor 升序收集 ScaleMargin 事件
    const events: { floor: number; scale: number }[] = [];
    if (actions && n > 0) {
      this.actionIndex.forEach('ScaleMargin', (a) => {
        if (!isEventActive(a)) return;
        const floor = Math.max(0, Math.floor(a.floor ?? 0));
        const scale = (typeof a.scale === 'number' ? a.scale : 100) / 100;
        events.push({ floor, scale });
      });
    }
    if (events.length === 0) {
      // 无事件 = 全部为 1；不要为 67M 砖分配 268MB 的常量数组。
      this.tileMarginScales = new Float32Array(0);
      return;
    }
    this.tileMarginScales = new Float32Array(n).fill(1);
    events.sort((x, y) => x.floor - y.floor);

    let current = 1;
    let idx = 0;
    for (const ev of events) {
      for (; idx < n && idx < ev.floor; idx++) {
        this.tileMarginScales[idx] = current;
      }
      if (idx < n) {
        current = ev.scale;
        this.tileMarginScales[idx] = current;
        idx++;
      }
    }
    for (; idx < n; idx++) {
      this.tileMarginScales[idx] = current;
    }
  }

  /**
   * Hide 事件（官方 scnGame.cs 508/718/749）：两个继承态布尔量，
   * `Hide` 事件读 `hideJudgment`（隐藏判定文字/失败标记）与 `hideTileIcon`（隐藏砖块图标），
   * 从事件砖起一直继承到下一个 Hide 事件。
   */
  private buildHideFlags(): void {
    const n = this.levelData.tiles?.length ?? 0;
    const actions = this.levelData.actions;

    const events: { floor: number; hideJudgment: boolean; hideIcon: boolean }[] = [];
    if (actions && n > 0) {
      this.actionIndex.forEach('Hide', (a) => {
        if (!isEventActive(a)) return;
        events.push({
          floor: Math.max(0, Math.floor(a.floor ?? 0)),
          // 这两个字段谱面里既可能是布尔，也可能是 "Enabled"/"Disabled" 字符串。
          // 用 !! 判断时 "Disabled" 同样为 true —— 本该"恢复显示"的 Hide 反而
          // 继续隐藏，后面所有砖的图标就都看不见了（Rainy Gate 3.adofai 就是这种）。
          hideJudgment: isEnabled(a.hideJudgment, false),
          hideIcon: isEnabled(a.hideTileIcon, false),
        });
      });
    }
    if (events.length === 0) {
      this.tileHideJudgment = new Uint8Array(0);
      this.tileHideIcon = new Uint8Array(0);
      return;
    }
    this.tileHideJudgment = new Uint8Array(n);
    this.tileHideIcon = new Uint8Array(n);
    events.sort((x, y) => x.floor - y.floor);

    let hj = false;
    let hi = false;
    let idx = 0;
    const apply = (i: number): void => {
      if (hj) this.tileHideJudgment[i] = 1;
      if (hi) this.tileHideIcon[i] = 1;
    };
    for (const ev of events) {
      for (; idx < n && idx < ev.floor; idx++) apply(idx);
      if (idx < n) {
        hj = ev.hideJudgment;
        hi = ev.hideIcon;
        apply(idx);
        idx++;
      }
    }
    for (; idx < n; idx++) apply(idx);
  }

  /**
   * ScaleRadius（官方 scnGame 1294/1380）：继承态 `radiusScale = scale/100`（默认 1），
   * 事件砖起一直继承到下一个 ScaleRadius。
   */
  private buildTileRadiusScales(): void {
    const n = this.levelData.tiles?.length ?? 0;
    const actions = this.levelData.actions;
    const events: { floor: number; scale: number }[] = [];
    if (actions && n > 0) {
      this.actionIndex.forEach('ScaleRadius', (a) => {
        if (!isEventActive(a)) return;
        events.push({
          floor: Math.max(0, Math.floor(a.floor ?? 0)),
          scale: (typeof a.scale === 'number' ? a.scale : 100) / 100,
        });
      });
    }
    if (events.length === 0) {
      this.tileRadiusScale = new Float32Array(0);
      return;
    }
    this.tileRadiusScale = new Float32Array(n).fill(1);
    events.sort((x, y) => x.floor - y.floor);
    let cur = 1;
    let idx = 0;
    for (const ev of events) {
      for (; idx < n && idx < ev.floor; idx++) this.tileRadiusScale[idx] = cur;
      if (idx < n) {
        cur = ev.scale;
        this.tileRadiusScale[idx] = cur;
        idx++;
      }
    }
    for (; idx < n; idx++) this.tileRadiusScale[idx] = cur;
  }

  /**
   * Hold 事件（官方 scnGame 1297）：`holdLength = (有下一砖 && duration >= 0) ? duration : -1`。
   * 逐砖独立（无继承）；无事件的砖为 -1。
   */
  private buildHoldLengths(): void {
    const n = this.levelData.tiles?.length ?? 0;
    const actions = this.levelData.actions;
    const holds: any[] = [];
    if (actions && n > 0) {
      this.actionIndex.forEach('Hold', (a) => holds.push(a));
    }
    if (holds.length === 0) {
      this.tileHoldLength = new Int16Array(0);
      this.tileHoldDistance = new Float32Array(0);
      this.tileHoldMult = new Float32Array(0);
      return;
    }
    this.tileHoldLength = new Int16Array(n).fill(-1);
    this.tileHoldDistance = new Float32Array(n);
    this.tileHoldMult = new Float32Array(n).fill(1);
    for (const a of holds) {
      const floor = Math.max(0, Math.floor(a.floor ?? 0));
      if (floor < 0 || floor >= n - 1) continue; // 需要有下一砖
      const duration = typeof a.duration === 'number' ? Math.trunc(a.duration) : -1;
      this.tileHoldLength[floor] = duration >= 0 ? duration : -1;
      if (typeof a.distanceMultiplier === 'number') {
        this.tileHoldMult[floor] = a.distanceMultiplier / 100;
      }
    }
  }

  /**
   * 官方 scnGame 758 的砖位偏移移植：
   *   val4 += direction(entryangle)·((1 − radiusScale)·tileSize)（逐砖累积），
   *   floor.position = startPos + positionTrackOffset + val4。
   * 目的：半径变化时把砖心沿"指向上一砖"的方向挪动，保持轨道链与绕行半径一致
   * （行星的 startDist/endDist 直接取自砖位，因此绕行距离自动跟随）。
   * 必须在 calculateCumulativeRotations（entryangle 就绪）之后调用；
   * 每次 positionTrackManager.copyTo(tilePositions) 之后也要重新调用。
   */
  private applyRadiusScaleOffsets(): void {
    // 幂等：同一次 copyTo 之后只允许叠加一次（长按偏移被重复叠加会与 PositionTrack 冲突）
    if (this._tileOffsetsApplied) return;
    const n = tileCountOf(this.levelData.tiles);
    if (n < 2) return;

    // 没有 ScaleRadius 也没有 Hold：偏移恒为 0。旧实现仍会先分配
    // 2×n Float64（67M 砖 = 1.07GB），然后在循环里才发现没有偏移可写。
    if (this.tileRadiusScale.length === 0 && this.tileHoldDistance.length === 0) {
      this.positionTrackManager?.setFinalPositions(this.tilePositions.x, this.tilePositions.y);
      this._tileOffsetsApplied = true;
      return;
    }

    this.radiusOffsetX = this.tileRadiusScale.length > 0
      ? new Float64Array(n)
      : new Float64Array(0);
    this.radiusOffsetY = this.tileRadiusScale.length > 0
      ? new Float64Array(n)
      : new Float64Array(0);

    // 是否有任何偏移会真正写入（没有就不分离，保持与 PositionTrackManager 共享的
    // 位置数组，百万砖谱面省一份常驻拷贝）。
    let willOffset = false;
    for (let i = 1; i < n; i++) {
      if ((this.tileRadiusScale[i] ?? 1) !== 1) { willOffset = true; break; }
      if ((this.tileHoldDistance[i - 1] ?? 0) !== 0) { willOffset = true; break; }
    }
    // copyTo 是共享引用：偏移若原地叠加，会把 PositionTrackManager 缓存的 work 数组
    // 一起改掉；退出播放时 computeTransforms 命中缓存 + copyTo 交回同一份数组，
    // 偏移 pass 再跑一遍就会**重复叠加**（砖块位置错乱）。有偏移时先拷贝成私有数组。
    if (willOffset && this.positionTrackManager?.sharesPositionArrays(this.tilePositions.x, this.tilePositions.y)) {
      const px = new Float64Array(this.tilePositions.x.length);
      px.set(this.tilePositions.x);
      const py = new Float64Array(this.tilePositions.y.length);
      py.set(this.tilePositions.y);
      this.tilePositions.x = px;
      this.tilePositions.y = py;
    }

    let any = this.tileRadiusScale.length > 0;
    if (any) {
      any = false;
      for (let i = 1; i < n; i++) {
        if ((this.tileRadiusScale[i] ?? 1) !== 1) { any = true; break; }
      }
    }

    if (any) {
      let ox = 0;
      let oy = 0;
      for (let i = 1; i < n; i++) {
        const r = this.tileRadiusScale[i] ?? 1;
        if (r !== 1) {
          // direction(entryangle)：指向上一砖；我们的角度约定 direction(θ) = (cos θ, sin θ)
          const theta = this.tileStartAngle[i] ?? 0;
          const off = 1 - r; // tileSize = 1
          ox += Math.cos(theta) * off;
          oy += Math.sin(theta) * off;
        }
        this.radiusOffsetX[i] = ox;
        this.radiusOffsetY[i] = oy;
      }
      for (let i = 1; i < n; i++) {
        this.tilePositions.set(
          i,
          this.tilePositions.getX(i) + this.radiusOffsetX[i],
          this.tilePositions.getY(i) + this.radiusOffsetY[i],
        );
      }
    }

    // Hold 位置偏移：Hold 砖 x 使砖 x+1 **及其后所有砖** 沿 exitangle 方向
    // 累计偏移 holdDistance（偏移进入累积量并逐砖向后传递）：x+1 被推远后
    // 整条后续轨道必须一起平移，否则轨道会在 x+2 处断开/错位
    // （近零/整圈砖 holdDistance=0，不产生偏移）。
    let hx = 0;
    let hy = 0;
    for (let i = 1; i < n; i++) {
      const d = this.tileHoldDistance[i - 1] ?? 0;
      if (d !== 0) {
        const ex = (this.tileStartAngle[i - 1] ?? 0) + (this.tileTotalAngle[i - 1] ?? 0);
        hx += Math.cos(ex) * d;
        hy += Math.sin(ex) * d;
      }
      if (hx !== 0 || hy !== 0) {
        this.tilePositions.set(
          i,
          this.tilePositions.getX(i) + hx,
          this.tilePositions.getY(i) + hy,
        );
      }
    }
    // 注意：这里**不重算** tileStartDist/tileEndDist。球的轨道半径恒为
    // tileSize×radiusScale（官方 cosmeticRadius），绝不能跟随砖间实际距离，
    // 否则 PositionTrack/Hold 造成的位移会把球半径"拉大"。
    // bases（MoveTrack/appear 动画基准）= 含偏移的最终砖位（动画从最终位置起算）。
    this.positionTrackManager?.setFinalPositions(this.tilePositions.x, this.tilePositions.y);
    this._tileOffsetsApplied = true;
  }

  /**
   * 判定显示统一入口：hideJudgment 生效的砖跳过显示。
   * 官方只隐藏判定文字与失败标记（marginTracker/准度条照常记录，见 scrPlanet 957-962）。
   */
  private showJudgment(floorIndex: number, tile: unknown, margin: HitMargin): void {
    if (this.tileHideJudgment[floorIndex]) return;
    this.judgmentDisplay?.show(tile as never, margin);
  }

  /**
   * ScalePlanets（官方 ffxScalePlanetsPlus）：`targetPlanet`（FirePlanet/IcePlanet/GreenPlanet/All）、
   * `scale/100`、`duration`（拍 → 秒，按事件砖 BPM 换算）、`ease`。预计算成时间轴事件。
   */
  private buildScalePlanetEvents(): void {
    this.scalePlanetEvents = [];
    if (!this.levelData.actions) return;
    this.actionIndex.forEach('ScalePlanets', (a) => {
      const floor = Math.max(0, Math.floor(a.floor ?? 0));
      const bpm = this.tileBPM[floor] || this.levelData.settings.bpm || 100;
      const beats = typeof a.duration === 'number' ? a.duration : 0;
      const tp = typeof a.targetPlanet === 'string' ? a.targetPlanet : 'All';
      const ids = tp === 'FirePlanet' ? [0] : tp === 'IcePlanet' ? [1] : tp === 'GreenPlanet' ? [2] : [];
      this.scalePlanetEvents.push({
        start: this.tileStartTimes[floor] ?? 0,
        duration: Math.max(0, beats) * 60 / bpm,
        target: (typeof a.scale === 'number' ? a.scale : 100) / 100,
        ids, // 空数组 = All（当前激活的全部行星）
        ease: typeof a.ease === 'string' ? a.ease : 'Linear',
      });
    });
    this.scalePlanetEvents.sort((x, y) => x.start - y.start);
  }

  /** 为每块 Hold 砖建一条 band（一次性；进度只改 uniform，避免官方式全量重画）。 */
  private buildHoldRenderers(): void {
    this.disposeHoldRenderers();
    const n = tileCountOf(this.levelData.tiles);
    if (n === 0 || this.tileHoldLength.length === 0) return;
    let tex: any = null;
    for (let i = 0; i < n; i++) {
      if ((this.tileHoldLength[i] ?? -1) < 0) continue;
      if (!tex) tex = getHoldTexture();
      const radius = this.tileRadiusScale[i] ?? 1;
      // 官方 UpdateMesh：_StartPosition = Hold 砖位置，_EndPosition = tail 砖位置 − rTail·dir(exitangle)；
      // 方向必须用**基础 exit 角度**（entry + 总扫角，含圈数也 mod 2π 等价），不能用
      // atan2(tail − hold)（那会把 PositionTrack 的偏移方向也算进去 → 落点跑偏）。
      const px = this.tilePositions.getX(i);
      const py = this.tilePositions.getY(i);
      const nx = this.tilePositions.getX(i + 1);
      const ny = this.tilePositions.getY(i + 1);
      const exitAngle = (this.tileStartAngle[i] ?? 0) + (this.tileTotalAngle[i] ?? 0);
      const rTail = this.tileRadiusScale[i + 1] ?? radius;
      const renderer = new HoldRenderer(
        px, py,
        nx - Math.cos(exitAngle) * rTail,
        ny - Math.sin(exitAngle) * rTail,
        radius,
        rTail,
        this.tileStartAngle[i] ?? 0,
        this.tileTotalAngle[i] ?? 0,
        Math.max(0.15, 0.275 * ((radius + rTail) / 2)),
        tex,
      );
      renderer.render(this.scene);
      this.holdRenderers.set(i, renderer);
      this.holdStartBase.set(i, { x: px, y: py });
    }
  }

  /** 每帧更新长按带完成度与主色（完成度 = 砖内时间进度）。 */
  private updateHoldRenderers(timeInLevel: number): void {
    if (this.holdRenderers.size === 0) return;
    for (const [floor, renderer] of this.holdRenderers) {
      const start = this.tileStartTimes[floor] ?? 0;
      const end = this.tileStartTimes[floor + 1] ?? start;
      const p = end > start ? (timeInLevel - start) / (end - start) : 0;
      renderer.setCompletion(p);
      const info = this.getTilePlanetInfo(floor);
      const moverId = info.ids[(info.pivotPos + 1) % info.ids.length];
      const planet = this.planetsById[moverId];
      if (planet) renderer.setColor(planet.color);

      // 与起点砖同步显示：轨道出现/消失动画（Fade 等）或 MoveTrack 透明度还没到位时，
      // 长按带不能抢跑显示（砖还没出现，弧线不该先亮）。采样与砖动画同一时间域。
      const tileOpacity = this.timelineManager.sample(`tile:${floor}`, 'opacity', timeInLevel) ?? 1;
      renderer.setOpacity(tileOpacity);
      renderer.setVisible(tileOpacity > 0.001);

      // 官方把 hold 带挂在起点砖下：起点砖运行时移动（MoveTrack）→ 整条弧跟着平移，
      // 画完定型、与 x−1/x+1 之后的位置变化无关。
      const base = this.holdStartBase.get(floor);
      if (base) {
        let curX = this.tilePositions.getX(floor);
        let curY = this.tilePositions.getY(floor);
        const mt = this.moveTrackManager?.getTilePositionAtTime(floor, timeInLevel);
        if (mt) { curX = mt.x; curY = mt.y; }
        renderer.mesh.position.set(curX - base.x, curY - base.y, 0);
      }
    }
  }

  private disposeHoldRenderers(): void {
    for (const r of this.holdRenderers.values()) {
      r.removeFromScene(this.scene);
      r.dispose();
    }
    this.holdRenderers.clear();
    this.holdStartBase.clear();
  }

  /**
   * 为球数变多的砖（本砖 > 上一砖，且 >= 3）建闭合虚线多边形。
   * 顶点 = 该砖的 formation：外接圆半径 r = tileSize/(2·sin(π/n))，圆心沿
   * entry 角偏移 r，n 个顶点均布（其中一个顶点就是砖心）。
   */
  private buildMultiPlanetIndicators(): void {
    this.disposeMultiPlanetIndicators();
    const n = tileCountOf(this.levelData.tiles);
    // 没有 MultiPlanet 事件时全谱都是 2 星；旧实现仍会扫 67M 砖找变化。
    if (n === 0 || this.tileNumPlanets.length === 0 || !this.actionIndex.hasActive('MultiPlanet')) return;
    for (let i = 0; i < n; i++) {
      const oldN = i > 0 ? (this.tileNumPlanets[i - 1] || 2) : 2;
      const newN = this.tileNumPlanets[i] || 2;
      if (newN <= oldN || newN < 3) continue;

      const px = this.tilePositions.getX(i);
      const py = this.tilePositions.getY(i);
      // 边长固定 1 个单位长度（= tileSize，不随 ScaleRadius 变化）
      const d = 1;
      const dirSign = this.tileIsCW[i] ? -1 : 1;
      const inv = Math.PI * (newN - 2) / newN;
      const thetaC = (this.tileStartAngle[i] ?? 0) + dirSign * inv / 2;
      const r = d / (2 * Math.sin(Math.PI / newN));
      const cx = px + Math.cos(thetaC) * r;
      const cy = py + Math.sin(thetaC) * r;
      const pts: { x: number; y: number }[] = [];
      for (let k = 0; k <= newN; k++) { // 末点 = 首点，闭合
        const th = thetaC + dirSign * 2 * Math.PI * ((1 - k) - newN / 2) / newN;
        pts.push({ x: cx + Math.cos(th) * r, y: cy + Math.sin(th) * r });
      }
      // 每个顶点代表一颗行星；轨道上已经有的两颗（pivot/mover）不画占位球，
      // 只在"离开轨道"的顶点上补灰色占位球 = 多出来的那几颗。
      //
      // 判据是顶点到轨道**直线**（过砖心、方向 = 进入该砖的方向）的距离，不是到
      // 轨道**线段**的距离：直线上除 pivot 外还有一个顶点落在砖心背后（与线段共线
      // 但在线段之外），用线段判据会把它误判成灰球 → 多画一颗（n=3 时画成 2 个）。
      //
      // 已验证（真实谱面 14 个 MultiPlanet 砖 × n=3..8 × CW/CCW）：贴直线的恒为
      // 2 个顶点，灰球恒为 n-2 个，且都落在唯一离开轨道的那一侧。
      const startRad = this.tileStartAngle[i] ?? 0; // 已是弧度
      const lineUx = Math.cos(startRad);
      const lineUy = Math.sin(startRad);
      const ON_TRACK_EPS = 0.02;
      const distToTrackLine = (p: { x: number; y: number }): number =>
        Math.abs(-(p.x - px) * lineUy + (p.y - py) * lineUx);
      const markerPts: { x: number; y: number }[] = [];
      const onTrackIdx: number[] = [];
      for (let k = 0; k < newN; k++) {
        if (distToTrackLine(pts[k]) <= ON_TRACK_EPS) { onTrackIdx.push(k); continue; }
        markerPts.push(pts[k]);
      }
      this.mpMarkerDebug.set(i, {
        n: newN,
        verts: pts.slice(0, newN),
        onTrack: onTrackIdx,
        markers: pts.slice(0, newN)
          .map((_, k) => k)
          .filter((k) => !onTrackIdx.includes(k)),
      });
      const ind = new MultiPlanetIndicator(
        pts,
        0.45,
        0.05,
        markerPts,
        this.mpMarkerTexture,
        0.22
      );
      ind.render(this.scene);
      this.mpIndicators.set(i, ind);
    }
  }

  private disposeMultiPlanetIndicators(): void {
    for (const ind of this.mpIndicators.values()) {
      ind.removeFromScene(this.scene);
      ind.dispose();
    }
    this.mpIndicators.clear();
    this.mpMarkerDebug.clear();
  }

  /** 虚线持续流动；玩到该砖后 0.5s 淡出（预览/未到达时保持可见）。 */
  private updateMultiPlanetIndicators(): void {
    if (this.mpIndicators.size === 0) return;
    const now = performance.now() / 1000;
    for (const [floor, ind] of this.mpIndicators) {
      ind.update(now);
      if (this.isPlaying && this.currentTileIndex >= floor) {
        if (ind.fadeStart === null) ind.fadeStart = now;
        const a = Math.max(0, 1 - (now - ind.fadeStart) / 0.5);
        ind.setOpacity(a);
        ind.setVisible(a > 0);
      } else {
        ind.fadeStart = null;
        ind.setOpacity(1);
        ind.setVisible(true);
      }
    }
  }

  /** 退出播放等场景：复位虚线多边形（可见 + 清除淡出进度）。 */
  private resetMultiPlanetIndicators(): void {
    for (const ind of this.mpIndicators.values()) {
      ind.fadeStart = null;
      ind.setOpacity(1);
      ind.setVisible(true);
    }
  }

  /**
   * 每帧全量求值并应用行星缩放：对每颗激活行星按事件链推进
   * （完成的取 target，进行中的按 ease 插值）。全量重算 → seek/回退天然正确。
   */
  private updateScalePlanets(timeInLevel: number): void {
    if (this.scalePlanetEvents.length === 0) return;
    for (const id of this.activePlanetIds) {
      let scale = 1;
      for (const ev of this.scalePlanetEvents) {
        if (ev.start > timeInLevel) break;
        if (ev.ids.length > 0 && ev.ids.indexOf(id) < 0) continue;
        if (ev.duration <= 1e-9 || timeInLevel >= ev.start + ev.duration) {
          scale = ev.target;
        } else {
          const p = Math.max(0, Math.min(1, (timeInLevel - ev.start) / ev.duration));
          const easeFn = EasingFunctions[ev.ease] || EasingFunctions.Linear;
          scale = scale + (ev.target - scale) * easeFn(p);
        }
      }
      if (Math.abs((this.planetScaleApplied[id] ?? 1) - scale) > 1e-4) {
        this.planetScaleApplied[id] = scale;
        this.planetsById[id]?.setRadius(0.22 * scale);
      }
    }
  }

  /**
   * SetPlanetRotation：解析每块砖的星球旋转缓速参数（planetEase*，逐砖继承）。
   * - ease：缓动曲线（Linear = 不缓速）
   * - easeParts：把该砖的旋转切成几段分别缓动
   * - easePartBehavior：Mirror（奇段反向）/ Repeat（每段同向）
   */
  private buildTilePlanetEase(): void {
    const n = this.levelData.tiles?.length ?? 0;

    const s: any = this.levelData.settings || {};
    let ease: string = typeof s.planetEase === 'string' ? s.planetEase : 'Linear';
    let parts: number = typeof s.planetEaseParts === 'number' ? s.planetEaseParts : 1;
    let behavior: string = typeof s.planetEasePartBehavior === 'string' ? s.planetEasePartBehavior : 'Mirror';

    const actions = this.levelData.actions;
    const byFloor = new Map<number, any[]>();
    if (actions && n > 0) {
      this.actionIndex.forEach('SetPlanetRotation', (a) => {
        const floor = Math.max(0, Math.floor(a.floor ?? 0));
        if (!byFloor.has(floor)) byFloor.set(floor, []);
        byFloor.get(floor)!.push(a);
      });
    }

    this.planetEaseDefault = ease;
    this.planetEasePartsDefault = parts;
    this.planetEaseBehaviorDefault = behavior;
    if (n === 0 || byFloor.size === 0) {
      // 全部砖使用同一 settings 默认值；读取端回退到 *_Default 字段。
      this.tilePlanetEase = [];
      this.tilePlanetEaseParts = new Float32Array(0);
      this.tilePlanetEaseBehavior = [];
      return;
    }

    this.tilePlanetEase = new Array(n).fill(ease);
    this.tilePlanetEaseParts = new Float32Array(n).fill(parts);
    this.tilePlanetEaseBehavior = new Array(n).fill(behavior);

    for (let i = 0; i < n; i++) {
      const evs = byFloor.get(i);
      if (evs) {
        for (const e of evs) {
          if (typeof e.ease === 'string') ease = e.ease;
          if (typeof e.easeParts === 'number') parts = e.easeParts;
          if (typeof e.easePartBehavior === 'string') behavior = e.easePartBehavior;
        }
      }
      this.tilePlanetEase[i] = ease;
      this.tilePlanetEaseParts[i] = parts;
      this.tilePlanetEaseBehavior[i] = behavior;
    }
  }

  /**
   * EasedAngle 的“进度”等价形式：
   * 把线性进度 p(0..1) 映射为按 ease/easeParts/easePartBehavior 缓动后的进度。
   */
  private planetEaseAt(i: number): string {
    return this.tilePlanetEase[i] ?? this.planetEaseDefault;
  }

  private planetEasePartsAt(i: number): number {
    return this.tilePlanetEaseParts[i] ?? this.planetEasePartsDefault;
  }

  private planetEaseBehaviorAt(i: number): string {
    return this.tilePlanetEaseBehavior[i] ?? this.planetEaseBehaviorDefault;
  }

  private easedAngleProgress(p: number, easeName: string, parts: number, behavior: string): number {
    if (parts <= 0 || easeName === 'Linear' || p <= 0) return p;
    const ease = EasingFunctions[easeName] || EasingFunctions.Linear;
    const x = p * parts;
    const loops = Math.floor(Math.abs(x));
    const frac = x - loops;
    const within = (loops % 2 !== 0 && behavior !== 'Repeat')
      ? 1 - ease(1 - frac)
      : ease(frac);
    return (loops + within) / parts;
  }

  /**
   * Pause 事件的“角度校准”（官方 scrPlanet.HandlePause 的暂停角度缓动）：
   * 逐砖算出暂停后 snappedLastAngle 应到达的校准偏移（wrap(snap-entry)）与
   * 回正时长（一个 crotchet），播放时在砖块起始按 OutSine 从 0 缓入到该偏移
   * ——这就是隐性的星球“缓速/校准”。
   *
   * HandlePause 的量在 ADOJAS 角坐标系下的对应：
   *   dir  = isCW ? 1 : -1
   *   base = totalAngle + dir*extraBeats*π         // 还原成 floor.angleLength（基础弧）
   *   de   = (|base|≈0 或 ≈2π) ? 0 : (π - |base|) * dir
   *   exit = entry + base                          // 出口方向（num4）
   *   snap = exit + π*(extraBeats+1)*dir - de      // num5（坐标镜像后符号取反）
   *   num7 = angleCorrectionType * (mod(entry)-mod(snap)) * dir * sign(...)
   * 缓动方向用 -num7；None 时用 wrap(snap-entry) 作为常量终点。
   */
  private buildPauseTweens(): void {
    const n = this.levelData.tiles?.length ?? 0;
    const actions = this.levelData.actions;
    const pauseEvents: any[] = [];
    if (actions && n >= 2) {
      this.actionIndex.forEach('Pause', (a) => {
        if (isEventActive(a)) pauseEvents.push(a);
      });
    }
    if (pauseEvents.length === 0) {
      // 无 Pause：不要为 67M 砖分配两个 268MB 数组 + 536MB correction。
      this.tilePauseOffset = new Float32Array(0);
      this.tilePauseTweenDuration = new Float32Array(0);
      return;
    }
    this.tilePauseOffset = new Float32Array(n);
    this.tilePauseTweenDuration = new Float32Array(n);

    // 原版 Pause 的默认 angleCorrectionType 是 Backward(-1)（scrFloor 初始值），
    // 只有事件显式写了 angleCorrectionDir 才覆盖。旧实现默认 0，导致大多数
    // 没有该字段的 Pause 完全不校准，球会在暂停后偏一个角度。
    const correction = new Int8Array(n).fill(-1);
    for (let i = 0; i < pauseEvents.length; i++) {
      const a = pauseEvents[i];
      const f = Math.max(0, Math.floor(a.floor ?? 0));
      // 原版只在有下一砖且不是 midspin 的 floor 上应用 Pause。
      if (f >= n - 1 || tileDirection(this.levelData.tiles, f) === 999) continue;
      const dir = a.angleCorrectionDir;
      if (dir === 'Forward') correction[f] = 1;
      else if (dir === 'None') correction[f] = 0;
      else if (dir === 'Backward') correction[f] = -1;
      else if (typeof dir === 'number') correction[f] = dir;
    }

    const TWO_PI = Math.PI * 2;
    const mod2pi = (x: number) => ((x % TWO_PI) + TWO_PI) % TWO_PI;

    for (let i = 0; i < n - 1; i++) {
      // calculateCumulativeRotations 已按官方条件把 Pause 的 extraBeats 写进
      // tileExtraRotations（单位是半拍/π）。
      const eb = (this.tileExtraRotations[i] ?? 0) * 2;
      const act = correction[i];
      if (eb <= 0) continue;
      const totalAngle = this.tileTotalAngle[i] ?? 0;
      const B = this.tileIsCW[i] ? 1 : -1;
      const entry = this.tileStartAngle[i] ?? 0;
      // totalAngle 含 pause 的额外旋转（CW 时 −extraBeats·π），先还原出基础弧
      // （对应原版 floor.angleLength，不含 extraBeats）。
      const baseAngle = totalAngle + B * eb * Math.PI;
      const aLen = Math.abs(baseAngle);
      // 官方 HandlePause：num3 = (π - floor.angleLength) * num。
      // 这里**不能**对 hairpin(angleLength=2π) 特判成 0：那样 snap 会少 π，
      // Pause 的 cosmetic 角度校正丢失，发卡弯+暂停看起来会慢半拍~1拍。
      const de = (Math.PI - aLen) * B;
      const targetExit = entry + baseAngle;              // 该砖出口方向（原版 num4）
      // 官方 num5 在 ADOJAS 的镜像角坐标系里，π 项与 de 的符号都要翻过来；
      // 之前沿用非镜像公式会多出整整 π（暂停后球直接偏半圈）。
      const snap = targetExit + Math.PI * (eb + 1) * B - de;
      const m2 = mod2pi(entry);
      const m6 = mod2pi(snap);
      const num7 = act * (m2 - m6) * B * (m6 < m2 ? 1 : -1);
      // Backward/Forward 决定缓动的方向（-num7）；None 不缓动，但仍采用
      // snappedLastAngle=snap 的终点，所以直接取 wrap(snap-entry)。
      const delta = Math.atan2(Math.sin(snap - entry), Math.cos(snap - entry));
      this.tilePauseOffset[i] = act === 0 ? delta : -num7;
      const bpm = this.tileBPM[i] || 100;
      this.tilePauseTweenDuration[i] = act === 0 ? 0 : 60 / (bpm * this.songPitch);
    }
  }

  /** 该砖块当前的 marginScale（ScaleMargin 事件，默认 1）。 */
  private getTileMarginScale(index: number): number {
    return this.tileMarginScales[index] ?? 1;
  }

  /**
   * 把某个 performance.now() 时间戳换算成 elapsedTime（ms）。
   * 与 elapsedTime 的计算方式保持一致，保证异步输入精度不受帧率影响。
   */
  private getElapsedTimeAt(perfTime: number): number {
    if (this.useAudioContextTime) {
      const ctx = getSharedAudioContext();
      if (ctx) {
        const ctxNow = ctx.currentTime;
        const perfNow = performance.now();
        const ctxAtPress = ctxNow - (perfNow - perfTime) / 1000;
        return (ctxAtPress - this.audioContextStartOffset) * 1000;
      }
    }
    return perfTime - this.startTime;
  }

  /**
   * 处理异步输入队列（照抄官方 ADOFAI scrController.ProcessKeyInputs /
   * scrPlayer.Simulated_PlayerControl_Update）：
   * 每个事件都在它自己的时间戳上跑一遍完整模拟——先超时失败检查、长按检查，
   * 再消费该事件的按键判定——事件按时间顺序依次推进状态机，与渲染帧率完全
   * 无关（1fps 也不丢键）。帧循环仍以帧时刻跑同一套检查（官方帧路径
   * currFrameTick 同理），两者单调不冲突。
   */
  private processAsyncInputs(): void {
    if (!this.manualMode) return;
    const events = this.inputQueue.drain();
    if (events.length === 0) return;
    const timeOrigin = this.getTimeOrigin();

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const timeInLevel = this.getElapsedTimeAt(ev.perfTime) / 1000 - timeOrigin;

      if (ev.type === 'down') {
        // 死亡后按任意键 → 从开头重开；本次 drain 剩余事件一并作废
        // （官方状态切换时 ClearKeys，restart 后的旧事件不能参与新一局判定）
        if (this._manualDead) { this.retryManual(); return; }
        this._keysDown++;
        // GO 后到首个落点判定窗口开始前：按键忽略（避免提前按被判 TooEarly）
        if (this.isPreStartGraceActive()) continue;
        this.checkManualTooLate(timeInLevel);
        if (this._manualDead) return;
        this.checkHoldState(timeInLevel);
        if (this._manualDead) return;
        this.judgePress(timeInLevel);
      } else {
        this._keysDown = Math.max(0, this._keysDown - 1);
        if (this._manualDead || this.isPreStartGraceActive()) continue;
        // 官方 Simulated_PlayerControl_Update 顺序：超时失败检查（CheckPostHoldFail）
        // → 松手判定（UpdateHoldBehavior）→ 长按未完成检查（CheckPreHoldFail）
        this.checkManualTooLate(timeInLevel);
        if (this._manualDead) return;
        this.handleHoldRelease(timeInLevel);
        if (this._manualDead) return;
        this.checkHoldState(timeInLevel);
      }
    }
  }

  /** 长按段允许提前松手的完成度（提前量 = Counted 角度边界对应的时长 / 长按段时长）。 */
  private getHoldReleaseMargin(tileIndex: number): number {
    const dur = this.tileDurations[tileIndex] || 0;
    if (dur <= 0) return 0;
    const bpmTimesSpeed = this.tileBPM[tileIndex] || 100;
    const pitch = this.songPitch;
    const marginScale = this.getTileMarginScale(tileIndex);
    const bounds = getBoundariesInDeg(bpmTimesSpeed, pitch, marginScale, this.judgeConfig());
    const countedSec = bounds.countedDeg / (3 * bpmTimesSpeed * pitch);
    return Math.min(0.5, countedSec / dur);
  }

  /**
   * 手动模式长按松手判定：
   * - 松手时进度 < 1 − margin（提前太多）→ 失败（noFail 记 FailMiss 并矫正到落点砖）；
   * - 否则把松手视为落点砖的判定（松手时机 = 落点砖命中时机）。
   */
  private handleHoldRelease(timeInLevel: number): void {
    if (!this.manualMode || this._manualDead) return;
    if (this._keysDown > 0) return; // 还有其它键按着
    const x = this.currentTileIndex;
    const n = this.levelData.tiles.length;
    if (x < 0 || x >= n - 1) return;
    if ((this.tileHoldLength[x] ?? -1) < 0) return; // 当前段不是长按
    if (this.tileAuto[x]) return;                   // AutoPlayTiles 自动砖
    if (this.isPreStartGraceActive()) return;

    const dur = this.tileDurations[x] || 0;
    if (dur <= 0) return;
    const progress = (timeInLevel - (this.tileStartTimes[x] || 0)) / dur;
    const releaseMargin = this.getHoldReleaseMargin(x);

    if (progress < 1 - releaseMargin) {
      // 提前松手
      if (this.noFail) {
        this.currentTileIndex = x + 1;
        this._judgeLastCorrectedTile = x;
        this._consecMisses = 0;
        this.recordMargin(HitMargin.FailMiss);
        this.showJudgment(x + 1, this.tiles.get(String(x + 1)) ?? null, HitMargin.FailMiss);
        this.playHitForTile(x + 1);
        this.onManualCorrect?.();
      } else {
        this.manualDie(HitMargin.TooEarly);
      }
      return;
    }
    // 落点窗口内松手 = 判定落点砖
    this.judgeHoldRelease(x, timeInLevel);
  }

  /** 长按松手作为落点砖判定（与按键判定同一套 margin/统计/准度条）。 */
  private judgeHoldRelease(x: number, timeInLevel: number): void {
    const n = this.levelData.tiles.length;
    if (x >= n - 1) return;
    const perfectTime = (this.tileStartTimes[x] || 0) + (this.tileDurations[x] || 0);
    const errorMs = (timeInLevel - perfectTime) * 1000;
    const bpmTimesSpeed = this.tileBPM[x] || 100;
    const pitch = this.songPitch;
    const marginScale = this.getTileMarginScale(x);
    const margin = getHitMarginFromErrorMs(errorMs, bpmTimesSpeed, pitch, marginScale, this.judgeConfig());
    const landingTile = this.tiles.get(String(x + 1)) ?? null;
    if (isValidHit(margin, this.judgeHitMarginLimit)) {
      this.currentTileIndex = x + 1;
      this._judgeLastCorrectedTile = -1;
      this._consecMisses = 0;
      this.recordMargin(margin);
      this.showJudgment(x + 1, landingTile, margin);
      this.playHitForTile(x + 1);
      this.onManualHit?.();
      this.hitErrorSamples.push(errorMs);
      const errAngleDeg = (errorMs / 1000) * 3 * bpmTimesSpeed * pitch;
      this.hitErrorMeter?.addHit(errAngleDeg, bpmTimesSpeed, pitch, marginScale, this.judgeConfig());
    } else if (this.noFail) {
      if (margin === HitMargin.TooLate) {
        this.currentTileIndex = x + 1;
        this._judgeLastCorrectedTile = -1;
        this._consecMisses = 0;
        this.recordMargin(HitMargin.FailMiss);
        this.showJudgment(x + 1, landingTile, HitMargin.FailMiss);
        this.playHitForTile(x + 1);
        this.onManualCorrect?.();
      } else {
        this.recordMargin(margin);
        this.showJudgment(x, this.tiles.get(String(x)) ?? null, margin);
      }
    } else {
      this._consecMisses++;
      this.recordMargin(margin);
      this.showJudgment(x, this.tiles.get(String(x)) ?? null, margin);
      if (this._consecMisses >= 8) {
        this.manualDie(margin);
      }
    }
  }

  /**
   * 长按中段必须保持按住：若中段发现按键已全部松开（含丢 up 事件的情况）→ 提前松手失败。
   * 只作兜底；正常提前松手由 up 事件即时判定。
   */
  private checkHoldState(timeInLevel: number): void {
    if (!this.manualMode || this._manualDead || this.noFail) return;
    const x = this.currentTileIndex;
    if (x < 0 || x >= this.levelData.tiles.length - 1) return;
    if ((this.tileHoldLength[x] ?? -1) < 0) return;
    if (this.tileAuto[x]) return;
    if (this.isPreStartGraceActive()) return;
    const dur = this.tileDurations[x] || 0;
    if (dur <= 0) return;
    const progress = (timeInLevel - (this.tileStartTimes[x] || 0)) / dur;
    const releaseMargin = this.getHoldReleaseMargin(x);
    if (progress > 0.02 && progress < 1 - releaseMargin && this._keysDown === 0) {
      this.manualDie(HitMargin.TooEarly);
    }
  }

  /**
   * 玩家死亡：停止推进、显示 FAIL、停音乐。
   * 死亡条件：TooEarly/TooLate/OverPress/慢速到界 → Die → 非不死即真死。
   */
  private manualDie(margin: HitMargin): void {
    this._manualDead = true;
    this._consecMisses = 0;
    this.judgeDeadTiles++;
    this.deaths++;
    this.recordMargin(margin === HitMargin.TooEarly ? HitMargin.TooEarly : HitMargin.FailMiss);
    this.onManualFail?.();
    const tileIndex = this.currentTileIndex;
    const tile = (this.tiles.get(String(tileIndex)) ?? this.tiles.get(String(Math.max(tileIndex - 1, 0)))) ?? null;
    this.showJudgment(this.currentTileIndex, tile, margin === HitMargin.TooEarly ? HitMargin.TooEarly : HitMargin.FailMiss);
    this.music.pause?.();
    if (this.music.hasAudio) {
      // 不 seek，保留位置便于回看
    }
    // 死亡后停止打拍音（手动模式下命中音效由 playHitForTile 单发，连续轨道不应继续播放）
    this.hitsoundManager.stop();
  }

  /**
   * 游戏时间线起点（秒）：elapsedTime 到 timeInLevel（tile 时间线）的偏移。
   * tile1（判定/打拍音）= timeOrigin + tileStartTimes[1]。
   * - separate：tile1 对齐判定线墙钟（= 音乐开始 musicStartDelay + offset，
   *   即音乐开始后 4 拍，mpe），→ timeOrigin = musicStartDelay + offset - tileStartTimes[1]
   * - 非 separate：timeOrigin = offsetSec（tile1 = offset + floor1.entryTime = 判定时刻）
   */
  private getTimeOrigin(): number {
    const s = this.levelData.settings;
    const bpm0 = s.bpm || 100;
    const spb0 = 60 / bpm0;
    const ct0 = s.countdownTicks || 4;
    const cd0 = ct0 * spb0;
    const sepCd = isEnabled(s.separateCountdownTime);
    const offsetSec = (s.offset || 0) / 1000;
    if (!sepCd) return offsetSec;
    const t1 = this.tileStartTimes.length > 1 ? this.tileStartTimes[1] : (cd0 - spb0);
    return cd0 + offsetSec - t1;
  }

  /**
   * 手动模式判定：用按键时刻 vs 当前砖块出口时刻的误差。
   * 有效命中 → 推进到下一砖块并展示判定；miss → noFail 矫正 / 否则累计/死亡。
   */
  private judgePress(timeInLevel: number): void {
    if (this._manualDead) return;
    const n = this.levelData.tiles.length;
    let tileIndex = this.currentTileIndex;
    if (tileIndex >= n - 1) return;

    // 倒计时未结束（timeInLevel < 0）：按键无效，不能提前开始/推进
    if (timeInLevel < 0) return;

    // 暂停节拍事件（Pause）弧线延伸区间：球在 pause 区域时不响应按键，
    // 直到球离开 pause 区域回到标准弧线区间才允许判定。
    // pause 区域 = 弧线中由 Pause.extraRotation 贡献的额外部分。
    if (tileIndex < n - 1) {
      const extraRot = this.tileExtraRotations[tileIndex] || 0;
      if (extraRot > 0) {
        const totalAngle = this.tileTotalAngle[tileIndex];
        if (totalAngle !== 0) {
          // totalAngle 含 pause 额外旋转（CW 时为 −），基础弧 = totalAngle + B·extraRot·2π
          const B = this.tileIsCW[tileIndex] ? 1 : -1;
          const normalAngle = totalAngle + B * extraRot * 2 * Math.PI;
          const normalThreshold = Math.abs(normalAngle) / Math.abs(totalAngle);
          const startTime = this.tileStartTimes[tileIndex] || 0;
          const duration = this.tileDurations[tileIndex] || 0;
          if (duration > 0) {
            const progress = (timeInLevel - startTime) / duration;
            if (progress >= normalThreshold) return;
          }
        }
      }
    }

    // AutoPlayTiles: auto 砖块由 autoAdvanceAutoTiles() 自动推进，手动按键不触发判定
    if (this.tileAuto[tileIndex]) return;

    // 按键时刻已过当前砖块完美时刻 且 下一砖块是 midspin：
    // 按键应判定 midspin（球已到 midspin，防止按键被当前砖块"抢走"，midspin 漏按变 miss）。
    // 吸收窗口：midspin 前一个砖块的 perfectTime = 球到 midspin 时刻，玩家预判按键可能提前
    // ~100ms（人类反应误差），此时按键仍应判给 midspin。
    const curPerfectTime = (this.tileStartTimes[tileIndex] || 0) + (this.tileDurations[tileIndex] || 0);
    const nextIsMidspin = tileIndex + 1 < n && (tileDirection(this.levelData.tiles, tileIndex + 1) === 999);
    if (nextIsMidspin && timeInLevel >= curPerfectTime - 0.1) {
      tileIndex = tileIndex + 1;
    }

    // midspin（direction===999，angleData '!'）：midspinInfiniteMargin——任意时刻按键都命中，
    // 判定显示 Perfect（无限 margin），同时判定 midspin 与其后一个砖块（后者自动完美 Auto，无需再按）。
    const isMidspin = (tileDirection(this.levelData.tiles, tileIndex) === 999);
    if (isMidspin || nextIsMidspin) {
      console.log('[judge][midspin] pressT=', timeInLevel.toFixed(4), 'curIdx=', this.currentTileIndex, 'judgeIdx=', tileIndex, 'curPerfect=', curPerfectTime.toFixed(4), 'nextIsMidspin=', nextIsMidspin);
    }
    if (isMidspin) {
      // midspin 判定 = 同时判定 midspin（Perfect，无限 margin）与它后一个砖块（自动完美 Auto）。
      // 玩家落在 midspin 后一个砖块上（+1，不是 +2），下一拍在该砖块上正常按键。
      this.currentTileIndex = tileIndex + 1;
      this._judgeLastCorrectedTile = -1;
      this._consecMisses = 0;
      this.recordMargin(HitMargin.Perfect);
      this.recordMargin(HitMargin.Auto);
      // midspin 砖块本身展示 Perfect，后一个砖块展示 Auto（自动完美）
      this.showJudgment(tileIndex, this.tiles.get(String(tileIndex)) ?? null, HitMargin.Perfect);
      this.showJudgment(tileIndex + 1, this.tiles.get(String(tileIndex + 1)) ?? null, HitMargin.Auto);
      this.playHitForTile(tileIndex + 1);
      this.onManualHit?.();
      // 准度条：midspin 无限 margin → 0 误差
      this.hitErrorMeter?.addHit(0, this.tileBPM[tileIndex] || 100, this.songPitch, this.getTileMarginScale(tileIndex + 1), this.judgeConfig());
      return;
    }

    const perfectTime = (this.tileStartTimes[tileIndex] || 0) + (this.tileDurations[tileIndex] || 0);
    // 音乐位置 = timeInLevel + offset，拍点 = perfectTime + offset → 误差 = timeInLevel - perfectTime（两种模式统一）
    const errorMs = (timeInLevel - perfectTime) * 1000;
    const bpmTimesSpeed = this.tileBPM[tileIndex] || 100;
    const pitch = this.songPitch;
    const marginScale = this.getTileMarginScale(tileIndex);
    const margin = getHitMarginFromErrorMs(errorMs, bpmTimesSpeed, pitch, marginScale, this.judgeConfig());

    const landingTile = this.tiles.get(String(tileIndex + 1)) ?? null;
    if (isValidHit(margin, this.judgeHitMarginLimit)) {
      this.currentTileIndex++;
      this._judgeLastCorrectedTile = -1;
      this._consecMisses = 0;
      this.recordMargin(margin);
      this.showJudgment(tileIndex + 1, landingTile, margin);
      this.playHitForTile(tileIndex + 1);
      this.onManualHit?.();
      // 记录按键时机偏移（正=晚/慢，负=早/快），用于死亡后估算最优音频延迟
      this.hitErrorSamples.push(errorMs);
      // 准度条：有效命中按误差角度画线（正=晚 → 条上偏右）
      const errAngleDeg = (errorMs / 1000) * 3 * bpmTimesSpeed * pitch;
      this.hitErrorMeter?.addHit(errAngleDeg, bpmTimesSpeed, pitch, marginScale, this.judgeConfig());
    } else if (this.noFail) {
      // 不死模式：只有 miss（太晚）纠正前进；overload（太早）不推进、不死亡，
      // 玩家必须按节奏按键，不能乱按一路通关。
      if (margin === HitMargin.TooLate) {
        this.currentTileIndex++;
        this._judgeLastCorrectedTile = -1;
        this.recordMargin(HitMargin.FailMiss);
        this.showJudgment(tileIndex + 1, landingTile, HitMargin.FailMiss);
        this.playHitForTile(tileIndex + 1);
        this.onManualCorrect?.();
      } else {
        this.recordMargin(margin);
        this.showJudgment(tileIndex, this.tiles.get(String(tileIndex)) ?? null, margin);
      }
    } else {
      // 太早太晚等无效命中：累积失误，达阈值即死
      this._consecMisses++;
      this.recordMargin(margin);
      this.showJudgment(tileIndex, this.tiles.get(String(tileIndex)) ?? null, margin);
      if (this._consecMisses >= 8) {
        this.manualDie(margin);
      }
    }
  }

  /**
   * 手动模式超时未按：超过 Counted 边界 → 紫判矫正（noFail）或死亡（非 noFail）。
   * 用 while 快速追赶，避免一帧只补一个砖块。
   */
  private checkManualTooLate(timeInLevel: number): void {
    if (!this.manualMode || this._manualDead) return;
    // 首个落点判定窗口开始前：不做超时矫正（倒计时期间与 GO 后的提前期）
    if (this.isPreStartGraceActive()) return;
    const n = this.levelData.tiles.length;
    let guard = 0;
    while (guard < 64) {
      guard++;
      if (this._manualDead) return;
      const tileIndex = this.currentTileIndex;
      if (tileIndex >= n - 1) return;
      const perfectTime = (this.tileStartTimes[tileIndex] || 0) + (this.tileDurations[tileIndex] || 0);
      // 音乐位置 = timeInLevel + offset，拍点 = perfectTime + offset → 直接用 timeInLevel 比较
      const musicPos = timeInLevel;
      if (musicPos <= perfectTime) return;

      // 连续长按链：仍按住时跨过中间的长按砖（松手在链尾统一判定，链中不杀）
      if (this._keysDown > 0 &&
          (this.tileHoldLength[tileIndex] ?? -1) >= 0 &&
          (this.tileHoldLength[tileIndex + 1] ?? -1) >= 0) {
        this.currentTileIndex++;
        this._judgeLastCorrectedTile = -1;
        this._consecMisses = 0;
        this.recordMargin(HitMargin.Perfect);
        this.showJudgment(tileIndex + 1, this.tiles.get(String(tileIndex + 1)) ?? null, HitMargin.Perfect);
        this.playHitForTile(tileIndex + 1);
        continue;
      }

      const bpmTimesSpeed = this.tileBPM[tileIndex] || 100;
      const pitch = this.songPitch;
      const marginScale = this.getTileMarginScale(tileIndex + 1);
      const bounds = getBoundariesInDeg(bpmTimesSpeed, pitch, marginScale, this.judgeConfig());
      // 默认宽容 max(π, 2×Counted) 后才死；不死模式只过 Counted 即矫正
      const tooLateThreshold = this.noFail ? bounds.countedDeg : Math.max(Math.PI / 3 * 57.29578, bounds.countedDeg * 2);
      const errDeg = (musicPos - perfectTime) * 3 * bpmTimesSpeed * pitch;
      if (errDeg <= tooLateThreshold) return;

      if (this.noFail) {
        // midspin：矫正时落在其后一个砖块（+1），该砖块自动完美（Auto）
        const isMidspin = (tileDirection(this.levelData.tiles, tileIndex) === 999);
        if (isMidspin) {
          console.log('[tooLate][midspin] corrected tile', tileIndex, 'at t=', timeInLevel.toFixed(4), 'perfect=', perfectTime.toFixed(4));
        }
        if (isMidspin && tileIndex + 1 < n - 1) {
          this.currentTileIndex += 1;
          this._judgeLastCorrectedTile = tileIndex;
          this.recordMargin(HitMargin.FailMiss);
          this.recordMargin(HitMargin.Auto);
          this.showJudgment(tileIndex + 1, this.tiles.get(String(tileIndex + 1)) ?? null, HitMargin.FailMiss);
          this.playHitForTile(tileIndex + 1);
        } else {
          this.currentTileIndex++;
          this._judgeLastCorrectedTile = tileIndex;
          this.recordMargin(HitMargin.FailMiss);
          this.showJudgment(tileIndex + 1, this.tiles.get(String(tileIndex + 1)) ?? null, HitMargin.FailMiss);
          this.playHitForTile(tileIndex + 1);
        }
      } else {
        // 未开不死：超界直接死
        this.manualDie(HitMargin.TooLate);
        return;
      }
    }
  }

  /**
   * 播放某个砖块的 hitsound（判定命中/矫正时）。
   * 当前 hitsound 是整关合成的连续 buffer，手动模式下不适用；
   * 预留此处，未来可接入单发音效。
   */
  private playHitForTile(index: number): void {
    if (this._judgeHitsoundPlayed === index) return;
    this._judgeHitsoundPlayed = index;
    // TODO: 手动模式单发 hitsound
  }

  /**
   * 倒计时 HUD + sndHat tick。
   * tick0（"3"）在 elapsedTime = offsetSec（GetCountdownTime(0) = dspTimeSong + addoffset）。
   * - separate：tick0 = songposition -countdownDuration（球在倒计时期间绕 tile0 旋转），
   *   倒计时结束（elapsedTime = offsetSec + cd）后球才开始走 tile0 弧。
   * - 非 separate：tick0 = songposition 0（= tile0 弧起点，球已在走弧）。
   * 显示：3（tick0）/2（tick1）/1（tick2）/GO（tick countdownTicks-1），每个 tick 播一次 sndHat。
   */
  private updateCountdown(): void {
    const settings = this.levelData.settings;
    const bpm0 = settings.bpm || 100;
    const spb0 = 60 / bpm0;
    const ct = settings.countdownTicks || 4;
    const cd = ct * spb0;
    const offsetSec = (settings.offset || 0) / 1000;
    // 倒计时 tick0 在 elapsedTime = offsetSec（GetCountdownTime(0) = dspTimeSong + addoffset）
    const t = this.elapsedTime / 1000 - offsetSec;

    if (t >= cd) {
      if (this.countdownText !== '') this.countdownText = '';
      this._lastCountdownTick = -1;
      return;
    }
    if (t < 0) {
      this.countdownText = '';
      return;
    }

    const tickIdx = Math.floor(t / spb0); // 已过的 tick 数（0..ct-1）

    // 每个 tick 播一次 sndHat（含 tick0 开始瞬间）
    if (tickIdx > this._lastCountdownTick) {
      const end = Math.min(tickIdx, ct - 1);
      for (let k = this._lastCountdownTick + 1; k <= end; k++) {
        this.playCountdownHat();
      }
      this._lastCountdownTick = tickIdx;
    }

    // HUD 文本：3/2/1 → GO
    if (tickIdx >= ct - 1) {
      this.countdownText = 'GO';
    } else if (tickIdx >= 0) {
      this.countdownText = String(ct - 1 - tickIdx);
    } else {
      this.countdownText = '';
    }
  }

  /**
   * 从非开头启动（手打选中中间砖块播放）的预启动倒计时：3/2/1/GO + sndHat tick。
   * 数字阶段（3-2-1）时间冻结、球停在起始砖块 0°；GO（最后一拍）期间球立即开始运动。
   */
  private updatePreStartHold(delta: number): boolean {
    const settings = this.levelData.settings;
    const spb = 60 / (settings.bpm || 100);
    const ct = settings.countdownTicks || 4;
    const elapsed = this.preStartHoldTotal - this.preStartHoldMs; // ms

    const tickIdx = Math.min(ct - 1, Math.floor(elapsed / (spb * 1000)));
    if (tickIdx !== this.preStartHatTick) {
      this.preStartHatTick = tickIdx;
      this.playCountdownHat();
    }
    this.countdownText = tickIdx >= ct - 1 ? 'GO' : String(ct - 1 - tickIdx);

    this.preStartHoldMs -= delta * 1000;
    if (this.preStartHoldMs <= 0) {
      this.preStartHoldMs = 0;
      this.countdownText = '';
      this._lastCountdownTick = -1;
      return true;
    }
    return false;
  }

  /**
   * GO 后到首个落点判定窗口开始前的保护期：按键与超时矫正一律忽略。
   * 与游戏开局一致（开局倒计时期间 timeInLevel<0 的按键被忽略），
   * 避免"倒计时一结束就因提前按而 TooEarly miss"。
   */
  private isPreStartGraceActive(): boolean {
    if (this.preStartTileIndex < 0) return false;
    const t0 = this.elapsedTime / 1000 - this.getTimeOrigin();
    const perfect = (this.tileStartTimes[this.preStartTileIndex] ?? 0) + (this.tileDurations[this.preStartTileIndex] ?? 0);
    const bpm = this.tileBPM[this.preStartTileIndex] || 100;
    const pitch = this.songPitch;
    const marginScale = this.getTileMarginScale(this.preStartTileIndex);
    const bounds = getBoundariesInDeg(bpm, pitch, marginScale, this.judgeConfig());
    const countedSec = bounds.countedDeg / (3 * bpm * pitch);
    return t0 < perfect - countedSec;
  }

  /** 播放一次 hihat（sndHat）：白噪声 + 高通 + 短包络。 */
  private playCountdownHat(): void {
    const ctx = getSharedAudioContext();
    if (!ctx || ctx.state === 'suspended') return;

    if (!this._countdownHatBuffer) {
      const dur = 0.06;
      const sr = ctx.sampleRate;
      const buf = ctx.createBuffer(1, Math.ceil(sr * dur), sr);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
      }
      this._countdownHatBuffer = buf;
    }

    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this._countdownHatBuffer;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 6000;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.45, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
    src.connect(hp).connect(gain).connect(ctx.destination);
    src.start(now);
  }

  private formatHexColor(hex: string): string {
    return this.tileColorManager.formatHexColor(hex);
  }

  /**
   * 构建每个砖块的有效 hitsound：SetHitsound 事件从 floor 起作用于所有后续砖块，
   * 可被下一个 SetHitsound 覆盖。
   */
  private buildTileHitsounds(): void {
    // SetHitsound 是继承态：从事件所在砖起一直沿用到下一个 SetHitsound 之前。
    // 这里把"该砖自己的值"向前铺开成逐砖有效值；铺完之前留 HS_NO_TYPE 的
    // 前缀表示"还没出现过 SetHitsound"，那些砖用默认音。
    const n = this.hsTypeId.length;
    let curType = HS_NO_TYPE;
    let curVol = 0;
    for (let i = 0; i < n; i++) {
      const t = this.hsTypeId[i];
      if (t !== HS_NO_TYPE) { curType = t; curVol = this.hsVolume[i]; }
      else if (curType !== HS_NO_TYPE) {
        this.hsTypeId[i] = curType;
        this.hsVolume[i] = curVol;
      }
    }
  }

  /**
   * 该砖的有效 hitsound；没有则返回 null（用默认音）。
   *
   * 返回的是复用对象 `hsScratch`——调用点只读字段并立刻拷走，不持有引用。
   * 逐砖新建 `{type, volume}` 在千万级谱面上要多花几百 MB。
   */
  private hitsoundAt(i: number): { type: HitsoundType; volume: number } | null {
    const id = this.hsTypeId[i];
    if (id === undefined || id === HS_NO_TYPE) return null;
    this.hsScratch.type = this.hsTypeTable[id];
    this.hsScratch.volume = this.hsVolume[i];
    return this.hsScratch;
  }

  /** hitsound 名字 → 字符串表下标；表满 255 项后回退到 0（Kick）以保住 u8 的取值范围。 */
  private hitsoundTypeId(type: HitsoundType): number {
    const existing = this.hsTypeIndex.get(type);
    if (existing !== undefined) return existing;
    if (this.hsTypeTable.length >= HS_NO_TYPE) return 0;
    const id = this.hsTypeTable.length;
    this.hsTypeTable.push(type);
    this.hsTypeIndex.set(type, id);
    return id;
  }
  
  /**
   * Resolve a tile's absolute direction using the same convention as
   * calculateBasicTilePositions() — simple +180 for each 999.
   * Cache is built lazily on first call.
   */
  private getResolvedTileDirection(index: number): number {
    if (!this.resolvedTileDirections) {
      const angleData = this.levelData.angleData || [];
      const count = angleData.length;
      const resolved = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        resolved[i] = angleData[i] === 999 ? (resolved[i - 1] || 0) + 180 : angleData[i];
      }
      // 官方 scrLevelMaker：最后一个砖块没有下一块，exitangle 必须继承
      // 上一块的方向（entryangle + π），即 relativeAngle=180。
      // 谱面文件里的最后一个 angleData 可能是 0/右，不能拿它决定出口朝向。
      if (count > 1) resolved[count - 1] = resolved[count - 2];
      this.resolvedTileDirections = resolved;
    }
    // appendExtraTile 会在 angleData 末尾之外再加一块哨兵砖；
    // 它没有 angleData，出口方向同样继承上一块。
    if (index >= this.resolvedTileDirections.length) {
      return index > 0 ? this.getResolvedTileDirection(index - 1) : 0;
    }
    return this.resolvedTileDirections[index] ?? 0;
  }

  /**
   * Compute floor icon rotation angle for shader.
   * Twirl icons follow path direction with CW/CCW adjustment:
   *   CCW track: direction + π (180° CCW)
   *   CW track:  direction - π/3 (60° CW)
   * Speed/End icons: 0 (fixed to tile itself)
   */
  private getFloorIconAngle(index: number, hasTwirl: boolean): number {
    if (!hasTwirl) return 0;
    const dirRad = (this.getResolvedTileDirection(index) * Math.PI) / 180;
    const isCW = this.tileIsCW[index];
    return isCW ? dirRad - Math.PI / 3 : dirRad + Math.PI + Math.PI / 6;
  }

  /**
   * CustomFloorIcon → 本项目的 IconType。
   * 我们只有 End / Speed+ / Speed- / DoubleSnail / TwirlB1 / TwirlB-1 / TwirlR1 /
   * TwirlR-1 这几个素材；没有的（Checkpoint / HoldArrow* / HoldRelease* /
   * MultiPlanet* / Portal）退化成"不显示图标"。
   */
  private customFloorIconToType(icon: any, index: number): IconType | null {
      switch (icon) {
          case 'Snail': return 'Speed-';
          case 'DoubleSnail': return 'DoubleSnail';
          case 'Rabbit': return 'Speed+';
          case 'DoubleRabbit': return 'Speed+'; // 无 double-rabbit 素材 → 退化为单兔
          case 'Swirl': {
              const tileAngle = tileAngleOr(this.levelData.tiles, index, 180);
              const dir = this.tileIsCW[index] ? 1 : -1;
              return getTwirlTexture(tileAngle, dir);
          }
          default: return null; // None / Checkpoint / HoldArrow* / MultiPlanet* / Portal
      }
  }

  /**
   * Object(Floor) 装饰的旋转图标（Swirl/Twirl）：贴图变体 + 角度。
   * 与普通砖 getOrCreateTileMesh 的图标逻辑完全同源（getTwirlTexture +
   * getFloorIconAngle），这样对象装饰上的旋转图标朝向和普通轨道一致。
   */
  public getTileTwirlIconInfo(index: number): { texture: IconType; angle: number } {
    const tileAngle = tileAngleOr(this.levelData.tiles, index, 180);
    const dir = this.tileIsCW[index] ? 1 : -1;
    return {
      texture: getTwirlTexture(tileAngle, dir),
      angle: this.getFloorIconAngle(index, true),
    };
  }

  /**
   * Helper for InstancedMeshManager to generate geometry
   */
  private generateGeometryFromShapeKey(shapeKey: string): BufferGeometry | null {
    const parts = shapeKey.split('_');
    if (parts.length < 4) return null;

    const pred = parseFloat(parts[0]);
    const currentDirection = parseFloat(parts[1]);
    const is999 = parts[2] === 'true';
    const trackStyle = parts[3];

    const meshData = createTrackMesh(pred, currentDirection, is999, undefined, undefined, undefined, trackStyle);
    if (!meshData || !meshData.faces) return null;

    const geometry = new BufferGeometry();
    geometry.setIndex(meshData.faces);
    geometry.setAttribute('position', new Float32BufferAttribute(meshData.vertices, 3));
    geometry.setAttribute('color', new Float32BufferAttribute(meshData.colors, 3));
    // 沿轨道的 UV（样式渐变条采样用；实例材质按 style 采样 track-edge 贴图）
    // 样式条带 UV（构建器写入：v = 边缘 0 → 中心 1）；无 uv 的形状退回本体色
    const uvCount = Math.floor(meshData.vertices.length / 3);
    const uvArr = meshData.uvs && meshData.uvs.length === uvCount * 2
      ? meshData.uvs
      : Array.from({ length: uvCount * 2 }, (_, i) => (i % 2 === 0 ? 0.5 : 1));
    geometry.setAttribute('uv', new Float32BufferAttribute(uvArr, 2));
    geometry.computeVertexNormals();
    // 砖块辉度用：沿路径的完整长度（弯砖 AABB 不等于它）。
    if (meshData.tileLength) geometry.userData.tileLength = meshData.tileLength;
    if (meshData.tileWidth) geometry.userData.tileWidth = meshData.tileWidth;
    return geometry;
  }
  
  /**
   * Pre-synthesize hitsounds at level load time.
   * Groups timestamps by hitsound type to support per-tile overrides (SetHitsound)
   * and on-demand events (PlayHitsound).
   */
  private async preSynthesizeHitsounds(): Promise<void> {
    if (!this.tileStartTimes || this.tileStartTimes.length === 0) {
      console.log('[Player] No tileStartTimes, skipping hitsound synthesis');
      return;
    }
    if (this.tileStartTimes.length > HITSOUND_SYNTH_TILE_LIMIT) {
      console.warn(`[Player] skipping hitsound pre-synthesis for ${this.tileStartTimes.length} tiles (limit ${HITSOUND_SYNTH_TILE_LIMIT})`);
      return;
    }
    this.buildTileHitsounds();

    const lastTileTime = this.tileStartTimes[this.tileStartTimes.length - 1] || 0;
    const totalDuration = lastTileTime + 10;

    // Get default hitsound type from level settings
    const rawHitsound = this.levelData.settings?.hitsound;
    const defaultType = (!rawHitsound || rawHitsound === 'None' ? 'Kick' : rawHitsound) as HitsoundType;
    const defaultVolume = this.levelData.settings?.hitsoundVolume ?? 100;

    // Build per-type timestamp groups
    // Group 0: default type for all tiles without SetHitsound override
    const defaultTimestamps: number[] = [];
    // Additional groups: one per override type
    const overrideGroups: Map<string, { type: HitsoundType; volume: number; timestamps: number[] }> = new Map();

    // Process each tile
    for (let i = 1; i < this.tileStartTimes.length; i++) {
      const t = this.tileStartTimes[i];
      // 官方 scrConductor.PlayHitTimes：除 midspin 砖外每块砖都有打拍音。
      // 之前用 "angle !== 0" 过滤是错的——0° 砖没有音，而高 BPM 段几乎全是 0° 砖，
      // 所以那些段落整段静音（与合成策略无关）。这里改为只跳过 midspin。
      const isMidspin = i < tileCountOf(this.levelData.tiles) && tileDirection(this.levelData.tiles, i) === 999;
      if (i < tileCountOf(this.levelData.tiles) && !isMidspin) {
        const override = this.hitsoundAt(i);
        if (override) {
          const key = `${override.type}_${override.volume}`;
          let group = overrideGroups.get(key);
          if (!group) {
            group = { type: override.type, volume: override.volume, timestamps: [] };
            overrideGroups.set(key, group);
          }
          group.timestamps.push(t);
        } else {
          defaultTimestamps.push(t);
        }
      }
    }

    // Process PlayHitsound events
    for (const [floor, events] of this.tilePlayHitsoundEvents) {
      const startTime = this.tileStartTimes[floor] || 0;
      for (const evt of events) {
        const hsType = (evt.hitsound || defaultType) as HitsoundType;
        const hsVol = evt.hitsoundVolume != null ? evt.hitsoundVolume : defaultVolume;
        const key = `${hsType}_${hsVol}`;
        // Use the floors tile start time as the hitsound trigger time
        const t = startTime;
        if (hsType === defaultType && hsVol === defaultVolume) {
          defaultTimestamps.push(t);
        } else {
          let group = overrideGroups.get(key);
          if (!group) {
            group = { type: hsType, volume: hsVol, timestamps: [] };
            overrideGroups.set(key, group);
          }
          group.timestamps.push(t);
        }
      }
    }

    // Build the groups array
    const groups: TimestampGroup[] = [];
    if (defaultTimestamps.length > 0) {
      groups.push({ type: defaultType, volume: defaultVolume, timestamps: defaultTimestamps });
    }
    for (const group of overrideGroups.values()) {
      groups.push(group);
    }

    console.log(`[Player] preSynthesizeHitsounds: ${groups.length} groups, ${defaultTimestamps.length} default hits, ${overrideGroups.size} override groups, duration=${totalDuration.toFixed(2)}s`);
    await this.hitsoundManager.preSynthesize(groups, totalDuration);
  }
  
  /**
   * Pre-synthesize hitsounds with progress callback (public method for UI)
   * @param onProgress Progress callback (0-100)
   */
  public async preSynthesizeHitsoundsWithProgress(
    onProgress?: (percent: number) => void,
    onWorkerStatus?: (status: HitsoundSynthStatus) => void,
  ): Promise<void> {
    console.log('[Player] preSynthesizeHitsoundsWithProgress called');

    if (!this.hitsoundManager.isEnabled()) {
      if (onProgress) onProgress(100);
      return;
    }

    if (!this.tileStartTimes || this.tileStartTimes.length === 0) {
      if (onProgress) onProgress(100);
      return;
    }
    if (this.tileStartTimes.length > HITSOUND_SYNTH_TILE_LIMIT) {
      // 几千万砖逐个合成打拍音既耗时又需要巨量时间戳数组；超大谱面直接跳过。
      console.warn(`[Player] skipping hitsound pre-synthesis for ${this.tileStartTimes.length} tiles (limit ${HITSOUND_SYNTH_TILE_LIMIT})`);
      if (onProgress) onProgress(100);
      return;
    }
    this.buildTileHitsounds();

    const lastTileTime = this.tileStartTimes[this.tileStartTimes.length - 1] || 0;
    const totalDuration = lastTileTime + 10;

    const rawHitsound = this.levelData.settings?.hitsound;
    const defaultType = (!rawHitsound || rawHitsound === 'None' ? 'Kick' : rawHitsound) as HitsoundType;
    const defaultVolume = this.levelData.settings?.hitsoundVolume ?? 100;

    const defaultTimestamps: number[] = [];
    const overrideGroups: Map<string, { type: HitsoundType; volume: number; timestamps: number[] }> = new Map();

    for (let i = 1; i < this.tileStartTimes.length; i++) {
      const t = this.tileStartTimes[i];
      // 官方 scrConductor.PlayHitTimes：除 midspin 砖外每块砖都有打拍音。
      // 之前用 "angle !== 0" 过滤是错的——0° 砖没有音，而高 BPM 段几乎全是 0° 砖，
      // 所以那些段落整段静音（与合成策略无关）。这里改为只跳过 midspin。
      const isMidspin = i < tileCountOf(this.levelData.tiles) && tileDirection(this.levelData.tiles, i) === 999;
      if (i < tileCountOf(this.levelData.tiles) && !isMidspin) {
        const override = this.hitsoundAt(i);
        if (override) {
          const key = `${override.type}_${override.volume}`;
          let group = overrideGroups.get(key);
          if (!group) {
            group = { type: override.type, volume: override.volume, timestamps: [] };
            overrideGroups.set(key, group);
          }
          group.timestamps.push(t);
        } else {
          defaultTimestamps.push(t);
        }
      }
    }

    for (const [floor, events] of this.tilePlayHitsoundEvents) {
      const startTime = this.tileStartTimes[floor] || 0;
      for (const evt of events) {
        const hsType = (evt.hitsound || defaultType) as HitsoundType;
        const hsVol = evt.hitsoundVolume != null ? evt.hitsoundVolume : defaultVolume;
        const key = `${hsType}_${hsVol}`;
        if (hsType === defaultType && hsVol === defaultVolume) {
          defaultTimestamps.push(startTime);
        } else {
          let group = overrideGroups.get(key);
          if (!group) {
            group = { type: hsType, volume: hsVol, timestamps: [] };
            overrideGroups.set(key, group);
          }
          group.timestamps.push(startTime);
        }
      }
    }

    const groups: TimestampGroup[] = [];
    if (defaultTimestamps.length > 0) {
      groups.push({ type: defaultType, volume: defaultVolume, timestamps: defaultTimestamps });
    }
    for (const group of overrideGroups.values()) {
      groups.push(group);
    }

    // MultiPlanet 变化音（官方 scrConductor 532-536）：落到与前一砖 numPlanets 不同的砖时，
    // 在该砖命中时刻追加 VehiclePositive（增星）/ VehicleNegative（减星），音量 ×0.6。
    const vehiclePositive: number[] = [];
    const vehicleNegative: number[] = [];
    for (let i = 1; i < this.tileStartTimes.length; i++) {
      const prevN = this.tileNumPlanets[i - 1] || 2;
      const curN = this.tileNumPlanets[i] || 2;
      if (curN === prevN) continue;
      const t = this.tileStartTimes[i];
      if (curN > prevN) vehiclePositive.push(t);
      else vehicleNegative.push(t);
    }
    if (vehiclePositive.length > 0) {
      groups.push({ type: 'VehiclePositive', volume: defaultVolume * 0.6, timestamps: vehiclePositive });
    }
    if (vehicleNegative.length > 0) {
      groups.push({ type: 'VehicleNegative', volume: defaultVolume * 0.6, timestamps: vehicleNegative });
    }

    console.log(`[Player] preSynthesizeHitsoundsWithProgress: ${groups.length} groups, ${defaultTimestamps.length} default hits, ${overrideGroups.size} override groups`);
    await this.hitsoundManager.preSynthesize(groups, totalDuration, onProgress, onWorkerStatus);
  }
  
  /**
   * Build spatial index for fast visibility checks
   * Groups tiles into grid cells for O(1) lookup
   */
  private buildSpatialIndex(): void {
    this.spatialGrid.clear();
    const tiles = this.levelData.tiles;
    if (!tiles) return;
    
    const gridSize = this.spatialGridSize;
    const n = tileCountOf(tiles);
    for (let i = 0; i < n; i++) {
      const cellX = Math.floor(this.tilePositions.getX(i) / gridSize);
      const cellY = Math.floor(this.tilePositions.getY(i) / gridSize);
      // 无碰撞网格 key：旧式 `cellX * 100000 + cellY` 在纵向绕出 50 万单位后
      // 会把不同列合并（key 相等），一次视野查询返回远处大量砖。这里给 cy 加偏移
      // 并用 2^22 间距，支持 ±2M 个单元（grid=5 → ±1000 万世界单位）无碰撞。
      const key = cellX * 4194304 + (cellY + 2097152);
      
      let list = this.spatialGrid.get(key);
      if (list === undefined) {
        list = [];
        this.spatialGrid.set(key, list);
      }
      list.push(i);
    }
  }
  
  private appendExtraTile(): void {
    const tiles = this.levelData.tiles;
    const n0 = tiles ? tiles.length : 0;
    if (n0 === 0) return;

    // 超大谱面：tilePositions 还没算（跳过 basicPositions），而这里只需要
    // 方向/长度元数据；位置稍后由 PositionTrackManager 全量写入。
    // 哨兵砖长度固定 1（真值只用于相机/动画基准，PositionTrack 会覆盖位置）。
    if (this.isHugeLevel && isCompactTiles(tiles)) {
      // 不用 getResolvedTileDirection：它会为 67M 砖建 268MB 方向缓存并再扫一遍。
      // 哨兵砖方向只影响它自己的形状，位置/角度都会被后续 PositionTrack 全量覆盖。
      const raw = n0 > 1 ? tileDirection(tiles, n0 - 2) : tileDirection(tiles, n0 - 1);
      const direction = raw === 999 ? 180 : raw;
      tiles.appendTile(direction, 180, direction, tileTwirl(tiles, n0 - 1));
      return;
    }

    // Determine length from last segment if possible
    let length = 1.0;
    if (n0 > 1) {
       for (let i = n0 - 1; i > 0; i--) {
           const dx = this.tilePositions.getX(i) - this.tilePositions.getX(i - 1);
           const dy = this.tilePositions.getY(i) - this.tilePositions.getY(i - 1);
           const dist = Math.sqrt(dx*dx + dy*dy);
           if (dist > 0.01) {
               length = dist;
               break;
           }
       }
    }

    // Direction (absolute angle in degrees)。
    // 最后一砖的 exitAngle 继承上一砖的方向（官方 relativeAngle=180）；
    // 不能用最后一个 angleData（可能恒为 0/右）。
    const direction = n0 > 1
        ? this.getResolvedTileDirection(n0 - 2)
        : this.getResolvedTileDirection(n0 - 1);
    const rad = (direction * Math.PI) / 180;
    const newX = this.tilePositions.getX(n0 - 1) + Math.cos(rad) * length;
    const newY = this.tilePositions.getY(n0 - 1) + Math.sin(rad) * length;

    if (isCompactTiles(tiles)) {
        tiles.appendTile(direction, 180, direction, tileTwirl(tiles, n0 - 1));
    } else {
        const lastTile = tiles[n0 - 1];
        tiles.push({
            ...lastTile,
            position: [newX, newY],
            angle: 180,
            direction: direction,
            index: n0
        });
    }
    this.tilePositions.set(n0, newX, newY);
  }

  /**
   * 解析 MultiPlanet 的 `planets` 字段。
   * 官方枚举 PlanetCount：TwoPlanets=2 / ThreePlanets=3（所以官方钳到 3）；
   * 我们同时接受数字、"3"、"3Planets"、FourPlanets..EightPlanets（>3 官方未发布但可运行），
   * 统一钳制到 2..8。
   */
  private parseMultiPlanetCount(raw: unknown): number {
    const clamp = (n: number): number => Math.max(2, Math.min(8, Math.floor(n)));
    if (typeof raw === 'number' && Number.isFinite(raw)) return clamp(raw);
    if (typeof raw === 'string') {
      const s = raw.trim();
      const digits = /^(\d+)/.exec(s);
      if (digits) return clamp(parseInt(digits[1], 10));
      const words: Record<string, number> = {
        Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8,
      };
      const word = /^([A-Za-z]+?)(?:Planets)?$/.exec(s);
      if (word && words[word[1]] !== undefined) return clamp(words[word[1]]);
    }
    return 2;
  }

  private calculateCumulativeRotations(): void {
    const tiles = this.levelData.tiles;
    if (!tiles || tiles.length === 0) return;

    const n = tiles.length;
    // cumulativeRotations 只写不读（全仓无读取点），直接不再分配。
    this.tileStartTimes = new Float64Array(n);
    // 单砖时长用 f32 足够（相对精度 1e-7，最小的高速砖也在 µs 级），省 268MB。
    this.tileDurations = new Float32Array(n - 1);
    this.tileExtraRotations = new Float32Array(n);
    this.tileIsCW = new Uint8Array(n);
    this.tileBPM = new Float32Array(n);
    this.tileStartAngle = new Float32Array(n - 1);
    this.tileTotalAngle = new Float32Array(n - 1);
    // tileStartDist/tileEndDist 仅被 void 掉（实际几何用 tilePositions 计算），
    // 不再为 67M 砖分配两份 268MB 数组。
    this.tileStartDist = new Float32Array(0);
    this.tileEndDist = new Float32Array(0);
    this.tileStickToFloors = new Uint8Array(n);
    this.tileAuto = new Uint8Array(n);
    this.tileNumPlanets = new Uint8Array(n);
    this.tilePivotPlanetId = new Int8Array(n);
    this.tilePlanetListRef = new Int16Array(n);
    this.tilePivotPos = new Int8Array(n);
    this.planetListTable = [];
    const hasMultiPlanet = this.actionIndex.hasActive('MultiPlanet');
    const planetListRefMap = new Map<string, number>();
    const planetListRefOf = (ids: number[]): number => {
      const key = ids.join(',');
      let ref = planetListRefMap.get(key);
      if (ref === undefined) {
        ref = this.planetListTable.length;
        this.planetListTable.push(ids.slice());
        planetListRefMap.set(key, ref);
      }
      return ref;
    };

    if (!hasMultiPlanet) {
      // 默认 2 星、红/蓝交替枢轴：一次性 fill，循环里不再逐砖 join 字符串。
      this.tileNumPlanets.fill(2);
      this.tilePlanetListRef.fill(0);
      this.tilePivotPlanetId.fill(0);
      this.tilePivotPos.fill(0);
      for (let i = 0; i < n; i++) {
        const p = i & 1;
        this.tilePivotPlanetId[i] = p;
        this.tilePivotPos[i] = p;
      }
      this.planetListTable = [[0, 1]];
    }
    
    // Initialize tileStickToFloors from PositionTrackManager
    const defaultStick = this.levelData.settings?.stickToFloors !== false;
    if (this.positionTrackManager?.hasStickOverrides()) {
      for (let i = 0; i < n; i++) {
        this.tileStickToFloors[i] = this.positionTrackManager.getStickToFloors(i) ? 1 : 0;
      }
    } else {
      this.tileStickToFloors.fill(defaultStick ? 1 : 0);
    }
    
    this.tileStartTimes[0] = 0;
    
    let totalRotation = 0;
    let totalTime = 0;
    
    // Initial settings
    let currentBPM = this.levelData.settings.bpm || 100;
    let isCW = true;
    let autoPlayTiles = false; // AutoPlayTiles running state

    // ── MultiPlanet：行星列表模拟（颜色 id 列表 + 枢轴位置）────────────
    // 增删星的参照星是【事件砖的前一砖】的枢轴：枢轴切换发生在过砖之后，
    // 星数变更那一刻参照星仍指向前一砖。
    //   增星 = 插到参照星之前（新星成为参照星的前驱 = 不在轨道上的那几颗）；
    //   减星 = 移除参照星的前驱（就是那些不在轨道上的星）；随后下标相应前移。
    // 逐砖推进：离开该砖时移动星 = next；midspin 且 N>2 时 = prev。
    let numPlanets = 2;
    const planetIds: number[] = [0, 1];          // 红、蓝
    const planetPool: number[] = [2, 3, 4, 5, 6, 7]; // 绿、黄、紫、粉、橙、青
    let chosenPos = 0;                            // 当前枢轴在列表中的位置
    let prevPivotPos = 0;                         // 前一砖枢轴的下标（增删星参照）

    /**
     * 应用一次星数变化（含多次连增/连减）。
     * 参照星 = 前一砖枢轴 prevPivotPos；本砖枢轴（移动星）与参照星在变更后必须保留。
     */
    const applyMultiPlanetCount = (req: number): void => {
        if (req === numPlanets) return;
        const moverId = planetIds[chosenPos];
        const refId = planetIds[prevPivotPos];
        if (req > numPlanets) {
            // 增星：逐颗插到参照星之前（后续插入仍落在参照星之前）
            for (let k = 1; k <= req - numPlanets; k++) {
                const id = planetPool.shift();
                if (id === undefined) break;
                planetIds.splice(prevPivotPos + k - 1, 0, id);
            }
        } else {
            // 减星：移除参照星的前驱（可能跨列表尾）
            const remove = numPlanets - req;
            const positions: number[] = [];
            for (let k = 1; positions.length < remove && k <= numPlanets; k++) {
                const pos = (prevPivotPos - k + numPlanets) % numPlanets;
                if (planetIds[pos] === moverId) continue; // 保险：本砖枢轴永不被移除（补取更远的前驱）
                positions.push(pos);
            }
            positions.sort((a, b) => a - b); // 低下标先回池：队首为下标最大的被移除星（下次增星优先复用）
            const removed = positions.map(pos => planetIds[pos]);
            for (let k = positions.length - 1; k >= 0; k--) planetIds.splice(positions[k], 1);
            for (const id of removed) planetPool.unshift(id);
        }
        numPlanets = planetIds.length;
        chosenPos = Math.max(0, planetIds.indexOf(moverId));
        prevPivotPos = Math.max(0, planetIds.indexOf(refId));
    };

    // ── 热循环去抖动：紧凑 store 直接读 typed array，事件按 floor 游标推进 ──
    const compactTiles = isCompactTiles(tiles);
    const compactStore = compactTiles ? tiles as any : null;
    const dirArr: ArrayLike<number> | null = compactStore?.direction ?? null;
    const angleArr: ArrayLike<number> | null = compactStore?.angle ?? null;
    const posX = this.tilePositions.x;
    const posY = this.tilePositions.y;
    const twirlBitmap = this.twirlAt;
    const eventFloors: number[] = Array.from(this.tileEvents.keys()).sort((a, b) => a - b);
    let eventCursor = 0;
    const hasHolds = this.tileHoldLength.length > 0;
    // 无 ScaleRadius/Hold 时，砖间相对方向就是上一砖的出口方向；只有 PositionTrack
    // 造成不连续的那一砖才需要 atan2。67M 砖下可省 6700 万次 atan2。
    const useLiveAngles = this.tileRadiusScale.length > 0 || this.tileHoldDistance.length > 0;
    const positionBreakFloors = new Set<number>();
    if (!useLiveAngles) {
      this.actionIndex.forEach('PositionTrack', (a) => {
        const f = Math.floor(a.floor ?? 0);
        positionBreakFloors.add(f);
        positionBreakFloors.add(f + 1);
      });
    }
    let prevExitAngle = 0;

    // We iterate through tiles to calculate the rotation/time to reach the NEXT tile.
    for (let i = 0; i < n - 1; i++) {
        // Twirl 位图：先在当前砖翻转方向（等价于原事件序里的 Twirl；bit1 = 净翻转奇数次）
        if (twirlBitmap[i] & 2) isCW = !isCW;
        // Process events for current tile
        let extraRotation = 0;
        let events: any[] | undefined;
        if (eventCursor < eventFloors.length && eventFloors[eventCursor] === i) {
            events = this.tileEvents.get(i);
            eventCursor++;
        }
        const dirRaw = dirArr ? dirArr[i] : tileDirection(tiles, i);
        if (events) {
            for (let j = 0; j < events.length; j++) {
                const event = events[j];
                if (!isEventActive(event)) continue;
                
                if (event.eventType === 'Twirl') {
                    isCW = !isCW;
                } else if (event.eventType === 'SetSpeed') {
                    if (event.speedType === 'Multiplier') {
                        currentBPM *= event.bpmMultiplier;
                    } else {
                        currentBPM = event.beatsPerMinute;
                    }
                } else if (event.eventType === 'Pause') {
                    // 原版只在有下一砖且非 midspin 的 floor 上应用 Pause 的
                    // extraBeats；midspin 的 Pause 不应延长/加转。
                    if (dirRaw !== 999) {
                        // 官方旧版 LevelData 的 Pause 迁移/兼容规则：对“被迫
                        // turnaround”的发卡弯（角度 360°），Pause duration 要减 1。
                        // 例：本谱 floor1788 = 发卡弯 + Pause1；官方只按 2 拍走，
                        // 老实现按 3 拍走 → 正好慢 1 拍。普通 Pause 不变。
                        const rel = tileAngleOr(tiles, i, 180);
                        const isForcedTurnaround = Math.abs(Math.abs(rel) - 360) < 0.01;
                        const dur = isForcedTurnaround
                            ? Math.max(0, (event.duration || 0) - 1)
                            : (event.duration || 0);
                        extraRotation += dur / 2.0;
                    }
                } else if (event.eventType === 'AutoPlayTiles') {
                    autoPlayTiles = event.enabled !== false;
                } else if (event.eventType === 'MultiPlanet') {
                    applyMultiPlanetCount(this.parseMultiPlanetCount(event.planets));
                    // 若前一砖是 midspin，midspin 砖直接继承新的数量
                    if (i > 0 && tileDirection(tiles, i - 1) === 999) {
                        this.tileNumPlanets[i - 1] = numPlanets;
                    }
                }
            }
        }
        
        // AutoPlayTiles: event on tile i → tiles i+1 onwards are auto (not including i)
        if (autoPlayTiles) {
            this.tileAuto[i + 1] = 1;
        }

        // MultiPlanet：记录本砖的 N 与枢轴，再推进枢轴
        if (hasMultiPlanet) {
            this.tileNumPlanets[i] = numPlanets;
            this.tilePivotPlanetId[i] = planetIds[chosenPos] ?? 0;
            this.tilePlanetListRef[i] = planetListRefOf(planetIds);
            this.tilePivotPos[i] = chosenPos;
            prevPivotPos = chosenPos;   // 下一砖事件增删星的参照（枢轴过砖后才切换）
            if (numPlanets > 2 && dirRaw === 999) {
                chosenPos = (chosenPos - 1 + numPlanets) % numPlanets;   // midspin：prev
            } else {
                chosenPos = (chosenPos + 1) % numPlanets;                 // 常规：next
            }
        }
        
        this.tileIsCW[i] = isCW ? 1 : 0;
        this.tileBPM[i] = currentBPM;
        
        const pivotX = posX[i];
        const pivotY = posY[i];

        let startAngle = 0;
        if (i === 0) {
            startAngle = ((this.levelData.settings.rotation || 0) + 180) * Math.PI / 180;
        } else if (useLiveAngles || positionBreakFloors.has(i)) {
            startAngle = Math.atan2(posY[i - 1] - pivotY, posX[i - 1] - pivotX);
        } else {
            startAngle = prevExitAngle;
        }

        // tile0：floor0.angleLength = (countdownTicks-1)×π + GetAngleMoved(270°, exitangle, cw)
        // exitangle = (90 - angle)°，GetAngleMoved = (180 + angle) mod 360（mpe: angle=180 → 0°）。
        // 倒计时自转 (countdownTicks-1)×180° 并入：progress<0 球反向转，[0,1] 走完自转+弧到 tile1。
        // midspin（direction===999）：angleLength = 0（即时砖块，无弧）。
        const isMidspinTile = dirRaw === 999;
        const angleDeg = angleArr ? angleArr[i] : tileAngleOr(tiles, i, 180);
        let totalAngle: number;
        if (i === 0) {
            const cdTicks = this.levelData.settings.countdownTicks || 4;
            const movedDeg = ((180 + angleDeg) % 360 + 360) % 360;
            totalAngle = ((cdTicks - 1) * 180 + movedDeg) * Math.PI / 180;
        } else if (isMidspinTile) {
            totalAngle = 0;
        } else {
            totalAngle = (angleDeg * Math.PI) / 180;
        }
        if (isCW) totalAngle = -totalAngle;

        // ── MultiPlanet（官方 scrLevelMaker.CalculateFloorEntryTimes 787-801 /
        //    CalculateSingleFloorAngleLength 730-751）──
        // N>2 时官方取 GetTimeBetweenAngles(entry + num3, exit)，num3 = inverse(N)=π(N−2)/N
        // （按方向取符号）；mod 2π 后等价于 扫角 = mod(|基础角| − inverse(N), 2π)。
        // midspin 砖 num3=0 不改变；prevfloor 是 midspin 时 num3 再减 (2π+inverse)，mod 后抵消。
        // 扫角 ≈0 或 ≈2π 时官方把 angleLength 置 2π（turnaround：球再绕一整圈），时长 2 拍。
        let sweepAngle = Math.abs(totalAngle);
        if (i > 0 && !isMidspinTile && numPlanets > 2) {
            const inverseAngle = Math.PI * (numPlanets - 2) / numPlanets;
            const TAU = 2 * Math.PI;
            if (tileDirection(tiles, i - 1) !== 999) {
                sweepAngle = ((sweepAngle - inverseAngle) % TAU + TAU) % TAU;
            }
            if (sweepAngle <= 1e-6 || sweepAngle >= TAU - 1e-6) sweepAngle = TAU;
        }

        // angleLength 同时决定实际运动：视觉扫角也用 sweepAngle。
        // 砖角 < inverse(N) 时扫角回绕成大圈（如 N=3、50° → 350°），= inverse(N) 时整圈。
        // Hold：holdLength>0 → 扫角 += holdLength×2π（官方 CalculateSingleFloorAngleLength 757）。
        // 时长 = 扫角/π 拍，因此自动获得 +2×holdLength 拍（与官方 CalculateFloorEntryTimes 一致）。
        const holdLen = hasHolds && i > 0 ? (this.tileHoldLength[i] ?? -1) : -1;
        if (holdLen >= 0 && i > 0) {
          // 官方 scnGame 608-620：holdDistance = (duration×2+1) × distanceMultiplier/100；
          // 近零/整圈砖（瞬时/turnaround）→ 0。applyRadiusScaleOffsets 用它偏移下一砖位置。
          const TAU = 2 * Math.PI;
          const nearZero = sweepAngle <= 1e-5 || Math.abs(sweepAngle - TAU) <= 1e-5;
          this.tileHoldDistance[i] = nearZero ? 0 : (holdLen * 2 + 1) * (this.tileHoldMult[i] || 1);
        }
        if (holdLen > 0) sweepAngle += holdLen * 2 * Math.PI;

        const dirSign = isCW ? -1 : 1;
        totalAngle = dirSign * (sweepAngle + extraRotation * 2 * Math.PI);

        const rotationAmount = (sweepAngle + extraRotation * 2 * Math.PI) / (2 * Math.PI);
        const duration = (rotationAmount * 2) * (60 / currentBPM);
        
        totalRotation += rotationAmount;
        totalTime += duration;
        
        this.tileStartAngle[i] = startAngle;
        this.tileTotalAngle[i] = totalAngle;
        prevExitAngle = startAngle + totalAngle;
        
        this.tileDurations[i] = duration;
        this.tileExtraRotations[i] = extraRotation;
        this.tileStartTimes[i+1] = totalTime;
    }
    
    // 不 shift：tileStartTimes[0] = 0（tile0 弧起点 = timeInLevel 0），
    // tileStartTimes[1] = floor1.entryTime（倒计时结束后的弧拍数）——与 songposition 时间线一致。
    
    // Handle the last tile
    if (n > 0) {
        const lastIndex = n - 1;
        if (this.twirlAt[lastIndex] & 2) isCW = !isCW;
        let extraRotation = 0;
        const events = this.tileEvents.get(lastIndex);
        if (events) {
            for (let j = 0; j < events.length; j++) {
                const event = events[j];
                if (!isEventActive(event)) continue;
                if (event.eventType === 'Twirl') isCW = !isCW;
                else if (event.eventType === 'SetSpeed') {
                    if (event.speedType === 'Multiplier') currentBPM *= event.bpmMultiplier;
                    else currentBPM = event.beatsPerMinute;
                } else if (event.eventType === 'Pause') {
                    extraRotation += (event.duration || 0) / 2.0;
                } else if (event.eventType === 'MultiPlanet') {
                    applyMultiPlanetCount(this.parseMultiPlanetCount(event.planets));
                    if (lastIndex > 0 && tileDirection(tiles, lastIndex - 1) === 999) {
                        this.tileNumPlanets[lastIndex - 1] = numPlanets;
                    }
                }
            }
        }
        this.tileIsCW[lastIndex] = isCW ? 1 : 0;
        this.tileBPM[lastIndex] = currentBPM;
        this.tileExtraRotations[lastIndex] = extraRotation;
        if (hasMultiPlanet) {
            this.tileNumPlanets[lastIndex] = numPlanets;
            this.tilePivotPlanetId[lastIndex] = planetIds[chosenPos] ?? 0;
            this.tilePlanetListRef[lastIndex] = planetListRefOf(planetIds);
            this.tilePivotPos[lastIndex] = chosenPos;
        }
    }
    
    this.totalLevelRotation = totalRotation;
  }

  private initRenderer(): void {
    // If already initialized and not switching, skip
    if (this.rendererInitialized && this.renderer) {
      return;
    }

    console.log('Initializing renderer (type:', this.rendererType, ')');

    // Clean up old renderer safely
    const oldRenderer = this.renderer;
    if (oldRenderer) {
      try {
        // Check if renderer is properly initialized before disposing
        const hasBackend = (oldRenderer as any).backend !== undefined && (oldRenderer as any).backend !== null;
        if (hasBackend || this.rendererType === 'webgl') {
          if (this.container && oldRenderer.domElement && oldRenderer.domElement.parentNode === this.container) {
            this.container.removeChild(oldRenderer.domElement);
          }
          oldRenderer.dispose();
        }
      } catch (e) {
        console.warn('Error disposing old renderer:', e);
      }
      this.renderer = null as any;
    }

    // Check WebGPU support only once
    if (this.webgpuSupported === null) {
      this.webgpuSupported = this.checkWebGPUSupport();
    }

    if (this.rendererType === 'webgpu' && this.webgpuSupported) {
      try {
        const gpuRenderer = new WebGPURenderer({ alpha: true, antialias: this.resolveAntialias() });
        this.renderer = gpuRenderer;
        this.rendererInitialized = true;

        // Handle WebGPU device loss
        (gpuRenderer as any).init().then(() => {
          const device = (gpuRenderer as any).backend.device;
          if (device) {
            device.lost.then((info: any) => {
              console.warn('WebGPU device lost:', info.message);
              if (info.reason !== 'destroyed') {
                this.rendererInitialized = false;
                this.initRenderer();
              }
            });
          }
        }).catch((e: Error) => {
          console.warn('WebGPU initialization failed in init():', e);
        });
      } catch (e) {
        console.warn('WebGPU initialization failed, falling back to WebGL:', e);
        this.rendererType = 'webgl';
      }
    }
    
    // Create WebGL renderer if WebGPU not used
    if (!this.rendererInitialized) {
      if (this.rendererType === 'webgpu') {
        console.warn('WebGPU not supported, using WebGL');
        this.rendererType = 'webgl';
      }
      
      try {
        // 抗锯齿按设置解析（auto = 桌面开 / 移动关）。手机/平板 tiler GPU（如 Mali-G 系列）上
        // 4× MSAA 是纯带宽开销，满屏 alpha 混合场景下最拖帧率；canvas 本身有缩放，损失不可见。
        this.renderer = new WebGLRenderer({ 
          alpha: true, 
          antialias: this.resolveAntialias(),
          powerPreference: 'high-performance',
          failIfMajorPerformanceCaveat: false,
          // 装饰遮罩（MaskingType Mask/VisibleInside/VisibleOutsideMask）用 stencil 实现。
          // three r163+ 默认 stencil:false，不显式打开的话所有遮罩都失效（装饰会一直可见）。
          stencil: true,
        });
        this.rendererInitialized = true;
      } catch (e) {
        console.error('Failed to create WebGL renderer:', e);
        // Try with minimal settings
        try {
          this.renderer = new WebGLRenderer({ 
            alpha: false, 
            antialias: false,
            stencil: true,
          });
          this.rendererInitialized = true;
        } catch (e2) {
          console.error('Failed to create even basic WebGL renderer:', e2);
          return;
        }
      }
    }
    
    this.applyPixelRatio();

    // Initialize ShakeScreen
    this.shakeScreen = new ShakeScreen();

    // 到这一步 rendererType 才最终确定（WebGPU 不支持时会回落 webgl）
    if (this.decorationManager) {
      this.decorationManager.backdropBlendEnabled = (this.rendererType === 'webgl');
    }

    // Initialize Bloom / Filters (WebGL only)
    if (this.rendererType === 'webgl') {
      const fw = this.container?.clientWidth || window.innerWidth;
      const fh = this.container?.clientHeight || window.innerHeight;
      this.bloomEffect = new BloomEffect();
      this.bloomEffect.setSize(fw, fh);
      this.filterManager?.dispose();
      this.filterManager = new FilterManager();
      this.filterManager.onBloom = (enabled, intensity) => {
        this.bloomEnabled = enabled;
        this.bloomTween = null;
        this.bloomIntensity = intensity * 100;
        this.bloomEffect?.setEnabled(enabled);
        this.bloomEffect?.setIntensity(this.bloomIntensity / 100);
      };
      this.filterManager.setSize(fw, fh);
      this.bgFilterManager?.dispose();
      this.bgFilterManager = new FilterManager();
      this.bgFilterManager.setSize(fw, fh);
      this.hallOfMirrors?.dispose();
      this.hallOfMirrors = new HallOfMirrors();
      this.hallOfMirrors.setSize(fw, fh);
      // 重建（含 WebGL 上下文恢复）时清掉旧实例，避免它的背景闪光平面留在主场景里
      if (this.flashEffect) {
        this.flashEffect.dispose();
        this.flashEffect = null;
      }
      this.flashEffect = new FlashEffect();
      // legacyFlash 谱面：FG/BG 共用闪屏状态（新 Flash 覆盖另一面），见 FlashEffect.startFlash。
      // version < 4 的老谱面同样按 legacy 处理。
      {
        const s: any = this.levelData?.settings;
        this.flashEffect.setLegacyFlash(!!s?.legacyFlash || (typeof s?.version === 'number' && s.version < 4));
      }
      // Background 闪光属于主场景（砖块下面一层）；Foreground 闪光仍是上层叠层。
      this.flashEffect.attachToScene(this.scene);
    }
    
    // Handle WebGL context loss (only add once)
    if (this.rendererType === 'webgl' && !this.isRestoringContext) {
      const canvas = this.renderer.domElement;
      canvas.addEventListener('webglcontextlost', (event) => {
        event.preventDefault();
        console.warn('WebGL context lost, will attempt to restore...');
        this.isRestoringContext = true;
        this.rendererInitialized = false;
      }, false);
      
      canvas.addEventListener('webglcontextrestored', () => {
        console.log('WebGL context restored');
        this.isRestoringContext = false;
        // 上下文恢复时可能正处在 renderer 重建/销毁的中间态；没有 renderer
        //（或 HMR 已销毁旧 Player）时不要在旧 canvas 回调里 setSize。
        if (this.renderer) this.onWindowResize();
      }, false);
    }
    
    // If container exists (runtime switch), re-attach
    if (this.container) {
      this.container.appendChild(this.renderer.domElement);
      this.onWindowResize();
    }
  }

  /**
   * Check if WebGPU is supported
   */
  private checkWebGPUSupport(): boolean {
    // Check for WebGPU API
    if (!navigator.gpu) {
      return false;
    }
    
    // Try to get adapter
    try {
      // This is async in reality, but we'll do a basic check
      // The actual adapter request will happen when WebGPURenderer is created
      return true;
    } catch {
      return false;
    }
  }

  public setRenderer(type: 'webgl' | 'webgpu'): void {
    if (this.rendererType === type) return;
    this.rendererType = type;
    this.rendererInitialized = false;
    this.initRenderer();
  }

  public setRenderMethod(method: 'sync' | 'async'): void {
    this.renderMethod = method;
  }

  public setShowTrail(show: boolean): void {
    if (this.showTrail === show) return;
    this.showTrail = show;
    // Recreate planets with new trail setting if they exist
    if (this.planetRed || this.planetBlue) {
      this.removePlanets();
      this.createPlanets();
    }
  }

  /** 行星虚线环显示开关（设置项）；关闭时立即隐藏所有环。 */
  public setPlanetRingEnabled(enabled: boolean): void {
    if (this.showPlanetRing === enabled) return;
    this.showPlanetRing = enabled;
    if (!enabled) {
      for (const ring of this.planetRingsById) ring?.setVisible(false);
    }
  }

  /** 拖尾采样率模式：fixed=固定 100 点/秒；bpm=随当前有效 BPM 提高采样率。 */
  public setTrailSampleMode(mode: 'fixed' | 'bpm'): void {
    this.trailSampleMode = mode;
  }

  private disableTrackTexture: boolean = false;
  private _textureAutoDisabled: boolean = false;

  public setDisableTrackTexture(disabled: boolean): void {
    if (this.disableTrackTexture === disabled) return;
    this.disableTrackTexture = disabled;
    this._textureAutoDisabled = false; // reset so zoom logic re-evaluates
    if (this.instancedMeshManager) {
      this.instancedMeshManager.setTileTextureEnabled(!disabled, true);
    }
  }

  public setHitsoundEnabled(enabled: boolean): void {
    this.hitsoundManager.setEnabled(enabled);
  }

  public setTargetFramerate(framerate: TargetFramerateType): void {
    this.targetFramerate = framerate;
    this.updateFrameInterval();
  }

  /** pixelRatio = native 取设备 DPR，否则取 min(DPR, renderScale)，限制填充率开销。 */
  private applyPixelRatio(): void {
    const dpr = window.devicePixelRatio || 1;
    const ratio = this.renderScale === 'native' ? dpr : Math.min(dpr, parseFloat(this.renderScale));
    this.renderer.setPixelRatio(ratio);
  }

  /** 手机/平板检测：触摸 + 移动 UA。用于关闭 MSAA 等填充率敏感的渲染特性。 */
  private static isMobileDevice(): boolean {
    if (typeof navigator === 'undefined') return false;
    const touch = navigator.maxTouchPoints > 1 || 'ontouchstart' in window;
    return touch && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  }

  /** 抗锯齿最终值：auto = 桌面开 / 移动关；on / off 强制。上下文创建时一次性生效。 */
  private resolveAntialias(): boolean {
    if (this.antialiasMode === 'on') return true;
    if (this.antialiasMode === 'off') return false;
    return !Player.isMobileDevice();
  }

  /** 切换抗锯齿模式（需重建渲染上下文才能生效，与 setRenderer 同机制）。 */
  public setAntialias(mode: AntialiasModeType): void {
    if (this.antialiasMode === mode) return;
    this.antialiasMode = mode;
    if (!this.renderer) return; // 尚未初始化：initRenderer 时自然生效
    this.rendererInitialized = false;
    this.initRenderer();
  }

  public setRenderScale(scale: RenderScaleType): void {
    if (this.renderScale === scale) return;
    this.renderScale = scale;
    this.applyPixelRatio();
  }

  /** 切换输入方式：两者均为主线程高精度时间戳队列（worker 实现已不再创建线程，见 WorkerInputManager）。 */
  public setInputMethod(method: InputMethodType): void {
    if (this.inputMethod === method) return;
    const wasAttached = this.inputAttached;
    if (wasAttached) this.inputQueue.detach();
    this.inputQueue.clear();
    this.inputQueue = method === 'worker' ? new WorkerInputManager() : new AsyncInputManager();
    this.inputMethod = method;
    if (wasAttached) this.inputQueue.attach();
  }

  public setOGGCompression(enabled: boolean): void {
    this.hitsoundManager.setOGGCompression(enabled);
  }

  private updateFrameInterval(): void {
    if (this.targetFramerate === 'auto') {
      // Use monitor refresh rate (no limiting)
      this.frameInterval = 0;
    } else if (this.targetFramerate === 'unlimited') {
      this.frameInterval = 0;
    } else {
      const fps = parseInt(this.targetFramerate, 10);
      this.frameInterval = 1000 / fps; // milliseconds per frame
    }
  }

  /**
   * SetFrameRate：按事件给定的帧率限制"画面刷新"，`enabled:false` 时解除。
   *
   * 只挡渲染、不挡 updatePlayer —— 判定/球位/时钟照常按真实 delta 推进，
   * 所以这是纯视觉降帧（画面按 24fps 刷新但判定精度不变），
   * 而不像设置项那样整帧跳过、把谱面跑慢。
   * 帧率低于 1 会让画面几乎不刷新（表现为"卡死"），所以下限钳到 1。
   */
  private processFrameRateEvent(ev: any): void {
    const enabled = isEnabled(ev.enabled);
    const raw = typeof ev.frameRate === 'number' && isFinite(ev.frameRate) ? ev.frameRate : 0;
    const fps = Math.max(raw, 1);
    this.frameRateEventInterval = enabled && raw > 0 ? 1000 / fps : 0;
    debugLog('[FrameRate] event fps=' + raw + ' enabled=' + enabled
      + ' → 渲染限速间隔=' + this.frameRateEventInterval.toFixed(2) + 'ms');
  }

  public createPlayer(container: HTMLElement): void {
    this.container = container;
    
    // Append current renderer element
    this.container.appendChild(this.renderer.domElement);
    
    // Create overlay HUD (2D canvas on top of WebGL)
    this.overlayHUD = new OverlayHUD(container);
    this.overlayHUD.setRecordingMode(this.recordingMode);

    // 准度条（判定误差显示，底部中央）
    this.hitErrorMeter = new HitErrorMeter(container);
    this.hitErrorMeter.setVisible(false);
    this.hitErrorMeter.setEnabled(this.showHitErrorMeter);
    
    this.onWindowResize();
    
    this.updateVisibleTiles(); // Initial render of tiles
    
    this.setupEventListeners();
    
    this.startRenderLoop();
  }

  /**
   * 分帧/异步创建装饰物并构建时间轴（加载界面可显示进度）。
   * loadMethod 对应"谱面载入方式"设置：
   *   sync   → 同步完成（无进度，最快）
   *   async  → 每帧分块创建（不卡 UI，可显示进度）
   *   worker → 同样分块（THREE 对象必须在主线程创建，无法真正放进 Worker）
   */
  public async buildDecorationsAsync(
    loadMethod: 'sync' | 'async' | 'worker' = 'async',
    onProgress?: (fraction: number, phase: string) => void,
  ): Promise<void> {
    const dm = this.decorationManager;
    if (!dm || this._decorationsBuilt) return;

    const total = dm.decoSourceCount;
    const tStart = performance.now();
    // 分帧创建期间隐藏装饰物，避免未定位的实例堆在原点闪现（加载弹窗覆盖时也干净）
    dm.setRootVisible(false);
    if (loadMethod === 'sync') {
      while (dm.materializeChunk(total || 1)) { /* drain synchronously */ }
    } else {
      // 每帧按时间预算分块，避免重型装饰（文字/粒子）撑爆一帧
      const budgetMs = loadMethod === 'worker' ? 12 : 8;
      while (dm.materializedCount < total) {
        // Player 在加载途中被销毁则中止
        if (this.decorationManager !== dm) return;
        const frameStart = performance.now();
        while (dm.materializedCount < total && performance.now() - frameStart < budgetMs) {
          dm.materializeChunk(32);
        }
        onProgress?.(total > 0 ? dm.materializedCount / total : 1, 'decorations');
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    }
    if (this.decorationManager !== dm) return;
    const tMat = performance.now();
    dm.finishMaterialize();
    const tEv = performance.now();
    dm.buildTimelineKeyframes(this.timelineManager);
    const tKf = performance.now();
    (dm as any)._timelineManager = this.timelineManager;
    dm.refreshAnimatedDecos();
    this._decorationsBuilt = true;
    this._idleDecorSig = ''; // 装饰重建：强制下一次静止帧重采样
    dm.setRootVisible(true);
    onProgress?.(1, 'decorations');
    debugLog(`[Decoration] build: count=${total} materialize=${(tMat - tStart).toFixed(0)}ms events=${(tEv - tMat).toFixed(0)}ms keyframes=${(tKf - tEv).toFixed(0)}ms`);
  }
  
  private setupEventListeners(): void {
    if (!this.container) return;
    
    // Store bound handlers so we can remove them later
    this.boundHandlers = {
      resize: this.onWindowResize.bind(this) as EventListener,
      mousedown: this.onMouseDown.bind(this) as unknown as EventListener,
      mousemove: this.onMouseMove.bind(this) as unknown as EventListener,
      mouseup: this.onMouseUp.bind(this) as unknown as EventListener,
      mouseleave: this.onMouseUp.bind(this) as unknown as EventListener,
      wheel: this.onWheel.bind(this) as unknown as EventListener,
      touchstart: this.onTouchStart.bind(this) as unknown as EventListener,
      touchmove: this.onTouchMove.bind(this) as unknown as EventListener,
      touchend: this.onTouchEnd.bind(this) as unknown as EventListener,
      contextmenu: ((e: Event) => e.preventDefault()) as EventListener,
    };
    
    // Window resize
    window.addEventListener('resize', this.boundHandlers.resize as EventListener);

    // Mouse events
    this.container.addEventListener('mousedown', this.boundHandlers.mousedown as EventListener);
    this.container.addEventListener('mousemove', this.boundHandlers.mousemove as EventListener);
    this.container.addEventListener('mouseup', this.boundHandlers.mouseup as EventListener);
    this.container.addEventListener('mouseleave', this.boundHandlers.mouseleave as EventListener);
    this.container.addEventListener('wheel', this.boundHandlers.wheel as EventListener);
    
    // Touch events
    this.container.addEventListener('touchstart', this.boundHandlers.touchstart as EventListener, { passive: false });
    this.container.addEventListener('touchmove', this.boundHandlers.touchmove as EventListener, { passive: false });
    this.container.addEventListener('touchend', this.boundHandlers.touchend as EventListener);
    
    this.container.addEventListener('contextmenu', this.boundHandlers.contextmenu as EventListener);
  }
  
  private removeEventListeners(): void {
    if (!this.container) return;
    
    if (this.boundHandlers.resize) {
      window.removeEventListener('resize', this.boundHandlers.resize as EventListener);
    }
    
    if (this.boundHandlers.mousedown) {
      this.container.removeEventListener('mousedown', this.boundHandlers.mousedown as EventListener);
      this.container.removeEventListener('mousemove', this.boundHandlers.mousemove as EventListener);
      this.container.removeEventListener('mouseup', this.boundHandlers.mouseup as EventListener);
      this.container.removeEventListener('mouseleave', this.boundHandlers.mouseleave as EventListener);
      this.container.removeEventListener('wheel', this.boundHandlers.wheel as EventListener);
      
      this.container.removeEventListener('touchstart', this.boundHandlers.touchstart as EventListener);
      this.container.removeEventListener('touchmove', this.boundHandlers.touchmove as EventListener);
      this.container.removeEventListener('touchend', this.boundHandlers.touchend as EventListener);
      
      this.container.removeEventListener('contextmenu', this.boundHandlers.contextmenu as EventListener);
    }
    
    this.boundHandlers = {};
  }

  // --- Interaction Handlers ---

  /** 编辑器浮层（装饰面板/gizmo）上的鼠标、滚轮、触摸不能驱动相机或选砖。 */
  private isDecorationEditorUiEvent(event: Event): boolean {
    const target = event.target as HTMLElement | null;
    return !!target?.closest?.('[data-decoration-editor-ui]');
  }

  private onMouseDown(event: MouseEvent): void {
    if (this.isDecorationEditorUiEvent(event)) {
      // 面板拖窗/滚动时不要留下一个“上一帧 mousedown 坐标”，
      // 否则指针在 Canvas 上松开会被误判成点击。
      this.isDragging = false;
      this.mouseDownPos = { x: -1e9, y: -1e9 };
      return;
    }
    if (event.button === 0) { // Left click
      if (this.isManualPlayViewLocked) return; // 手动播放中：拖动不带动预览视角
      this.isDragging = true;
      this.previousMousePosition = { x: event.clientX, y: event.clientY };
      this.mouseDownPos = { x: event.clientX, y: event.clientY };
    }
  }

  private onMouseMove(event: MouseEvent): void {
    if (this.isDecorationEditorUiEvent(event)) return;
    if (!this.isDragging) return;
    if (this.isManualPlayViewLocked) return; // 手动播放中：即使已在拖动也不移动视角

    const deltaX = event.clientX - this.previousMousePosition.x;
    const deltaY = event.clientY - this.previousMousePosition.y;
    
    // Calculate world units per pixel
    const zoom = this.camera.zoom || 1.0;
    const frustumHeight = (this.camera.top - this.camera.bottom) / zoom;
    const unitsPerPixel = frustumHeight / this.container!.clientHeight;

    this.cameraPosition.x -= deltaX * unitsPerPixel;
    this.cameraPosition.y += deltaY * unitsPerPixel;
    
    this.camera.position.x = this.cameraPosition.x;
    this.camera.position.y = this.cameraPosition.y;

    this.updateVisibleTiles();

    this.previousMousePosition = { x: event.clientX, y: event.clientY };
  }

  private onMouseUp(event: MouseEvent): void {
    if (this.editorInteractionActive) {
      this.isDragging = false;
      return;
    }
    if (this.isDecorationEditorUiEvent(event)) {
      this.isDragging = false;
      return;
    }
    const dx = event.clientX - this.mouseDownPos.x;
    const dy = event.clientY - this.mouseDownPos.y;
    const wasClick = Math.sqrt(dx * dx + dy * dy) < 5;
    this.isDragging = false;

    if (wasClick && event.button === 0) {
      this.handleTileClick(event);
    }
  }

  private handleTileClick(event: MouseEvent): void {
    if (this.editorInteractionActive) return;
    if (this.isPlaying) return;
    if (!this.container) return;
    // Ignore clicks on UI overlays (buttons, etc.) — only handle canvas area
    if (event.target !== this.container && !(event.target as HTMLElement)?.closest?.('canvas')) return;
    const rect = this.container.getBoundingClientRect();

    // 编辑器装饰选择优先于砖块选择；点击空白仍可继续选砖。
    if (this.decorationSelectionEnabled) {
      const decoId = this.pickDecorationAt(event.clientX, event.clientY);
      if (decoId) {
        this.selectDecoration(decoId);
        return;
      }
      this.selectDecoration(null);
    }

    const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(new Vector2(x, y), this.camera);

    const meshes: Mesh[] = [];
    for (const [, mesh] of this.tiles) {
      if (mesh.geometry) meshes.push(mesh);
    }
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (hits.length > 0) {
      const hitMesh = hits[0].object as Mesh;
      let tileIdx: number | null = null;
      for (const [id, mesh] of this.tiles) {
        if (mesh === hitMesh) { tileIdx = parseInt(id, 10); break; }
      }
      if (tileIdx !== null && !isNaN(tileIdx)) {
        this.selectTile(tileIdx);
        return;
      }
    }
    this.deselectTile();
  }

  public selectTile(index: number, moveCamera: boolean = true): void {
    if (index < 0 || index >= this.levelData.tiles.length) return;
    console.log('[selectTile]', index, 'moveCamera:', moveCamera);
    // Restore old selection color before switching
    if (this.selectedTileIndex !== null && this.selectedTileIndex !== index) {
      this.restoreTileColor(this.selectedTileIndex);
    }
    this.selectedTileIndex = index;
    this.selectionTime = 0;
    if (moveCamera && !this.isPlaying) this.moveCameraToTile(index);
  }

  public deselectTile(): void {
    if (this.selectedTileIndex !== null) {
      this.restoreTileColor(this.selectedTileIndex);
    }
    this.selectedTileIndex = null;
    this._targetCamPos = null;
  }

  // ── Editor decoration selection / transform ─────────────────────────────

  public setDecorationSelectionEnabled(enabled: boolean): void {
    this.decorationSelectionEnabled = enabled;
    if (!enabled) this.selectDecoration(null);
  }

  public setEditorInteractionActive(active: boolean): void {
    this.editorInteractionActive = active;
    if (active) this.isDragging = false;
  }

  public selectDecoration(id: string | null): void {
    if (this.selectedDecorationId === id) return;
    this.selectedDecorationId = id;
    if (id) {
      this.deselectTile();
      // 选中时刷新一次 Camera/parallax 位置，避免 gizmo 用初始化时的
      // container 位置，和实际图片屏幕位置不一致。
      this.updateDecorations();
    }
    this.onDecorationSelected?.(id);
  }

  public getDecorationEditorList(): DecorationEditorInfo[] {
    return this.decorationManager?.getDecorationEditorInfo() ?? [];
  }

  public updateDecorationTransform(id: string, patch: DecorationEditorPatch): boolean {
    const ok = this.decorationManager?.updateDecorationTransform(id, patch) ?? false;
    if (ok) {
      this._decorationEditorDirty = true;
      // 暂停/编辑器空闲帧不会自动跑装饰更新；立即应用一次，保证
      // Camera/parallax/instanced 路径与 gizmo 框同步（无需开始播放）。
      this.updateDecorations();
    }
    return ok;
  }

  public resetDecorationTransform(id: string): boolean {
    const ok = this.decorationManager?.resetDecorationTransform(id) ?? false;
    if (ok) {
      this._decorationEditorDirty = true;
      this.updateDecorations();
    }
    return ok;
  }

  public getDecorationScreenBox(id: string): {
    left: number; top: number; right: number; bottom: number;
    centerX: number; centerY: number; width: number; height: number;
  } | null {
    if (!this.container || !this.camera || !this.decorationManager) return null;
    const corners = this.decorationManager.getDecorationEditorCorners(id);
    if (corners.length === 0) return null;
    const rect = this.container.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [wx, wy] of corners) {
      const v = new Vector3(wx, wy, 0).project(this.camera);
      const sx = rect.left + (v.x + 1) * 0.5 * rect.width;
      const sy = rect.top + (1 - v.y) * 0.5 * rect.height;
      minX = Math.min(minX, sx); maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy); maxY = Math.max(maxY, sy);
    }
    if (!isFinite(minX) || !isFinite(minY)) return null;
    return {
      left: minX, top: minY, right: maxX, bottom: maxY,
      centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2,
      width: maxX - minX, height: maxY - minY,
    };
  }

  private pickDecorationAt(clientX: number, clientY: number): string | null {
    const list = this.getDecorationEditorList();
    let best: { id: string; area: number; z: number } | null = null;
    for (const info of list) {
      if (!info.visible || info.maskingType === 'Mask') continue;
      const box = this.getDecorationScreenBox(info.id);
      if (!box) continue;
      if (clientX < box.left || clientX > box.right || clientY < box.top || clientY > box.bottom) continue;
      const area = Math.max(1, box.width * box.height);
      const z = info.worldPosition[2] ?? 0;
      // 前景（z 大）优先；同一层取更小的包围框，避免大背景抢走点击。
      if (!best || z > best.z + 1e-5 || (Math.abs(z - best.z) <= 1e-5 && area < best.area)) {
        best = { id: info.id, area, z };
      }
    }
    return best?.id ?? null;
  }

  /** Convert a screen-space drag (CSS pixels, y down) to a world-space delta. */
  public screenDeltaToWorld(dx: number, dy: number): { x: number; y: number } {
    if (!this.container || !this.camera) return { x: 0, y: 0 };
    const h = Math.max(1, this.container.clientHeight);
    const unitsPerPx = ((this.camera.top - this.camera.bottom) / (this.camera.zoom || 1)) / h;
    const rot = this.camera.rotation.z;
    const c = Math.cos(rot), s = Math.sin(rot);
    return {
      x: (dx * c + dy * s) * unitsPerPx,
      y: (dx * s - dy * c) * unitsPerPx,
    };
  }

  public resetCameraZoomRotation(): void {
    this.zoomMultiplier = 1.0;
    this.camera.rotation.z = 0;
    if (this.cameraController) {
      this.cameraController.resetRotationAndZoom();
    }
  }

  private restoreTileColor(index: number): void {
    if (this.tileColorManager) {
      const base = this.tileColorManager.getTileColor(index);
      if (base) {
        const colorHex = this.formatHexColor(base.color);
        const bgHex = this.formatHexColor(base.secondaryColor);
        if (this.instancedMeshManager) {
          this.instancedMeshManager.updateTileColor(index, colorHex, bgHex);
        }
        const mesh = this.tiles.get(index.toString());
        if (mesh && mesh.material) {
          (mesh.material as MeshBasicMaterial).color.setHex(parseInt(base.color, 16));
        }
      }
    }
  }

  public getTileTimeMs(index: number): number {
    if (index < 0 || index >= this.tileStartTimes.length) return 0;
    return (this.tileStartTimes[index] + this.getTimeOrigin()) * 1000;
  }

  public getTileIndexAtTime(timeMs: number): number {
    const timeInLevel = timeMs / 1000 - this.getTimeOrigin();
    const times = this.tileStartTimes;
    let lo = 0, hi = times.length - 1;
    let idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid] <= timeInLevel) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return idx;
  }

  private moveCameraToTile(index: number): void {
    if (index < 0 || index >= tileCountOf(this.levelData.tiles)) return;
    this._targetCamPos = new Vector3(this.tilePositions.getX(index), this.tilePositions.getY(index), 0);
  }

  /**
   * 手动模式播放中（非 auto 且正在跑）：触摸/鼠标拖动与双指缩放禁用——
   * 手指/鼠标是打歌输入，拖动或缩放会带动预览视角影响发挥；
   * 滚轮缩放（onWheel）不受限；暂停/停止/切回 auto 后自动恢复。
   */
  private get isManualPlayViewLocked(): boolean {
    return this.manualMode && this.isPlaying && !this.isPaused;
  }

  private onWheel(event: WheelEvent): void {
    if (this.isDecorationEditorUiEvent(event)) return;
    event.preventDefault();
    
    const zoomSpeed = 0.1;
    if (event.deltaY < 0) {
      this.zoomMultiplier *= (1 + zoomSpeed);
    } else {
      this.zoomMultiplier /= (1 + zoomSpeed);
    }
    
    // Clamp zoom multiplier
    this.zoomMultiplier = Math.max(0.1, Math.min(this.zoomMultiplier, 10));
    
    this.onWindowResize();
  }

  // Touch support (simplified)
  private onTouchStart(event: TouchEvent): void {
    if (this.isDecorationEditorUiEvent(event)) return;
    if (event.touches.length === 1) {
      // 手动播放中：单指是打歌输入，不启动视角拖动（见 isManualPlayViewLocked）
      if (this.isManualPlayViewLocked) return;
      this.isDragging = true;
      this.previousMousePosition = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    } else if (event.touches.length === 2) {
      this.isDragging = false;
      // 手动播放中：禁用双指缩放——两指是打歌输入，缩放手势会干扰判定/带动预览视角；
      // 滚轮缩放（onWheel）不受影响；暂停/切回 auto 后自动解禁。
      if (this.isManualPlayViewLocked) {
        this.initialPinchDistance = 0;
        return;
      }
      const dx = event.touches[0].clientX - event.touches[1].clientX;
      const dy = event.touches[0].clientY - event.touches[1].clientY;
      this.initialPinchDistance = Math.sqrt(dx*dx + dy*dy);
      this.initialZoom = this.zoomMultiplier;
    }
  }

  private onTouchMove(event: TouchEvent): void {
    if (this.isDecorationEditorUiEvent(event)) return;
    event.preventDefault();
    if (this.isDragging && event.touches.length === 1) {
      if (this.isManualPlayViewLocked) return; // 手动播放中：拖动不带动预览视角
      const touch = event.touches[0];
      const deltaX = touch.clientX - this.previousMousePosition.x;
      const deltaY = touch.clientY - this.previousMousePosition.y;
      
      const zoom = this.camera.zoom || 1.0;
      const frustumHeight = (this.camera.top - this.camera.bottom) / zoom;
      const unitsPerPixel = frustumHeight / this.container!.clientHeight;
      
      this.cameraPosition.x -= deltaX * unitsPerPixel;
      this.cameraPosition.y += deltaY * unitsPerPixel;
      
      this.camera.position.x = this.cameraPosition.x;
      this.camera.position.y = this.cameraPosition.y;
      
      this.updateVisibleTiles();
      
      this.previousMousePosition = { x: touch.clientX, y: touch.clientY };
    } else if (event.touches.length === 2) {
      // 手动播放中禁用双指缩放，见 onTouchStart / isManualPlayViewLocked
      if (this.isManualPlayViewLocked) return;
      const dx = event.touches[0].clientX - event.touches[1].clientX;
      const dy = event.touches[0].clientY - event.touches[1].clientY;
      const distance = Math.sqrt(dx*dx + dy*dy);
      
      if (this.initialPinchDistance > 0) {
        const scale = distance / this.initialPinchDistance;
        this.zoomMultiplier = this.initialZoom * scale;
        this.zoomMultiplier = Math.max(0.1, Math.min(this.zoomMultiplier, 10));
        this.onWindowResize();
      }
    }
  }

  private onTouchEnd(): void {
    this.isDragging = false;
    this.initialPinchDistance = 0;
  }

  public setStatsCallback(callback: (stats: { fps: number; time: number; tileIndex: number; tileBPM: ArrayLike<number>; tileStartTimes: ArrayLike<number>; totalTiles: number }) => void): void {
    this.onStatsUpdate = callback;
  }

  public setStatsPanel(enabled: boolean): void {
    try {
      if (enabled && !this.stats) {
        // Create stats.js panel
        this.stats = new Stats();
        this.stats.showPanel(0); // 0: fps, 1: ms, 2: mb, 3+: custom
        this.stats.dom.style.position = 'absolute';
        this.stats.dom.style.top = '64px';
        this.stats.dom.style.left = '16px';
        if (this.container) {
          this.container.appendChild(this.stats.dom);
        }
      } else if (!enabled && this.stats) {
        // Remove stats.js panel
        if (this.stats.dom.parentNode) {
          this.stats.dom.parentNode.removeChild(this.stats.dom);
        }
        this.stats = null;
      }
    } catch (e) {
      console.warn('Failed to initialize stats.js:', e);
      this.stats = null;
    }
  }

  /** 冻结看门狗：每 2s 检查一次播放时间是否推进；长帧也记录（排查 canvas 卡死）。 */
  private _wdLastCheckMs = 0;
  private _wdLastElapsed = 0;
  private _wdStuckChecks = 0;
  /** 上一次 renderPlayer 被跳过的原因（'' = 正常渲染）。 */
  private _lastRenderSkip = '';
  /** updatePlayer 累计抛异常次数（超过 3 次不再重复打印，避免刷屏）。 */
  private _updateErrors = 0;
  /**
   * 长帧归因环形缓冲（最多 24 条，超出丢最旧）。
   * 主循环卡顿时 DevTools 也会一起卡，没法"边拖边调函数"，
   * 所以在这里自动记录，事后用 __adojasSpikes() 取。
   */
  private _spikes: Array<Record<string, unknown>> = [];

  private runWatchdog(nowMs: number): void {
    if (nowMs - this._wdLastCheckMs < 2000) return;
    this._wdLastCheckMs = nowMs;
    const active = this.isPlaying && !this.isPaused && !this._manualDead;
    if (!active) {
      this._wdStuckChecks = 0;
      this._wdLastElapsed = this.elapsedTime;
      return;
    }
    if (Math.abs(this.elapsedTime - this._wdLastElapsed) < 1) {
      this._wdStuckChecks++;
      if (this._wdStuckChecks === 2) {
        console.warn('[Watchdog] 播放时间未推进（画面可能冻结）:', JSON.stringify(this.debugState()));
      }
    } else {
      this._wdStuckChecks = 0;
    }
    this._wdLastElapsed = this.elapsedTime;
  }

  /** 运行时状态快照（console: __adojasState()）。 */
  public debugState(): Record<string, unknown> {
    const gl = (this.renderer as any)?.getContext?.();
    const info = (this.renderer as any)?.info;
    return {
      playing: this.isPlaying,
      paused: this.isPaused,
      dead: this._manualDead,
      restoringContext: this.isRestoringContext,
      rendererInitialized: this.rendererInitialized,
      rendererType: this.rendererType,
      ctxLost: !!(gl && gl.isContextLost?.()),
      lastRenderSkip: this._lastRenderSkip,
      hidden: typeof document !== 'undefined' ? document.hidden : undefined,
      elapsedMs: Math.round(this.elapsedTime),
      tile: this.currentTileIndex,
      render: info ? { calls: info.render?.calls, triangles: info.render?.triangles, textures: info.memory?.textures } : undefined,
      perf: { ...this._perf },
    };
  }

  private startRenderLoop(): void {
    let lastTime = performance.now();
    let frameCount = 0;
    let fps = 0;
    let fpsTime = lastTime;

    const animate = (time: number) => {
      try {
        this.stats?.begin();
      } catch (e) {
        // ignore stats errors
      }
      
      this.animationId = requestAnimationFrame(animate);
      
      // Frame rate limiting
      if (this.frameInterval > 0) {
        const elapsed = time - this.lastFrameTime;
        if (elapsed < this.frameInterval) {
          try {
            this.stats?.end();
          } catch (e) {
            // ignore stats errors
          }
          return; // Skip this frame
        }
        this.lastFrameTime = time - (elapsed % this.frameInterval);
      }
      
      const delta = (time - lastTime) / 1000;
      lastTime = time;
      // 长帧告警：JS 卡住 >1s（与帧率限制无关）→ 记录状态便于定位 canvas 卡死
      if (delta > 1.0 && !document.hidden) {
        console.warn('[Watchdog] 长帧 ' + Math.round(delta * 1000) + 'ms:', JSON.stringify(this.debugState()));
      }
      const tFrame = performance.now();
      // 帧间隔（与 total 对比可区分"我们的帧时间"与"帧间阻塞/合成/GC"）
      if (this._lastAnimateTime > 0) this.perfAdd('frameGap', tFrame - this._lastAnimateTime);
      this._lastAnimateTime = tFrame;
      
      if (this.isPlaying && !this.isPaused && !this._manualDead) {
        const tU = performance.now();
        // 必须包住：updatePlayer 抛异常会让同一帧的 renderPlayer 不执行，
        // 表现成"画面卡死但循环还在跑"，而且不一定有明显报错。
        // 这里吞掉异常并计数，把"沉默卡死"变成"能看见的报错"。
        try {
          this.updatePlayer(delta);
        } catch (e) {
          this._updateErrors++;
          if (this._updateErrors <= 3) {
            console.error('[Player] updatePlayer 抛异常（画面会停止更新）:', e);
          } else if (this._updateErrors === 4) {
            console.error('[Player] updatePlayer 持续抛异常，后续不再重复打印');
          }
        }
        this.perfAdd('updatePlayer', performance.now() - tU);
        this.syncVideo();
      }

      // MultiPlanet 虚线多边形：预览/播放/暂停都要流动（淡出逻辑内部按播放状态判断）
      this.updateMultiPlanetIndicators();

      // 谱面 SetFrameRate：只跳过"渲染"，updatePlayer 照常按真实 delta 推进，
      // 所以判定/球位/时钟不受影响，只是画面按事件给定的帧率刷新。
      let skipRender = false;
      if (this.frameRateEventInterval > 0) {
        const el = time - this.lastFrameRenderTime;
        if (el < this.frameRateEventInterval) {
          skipRender = true;
        } else {
          this.lastFrameRenderTime = time - (el % this.frameRateEventInterval);
        }
      }

      if (!skipRender) {
        const tR = performance.now();
        this.renderPlayer(delta);
        this.perfAdd('renderPlayer', performance.now() - tR);
      }

      this.perfAdd('total', performance.now() - tFrame);

      // 长帧归因捕获（帧尾）。
      // 帧开头的告警拿不到本帧耗时 —— 那时还没干活，_perf 里是上帧残留。
      // 这里在帧尾取，才能把长帧归到具体阶段；结果进环形缓冲，事后用
      // __adojasSpikes() 取，不需要在卡顿当时操作 DevTools（那时它也会一起卡）。
      {
        const frameMs = performance.now() - tFrame;
        if (frameMs > 120) {
          this._spikes.push({
            ms: +frameMs.toFixed(1),
            at: +(this.elapsedTime / 1000).toFixed(2),
            tile: this.currentTileIndex,
            playing: this.isPlaying,
            stages: Object.fromEntries(
              Object.entries(this._perf).map(([k, v]) => [k, +(v as number).toFixed(1)])
            ),
            visibleTiles: this.visibleTiles?.size ?? 0,
            updateErrors: this._updateErrors,
            renderSkip: this._lastRenderSkip,
          });
          if (this._spikes.length > 24) this._spikes.shift();
        }
      }

      this.perfTick(time);
      this.runWatchdog(performance.now());

      // FPS calculation (update every 500ms)
      frameCount++;
      if (time - fpsTime >= 500) {
        fps = Math.round((frameCount * 1000) / (time - fpsTime));
        frameCount = 0;
        fpsTime = time;
      }
      
      // Game state callback (every frame for real-time responsiveness)
      if (this.onStatsUpdate) {
        this.onStatsUpdate({
          fps,
          time: this.elapsedTime,
          tileIndex: this.currentTileIndex,
          tileBPM: this.tileBPM,
          tileStartTimes: this.tileStartTimes,
          totalTiles: this.levelData.tiles.length
        });
      }
      
      // Overlay HUD update (2D canvas, no DOM layout)
      const tHud = performance.now();
      if (this.overlayHUD) {
        this.overlayHUD.update({
          fps,
          time: this.elapsedTime,
          tileIndex: this.currentTileIndex,
          tileBPM: this.tileBPM,
          tileStartTimes: this.tileStartTimes,
          totalTiles: this.levelData.tiles.length,
          countdownText: this.countdownText,
          marginCounts: this.marginCounts,
          xAcc: this.getXAcc(),
          dead: this._manualDead,
          percentComplete: this.levelData.tiles.length > 0
            ? Math.min(1, (this.currentTileIndex + 1) / this.levelData.tiles.length)
            : 0,
          deaths: this.deaths
        });
        this.overlayHUD.render();
      }
      this.perfAdd('hud', performance.now() - tHud);
      
      try {
        this.stats?.end();
      } catch (e) {
        // ignore stats errors
      }
    };
    
    this.animationId = requestAnimationFrame(animate);
  }

  public updatePlayer(delta: number): void {
    if (!this.planetRed || !this.planetBlue) return;

    // 从非开头启动的预启动倒计时（完整 3-2-1-GO，共 countdownTicks 拍）。
    // 数字阶段（3-2-1）：时间冻结、球停在起始砖块 0°；
    // GO（最后一拍）阶段：时间推进、球立即从 0° 开始运动，音乐/打拍音此时启动。
    if (this.preStartHoldMs > 0) {
      const settings = this.levelData.settings;
      const spb = 60 / (settings.bpm || 100);
      const ct = settings.countdownTicks || 4;
      const goStartMs = (ct - 1) * spb * 1000;
      const elapsed = this.preStartHoldTotal - this.preStartHoldMs;
      const inGoPhase = elapsed >= goStartMs;

      if (!inGoPhase) {
        // 数字阶段：冻结时间，球停在 0°
        this.elapsedTime = this.preStartFrozenMs;
      } else {
        // GO 阶段：时间推进（球从 0° 立即运动）
        this.elapsedTime = this.preStartFrozenMs + (elapsed - goStartMs);
        if (!this.preStartMusicStarted) {
          this.preStartMusicStarted = true;
          this.startTime = performance.now() - this.elapsedTime;
          const ctx = getSharedAudioContext();
          if (ctx) {
            this.audioContextStartOffset = ctx.currentTime - this.elapsedTime / 1000;
          }
          if (this.music.hasAudio && !this.music.isPlaying) {
            this.music.play();
          }
          if (this.hitsoundManager && this.hitsoundManager.isSynthesized() && this.preStartTileIndex >= 0) {
            const hsPos = (this.tileStartTimes[this.preStartTileIndex] ?? 0) + (this.tileDurations[this.preStartTileIndex] ?? 0);
            if (hsPos >= 0) {
              this.hitsoundManager.startAtOffset(hsPos);
            } else {
              this.hitsoundManager.start(-hsPos);
            }
          }
        }
      }

      const done = this.updatePreStartHold(delta);
      this.updatePlanetsPosition();
      this.updateCameraFollow(delta);

      // GO 阶段也处理按键与超时（grace 保护期会屏蔽过早按键）
      if (inGoPhase) {
        this.processAsyncInputs();
        this.checkManualTooLate(this.elapsedTime / 1000 - this.getTimeOrigin());
        this.checkHoldState(this.elapsedTime / 1000 - this.getTimeOrigin());
      }

      if (done) {
        // 倒计时彻底结束：校准时间基准，交由主循环正常推进
        this.startTime = performance.now() - this.elapsedTime;
        const ctx = getSharedAudioContext();
        if (ctx) {
          this.audioContextStartOffset = ctx.currentTime - this.elapsedTime / 1000;
        }
      }
      return;
    }

    // Calculate current time using AudioContext for synchronization
    const settings = this.levelData.settings;
    const initialBPM = settings.bpm || 100;
    const initialSecPerBeat = 60 / initialBPM;
    const countdownTicks = settings.countdownTicks || 4;
    const countdownDuration = countdownTicks * initialSecPerBeat;
    const offset = this.music.hasAudio ? (settings.offset || 0) : 0;
    const firstTileOffset = this.tileStartTimes.length > 0 ? this.tileStartTimes[0] * 1000 : 0;

    // Debug: Log current state occasionally
    if (this.elapsedTime >= 0 && Math.floor(this.elapsedTime) === 0) {
      console.log('[Player] updatePlayer - elapsedTime:', this.elapsedTime.toFixed(2), 'countdownDuration:', countdownDuration.toFixed(2), 'offset:', offset);
    }

    // When music is loaded and playing, use AudioContext time for perfect sync
    if (this.music.hasAudio && this.music.isPlaying) {
      try {
        const audioContext = getSharedAudioContext();
        if (audioContext && this.useAudioContextTime) {
          // Calculate elapsed time from AudioContext
          // audioContextStartOffset is the AudioContext time when game time was 0
          // elapsedTime = (currentAudioContextTime - startTime) * 1000
          const contextElapsed = (audioContext.currentTime - this.audioContextStartOffset) * 1000;
          this.elapsedTime = contextElapsed;
        } else {
          // Fallback to performance.now() if AudioContext not available
          this.elapsedTime = performance.now() - this.startTime;
        }
      } catch (e) {
        this.elapsedTime = performance.now() - this.startTime;
      }
    } else if (this.music.hasAudio && !this.music.isPlaying && !this.music.isPaused && this.elapsedTime > this.musicStartDelay * 1000) {
      // Music ended but game continues
      const now = performance.now();
      this.elapsedTime = now - this.startTime;
    } else {
      // No music or countdown phase
      if (this.isPlaying && !this.isPaused) {
        if (this.useAudioContextTime) {
          const ctx = getSharedAudioContext();
          if (ctx) {
            this.elapsedTime = (ctx.currentTime - this.audioContextStartOffset) * 1000;
          } else {
            this.elapsedTime = performance.now() - this.startTime;
          }
        } else {
          this.elapsedTime = performance.now() - this.startTime;
        }
        
        // Debug: Log elapsedTime occasionally
        if (Math.floor(this.elapsedTime) % 1000 === 0 && this.elapsedTime < 10000) {
          console.log('[Player] elapsedTime:', this.elapsedTime.toFixed(2), 'ms');
        }

        // Start music at elapsedTime = musicStartDelay (when game starts + music delay)
        // 调度一次即可：延迟用墙钟计算（playScheduled 相对调用时刻），
        // 与 AudioContext 时钟状态（suspended/resume）解耦，避免音乐概率提前播放。
        if (this.music && this.music.hasAudio && !this.music.isPaused && !this._musicScheduled && !this.music.isPlaying) {
          this._musicScheduled = true;
          // Initialize AudioContext sync
          const music = this.music;
          try {
            const audioContext = getSharedAudioContext();
            if (audioContext) {
              // 音乐应在 elapsedTime = musicStartDelay 开始：从当前时刻起还需等多久
              const delaySec = Math.max(0, this.musicStartDelay - this.elapsedTime / 1000);
              const offsetInSeconds = this.musicStartOffset;
              
              console.log('[Player] Scheduling music to play in', delaySec.toFixed(3), 's with offset:', offsetInSeconds, 'musicStartDelay:', this.musicStartDelay);
              if (music.playScheduled) {
                music.playScheduled(delaySec, offsetInSeconds);
              }
            } else {
              // Fallback to simple play if no AudioContext
              if (music.audio) {
                music.audio.currentTime = this.musicStartOffset;
                music.play();
              }
            }
          } catch (e) {
            console.warn('[Player] Failed to schedule music:', e);
            music.play();
          }
        }
      }
    }
    
    // --- One-time audio sync ---
    // After music starts, verify the actual audio position matches expected.
    // 音乐物理位置 = elapsedTime/1000 - musicStartDelay（从 clip 0 播，开始于 musicStartDelay）
    // = timeInLevel + offset（songposition = song.time - offset），两种表述一致。
    if (this.music.hasAudio && this.music.isPlaying && this.music.audio &&
        !this.audioDriftSynced &&
        typeof this.music.audio.currentTime === 'number' && !isNaN(this.music.audio.currentTime) &&
        this.elapsedTime > 100) {
      const expectedMusicPos = this.elapsedTime / 1000 - this.musicStartDelay;
      const actualMusicPos = this.music.audio.currentTime;
      const drift = expectedMusicPos - actualMusicPos;
      if (Math.abs(drift) > 0.01) {
        console.log('[Player] One-shot audio sync:', (drift * 1000).toFixed(1), 'ms');
        const oldElapsed = this.elapsedTime;
        if (this.useAudioContextTime) {
          const audioCtx = getSharedAudioContext();
          if (audioCtx) {
            this.audioContextStartOffset -= drift;
            this.elapsedTime = (audioCtx.currentTime - this.audioContextStartOffset) * 1000;
          }
        } else {
          this.startTime += drift * 1000;
          this.elapsedTime = performance.now() - this.startTime;
        }
        // 锚点重定位会让"已入队未判定"的事件换算结果整体跳变 → 平移在途事件时间戳抵消
        // （等价官方 UpdateOffsetTime 的平滑 offsetTick 校准，保证判定连续不跳）
        this.inputQueue.shiftPendingTime(oldElapsed - this.elapsedTime);
        // 时钟刚被重新对齐到音乐：打拍音也重定位，否则它仍按旧时钟播放 → 与音乐恒定错位
        this.restartHitsoundsAtCurrentTime();
      }
      // 马上就要切换到 AudioContext 时钟：先用当前 elapsedTime 重新锚定，
      // 否则切基准瞬间 elapsedTime 会跳变、上面的漂移修正也会被旧锚点覆盖。
      const syncCtx = getSharedAudioContext();
      if (syncCtx) {
        this.audioContextStartOffset = syncCtx.currentTime - this.elapsedTime / 1000;
      }
      this.audioDriftSynced = true;
      this.useAudioContextTime = true;
    }

    // Unified trigger event dispatch from TimelineManager
    const t0 = this.elapsedTime / 1000 - this.getTimeOrigin();

    // 打拍音分块按需调度：只泵到播放头前方几块（worker 合成，不占帧时间）
    this.hitsoundManager.update(t0);

    // Handle rewind side effects
    if (this.timelineManager.isRewound(t0)) {
      this.bloomEnabled = false;
      this.bloomTween = null;
      this.bloomEffect?.setEnabled(false);
      this.filterManager?.reset();
      this.bgFilterManager?.reset();
      this.tileColorManager?.initTileColors();
      this.tiles?.forEach((_, id) => this.updateTileMeshColor(parseInt(id)));
      this.decorationManager?.resetParticlesOnRewind();
    }

    // 倒计时 HUD + sndHat tick（预启动倒计时由上方 hold 分支处理，此处仅正常倒计时）
    this.updateCountdown();

    const triggeredEvents = this.timelineManager.getTriggered(t0);
    {
      const tP = performance.now();
      for (const ev of triggeredEvents) {
        switch (ev.eventType) {
          case 'Bloom': this.processBloomEvent(ev, t0); break;
          case 'HallOfMirrors': this.processHallOfMirrorsEvent(ev); break;
          case 'SetFilter':
          case 'SetFilterAdvanced': this.processFilterEvent(ev, t0); break;
          case 'Flash': this.processFlashEvent(ev); break;
          case 'ShakeScreen': this.processShakeScreenEvent(ev); break;
          case 'SetCustomBG':
          case 'CustomBackground': this.processCustomBGEvent(ev); break;
          case 'RecolorTrack': this.processRecolorEvent(ev); break;
          case 'SetFrameRate': this.processFrameRateEvent(ev); break;
          // 粒子：AddParticle 在装饰创建时建系统；这两个是运行期驱动
          case 'SetParticle':
          case 'EmitParticle':
            this.decorationManager?.applyParticleEvent(ev);
            break;
        }
      }
      this.filterManager?.update(t0);
      this.bgFilterManager?.update(t0);
      this.updateBloom(t0);
      this.perfAdd('events', performance.now() - tP);
    }

    // 手动模式：先用异步输入时刻判定 + 超时矫正（推进 currentTileIndex），
    // 再更新行星位置，避免 1 帧滞后
    if (this.manualMode) {
      this.processAsyncInputs();
      this.checkManualTooLate(t0);
      this.checkHoldState(t0);
      // AutoPlayTiles: 手动模式下自动砖块无需按键，到达完美时刻即自动推进
      this.autoAdvanceAutoTiles(t0);
    }

    {
      const tPlanet = performance.now();
      this.updatePlanetsPosition();
      this.perfAdd('planets', performance.now() - tPlanet);
    }

    {
      const tCam = performance.now();
      this.updateCameraFollow(delta);
      this.perfAdd('cameraFollow', performance.now() - tCam);
    }

    {
      const tAnim = performance.now();
      this.updateAnimatedTiles();
      this.perfAdd('animatedTiles', performance.now() - tAnim);
    }

    {
      const tDeco = performance.now();
      this.updateDecorations();
      this.perfAdd('decorations', performance.now() - tDeco);
    }

    {
      const tMT = performance.now();
      this.updateMoveTrack();
      this.perfAdd('moveTrack', performance.now() - tMT);
    }

    {
      const tSync = performance.now();
      this.syncInstancedTiles();
      this.perfAdd('syncInstanced', performance.now() - tSync);
    }
  }

  private syncInstancedTiles(): void {
    if (!this.instancedMeshManager) return;
    // 砖块辉度：先同步"已通过的砖"（topGlow 只在播放中生效）。
    this.updateTileGlowState();
    if (this.dirtyTiles.size === 0) return;

    this.dirtyTiles.forEach(index => {
        const id = index.toString();
        const mesh = this.tiles.get(id);
        if (!mesh) return;
        const moveTrackOpacity = mesh.userData.opacity !== undefined ? mesh.userData.opacity : 1.0;
        const colorOpacity = mesh.userData.trackColorOpacity ?? 1;
        const effectiveOpacity = moveTrackOpacity * colorOpacity;
        this.instancedMeshManager!.updateTileTransform(
            index,
            mesh.position,
            mesh.rotation as Euler,
            mesh.scale,
            effectiveOpacity
        );
        this.instancedMeshManager!.setTileVisibility(index, effectiveOpacity > 0.001);
        // Always sync floor icon type and direction angle
        this.instancedMeshManager!.setFloorIconType(index, mesh.userData.floorIconType ?? 0, iconScaleForIndex(mesh.userData.floorIconType ?? 0));
        this.instancedMeshManager!.setFloorIconAngle(index, mesh.userData.floorIconAngle ?? 0);
        // 砖块辉度依赖砖自身 alpha，随 transform/透明度一并刷新。
        this.instancedMeshManager!.setTileGlow(
            index,
            this.computeTileGlow(index, index <= this._litThroughFloorIndex)
        );
    });
    this.dirtyTiles.clear();
  }

  /**
   * 砖块辉度（topGlow）的层 alpha，复刻官方：
   *   alpha = min(floorOpacity * (trackGlowIntensity/100) * 0.8, colorAlpha)
   * 只在"该砖已被玩家经过"时非零。见 scrFloor.cs L1439 / L1643。
   */
  private computeTileGlow(index: number, lit: boolean): number {
    if (!_tileGlowEnabled || !lit) return 0;
    const mesh = this.tiles.get(index.toString());
    if (!mesh) return 0;
    const floorOpacity = mesh.userData.opacity !== undefined ? mesh.userData.opacity : 1;
    const colorAlpha = mesh.userData.trackColorOpacity ?? 1;
    const cfg = this.tileColorManager.getTileRecolorConfig(index);
    const mult = (cfg?.trackGlowIntensity ?? 100) / 100;
    if (!(mult > 0)) return 0;
    return Math.min(floorOpacity * mult * 0.8, colorAlpha);
  }

  /** 播放推进时，把新经过的砖点亮（回退时熄灭），只处理变化的区间。 */
  private updateTileGlowState(): void {
    const target = this.isPlaying ? this.currentTileIndex : -1;
    if (target === this._litThroughFloorIndex) return;
    const prev = this._litThroughFloorIndex;
    this._litThroughFloorIndex = target;
    // 只处理"当前有 mesh（= 有实例化 instance）的砖"：赫兹谱超高速段一次
    // 可能跳过几千块砖，逐个 index 循环绝大多数是空转（setTileGlow 也要先查表）。
    // 遍历砖缓存（上限 maxCachedTiles，量级有界）；还没创建的砖在创建时会用
    // computeTileGlow(index, index <= _litThroughFloorIndex) 直接点亮。
    const forward = target > prev;
    // 只需要更新"当前可见"的砖：不可见的砖在重新进入视野时会走 dirtyTiles →
    // syncInstancedTiles，用 computeTileGlow(index, index <= _litThroughFloorIndex)
    // 补算；还没创建的砖在创建时同理。可见集合 = 屏幕砖数，量级有界。
    for (const id of this.visibleTiles) {
      const i = parseInt(id, 10);
      if (forward) {
        if (i > prev && i <= target) {
          this.instancedMeshManager!.setTileGlow(i, this.computeTileGlow(i, true));
        }
      } else if (i > target && i <= prev) {
        this.instancedMeshManager!.setTileGlow(i, 0);
      }
    }
  }
  
  private updateDecorations(): void {
    if (!this.decorationManager) return;
    // HMR/销毁过渡期可能 renderer 已置空，但面板还在发 transform 请求。
    if (!this.renderer) return;
    // 装饰物仍在分帧创建 / 构建时间轴：跳过逐帧更新。否则每帧 O(装饰数) 的采样
    // 会与分帧加载抢主线程，导致加载时页面几乎卡死（页面在渲染但进度不动）。
    if (!this._decorationsBuilt) return;

    const timeInLevelMs = this.elapsedTime - this.getTimeOrigin() * 1000;

    // 复用 _decOptions / 复用 Vector2，避免每帧分配。
    const o = this._decOptions;
    o.viewportWidth = this.renderer.domElement.clientWidth || this.renderer.domElement.width;
    o.viewportHeight = this.renderer.domElement.clientHeight || this.renderer.domElement.height;
    o.editorWheelZoom = this.zoomMultiplier;
    o.paused = this.isPaused || !this.isPlaying;
    o.tileLayerZ = this._tileLayerZ ?? undefined;

    const planetPositions = o.planetPositions!;
    if (this.planetRed) {
      this._decRedPos.set(this.planetRed.position.x, this.planetRed.position.y);
      planetPositions[DecPlacementType.RedPlanet] = this._decRedPos;
    } else {
      planetPositions[DecPlacementType.RedPlanet] = undefined;
    }
    if (this.planetBlue) {
      this._decBluePos.set(this.planetBlue.position.x, this.planetBlue.position.y);
      planetPositions[DecPlacementType.BluePlanet] = this._decBluePos;
    } else {
      planetPositions[DecPlacementType.BluePlanet] = undefined;
    }
    const planetGreen = this.planetsById[2];
    if (planetGreen) {
      this._decGreenPos.set(planetGreen.position.x, planetGreen.position.y);
      planetPositions[DecPlacementType.GreenPlanet] = this._decGreenPos;
    } else {
      planetPositions[DecPlacementType.GreenPlanet] = undefined;
    }

    // relativeTo: Player = 玩家正在控制的球（列表中的"移动星"）。
    const decInfo = this.getTilePlanetInfo(this.currentTileIndex);
    const moving = this.planetsById[decInfo.ids[(decInfo.pivotPos + 1) % decInfo.ids.length]] ?? null;
    if (moving) {
      this._decPlayerPos.set(moving.position.x, moving.position.y);
      o.playerPosition = this._decPlayerPos;
    } else {
      o.playerPosition = undefined;
    }

    this.decorationManager.update(
      Math.max(0, timeInLevelMs),
      this.camera.position,
      this.camera.rotation.z,
      this.camera.zoom,
      this.timelineManager,
      this.adoZoom,
      o
    );
  }

  private updateMoveTrack(): void {
    if (!this.moveTrackManager) return;

    // Calculate timeInLevel matching CameraController's logic
    const timeInLevel = this.elapsedTime / 1000 - this.getTimeOrigin();

    // Pass timeInLevel in milliseconds
    this.moveTrackManager.update(timeInLevel * 1000);

    // Mark tiles animated by MoveTrack as dirty for instanced mesh sync
    for (const idx of this.moveTrackManager.getAnimatedTileIndices()) {
      this.dirtyTiles.add(idx);
    }
  }

  private updateAnimatedTiles(): void {
    const time = this.elapsedTime / 1000;
    const cameraRotation = this.camera.rotation.z;
    const rotChanged = Math.abs(cameraRotation - this.lastAnimatedCamRotation) > 0.0001;
    if (rotChanged) this.lastAnimatedCamRotation = cameraRotation;

    // Only iterate visibleTiles when camera rotation actually changes
    if (rotChanged) {
        this.visibleTiles.forEach(id => {
            const mesh = this.tiles.get(id);
            if (mesh) {
                this.updateTileChildSpriteRotations(mesh, cameraRotation);
            }
        });
    }

    // 只遍历当前可见的砖，再测试是否在动画集合里（集合可能包含整谱 10 万+ 砖，
    // 例如全局 Glow/Rainbow；反转为遍历可见集合后每帧量级 = 屏幕砖数）。
    // 不可见的砖重新进入视野时会在 getOrCreateTileMesh 里按当前时间取色，不会漏。
    const skipAnimatedColor = this.isHugeLevel && ((this._animatedColorFrame++ & 1) !== 0);
    if (!skipAnimatedColor &&
        (this._allTilesAnimatedColor || (this._tilesWithAnimatedColor && this._tilesWithAnimatedColor.size > 0))) {
        for (const id of this.visibleTiles) {
            const index = parseInt(id, 10);
            if (!this.tileVisible[index]) continue;
            if (!this._allTilesAnimatedColor && !this._tilesWithAnimatedColor?.has(index)) continue;
            const config = this.tileColorManager.getTileRecolorConfig(index);
            if (!config) continue;

            // 渐变补间优先（TweenColor）：逐帧混合当前→目标色
            const fade = this.tileColorManager.getColorFade(index);
            if (fade) {
                const eased = getEasingFunction(fade.ease || 'Linear');
                const res = this.tileColorManager.tickColorFade(index, time, eased);
                if (res) this.applyTileColor(index, res.color, res.bg, res.alpha);
                continue;
            }

            // 渐变结束且配色类型已不是时间驱动 → 从每帧集合移除（恢复优化）
            if (!['Glow', 'Blink', 'Rainbow', 'Volume'].includes(config.trackColorType)) {
                if (!this._allTilesAnimatedColor) this._tilesWithAnimatedColor?.delete(index);
                continue;
            }

            const rendered = this.tileColorManager.getTileRenderer(index, time, config, this.music.amplitude);
            const current = this.tileColorManager.getTileColor(index);
            if (current && current.color === rendered.color && current.secondaryColor === rendered.bgcolor) continue;
            this.applyTileColor(index, rendered.color, rendered.bgcolor, rendered.opacity);
        }
    }
    this._decorationEditorDirty = false;
  }

  /**
   * HOM 开启时：先把上一帧铺到当前颜色目标，再画当前场景。
   * 关键点与 ADOUAC BackgroundPass 一致：历史帧不限制 alpha、场景不能再清颜色；
   * 深度要清掉，否则历史全屏 quad 不写深度但上一帧的深度可能残留。
   */
  private renderSceneWithHallOfMirrors(target: WebGLRenderTarget | null, historyLinear: boolean): void {
    const renderer = this.renderer as WebGLRenderer;
    const hom = this.hallOfMirrors;
    const drewHistory = !!hom && this.homEnabled && hom.hasHistory()
      && hom.drawHistory(renderer, target, historyLinear);

    renderer.setRenderTarget(target);
    if (!drewHistory) {
      renderer.render(this.scene, this.camera);
      return;
    }

    renderer.clearDepth();
    const oldBackground = this.scene.background;
    const oldAutoClear = renderer.autoClear;
    this.scene.background = null;
    renderer.autoClear = false;
    try {
      renderer.render(this.scene, this.camera);
    } finally {
      this.scene.background = oldBackground;
      renderer.autoClear = oldAutoClear;
    }
  }

  public renderPlayer(delta: number): void {
    // 判定文本淡出（播放/暂停/预览均执行）
    this.judgmentDisplay?.update(delta);
    // 准度条指针平滑 + tick 淡出
    this.hitErrorMeter?.update(delta);

    // Sync camera/visibleTiles/instanced from CameraController (non-play + paused)
    // NOTE: do NOT overwrite the camera position here — in the editor the user
    // pans the view by dragging, and the controller position is only applied on
    // seek / playback. Only zoom + rotation are synced every frame.
    if ((!this.isPlaying || this.isPaused) && this.cameraController) {
      let _t = performance.now();
      this.syncCameraFromController(false);
      this.perfAdd('syncCam', performance.now() - _t); _t = performance.now();
      this.updateVisibleTiles();
      this.perfAdd('visibleTiles', performance.now() - _t); _t = performance.now();
      this.syncInstancedTiles();
      this.perfAdd('instanced', performance.now() - _t); _t = performance.now();
      // 静止早退：时间/相机/缩放/选中均未变（编辑器空闲、暂停不拖动）时跳过
      // 装饰的逐帧采样——相机相对/动画装饰在手机端是空闲帧的固定主线程开销。
      // 装饰重建（_decorationsBuilt 置位）与 seek/拖动/缩放/编辑都会改变签名。
      const idleSig = `${this.elapsedTime.toFixed(3)}|${this.camera.position.x.toFixed(4)}|${this.camera.position.y.toFixed(4)}|${this.camera.rotation.z.toFixed(5)}|${this.camera.zoom.toFixed(4)}|${this.zoomMultiplier.toFixed(4)}|${this.adoZoom.toFixed(4)}|${this.selectedTileIndex ?? -1}|${this._decorationEditorDirty ? 1 : 0}`;
      if (idleSig !== this._idleDecorSig) {
        this._idleDecorSig = idleSig;
        this.updateDecorations();
      }
      this.perfAdd('decorations', performance.now() - _t);
    }
    // Selection green flash animation (disabled during playback)
    if (this.selectedTileIndex !== null && !this.isPlaying) {
      this.selectionTime += delta;
      const intensity = (Math.sin(this.selectionTime * Math.PI * 2) + 1) / 2;
      const idx = this.selectedTileIndex;
      if (this.tileColorManager) {
        const base = this.tileColorManager.getTileColor(idx);
        if (base) {
          const c = new Color(this.formatHexColor(base.color));
          c.lerp(new Color(0, 1, 0), intensity * 0.5);
          const hex = c.getHexString();
          if (this.instancedMeshManager) {
            this.instancedMeshManager.updateTileColor(idx, '#' + hex, this.formatHexColor(base.secondaryColor));
          }
          const mesh = this.tiles.get(idx.toString());
          if (mesh && mesh.material) {
            (mesh.material as MeshBasicMaterial).color.setHex(parseInt(hex, 16));
          }
        }
      }
    }
    // Smooth camera follow for selected tile (disabled during playback)
    if (this._targetCamPos && !this.isPlaying) {
      this.cameraPosition.lerp(this._targetCamPos, Math.min(1, delta * 8));
      this.camera.position.x = this.cameraPosition.x;
      this.camera.position.y = this.cameraPosition.y;
      this.updateVisibleTiles();
      if (this.cameraPosition.distanceTo(this._targetCamPos) < 0.001) {
        this.cameraPosition.copy(this._targetCamPos);
        this._targetCamPos = null;
      }
    }
    // If renderer not initialized, try to initialize it
    if (!this.rendererInitialized && !this.isRestoringContext) {
      this._lastRenderSkip = 'initRenderer';
      this.initRenderer();
      return;
    }

    // Skip rendering if context is being restored
    if (this.isRestoringContext) {
      this._lastRenderSkip = 'restoringContext';
      return;
    }
    
    if (this.renderer && this.scene && this.camera) {
      this._lastRenderSkip = '';
      // Apply shake offset to camera for rendering
      let unshakenX = this.camera.position.x;
      let unshakenY = this.camera.position.y;
      if (this.shakeScreen) {
        const shake = this.shakeScreen.update(this.elapsedTime / 1000);
        this.camera.position.x += shake.x;
        this.camera.position.y += shake.y;
        if ((shake.x !== 0 || shake.y !== 0) && this.decorationManager && this._decorationsBuilt) {
          this.decorationManager.syncCameraShake(
            this.camera.position,
            this.camera.rotation.z,
            this.camera.zoom,
            this.adoZoom,
            this._decOptions,
          );
        }
      }
      
      const _glT = performance.now();
      try {
        const isWebGPU = this.rendererType === 'webgpu';
        const backendReady = !isWebGPU || (this.renderer as any).backend !== null;
        
        if (!backendReady) {
          this._lastRenderSkip = 'backendNotReady';
          this.camera.position.x = unshakenX;
          this.camera.position.y = unshakenY;
          return;
        }
        
        const gl = (this.renderer as any).getContext?.();
        if (gl && gl.isContextLost?.()) {
          this._lastRenderSkip = 'contextLost';
          this.camera.position.x = unshakenX;
          this.camera.position.y = unshakenY;
          return;
        }
        
        // 背景图/视频要跟随【最终】相机变换（含震屏）——放在渲染前更新，
        // 否则会和相机差一帧，大幅运镜/旋转/震屏时露出边缘接缝或转不动。
        this.updateBackgroundTransform();

        // Background 闪光属于主场景（砖块下面），渲染前更新其视口变换/颜色
        if (this.flashEffect) {
          this.flashEffect.updateBG(this.camera, this.elapsedTime / 1000);
        }

        // Overlay/SoftLight 装饰需要采样背景：主场景先渲染进 RT，之后再单独叠这些装饰。
        // 背景层（depth>=0）先和背景图/视频合成；主场景不再包含这些装饰。
        const backgroundPass = !isWebGPU && this.syncBackgroundPassState();
        const backgroundTexture = backgroundPass ? this.renderBackgroundPass() : null;

        const backdropActive = !isWebGPU && !!this.decorationManager
          && this.decorationManager.hasActiveBackdropBlend();
        if (backdropActive) this.ensureBackdropTarget();
        const backdropReady = backdropActive && !!this.backdropRT && !!this.blitPass;

        const bloomActive = this.bloomEnabled && !isWebGPU
          && !!this.bloomEffect && this.bloomEffect.getEnabled();
        const filtersActive = !isWebGPU && !!this.filterManager && this.filterManager.hasActive();

        // 若存在前景 BackdropBlend（Overlay/SoftLight/Difference/Screen/LinearDodge/Multiply），
        // 先把主场景渲染进 backdropRT（线性空间），再把 backdropRT + backdropScene 合成到
        // 滤镜/Bloom 的输入 RT（或屏幕）——这样前景混合装饰也能正常受 Bloom 与相机滤镜影响，
        // 且避免把 backdropRT 设为 SRGBColorSpace 导致的双重 Gamma 编码。
        const renderWithBackdrop = (target: WebGLRenderTarget | null, tw: number, th: number): void => {
          if (backgroundTexture) this.renderMainOverBackground(this.backdropRT!, backgroundTexture);
          else this.renderSceneWithHallOfMirrors(this.backdropRT!, true);
          const renderer = this.renderer as WebGLRenderer;
          renderer.setRenderTarget(target);
          this.blitPass!.render(renderer, this.backdropRT!.texture, this.blitCamera!);
          renderer.clear(false, true, true);
          this.decorationManager!.updateBackdropUniforms(this.backdropRT!.texture, tw, th);
          const oldAutoClear = renderer.autoClear;
          renderer.autoClear = false;
          try {
            renderer.render(this.decorationManager!.getBackdropScene(), this.camera);
          } finally {
            renderer.autoClear = oldAutoClear;
          }
        };

        if (filtersActive) {
          // 滤镜链自己管理 source/ping-pong RT；主场景先写进 source。
          const fm = this.filterManager!;
          const glRenderer = this.renderer as WebGLRenderer;
          glRenderer.getDrawingBufferSize(this._drawBufSize);
          const dbw = Math.max(1, this._drawBufSize.x);
          const dbh = Math.max(1, this._drawBufSize.y);
          fm.setSize(dbw, dbh);
          const input = fm.getInputTarget();
          if (backdropReady) renderWithBackdrop(input, input.width, input.height);
          else if (backgroundTexture) this.renderMainOverBackground(input, backgroundTexture);
          else this.renderSceneWithHallOfMirrors(input, true);

          // Bloom is a fixed slot in ADOUAC ForegroundOrder (after EightiesTV),
          // not an always-first/always-last effect. FilterManager 已将输入转为 sRGB。
          fm.bloomChain = bloomActive ? {
            order: BLOOM_FILTER_ORDER,
            enabled: true,
            render: (r, src, dst) => {
              this.bloomEffect!.render(r, src, dst, false);
              return dst?.texture ?? null;
            },
          } : null;
          fm.render(glRenderer, input.texture, null, true);
          fm.bloomChain = null;
        } else if (bloomActive) {
          const glRenderer = this.renderer as WebGLRenderer;
          glRenderer.getDrawingBufferSize(this._drawBufSize);
          const dbw = Math.max(1, this._drawBufSize.x);
          const dbh = Math.max(1, this._drawBufSize.y);
          if (!this.renderTarget) {
            this.renderTarget = new WebGLRenderTarget(
              dbw,
              dbh,
              { stencilBuffer: true }, // 遮罩 (stencil) 需要；否则 bloom 开启时遮罩全部失效
            );
          } else if (this.renderTarget.width !== dbw || this.renderTarget.height !== dbh) {
            this.renderTarget.setSize(dbw, dbh);
          }
          this.bloomEffect!.setSize(dbw, dbh);
          if (backdropReady) {
            renderWithBackdrop(this.renderTarget, this.renderTarget.width, this.renderTarget.height);
          } else if (backgroundTexture) {
            this.renderMainOverBackground(this.renderTarget!, backgroundTexture);
          } else {
            this.renderSceneWithHallOfMirrors(this.renderTarget, true);
          }
          this.bloomEffect!.render(
            this.renderer as WebGLRenderer,
            this.renderTarget.texture,
            null,
            true,
          );
        } else if (backdropReady) {
          const renderer = this.renderer as WebGLRenderer;
          renderer.getDrawingBufferSize(this._drawBufSize);
          renderWithBackdrop(
            null,
            Math.max(1, this._drawBufSize.x),
            Math.max(1, this._drawBufSize.y),
          );
        } else {
          if (backgroundTexture) {
            this.renderMainOverBackground(null, backgroundTexture);
          } else if (this.renderMethod === 'async' || isWebGPU) {
            (this.renderer as any).renderAsync(this.scene, this.camera).catch((e: Error) => {
              console.warn('Render error:', e.message);
            });
          } else {
            this.renderSceneWithHallOfMirrors(null, false);
          }
        }
        
        // Foreground 闪光叠在最上层（Background 已随主场景画在砖块下面）
        if (this.flashEffect && this.flashEffect.isFGActive()) {
          this.flashEffect.renderFG(this.renderer as WebGLRenderer, this.elapsedTime / 1000);
        }

        // 谱面只要出现过 HallOfMirrors，就持续保留最终画面（原版 CaptureHistory 与
        // 当前 enabled 无关）。否则第一次打开 HOM 时没有可用的上一帧。
        if (!isWebGPU && this.hallOfMirrors && this.homEverUsed) {
          this.renderer.setRenderTarget(null);
          this.hallOfMirrors.capture(this.renderer as WebGLRenderer);
        }
      } catch (e) {
        console.warn('Render error:', e);
      } finally {
        // Restore unshaken camera position
        this.camera.position.x = unshakenX;
        this.camera.position.y = unshakenY;
      }
      this.perfAdd('gl', performance.now() - _glT);
    }
  }

  // AudioContext synchronization
  private audioContextStartOffset: number = 0;  // AudioContext.currentTime when game elapsedTime = 0
  private useAudioContextTime: boolean = false;

  public startPlay(startAtMs: number = 0): void {
    console.log('[Player] startPlay called with startAtMs:', startAtMs);
    if (this.isPlaying) return;
    
    this.isPlaying = true;
    this.isPaused = false;
    this.startTime = performance.now(); // elapsedTime = 0 when startPlay is called
    this.elapsedTime = 0;
    this._musicScheduled = false;
    this.currentTileIndex = 0;
    this._manualDead = false;
    this._consecMisses = 0;
    this.deaths = 0;
    this._judgeLastCorrectedTile = -1;
    this._judgeHitsoundPlayed = -1;
    this._lastAutoJudgedTile = -1;
    this.countdownText = '';
    this._lastCountdownTick = -1;
    this.preStartHoldMs = 0;
    this.preStartHoldTotal = 0;
    this.preStartHatTick = -1;
    this.preStartTileIndex = -1;
    this.preStartFrozenMs = 0;
    this.preStartMusicStarted = false;
    this.hitErrorSamples = [];
    this.resetMarginStats();
    this.resetTrailHistory();
    this.judgmentDisplay?.clear();
    this.inputQueue.clear();
    this.deselectTile();
    this.useAudioContextTime = false;
    this.audioDriftSynced = false;
    
    this.createPlanets();
    
    // Reset unified timelines
    this.timelineManager.reset();
    
    // Reset MoveTrack animations
    if (this.moveTrackManager) {
        this.moveTrackManager.reset();
    }
    
    // Reset camera state
    this.cameraController.setLastCameraTimelineIndex(-1);
    this.cameraController.resetCameraState();
    
    // Reset decorations
    if (this.decorationManager) {
      this.decorationManager.reset();
    }

    // Seek to start time after all resets
    if (startAtMs > 0) {
      const s = this.levelData.settings;
      const timeOrigin = this.getTimeOrigin();
      const timeInLevel = startAtMs / 1000 - timeOrigin;
      this.elapsedTime = startAtMs;
      this.startTime = performance.now() - startAtMs;
      // 手动模式：把当前砖块定位到 seek 位置，否则球停在 tile0 无法从中途开始
      this.currentTileIndex = this.getTileIndexAtLevelTime(timeInLevel);
      this._judgeLastCorrectedTile = -1;
      this._judgeHitsoundPlayed = -1;
      this._lastAutoJudgedTile = this.currentTileIndex;
      // 手打从非开头（非 tile0）启动：先播完整 3-2-1-GO（countdownTicks 拍）再开始判定。
      // 数字阶段（3-2-1）球停在起始砖块 0°；GO（最后一拍）期间球立即开始运动。
      if (this.manualMode && this.currentTileIndex > 0) {
        const ct0 = s.countdownTicks || 4;
        const spb0 = 60 / (s.bpm || 100);
        const cdMs = ct0 * spb0 * 1000;
        this.preStartHoldMs = cdMs;
        this.preStartHoldTotal = cdMs;
        this.preStartHatTick = -1;
        this.preStartTileIndex = this.currentTileIndex;
        this.preStartFrozenMs = startAtMs;
        this.preStartMusicStarted = false;
        this.countdownText = String(ct0 - 1);
      } else {
        this.preStartHoldMs = 0;
        this.preStartHoldTotal = 0;
        this.preStartHatTick = -1;
        this.preStartTileIndex = -1;
        this.preStartFrozenMs = 0;
        this.preStartMusicStarted = false;
      }
      if (this.cameraController) {
        this.cameraController.seek(timeInLevel, this.currentPivotPosition, this.currentTileIndex, this.songPitch);
      }
      if (this.moveTrackManager) {
        this.moveTrackManager.fastForwardTo(timeInLevel);
      }
      // Seek music/hitsound to the target time
      if (this.music && this.music.hasAudio) {
        // 音乐物理位置 = elapsedTime/1000 - musicStartDelay（从 clip 0 播，开始于 musicStartDelay）
        const sepCd = isEnabled(s.separateCountdownTime);
        const cdMs = (s.countdownTicks || 4) * (60 / (s.bpm || 100));
        const msDelay = (sepCd ? cdMs : 0) + this.musicDelayMs / 1000;
        this.music.seek(Math.max(0, startAtMs / 1000 - msDelay));
        // Start music immediately so updatePlayer doesn't call playScheduled
        // （预启动倒计时期间保持暂停，GO 时再播放）
        if (this.preStartHoldMs <= 0 && !this.music.isPlaying) {
          this.music.play();
        }
        this._musicScheduled = true; // seek 分支直接播放，禁止后续 playScheduled
      }
      if (this.hitsoundManager && this.hitsoundManager.isSynthesized()) {
        // hitsound buffer 时间轴 = tileStartTimes（timeInLevel 时间线）
        const hsPos = timeInLevel;
        // （预启动倒计时期间不播放，GO 时从首个落点启动）
        if (this.preStartHoldMs <= 0) {
          if (hsPos >= 0) {
            this.hitsoundManager.startAtOffset(hsPos);
          } else {
            this.hitsoundManager.start(-hsPos);
          }
        }
      }
      if (this.videoElement) {
        // 视频跟随音乐：位置 = elapsedTime/1000 - musicStartDelay
        const sepCd = isEnabled(s.separateCountdownTime);
        const cdMs = (s.countdownTicks || 4) * (60 / (s.bpm || 100));
        this.videoElement.currentTime = Math.max(0, startAtMs / 1000 - ((sepCd ? cdMs : 0) + this.musicDelayMs / 1000));
      }
        // Use performance.now() timekeeping (AudioContext not yet synced)
        this.useAudioContextTime = false;
    }

    // Calculate delay for countdown
    const settings = this.levelData.settings;
    const initialBPM = settings.bpm || 100;
    const initialSecPerBeat = 60 / initialBPM;
    const countdownTicks = settings.countdownTicks || 4;
    const countdownDuration = countdownTicks * initialSecPerBeat;
    const offset = this.music.hasAudio ? (settings.offset || 0) : 0;
    const timeOrigin = this.getTimeOrigin();

    // 音乐启动（StartMusicCo）：
    // - separateCountdownTime=Enabled：音乐在启动后 countdownDuration 开始，从 clip 0 播
    //   （num = dspTimeSong + countdownDuration）。
    // - 否则：音乐从启动时刻（dspTimeSong）开始，从 clip 0 播。
    // 两种模式下音乐物理位置 = timeInLevel + offset（songposition = song.time - offset）。
    const separateCountdown = isEnabled(settings.separateCountdownTime);
    // 音乐播放延迟补偿：在基础启动延迟上叠加用户可调补偿（ms → s），
    // 正值延后、负值提前，用于校准不同音频输出设备的延迟。
    const musicStartDelay = (separateCountdown ? countdownDuration : 0) + this.musicDelayMs / 1000;
    const musicStartOffsetSec = 0;
    // 打拍音时间轴 = tileStartTimes（timeInLevel 时间线）：buffer 0 = tile0 弧起点 = timeOrigin。
    // 打拍音在球到达 tile 的时刻响（与判定对齐）。
    const hitsoundStartDelay = timeOrigin;

    // Store delays for use in updatePlayer
    this.musicStartDelay = musicStartDelay;
    this.musicStartOffset = musicStartOffsetSec;
    this.hitsoundStartDelay = hitsoundStartDelay;

    // Debug: Print tileStartTimes
    console.log('[Player] startPlay - offset:', offset, 'countdownDuration:', countdownDuration, 'separateCountdown:', separateCountdown, 'musicStartDelay:', musicStartDelay, 'timeOrigin:', timeOrigin);
    console.log('[Player] startPlay - tileStartTimes (first 10):', this.tileStartTimes.slice(0, 10));

    // Initialize AudioContext for synchronization
    try {
      const audioContext = getSharedAudioContext();
      if (audioContext) {
        // audioContextStartOffset is the AudioContext time when game time = 0
        this.audioContextStartOffset = audioContext.currentTime - this.elapsedTime / 1000;
        // AudioContext.currentTime advances even in background tabs and without audio.
        // Use it as the game clock when no music is available.
        if (!this.music.hasAudio) {
          this.useAudioContextTime = true;
        }
      }
    } catch (e) {
      console.warn('[Player] Failed to initialize AudioContext:', e);
    }

    // Start pre-synthesized hitsound track
    const synthesized = this.hitsoundManager.isSynthesized();
    console.log('[Player] startPlay - hitsound synthesized:', synthesized, 'hitsoundStartDelay:', hitsoundStartDelay);
    // 打拍音按时间线独立播放，与手动/自动模式无关（死亡也不停打拍音）
    if (synthesized && startAtMs <= 0) {
        this.hitsoundManager.start(hitsoundStartDelay);
    }

    // 从中间开始播放时，HOM 状态由当前时间决定，不依赖事件重新触发。
    this.applyHallOfMirrorsAt(this.elapsedTime / 1000 - this.getTimeOrigin());
  }

  private processHallOfMirrorsEvent(event: any): void {
      const v = event?.enabled;
      this.homEnabled = !(v === false || v === 0 || v === '0' || v === 'Disabled' || v === 'false');
      if (this.homEnabled) this.homEverUsed = true;
      // 一旦关卡里用过 HOM，就持续更新 history；关闭期间也更新，
      // 这样重新开启时看到的是上一帧而不是很久以前的画面。
      if (this.homEnabled || this.homEverUsed) this.homEverUsed = true;
  }

  /** 跳转/从中间开始播放时，按当前时间重算 HOM 开关（不能只等事件再次触发）。 */
  private applyHallOfMirrorsAt(timeInLevel: number): void {
      let on = false;
      let latest = -Infinity;
      const actions = this.levelData?.actions;
      if (Array.isArray(actions)) {
          for (const ev of actions) {
              if (ev?.eventType !== 'HallOfMirrors' || !isEventActive(ev)) continue;
              const floor = Math.max(0, Math.min(this.tileCount - 1, Number(ev.floor) || 0));
              const bpm = this.tileBPM[floor] || this.levelData.settings?.bpm || 100;
              const when = (this.tileStartTimes[floor] || 0)
                  + ((Number(ev.angleOffset) || 0) / 180) * (60 / bpm);
              if (when > timeInLevel + 1e-6 || when < latest) continue;
              latest = when;
              const v = ev.enabled;
              on = !(v === false || v === 0 || v === '0' || v === 'Disabled' || v === 'false');
          }
      }
      this.homEnabled = on;
      if (on) this.homEverUsed = true;
  }

  private processFilterEvent(event: any, eventTimeSec: number): void {
      if (event?.targetType === 'Decoration' || event?.targetType === 1) return;
      const isBgPlane = event?.plane === 'Background' || event?.plane === 1;
      const mgr = isBgPlane ? this.bgFilterManager : this.filterManager;
      if (!mgr) return;
      const floor = Number(event?.floor ?? 0);
      const bpm = this.tileBPM[floor] || 100;
      // 官方 duration 以当前砖的 crotchet 为单位；songPitch 与判定/装饰事件一致。
      const secPerBeat = (60 / bpm) / Math.max(0.1, this.songPitch);
      mgr.handleEvent(event, eventTimeSec, secPerBeat);
  }

  private static parseBloomRgb01(raw: any): [number, number, number] {
      if (Array.isArray(raw)) {
          return [
              Math.max(0, Math.min(1, Number(raw[0]) || 0)),
              Math.max(0, Math.min(1, Number(raw[1]) || 0)),
              Math.max(0, Math.min(1, Number(raw[2]) || 0)),
          ];
      }
      if (raw && typeof raw === 'object' && typeof raw.r === 'number') {
          return [
              Math.max(0, Math.min(1, raw.r)),
              Math.max(0, Math.min(1, raw.g)),
              Math.max(0, Math.min(1, raw.b)),
          ];
      }
      let hex = typeof raw === 'string' ? raw.trim().replace(/^#/, '') : 'ffffff';
      if (hex.length < 6) hex = hex.padEnd(6, 'f');
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (!Number.isFinite(r + g + b)) return [1, 1, 1];
      return [r / 255, g / 255, b / 255];
  }

  private static rgb01ToHex(rgb: [number, number, number]): string {
      const toByte = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
      return toByte(rgb[0]) + toByte(rgb[1]) + toByte(rgb[2]);
  }

  private processBloomEvent(event: any, eventTimeSec: number): void {
      const enabled = isEnabled(event?.enabled, true);
      if (!enabled) {
          this.bloomEnabled = false;
          this.bloomTween = null;
          this.bloomEffect?.setEnabled(false);
          return;
      }

      const targetThreshold = event.threshold !== undefined ? Number(event.threshold) : this.bloomThreshold;
      const targetIntensity = event.intensity !== undefined ? Number(event.intensity) : this.bloomIntensity;
      const targetRgb = event.color !== undefined
          ? Player.parseBloomRgb01(event.color)
          : Player.parseBloomRgb01(this.bloomColor);
      const floor = Number(event?.floor ?? 0);
      const bpm = this.tileBPM[floor] || 100;
      const secPerBeat = (60 / bpm) / Math.max(0.1, this.songPitch);
      const duration = Math.max(0, Number(event?.duration) || 0) * secPerBeat;

      this.bloomEnabled = true;
      if (duration > 0) {
          this.bloomTween = {
              startTime: eventTimeSec,
              duration,
              ease: typeof event?.ease === 'string' ? event.ease : 'Linear',
              startThreshold: this.bloomThreshold,
              targetThreshold,
              startIntensity: this.bloomIntensity,
              targetIntensity,
              startColor: Player.parseBloomRgb01(this.bloomColor),
              targetColor: targetRgb,
          };
      } else {
          this.bloomTween = null;
          this.bloomThreshold = targetThreshold;
          this.bloomIntensity = targetIntensity;
          this.bloomColor = Player.rgb01ToHex(targetRgb);
      }

      if (this.bloomEffect) {
          this.bloomEffect.setEnabled(true);
          this.bloomEffect.setThreshold(this.bloomThreshold / 100);
          this.bloomEffect.setIntensity(this.bloomIntensity / 100);
          this.bloomEffect.setColor(this.bloomColor);
      }
  }

  private updateBloom(now: number): void {
      if (!this.bloomEnabled || !this.bloomTween) return;
      const tw = this.bloomTween;
      const p = Math.max(0, Math.min(1, (now - tw.startTime) / Math.max(1e-6, tw.duration)));
      const e = getEasingFunction(tw.ease)(p);
      this.bloomThreshold = tw.startThreshold + (tw.targetThreshold - tw.startThreshold) * e;
      this.bloomIntensity = tw.startIntensity + (tw.targetIntensity - tw.startIntensity) * e;
      this.bloomColor = Player.rgb01ToHex([
          tw.startColor[0] + (tw.targetColor[0] - tw.startColor[0]) * e,
          tw.startColor[1] + (tw.targetColor[1] - tw.startColor[1]) * e,
          tw.startColor[2] + (tw.targetColor[2] - tw.startColor[2]) * e,
      ]);
      if (this.bloomEffect) {
          this.bloomEffect.setThreshold(this.bloomThreshold / 100);
          this.bloomEffect.setIntensity(this.bloomIntensity / 100);
          this.bloomEffect.setColor(this.bloomColor);
      }
      if (p >= 1) this.bloomTween = null;
  }
  
  private processCustomBGEvent(event: any): void {
      this._lastCustomBGEvent = event;
      // CustomBackground / SetCustomBG event properties:
      // - color: background color (hex string)
      // - image: image filename
      // - imageColor: tint color for image
      // - parallax: [x, y] parallax factor
      // - tiled: boolean
      // - looping: boolean
      // - fitScreen: boolean
      // - lockRot: boolean
      // - scalingRatio: number
      // - imageSmoothing: boolean
      
      // Update background color
      if (event.color !== undefined) {
          // 官方 `backgroundSettings["color"]` 是**带 alpha 的颜色**：8 位色的后两位是
          // "叠加强度"，不是被忽略的装饰。`ffffff22` = 13% 白叠在旧背景上（几乎是黑的）。
          // 之前用 formatHexColor 把 alpha 剥掉 → 变成**不透明的纯白**，
          // 于是 Rainy Gate 在 f73（color=ffffff22）开始整屏白 ✗。
          const bgHex = this.formatHexColor(event.color);
          const bgAlpha = parseHexAlpha(event.color);
          const target = new Color(bgHex);
          const prev = this.scene.background instanceof Color
              ? this.scene.background.clone()
              : new Color(0x000000);
          this.scene.background = prev.lerp(target, bgAlpha);
      }
      
      // Update custom background image
      // 字段：bgImage / bgImageColor / bgDisplayMode / loopBG / lockRot / scalingRatio / parallax
      // 兼容旧写法 image / imageColor / fitScreen / looping
      const imagePath = event.bgImage ?? event.image;
      
      if (!imagePath || imagePath === '') {
          // Remove custom background
          if (this.customBGMesh) {
              this.customBGMesh.removeFromParent();
              if (this.customBGMesh.geometry) this.customBGMesh.geometry.dispose();
              if (this.customBGMesh.material instanceof Material) {
                  this.customBGMesh.material.dispose();
              }
              this.customBGMesh = null;
          }
          if (this.customBGTexture) {
              this.customBGTexture.dispose();
              this.customBGTexture = null;
          }
          return;
      }
      
      // Check if we have the image registered
      const imageUrl = this.customBGImages.get(imagePath);
      if (!imageUrl) {
          console.warn('[Player] CustomBG image not registered:', imagePath);
          return;
      }
      
      // Dispose old texture and mesh
      if (this.customBGTexture) {
          this.customBGTexture.dispose();
      }
      if (this.customBGMesh) {
          this.customBGMesh.removeFromParent();
          if (this.customBGMesh.geometry) this.customBGMesh.geometry.dispose();
          if (this.customBGMesh.material instanceof Material) {
              this.customBGMesh.material.dispose();
          }
      }
      
      // Load new texture — 压缩加载：全屏背景图常为最大资源，超限即缩放
      loadCompressedTexture(imageUrl).then((texture: Texture | null) => {
          if (!texture) return;

          // Apply smoothing setting
          texture.minFilter = isEnabled(event.imageSmoothing, true) ? LinearFilter : NearestFilter;
          texture.magFilter = isEnabled(event.imageSmoothing, true) ? LinearFilter : NearestFilter;
          
          this.customBGTexture = texture;
          
          // Calculate mesh size based on fitScreen and scalingRatio
          // bgDisplayMode: FitToScreen(默认) / Tiled / Unscaled
          const displayMode = event.bgDisplayMode;
          const fitScreen = displayMode
              ? displayMode !== 'Unscaled'
              : isEnabled(event.fitScreen, true);
          const scalingRatio = event.scalingRatio || 100;
          const scale = scalingRatio / 100;
          
          // Get camera view size for fitScreen
          const viewHeight = this.camera.top - this.camera.bottom;
          const viewWidth = this.camera.right - this.camera.left;
          
          let meshWidth: number, meshHeight: number;
          
          if (fitScreen) {
              meshWidth = viewWidth * 2;
              meshHeight = viewHeight * 2;
          } else {
              // Use texture size with scaling
              const img = texture.image;
              meshWidth = (img?.width || 100) * scale / 100;
              meshHeight = (img?.height || 100) * scale / 100;
          }
          
          // Create mesh
          const geometry = new PlaneGeometry(meshWidth, meshHeight);
          
          // Apply image color tint
          const imageColorHex = event.imageColor ?? event.bgImageColor;
          const imageColor = imageColorHex ? this.formatHexColor(imageColorHex) : '#ffffff';
          const color = new Color(imageColor);
          
          const material = new MeshBasicMaterial({
              map: texture,
              color: color,
              transparent: true,
              depthWrite: false,
              depthTest: false
          });
          
          this.customBGMesh = new Mesh(geometry, material);
          this.customBGMesh.renderOrder = -1000000; // 最先画（背景闪光要压在它上面）
          this.addBackgroundObject(this.customBGMesh);
          
          // Store parallax for update
          (this.customBGMesh as any).parallaxData = {
              parallax: event.parallax || [100, 100],
              // lockRot / bgLockRot 可能是 "Enabled"/"Disabled" 字符串 → 用 isEnabled
              lockRot: isEnabled(event.lockRot ?? event.bgLockRot),
              // fitScreen：背景要跟着相机缩放，每帧重算尺寸覆盖视口
              fitScreen,
              baseW: meshWidth,
              baseH: meshHeight,
          };
      });
  }
  
  private updateCustomBGParallax(): void {
      if (!this.customBGMesh) return;
      
      const data = (this.customBGMesh as any).parallaxData;
      if (!data) return;
      
      // SetTrans: pos = (cameraPos - posCamAtStart) * parallax + startPosition
      // 起点为 0 → pos = cameraPos * parallax。
      //   100% → 跟随相机（屏幕固定）；0% → 固定世界原点。
      const parallax = data.parallax || [100, 100];
      const px = parallax[0] / 100;
      const py = parallax[1] / 100;
      this.customBGMesh.position.x = this.camera.position.x * px;
      this.customBGMesh.position.y = this.camera.position.y * py;

      // lockRot：直接取相机旋转（不加负号）
      if (data.lockRot) {
          this.customBGMesh.rotation.z = this.camera.rotation.z;
      } else {
          this.customBGMesh.rotation.z = 0;
      }

      // fitScreen：摄像机缩放时背景要跟着重新铺满视口（每帧重算，不能只在创建时算一次）
      if (data.fitScreen && data.baseW > 0 && data.baseH > 0) {
          const z = this.camera.zoom || 1;
          const frustumW = (this.camera.right - this.camera.left) / z;
          const frustumH = (this.camera.top - this.camera.bottom) / z;
          // 留 2% 余量：全屏背景和视口等大时，任何亚像素误差/一帧偏差都会露出边。
          this.customBGMesh.scale.set(frustumW / data.baseW * BG_OVERSCAN, frustumH / data.baseH * BG_OVERSCAN, 1);
      }
  }

  /**
   * 让背景图 / 视频背景跟随【最终】相机变换（位置、旋转、缩放，含震屏）。
   * 必须在相机同步完成、震屏偏移已加到相机之后调用（即渲染前），
   * 否则背景会比相机慢一帧，大幅运镜/旋转/震屏时露出边缘接缝或转不齐。
   */
  private updateBackgroundTransform(): void {
      this.updateCustomBGParallax();

      if (this.videoMesh) {
          this.videoMesh.position.x = this.camera.position.x;
          this.videoMesh.position.y = this.camera.position.y;
          this.videoMesh.rotation.z = this.camera.rotation.z;
          if (Math.abs(this.camera.zoom - this.lastVideoSizeZoom) > 0.001) {
              this.lastVideoSizeZoom = this.camera.zoom;
              this.updateVideoSize();
          }
      }
  }

  /**
   * 准备 Overlay/SoftLight 的 backdrop 渲染目标（尺寸 = drawing buffer，带 stencil，
   * 颜色空间与渲染器输出一致，这样贴回屏幕时不需要额外转换）。
   */
  /** 背景图/视频进独立背景层还是主场景（WebGL 背景 pass 开启时）。 */
  private addBackgroundObject(obj: Mesh): void {
    if (this.backgroundPassEnabled) this.backgroundBaseGroup.add(obj);
    else this.scene.add(obj);
  }

  private ensureBlitPass(): void {
    if (!this.blitPass) {
      this.blitPass = new BlitPass();
      this.blitCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
    }
  }

  /**
   * 背景装饰 depth>=0 独立 pass。只在确实存在深度 >=0 的 Image/Text/Particle
   * 时开启；没这类装饰的谱面继续走原路径，不额外增加 RT。
   */
  private syncBackgroundPassState(): boolean {
    const hasBgDeco = this._decorationsBuilt && !!this.decorationManager && this.decorationManager.hasBackgroundDecorations();
    const hasBgFilter = !!(this.bgFilterManager && this.bgFilterManager.hasActive());
    const on = this.rendererType === 'webgl' && (hasBgDeco || hasBgFilter);
    if (on === this.backgroundPassEnabled) return on;
    this.backgroundPassEnabled = on;
    this.decorationManager?.setBackgroundPassEnabled(on);
    for (const obj of [this.customBGMesh, this.videoMesh]) {
      if (!obj) continue;
      if (on) this.backgroundBaseGroup.add(obj);
      else this.scene.add(obj);
    }
    return on;
  }

  private ensureBackgroundTargets(): void {
    if (this.rendererType !== 'webgl' || !this.renderer) return;
    const dpr = (this.renderer as WebGLRenderer).getPixelRatio?.() || window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor((this.container?.clientWidth || window.innerWidth) * dpr));
    const h = Math.max(1, Math.floor((this.container?.clientHeight || window.innerHeight) * dpr));
    if (!this.backgroundBaseRT) {
      this.backgroundBaseRT = new WebGLRenderTarget(w, h, {
        depthBuffer: true,
        stencilBuffer: true,
        generateMipmaps: false,
      });
    } else if (this.backgroundBaseRT.width !== w || this.backgroundBaseRT.height !== h) {
      this.backgroundBaseRT.setSize(w, h);
    }
    if (!this.backgroundFinalRT) {
      this.backgroundFinalRT = new WebGLRenderTarget(w, h, {
        depthBuffer: true,
        stencilBuffer: true,
        generateMipmaps: false,
      });
    } else if (this.backgroundFinalRT.width !== w || this.backgroundFinalRT.height !== h) {
      this.backgroundFinalRT.setSize(w, h);
    }
    for (const rt of [this.backgroundBaseRT, this.backgroundFinalRT]) {
      rt.texture.generateMipmaps = false;
    }
    this.ensureBlitPass();
  }

  /**
   * 背景层 -> 背景色/背景图/视频 -> 上一帧 HOM -> depth>=0 装饰。
   * 输出是线性颜色，后续主场景/filters 直接继续叠。
   */
  private renderBackgroundPass(): Texture | null {
    const renderer = this.renderer as WebGLRenderer;
    this.ensureBackgroundTargets();
    const base = this.backgroundBaseRT;
    const fin = this.backgroundFinalRT;
    if (!base || !fin || !this.blitPass || !this.blitCamera) return null;

    const hom = this.hallOfMirrors;
    const drawHistory = !!(hom && this.homEnabled && hom.hasHistory());
    const oldBg = this.backgroundBaseScene.background;
    this.backgroundBaseScene.background = drawHistory ? null : this.scene.background;
    renderer.setRenderTarget(base);
    if (drawHistory) {
      hom!.drawHistory(renderer, base, true);
      renderer.setRenderTarget(base);
      renderer.clearDepth();
      const oldAuto = renderer.autoClear;
      renderer.autoClear = false;
      try {
        renderer.render(this.backgroundBaseScene, this.camera);
      } finally {
        renderer.autoClear = oldAuto;
      }
    } else {
      const oldAuto = renderer.autoClear;
      renderer.autoClear = true;
      try {
        renderer.render(this.backgroundBaseScene, this.camera);
      } finally {
        renderer.autoClear = oldAuto;
      }
    }
    this.backgroundBaseScene.background = oldBg;

    if (this.decorationManager && this.decorationManager.hasActiveBackgroundBlend()) {
      // 先把普通背景装饰（无 BackdropBlend）画入 base（含背景图/视频），
      // 再 blit 到 fin 并仅画 BackdropBlend 背景装饰，避免擦除下层背景装饰。
      renderer.setRenderTarget(base);
      renderer.clear(false, true, true);
      const oldAuto = renderer.autoClear;
      renderer.autoClear = false;
      this.decorationManager.setBackgroundBlendPassMode('normal');
      try {
        renderer.render(this.decorationManager.getBackgroundScene(), this.camera);
      } finally {
        this.decorationManager.setBackgroundBlendPassMode('all');
        renderer.autoClear = oldAuto;
      }

      renderer.setRenderTarget(fin);
      this.blitPass.render(renderer, base.texture, this.blitCamera);
      renderer.clear(false, true, true);
      this.decorationManager.updateBackgroundUniforms(base.texture, base.width, base.height);
      const oldAuto2 = renderer.autoClear;
      renderer.autoClear = false;
      this.decorationManager.setBackgroundBlendPassMode('blend');
      try {
        renderer.render(this.decorationManager.getBackgroundScene(), this.camera);
      } finally {
        this.decorationManager.setBackgroundBlendPassMode('all');
        renderer.autoClear = oldAuto2;
      }
    } else {
      renderer.setRenderTarget(fin);
      this.blitPass.render(renderer, base.texture, this.blitCamera);
      renderer.clear(false, true, true);
      if (this.decorationManager) {
        this.decorationManager.updateBackgroundUniforms(
          base.texture, base.width, base.height);
        const oldAuto = renderer.autoClear;
        renderer.autoClear = false;
        try {
          renderer.render(this.decorationManager.getBackgroundScene(), this.camera);
        } finally {
          renderer.autoClear = oldAuto;
        }
      }
    }
    if (this.bgFilterManager && this.bgFilterManager.hasActive()) {
      if (!this.backgroundFilteredRT || this.backgroundFilteredRT.width !== fin.width || this.backgroundFilteredRT.height !== fin.height) {
        this.backgroundFilteredRT?.dispose();
        this.backgroundFilteredRT = new WebGLRenderTarget(fin.width, fin.height, {
          depthBuffer: false,
          stencilBuffer: false,
          generateMipmaps: false,
        });
        this.backgroundFilteredRT.texture.generateMipmaps = false;
        this.backgroundFilteredRT.texture.colorSpace = SRGBColorSpace;
      }
      this.bgFilterManager.setSize(fin.width, fin.height);
      this.bgFilterManager.render(renderer, fin.texture, this.backgroundFilteredRT, true);
      return this.backgroundFilteredRT.texture;
    }
    return fin.texture;
  }

  /** 把背景层贴到目标，再不清颜色地叠主场景。 */
  private renderMainOverBackground(
    target: WebGLRenderTarget | null,
    background: Texture,
  ): void {
    const renderer = this.renderer as WebGLRenderer;
    this.ensureBlitPass();
    renderer.setRenderTarget(target);
    this.blitPass!.render(renderer, background, this.blitCamera!);
    renderer.clear(false, true, true);
    const oldBg = this.scene.background;
    const oldAuto = renderer.autoClear;
    this.scene.background = null;
    renderer.autoClear = false;
    try {
      renderer.render(this.scene, this.camera);
    } finally {
      this.scene.background = oldBg;
      renderer.autoClear = oldAuto;
    }
  }

  private ensureBackdropTarget(): void {
    if (this.rendererType !== 'webgl' || !this.renderer) return;
    const dpr = (this.renderer as WebGLRenderer).getPixelRatio?.() || window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor((this.container?.clientWidth || window.innerWidth) * dpr));
    const h = Math.max(1, Math.floor((this.container?.clientHeight || window.innerHeight) * dpr));

    if (!this.backdropRT) {
      this.backdropRT = new WebGLRenderTarget(w, h, { stencilBuffer: true });
    } else if (this.backdropRT.width !== w || this.backdropRT.height !== h) {
      this.backdropRT.setSize(w, h);
    }
    if (!this.blitPass) {
      this.blitPass = new BlitPass();
      this.blitCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
    }
  }

  public stopPlay(): void {
    this.isPlaying = false;
    this.isPaused = false;
    this._manualDead = false;
    this._consecMisses = 0;
    this._keysDown = 0;
    this.deaths = 0;
    this.deselectTile();
    this.elapsedTime = 0;
    this.audioDriftSynced = false;
    this._musicScheduled = false;
    // 清除 HUD：倒计时、判定文字、准度条
    this.countdownText = '';
    this._lastCountdownTick = -1;
    this.preStartHoldMs = 0;
    this.preStartHoldTotal = 0;
    this.preStartHatTick = -1;
    this.preStartTileIndex = -1;
    this.preStartFrozenMs = 0;
    this.preStartMusicStarted = false;
    this.judgmentDisplay?.clear();
    this.hitErrorMeter?.clear();
    this.removePlanets();
    // 退出播放：虚线多边形复位（避免停在淡出后的不可见状态）
    this.resetMultiPlanetIndicators();
    
    if (this.music && (this.music as any).hasAudio ? this.music.hasAudio : false) {
      this.music.stop();
    }
    
    // Stop pre-synthesized hitsound track
    this.hitsoundManager.stop();
    
    if (this.videoElement) {
        this.videoElement.pause();
        this.videoElement.currentTime = 0;
    }
    
    this.bloomEnabled = false;
    this.bloomThreshold = 50;
    this.bloomIntensity = 100;
    this.bloomColor = 'ffffff';
    this.bloomTween = null;
    if (this.bloomEffect) {
      this.bloomEffect.setEnabled(false);
      this.bloomEffect.setThreshold(0.5);
      this.bloomEffect.setIntensity(1);
      this.bloomEffect.setColor('ffffff');
    }
    this.filterManager?.reset();
    this.bgFilterManager?.reset();
    
    // Reset Flash effect
    if (this.flashEffect) {
      this.flashEffect.stop();
      this.flashEffect.reset();
    }
    
    // Reset ShakeScreen
    if (this.shakeScreen) {
      this.shakeScreen.stop();
    }
    
        // HOM 的 history 属于上一段播放画面，重新开始时必须丢弃。
        this.homEnabled = false;
        this.hallOfMirrors?.reset();

        // Reset decorations
        if (this.decorationManager) {
          this.decorationManager.reset();
        }
    
        // Reset MoveTrack (restore tiles to initial positions)
        if (this.moveTrackManager) {
          this.moveTrackManager.reset();
          this.moveTrackManager.fastForwardTo(0);
          // 只把"当前有 mesh（有实例）的砖"标脏：动画砖索引可能覆盖整谱，
          // 但缓存外的砖没有实例，塞进 dirtyTiles 只会让 syncInstancedTiles 空转。
          const animated = this.timelineManager.getAllTileIndices();
          this.tiles.forEach((_, id) => {
            const i = parseInt(id, 10);
            if (animated.has(i)) this.dirtyTiles.add(i);
          });
          this.syncInstancedTiles();
        }
    
        // Override appear animation initial state at time 0: show base state for preview
        this.applyBaseStateToAllTiles();
    
        // 长按带回到完全可见（与砖的 base state 一致，避免停在播放中的淡出透明度）
        for (const r of this.holdRenderers.values()) {
          r.setOpacity(1);
          r.setVisible(true);
        }
    
        // Re-apply PositionTrack transforms (PositionTrack is global and applies at all times)
        this.reapplyPositionTrackTransforms();

        this.tileColorManager.initTileColors();
        this.tiles.forEach((_, id) => {
            this.updateTileMeshColor(parseInt(id));
        });
  }

  /**
   * 让打拍音轨道对齐到当前游戏时间（seek / 恢复 / 时钟漂移校正后调用）。
   * buffer 时间轴 = tileStartTimes = timeInLevel 时间线。
   */
  private restartHitsoundsAtCurrentTime(): void {
    if (!this.hitsoundManager || !this.hitsoundManager.isSynthesized()) return;
    if (this.preStartHoldMs > 0) return; // 预启动倒计时期间由 GO 阶段启动
    const timeInLevel = this.elapsedTime / 1000 - this.getTimeOrigin();
    if (timeInLevel >= 0) {
      this.hitsoundManager.startAtOffset(timeInLevel);
    } else {
      this.hitsoundManager.start(-timeInLevel);
    }
  }

  /** 显示/隐藏准度条（设置项；关闭后立即清空判定痕迹并停止记录）。 */
  public setShowHitErrorMeter(show: boolean): void {
    this.showHitErrorMeter = show;
    this.hitErrorMeter?.setEnabled(show);
  }

  /** 录制模式：仅保留 FPS 与右上角信息（隐藏判定统计与星球判定文本）。 */
  public setRecordingMode(enabled: boolean): void {
    this.recordingMode = enabled;
    this.overlayHUD?.setRecordingMode(enabled);
    this.judgmentDisplay?.setRecordingMode(enabled);
  }

  public pausePlay(): void {
    if (!this.isPlaying || this.isPaused) return;
    this.isPaused = true;
    this.pauseTime = performance.now();
    // 官方非 PlayerControl 状态 ClearKeys：暂停期间的按键是设置/UI 操作，不能入判定队列
    this.inputQueue.clear();
    if (this.music && (this.music as any).hasAudio ? this.music.hasAudio : false) {
      this.music.pause();
    }
    // Stop pre-synthesized hitsound track
    this.hitsoundManager.stop();
  }

  public resumePlay(): void {
    if (!this.isPlaying || !this.isPaused) return;
    this.isPaused = false;
    this.inputQueue.clear(); // 暂停期间累积的按键作废（官方 ClearKeys）
    const pauseDuration = performance.now() - this.pauseTime;
    this.startTime += pauseDuration;
    // 音频时钟基准同样要补偿：elapsedTime 走 AudioContext.currentTime，
    // 它不受暂停影响；不补偿的话恢复瞬间会前进一个"暂停时长"→ 球瞬移。
    const ctx = getSharedAudioContext();
    if (ctx) {
      this.audioContextStartOffset = ctx.currentTime - this.elapsedTime / 1000;
    }
    // 恢复后重新做一次漂移校正：音乐元素 resume 可能引入启动延迟，
    // 校正会同时重定位打拍音（restartHitsoundsAtCurrentTime）。
    this.audioDriftSynced = false;
    // 预启动倒计时期间：音乐保持暂停，GO 时由 updatePlayer 统一播放
    if (this.preStartHoldMs <= 0 && this.music && (this.music as any).hasAudio ? this.music.hasAudio : false) {
      this.music.resume();
    }
    
    const currentTimeInSeconds = this.elapsedTime / 1000;
    const timeInLevel = currentTimeInSeconds - this.getTimeOrigin();
    
    // Resume pre-synthesized hitsound track from current position
    // （buffer 时间轴 = tileStartTimes = timeInLevel 时间线）
    if (this.preStartHoldMs <= 0 && this.hitsoundManager.isSynthesized() && timeInLevel > 0) {
        this.hitsoundManager.startAtOffset(timeInLevel);
    }
  }

  public resetPlayer(): void {
    this.stopPlay();
    this.startPlay();
  }

  get currentTimeMs(): number { return this.elapsedTime; }

  get totalDurationMs(): number {
    const lastTileTime = this.tileStartTimes[this.tileStartTimes.length - 1] || 0;
    // tileStartTimes 是 timeInLevel 时间线，墙钟总时长需加 timeOrigin
    return (lastTileTime + this.getTimeOrigin() + 10) * 1000;
  }

  get tileCount(): number { return this.levelData.tiles.length; }
  get isPlayerPlaying(): boolean { return this.isPlaying; }

  public seekTo(timeMs: number, visualOnly?: boolean): void {
    console.log('[seekTo]', { timeMs, visualOnly, isPlaying: this.isPlaying, isPaused: this.isPaused });
    const timeInLevel = timeMs / 1000 - this.getTimeOrigin();

    // 手动模式：seek 后把当前砖块重置到该时间点，避免从错误的砖块继续判定
    if (this.manualMode) {
      this.inputQueue.clear(); // 位置重定义后旧事件不能参与判定
      this.currentTileIndex = this.getTileIndexAtLevelTime(timeInLevel);
      this._judgeLastCorrectedTile = -1;
      this._judgeHitsoundPlayed = -1;
      this.judgmentDisplay?.clear();
    }
    this._lastAutoJudgedTile = this.getTileIndexAtLevelTime(timeInLevel);
    this.resetTrailHistory();

    this.elapsedTime = timeMs;
    this.startTime = performance.now() - timeMs;
    // Allow drift correction to re-sync after seek
    this.audioDriftSynced = false;
    // When paused, sync pauseTime so resumePlay doesn't double-add pause duration
    if (this.isPaused) this.pauseTime = performance.now();

    const ctx = getSharedAudioContext();
    if (ctx) {
      this.audioContextStartOffset = ctx.currentTime - timeMs / 1000;
      this.useAudioContextTime = false;
    }

    if (!visualOnly) {
      // Music seek allowed during pause (sets currentTime without playing)
      if (this.music && this.music.hasAudio) {
        // 音乐物理位置 = elapsedTime/1000 - musicStartDelay
        this.music.seek(Math.max(0, timeMs / 1000 - this.musicStartDelay));
      }
      // Hitsounds and video only during active playback
      if (this.isPlaying && !this.isPaused) {
        if (this.hitsoundManager && this.hitsoundManager.isSynthesized() && timeInLevel > 0) {
          this.hitsoundManager.startAtOffset(timeInLevel);
        }

        if (this.videoElement) {
          this.videoElement.currentTime = Math.max(0, timeMs / 1000 - this.musicStartDelay);
        }
      }
    }

    // Stop real-time effects during seek
    if (this.shakeScreen) {
      this.shakeScreen.stop();
    }
    if (this.flashEffect) {
      this.flashEffect.stop();
    }
    // 跳转后 history 是旧时间点的画面，继续铺会形成错误残影。
    this.hallOfMirrors?.reset();
    this.applyHallOfMirrorsAt(timeInLevel);
    // 装饰时间线是有状态的逐帧采样：往回/跨段 seek 后必须恢复 Add 初始值，
    // 再采样当前时间。否则首个关键帧之前的 opacity/visible 会沿用旧段落状态。
    if (this.decorationManager && this._decorationsBuilt) {
      this.decorationManager.reset();
    }

    // In preview mode at time 0, show base state (not appear animation initial state)
    if (!this.isPlaying && timeMs < 10) {
      this.applyBaseStateToAllTiles();
    }

    if (this.cameraController) {
      // During paused seek, update pivot (planet position) before camera seek
      if (this.isPaused) {
        const seekIdx = this.getTileIndexAtTime(this.elapsedTime);
        const px = this.tilePositions.getX(seekIdx);
        const py = this.tilePositions.getY(seekIdx);
        console.log('[seekTo] pause planet', { seekIdx, pos: [px, py], elapsed: this.elapsedTime });
        {
          this.currentTileIndex = seekIdx;
          this.currentPivotPosition.x = px;
          this.currentPivotPosition.y = py;
          if (this.planetRed) {
            this.planetRed.position.set(px, py, 1.0);
          }
          if (this.planetBlue) {
            this.planetBlue.position.set(px, py, 1.0);
          }
          // MultiPlanet：切换到 seek 砖的行星列表并归位
          const seekInfo = this.getTilePlanetInfo(seekIdx);
          this.setActivePlanets(seekInfo.ids);
          this._appliedPlanetListRef = seekIdx >= 0 && seekIdx < this.tilePlanetListRef.length
            ? this.tilePlanetListRef[seekIdx] : -1;
          for (const id of this.activePlanetIds) {
            this.planetsById[id]?.position.set(px, py, 1.0);
          }
          // Reset trail history to prevent stale trail positions
          this.resetTrailHistory();
        }
      }
      // Resolve the planet/pivot position at the seek time so the follow layer
      // and mode switches anchor correctly.
      const seekPivot = this.isPaused
        ? this.currentPivotPosition
        : (() => {
            const seekIdx = this.getTileIndexAtTime(this.elapsedTime);
            return { x: this.tilePositions.getX(seekIdx), y: this.tilePositions.getY(seekIdx) };
          })();
      const seekTileIdx = this.getTileIndexAtTime(this.elapsedTime);
      this.cameraController.seek(timeInLevel, seekPivot, seekTileIdx, this.songPitch);
      // Update absolute camera position for display (always, to avoid 1-frame lag)
      this.syncCameraFromController();
    }

    if (this.moveTrackManager) {
      this.moveTrackManager.fastForwardTo(timeInLevel);
    }
  }

  public setEditorMode(isEditorMode: boolean): void {
    this.isEditorMode = isEditorMode;
    // Re-calculate all tile positions with new editor mode
    if (this.positionTrackManager) {
      this.positionTrackManager.computeTransforms(this.isEditorMode);
      this.positionTrackManager.copyTo(this.tilePositions);
    this._tileOffsetsApplied = false;
      this.applyRadiusScaleOffsets();
      this.tiles.forEach((mesh, id) => {
        const index = parseInt(id);
        const transform = this.positionTrackManager!.getTileTransform(index);
        if (transform) {
          mesh.position.set(this.tilePositions.getX(index), this.tilePositions.getY(index), transform.position.z);
          mesh.rotation.z = transform.rotation * (Math.PI / 180);
          mesh.scale.copy(transform.scale);
          
          if ((mesh.material as any).opacity !== undefined) {
            const opacity = transform.opacity < 1 ? transform.opacity : 1;
            mesh.userData.opacity = opacity;
            const trackColorOpacity = mesh.userData.trackColorOpacity ?? 1;
            const effectiveOpacity = opacity * trackColorOpacity;
            (mesh.material as any).opacity = effectiveOpacity;
            (mesh.material as any).transparent = effectiveOpacity < 0.999;
          }
        }
      });
      
      // Update tile sprite rotations
      this.tiles.forEach((mesh) => {
        this.updateTileChildSpriteRotations(mesh, this.camera.rotation.z);
      });

      // Update tileStickToFloors array
      for (let i = 0; i < this.levelData.tiles.length; i++) {
        this.tileStickToFloors[i] = this.positionTrackManager!.getStickToFloors(i) ? 1 : 0;
      }

      // Sync instanced meshes after re-applying PositionTrack in editor mode
      this.syncInstancedTiles();
    }
  }

  /**
   * Re-apply PositionTrack transforms to all tiles
   * PositionTrack is global and applies at all times (not just during playback)
   */
  private applyBaseStateToAllTiles(): void {
    for (const [tileId, mesh] of this.tiles) {
      const idx = parseInt(tileId, 10);
      mesh.position.x = this.tilePositions.getX(idx);
      mesh.position.y = this.tilePositions.getY(idx);
      mesh.rotation.z = 0;
      mesh.scale.set(1, 1, 1);
      mesh.userData.opacity = 1;
      mesh.visible = true;
      // 合成轨道颜色 alpha（#RRGGBBAA），否则预览/seek 回基准态时透明度被吞
      const colorOpacity = mesh.userData.trackColorOpacity ?? 1;
      if (mesh.material) {
        (mesh.material as any).opacity = colorOpacity;
        (mesh.material as any).transparent = colorOpacity < 0.999;
      }
      if (this.instancedMeshManager) {
        this.instancedMeshManager.updateTileTransform(idx, mesh.position, mesh.rotation as Euler, mesh.scale, colorOpacity);
      }
    }
  }

  private reapplyPositionTrackTransforms(): void {
    if (!this.positionTrackManager) return;
    
    // Recompute compact transforms, then apply to cached tiles on demand.
    this.positionTrackManager.computeTransforms(this.isEditorMode);
    this.positionTrackManager.copyTo(this.tilePositions);
    this._tileOffsetsApplied = false;
    this.applyRadiusScaleOffsets();
    
    this.tiles.forEach((mesh, id) => {
      const index = parseInt(id);
      const transform = this.positionTrackManager!.getTileTransform(index);
      
      if (transform) {
        mesh.position.set(this.tilePositions.getX(index), this.tilePositions.getY(index), transform.position.z);
        mesh.rotation.z = transform.rotation * (Math.PI / 180);
        mesh.scale.copy(transform.scale);
        
        const opacity = transform.opacity < 1 ? transform.opacity : 1;
        mesh.userData.opacity = opacity;
        // Composite with track color alpha
        const trackColorOpacity = mesh.userData.trackColorOpacity ?? 1;
        const effectiveOpacity = opacity * trackColorOpacity;
        mesh.visible = effectiveOpacity > 0.001;

        (mesh.material as any).opacity = effectiveOpacity;
        (mesh.material as any).transparent = effectiveOpacity < 0.999;

        // Update children (decorations/icons) opacity
        mesh.traverse((child) => {
          if (child !== mesh && (child as any).material) {
            const childMat = (child as any).material;
            childMat.opacity = effectiveOpacity;
          }
        });
      }
    });

    // Update tile sprite rotations to follow tile transforms
    this.tiles.forEach((mesh) => {
      this.updateTileChildSpriteRotations(mesh, this.camera.rotation.z);
    });

    // Update tileStickToFloors array
    for (let i = 0; i < this.levelData.tiles.length; i++) {
      this.tileStickToFloors[i] = this.positionTrackManager!.getStickToFloors(i) ? 1 : 0;
    }

    // Sync instanced meshes after re-applying PositionTrack
    this.syncInstancedTiles();
  }

  private processRecolorEvent(event: any): void {
    const startIdx = this.tileColorManager.PosRelativeTo(event.startTile, event.floor);
    const endIdx = this.tileColorManager.PosRelativeTo(event.endTile, event.floor);
    const gap = (event.gapLength !== undefined) ? event.gapLength : 0;
    
    const settings = this.levelData.settings;
    const defaultColor = settings.trackColor || 'debb7b';
    const defaultSecondaryColor = settings.secondaryTrackColor || 'ffffff';
    const defaultStyle = settings.trackStyle || 'Standard';
    const defaultColorType = settings.trackColorType || 'Single';

    // Store RAW colors — let getTileRenderer handle all trackStyle-specific processing.
    // Do NOT pre-process with parseColorTrackType: it would corrupt secondaryTrackColor
    // for non-Single color types (Stripes/Blink/Switch/Glow).
    const config: TileColorConfig = {
        trackStyle: event.trackStyle || defaultStyle,
        trackColorType: event.trackColorType || defaultColorType,
        trackColor: event.trackColor || defaultColor,
        secondaryTrackColor: event.secondaryTrackColor || defaultSecondaryColor,
        trackColorPulse: event.trackColorPulse || settings.trackColorPulse || 'None',
        trackColorAnimDuration: event.trackColorAnimDuration || settings.trackColorAnimDuration || 2,
        trackPulseLength: event.trackPulseLength || settings.trackPulseLength || 10,
        trackOpacity: parseHexAlpha(event.trackColor || defaultColor),
        trackGlowIntensity: event.trackGlowIntensity !== undefined
            ? Number(event.trackGlowIntensity)
            : (settings.trackGlowIntensity ?? 100),
        startFloor: event.floor,
        recolorTriggerTime: event.recolorTriggerTime
    };

    const minIdx = Math.max(0, Math.min(startIdx, endIdx));
    const maxIdx = Math.min(this.tileColorManager.getTotalTiles() - 1, Math.max(startIdx, endIdx));
    
    // RecolorFloor: event `duration`+`ease` drive a TweenColor
    // fade (Single/Stripes) from each tile's CURRENT color to the target;
    // Glow/Blink/etc. set instantly and keep animating via their pulse phase.
    const evDurBeats = event.duration || 0;
    const bpm = this.tileBPM[event.floor ?? 0] || 100;
    const fadeDur = evDurBeats > 0 ? evDurBeats * 60 / bpm : 0;

    for (let i = minIdx; i <= maxIdx; i += (gap + 1)) {
        // 打断语义（官方 ffxRecolorFloorPlus）：新颜色 tween 开始前先把旧的
        // Color tween `Kill(complete:true)` —— 旧动画**跳到它的目标色**，
        // 新动画再从那个颜色缓动到新目标。所以要先取"应用前"的状态。
        const prevFade = this.tileColorManager.getColorFade(i);
        const prevColor = this.tileColorManager.getTileColor(i);
        this.tileColorManager.setTileRecolorConfig(i, config);
        const rendered = this.tileColorManager.getTileRenderer(i, this.elapsedTime / 1000, config, this.music.amplitude);
        this.applyTileColor(i, rendered.color, rendered.bgcolor, rendered.opacity);

        // 这些砖必须加入每帧颜色更新集合：Glow/Blink/Rainbow/Volume 持续动画，
        // Single/Stripes 渐变期间逐帧插值（_tilesWithAnimatedColor 只在
        // createPlayer 时按初始配置初始化，运行期变更必须手动登记）。
        if (['Glow', 'Blink', 'Rainbow', 'Volume'].includes(config.trackColorType)) {
            this._tilesWithAnimatedColor?.add(i);
        }

        // Update instanced mesh with new trackStyle (shapeKey + texSeed)
        if (this.instancedMeshManager) {
            const newTrackStyle = config.trackStyle;
            const texSeed = newTrackStyle === 'Standard' && !this.disableTrackTexture ? Math.random() * 10 + 1 : 0;
            const tileMesh = this.tiles.get(i.toString());
            if (tileMesh) {
                const resolved = this.getResolvedTileDirection(i);
                const prevResolved = i > 0 ? this.getResolvedTileDirection(i - 1) : 0;
                const pred = i > 0 ? (prevResolved || 0) - 180 : -180;
                const currentDirection = resolved || 0;
                const is999 = tileDirection(this.levelData.tiles, i) === 999;
                const newShapeKey = `${pred}_${currentDirection}_${is999}_${newTrackStyle}`;

                this.instancedMeshManager.updateTile(
                    i, newShapeKey,
                    tileMesh.position, tileMesh.rotation as Euler, tileMesh.scale,
                    rendered.color, rendered.bgcolor, rendered.opacity, true, texSeed,
                    tileMesh.userData.floorIconType ?? 0,
                    tileMesh.userData.floorIconAngle ?? 0,
                    iconScaleForIndex(tileMesh.userData.floorIconType ?? 0)
                );
            }
        }

        // RecolorFloor: Single/Stripes ease to the target over the event duration
        // (TweenColor). 起始色 = 旧 fade 的目标色（Kill complete:true 的语义），
        // 没有旧 fade 时才用当前颜色 —— 之前这里在 applyTileColor 之后取"当前色"，
        // 取到的已经是新目标色 → 渐变退化成"瞬切"。
        if (fadeDur > 0 && (config.trackColorType === 'Single' || config.trackColorType === 'Stripes')) {
            const fromColor = prevFade ? prevFade.toColor : (prevColor?.color ?? rendered.color);
            const fromBg = prevFade ? prevFade.toBg : (prevColor?.secondaryColor ?? rendered.bgcolor);
            this.tileColorManager.startColorFade(
                i,
                fromColor,
                fromBg,
                rendered.color,
                rendered.bgcolor,
                this.elapsedTime / 1000,
                fadeDur,
                config.trackOpacity ?? 1,
                event.ease || 'Linear',
            );
            this._tilesWithAnimatedColor?.add(i);
        }
    }
  }

  private applyTileColor(index: number, color: string, bgcolor: string, colorOpacity: number = 1): void {
    this.tileColorManager.setTileColor(index, color, bgcolor);
    const id = index.toString();
    const mesh = this.tiles.get(id);
    if (!mesh) {
      // 纯实例快路径的砖没有 Mesh：直接改 InstancedMesh 的实例颜色。
      this.instancedMeshManager?.updateTileColor(index, color, bgcolor);
      return;
    }
    if (mesh) {
      mesh.userData.trackColorOpacity = colorOpacity;
      const moveTrackOpacity = mesh.userData.opacity !== undefined ? mesh.userData.opacity : 1;
      const effectiveOpacity = moveTrackOpacity * colorOpacity;
      (mesh.material as any).opacity = effectiveOpacity;
      (mesh.material as any).transparent = effectiveOpacity < 0.999;
    }
    // 没有 mesh = 没有实例化 instance（大范围 RecolorTrack 会扫过整谱的砖）。
    // 提前返回：否则 dirtyTiles 会被塞进 10 万级索引，syncInstancedTiles 每帧白遍历。
    if (!mesh) return;
    this.updateTileMeshColor(index);
    this.dirtyTiles.add(index);
    // 砖块辉度依赖砖的 colorAlpha（trackColor 的 alpha），颜色变化后立即刷新辉光层。
    this.instancedMeshManager?.setTileGlow(
      index,
      this.computeTileGlow(index, index <= this._litThroughFloorIndex)
    );
  }

  private updateTileMeshColor(index: number): void {
    const id = index.toString();
    const mesh = this.tiles.get(id);
    const colors = this.tileColorManager.getTileColor(index);
    
    if (colors) {
        if (mesh && mesh.material instanceof MeshBasicMaterial && mesh.geometry.userData?.colorMask) {
            const colorAttr = mesh.geometry.getAttribute('color') as BufferAttribute;
            const maskAttr = mesh.geometry.userData.colorMask as BufferAttribute;
            const cFill = new Color(colors.color);
            const cBorder = new Color(colors.secondaryColor || colors.color);
            const arr = colorAttr.array;
            const mask = maskAttr.array;
            for (let i = 0; i < arr.length; i += 3) {
                if (mask[i] < 0.5) {
                    arr[i] = cBorder.r;
                    arr[i + 1] = cBorder.g;
                    arr[i + 2] = cBorder.b;
                } else {
                    arr[i] = cFill.r;
                    arr[i + 1] = cFill.g;
                    arr[i + 2] = cFill.b;
                }
            }
            colorAttr.needsUpdate = true;
        }
        
        if (this.instancedMeshManager) {
            this.instancedMeshManager.updateTileColor(
                index,
                colors.color,
                colors.secondaryColor || colors.color
            );
            // Also update instance opacity to reflect color alpha × MoveTrack opacity
            const mesh = this.tiles.get(index.toString());
            if (mesh) {
                const colorOpacity = mesh.userData.trackColorOpacity ?? 1;
                const moveTrackOpacity = mesh.userData.opacity ?? 1;
                const effectiveOpacity = moveTrackOpacity * colorOpacity;
                // Use current transform values — dirty check prevents unnecessary updates
                this.instancedMeshManager.updateTileTransform(
                    index,
                    mesh.position,
                    mesh.rotation as Euler,
                    mesh.scale,
                    effectiveOpacity
                );
            }
        }
    }
  }

  private updateTileChildSpriteRotations(mesh: Mesh, cameraRotation: number = 0): void {
    const tileZ = mesh.rotation.z;
    mesh.children.forEach(child => {
        if (child instanceof Sprite && child.userData.baseRotation !== undefined) {
            (child.material as SpriteMaterial).rotation = child.userData.baseRotation + tileZ - cameraRotation;
        }
    });
  }

  private processFlashEvent(event: any): void {
    if (!this.flashEffect) return;
    
    const bpm = this.tileBPM[event.floor] || 100;
    // 一拍秒数 = 60 / (bpm * pitch)（tileBPM 已含砖块速度倍率）
    const secPerBeat = 60 / (bpm * this.songPitch);
    
    // 时长为拍数 → 秒（duration *= crotchet）
    if (event.duration !== undefined) {
        event = { ...event, duration: event.duration * secPerBeat };
    }
    
    // plane 是字符串 "Foreground"/"Background"（兼容数字 1/0 与 "BG"/"FG"）
    const plane = (event.plane === 'Background' || event.plane === 'BG' || event.plane === 1) ? 'BG' : 'FG';
    
    this.flashEffect.startFlash(
        this.elapsedTime / 1000,
        event,
        plane,
    );
  }

  private processShakeScreenEvent(event: any): void {
    if (!this.shakeScreen) return;
    
    const bpm = this.tileBPM[event.floor] || 100;
    const secPerBeat = 60 / bpm;
    
    const strength = (event.strength ?? 100) / 100;
    const intensity = (event.intensity ?? 100) / 100;
    const duration = (event.duration ?? 1) * secPerBeat;
    const ease = event.ease || 'Linear';
    const fadeOut = isEnabled(event.fadeOut);
    const plane = (event.plane === 'Background' || event.plane === 'BG' || event.plane === 1) ? 'BG' : 'FG';
    
    this.shakeScreen.startShake(
        this.elapsedTime / 1000,
        strength,
        intensity,
        duration,
        ease,
        fadeOut,
        plane,
    );
  }

  // --- Helper Methods ---

  public onWindowResize(): void {
    if (!this.container) return;
    // HMR / destroyPlayer / WebGL context restore 可能在新 renderer 挂上之前
    // 触发 resize；此时 renderer 为 null，直接跳过（下一次 init 会再调用）。
    if (!this.renderer || !this.camera) return;

    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width <= 0 || height <= 0) return;
    
    const aspect = width / height;
    // ADOFAI 相机：orthographicSize = 5 → 可视高度 10（zoom = 100）。
    // 官方砖距 Long=1.5 / Short=1.0，本地砖距固定 1.0：
    //   localH = 10 × 本地砖距 / 官方砖距
    // 这样同一 zoom 下视野内的砖块数、装饰相对轨道/屏幕的比例都与官方一致。
    // DecorationManager 的屏幕锚定/剔除也使用同一个动态值。
    const baseFrustumSize = baseFrustumSizeForShape(this.levelData?.settings?.tileShape);
    
    this.camera.left = -baseFrustumSize * aspect / 2;
    this.camera.right = baseFrustumSize * aspect / 2;
    this.camera.top = baseFrustumSize / 2;
    this.camera.bottom = -baseFrustumSize / 2;
    
    this.camera.zoom = this.zoom * this.zoomMultiplier;
    
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.applyPixelRatio();

    if (this.overlayHUD) this.overlayHUD.resize();
    if (this.hitErrorMeter) this.hitErrorMeter.resize();
    
    if (this.renderTarget) {
      this.renderTarget.setSize(width, height);
    }
    if (this.bloomEffect) {
      this.bloomEffect.setSize(width, height);
      if (this.flashEffect) {
        this.flashEffect.setSize(width, height);
      }
    }
    this.filterManager?.setSize(width, height);
    this.bgFilterManager?.setSize(width, height);
    this.hallOfMirrors?.setSize(width, height);
    
    this.updateVideoSize();
    this.updateVisibleTiles();
  }

  private updateVideoSize(): void {
    if (!this.videoElement || !this.videoMesh || !this.container) return;
    
    const videoWidth = this.videoElement.videoWidth || 16;
    const videoHeight = this.videoElement.videoHeight || 9;
    const videoAspect = videoWidth / videoHeight;
    
    const frustumHeight = (this.camera.top - this.camera.bottom) / this.camera.zoom;
    const frustumWidth = (this.camera.right - this.camera.left) / this.camera.zoom;
    const frustumAspect = frustumWidth / frustumHeight;
    
    // 覆盖视口并留 2% 余量（同背景图），避免运镜时露边
    let scale = 1;
    if (frustumAspect > videoAspect) {
        scale = frustumWidth / 1.0 * BG_OVERSCAN;
        this.videoMesh.scale.set(scale, scale / videoAspect, 1);
    } else {
        scale = frustumHeight / 1.0 * BG_OVERSCAN;
        this.videoMesh.scale.set(scale * videoAspect, scale, 1);
    }
  }

  /** 按颜色 id 获取（必要时创建）行星；0=红、1=蓝，2..7 为 MultiPlanet 追加色。 */
  private ensurePlanet(id: number): Planet {
    let planet = this.planetsById[id];
    if (!planet) {
      const def = Player.PLANET_DEFS[id] ?? { color: 0xffffff, texture: null };
      // 官方 PlanetRenderer.SetColor：白色 sprite × 颜色；我们用红贴图亮度重映射出同款彩色 sprite。
      const texture = def.texture ? getPlanetTexture(def.texture) : getTintedPlanetTexture(def.color);
      planet = new Planet(def.color, undefined, this.showTrail, texture);
      planet.render(this.scene);
      this.planetsById[id] = planet;
      // 行星虚线环（同色；仅选中星显示，由 updatePlanetRings 驱动）
      this.planetRingsById[id] = new PlanetRing(def.color);
      if (id === 0) this.planetRed = planet;
      if (id === 1) this.planetBlue = planet;
      // 底图未解码时先用了红贴图：解码完成后换成彩色贴图（并让帧动画作用到新贴图上）
      if (!def.texture) {
        const target = planet;
        void ensureTintedPlanetTexture(def.color).then(tex => target.setTexture(tex));
      }
    }
    return planet;
  }

  /** 设置当前激活行星列表：激活的加入场景，其余移出并清拖尾。 */
  private setActivePlanets(ids: number[]): void {
    this.activePlanetIds = Array.from(new Set(ids));
    for (const id of this.activePlanetIds) this.ensurePlanet(id);
    for (let id = 0; id < this.planetsById.length; id++) {
      const planet = this.planetsById[id];
      if (!planet) continue;
      const active = this.activePlanetIds.indexOf(id) >= 0;
      const inScene = this.scene.children.includes(planet.mesh);
      const ring = this.planetRingsById[id];
      if (active) {
        if (!inScene) planet.render(this.scene);
        ring?.render(this.scene);
        // 起点记"上一帧已写入的槽位"（head-1），而不是"本帧将写入的槽位"（head）：
        // setActivePlanets 早于本帧的 recordTrailHistory 执行，若记 head，则
        // buildTrailFromHistory 的首次循环 idx 就等于 start，n 停在 1 < 2 →
        // trail.clear()，表现为每次增删星时拖尾闪断一帧（帧率越低越明显）。
        if (this._trailHistStart[id] < 0) {
          this._trailHistStart[id] = (this._trailHistHead - 1 + Player.TRAIL_HIST_MAX) % Player.TRAIL_HIST_MAX;
        }
      } else {
        if (inScene) {
          planet.removeFromScene(this.scene);
          planet.clearTrail();
          this._trailHistStart[id] = -1;
        }
        ring?.removeFromScene(this.scene);
        ring?.setVisible(false);
      }
    }
  }

  /** 读取某砖的行星列表与枢轴下标（无数据时退回红蓝两颗）。 */
  private getTilePlanetInfo(tileIndex: number): { ids: number[]; pivotPos: number } {
    const ref = tileIndex >= 0 && tileIndex < this.tilePlanetListRef.length ? this.tilePlanetListRef[tileIndex] : -1;
    const ids = ref >= 0 && ref < this.planetListTable.length ? this.planetListTable[ref] : [0, 1];
    const raw = tileIndex >= 0 && tileIndex < this.tilePivotPos.length ? this.tilePivotPos[tileIndex] : 0;
    return { ids, pivotPos: Math.max(0, Math.min(ids.length - 1, raw)) };
  }

  /** 官方 scrPlanet.Update_RefreshAngles 1625-1631：移动星起始角偏移 = dir·inverse(N)；
   *  若前一砖是 midspin 且 N>2，再减 dir_prev·inverse(N_prev)（中旋后一砖偏移归零）。 */
  private getMultiPlanetAngleOffset(tileIndex: number): number {
    const info = this.getTilePlanetInfo(tileIndex);
    const n = info.ids.length;
    if (n <= 2) return 0;
    let offset = (this.tileIsCW[tileIndex] ? -1 : 1) * (Math.PI * (n - 2) / n);
    if (tileIndex > 0 && tileDirection(this.levelData.tiles, tileIndex - 1) === 999) {
      const prevN = this.getTilePlanetInfo(tileIndex - 1).ids.length;
      if (prevN > 2) {
        offset -= (this.tileIsCW[tileIndex - 1] ? -1 : 1) * (Math.PI * (prevN - 2) / prevN);
      }
    }
    return offset;
  }

  /**
   * 多行星布局（官方 scrPlanet.UpdatePlanet 的稳态，endingTween=0）：
   *   枢轴星停在砖心 P；移动星 = P + vector(num)·r；
   *   其余行星落在正 N 边形上：半径 R = r/(2 sin(π/N))，中心 = P + vector(num4)·R，
   *   num4 = num − s·inverse(N)/2；沿列表 next 方向第 j 颗的角度 = num4 + s·2π(−(j+1) − N/2)/N；
   *   其中 num = 移动角 + angleOffset（官方 snappedLastAngle 的固定偏移，含 midspin 修正）。
   * N=2 时严格退化为原来的枢轴 + 移动球。
   */
  private applyMultiPlanetLayout(
    tileIndex: number, pivotX: number, pivotY: number,
    movingAngle: number, movingDist: number, dirSign: number, angleOffset: number
  ): void {
    const info = this.getTilePlanetInfo(tileIndex);
    const ids = info.ids;
    const n = ids.length;
    const pivotId = ids[info.pivotPos];
    const moverId = ids[(info.pivotPos + 1) % n];

    this._layoutX[pivotId] = pivotX;
    this._layoutY[pivotId] = pivotY;

    if (n <= 2) {
      this._layoutX[moverId] = pivotX + Math.cos(movingAngle) * movingDist;
      this._layoutY[moverId] = pivotY + Math.sin(movingAngle) * movingDist;
      return;
    }

    const inverse = Math.PI * (n - 2) / n;
    const num = movingAngle + angleOffset;
    this._layoutX[moverId] = pivotX + Math.cos(num) * movingDist;
    this._layoutY[moverId] = pivotY + Math.sin(num) * movingDist;

    const R = movingDist / (2 * Math.sin(Math.PI / n));
    const num4 = num - dirSign * inverse / 2;
    const cx = pivotX + Math.cos(num4) * R;
    const cy = pivotY + Math.sin(num4) * R;
    for (let j = 1; j <= n - 2; j++) {
      const id = ids[(info.pivotPos + 1 + j) % n];
      const i = j + 1;
      const angle = num4 + dirSign * 2 * Math.PI * (-i - n / 2) / n;
      this._layoutX[id] = cx + Math.cos(angle) * R;
      this._layoutY[id] = cy + Math.sin(angle) * R;
    }
  }

  /** 按本帧布局更新激活行星的位置；砖列表变化时切换场景中的行星集合。 */
  private syncActivePlanets(tileIndex: number): void {
    const ref = tileIndex >= 0 && tileIndex < this.tilePlanetListRef.length ? this.tilePlanetListRef[tileIndex] : -1;
    if (ref !== this._appliedPlanetListRef) {
      this._appliedPlanetListRef = ref;
      this.setActivePlanets(this.getTilePlanetInfo(tileIndex).ids);
    }
    for (const id of this.activePlanetIds) {
      const planet = this.planetsById[id];
      if (planet) planet.position.set(this._layoutX[id], this._layoutY[id], 1.0);
    }
    this.updatePlanetRings(tileIndex);
  }

  /**
   * 每帧更新行星虚线环：仅当前枢轴星显示（0.1s 线性缩放），
   * 半径 = 本砖轨道半径（radiusScale），30°/s 旋转，方向随本砖转向。
   */
  private updatePlanetRings(tileIndex: number): void {
    const now = performance.now();
    const dt = this._ringLastMs > 0 ? Math.min(0.1, (now - this._ringLastMs) / 1000) : 0;
    this._ringLastMs = now;
    this._ringSpin += dt;

    if (!this.showPlanetRing) return;

    const valid = tileIndex >= 0 && tileIndex < this.tilePlanetListRef.length;
    const info = this.getTilePlanetInfo(tileIndex);
    const chosenId = info.ids[info.pivotPos];
    const radiusScale = valid
      ? (this.tileRadiusScale[tileIndex + 1] ?? this.tileRadiusScale[tileIndex] ?? 1)
      : 1;
    const dirSign = valid && this.tileIsCW[tileIndex] ? -1 : 1;
    for (const id of this.activePlanetIds) {
      const planet = this.planetsById[id];
      const ring = this.planetRingsById[id];
      if (!planet || !ring) continue;
      ring.mesh.position.set(planet.position.x, planet.position.y, ring.mesh.position.z);
      // 传入行星自身缩放：环需按它反向补偿（见 PlanetRing.update）
      ring.update(dt, this._ringSpin, id === chosenId, radiusScale, dirSign, this.planetScaleApplied[id] ?? 1);
    }
  }

  private createPlanets(): void {
    this.planetsById = new Array(8).fill(null);
    this.planetRed = null;
    this.planetBlue = null;
    this._appliedPlanetListRef = -1;
    this.planetScaleApplied = new Array(8).fill(1);

    this.ensurePlanet(0);
    this.ensurePlanet(1);
    
    if (tileCountOf(this.levelData.tiles) > 1) {
      this.planetRed!.position.set(this.tilePositions.getX(0), this.tilePositions.getY(0), 1.0);
      this.planetBlue!.position.set(this.tilePositions.getX(1), this.tilePositions.getY(1), 1.0);
    }

    // 初始砖的行星列表（MultiPlanet 时可能多于两颗）
    const info = this.getTilePlanetInfo(Math.max(0, this.currentTileIndex));
    this.setActivePlanets(info.ids);
    this._appliedPlanetListRef = this.currentTileIndex >= 0 && this.currentTileIndex < this.tilePlanetListRef.length
      ? this.tilePlanetListRef[this.currentTileIndex] : -1;
  }

  /**
   * 求某一时刻两球的坐标（纯时间函数）。
   * 砖块位置取【时间轴在 t 时刻的取值】——与 seek 球位置用的是同一份数据，
   * 所以 t = 当前时刻的结果与实况球完全一致，历史采样点也不会被之后的移动改写。
   * Writes [x, y] pairs into redOut/blueOut at the given offset.
   */
  private computePositionsAtTime(timeInLevel: number, idx: number,
    outById: (Float64Array | null)[], writtenById: Int32Array): void {
    const tiles = this.levelData.tiles;
    const n = tileCountOf(tiles);

    let tileIndex = idx;
    if (tileIndex < 0) tileIndex = 0;
    if (tileIndex >= n) tileIndex = n - 1;

    let px: number, py: number, mx: number, my: number;

    // 砖块在 t 时刻的位置：有时间轴（MoveTrack/动画）按时间轴取值，否则用基准位置。
    const tilePosAt = (ti: number, t: number): { x: number; y: number } => {
      if (this.moveTrackManager) {
        const p = this.moveTrackManager.getTilePositionAtTime(ti, t);
        if (p) return p;
      }
      return { x: this.tilePositions.getX(ti), y: this.tilePositions.getY(ti) };
    };

    if (tileIndex >= n - 1) {
      // 末尾砖：与实况一致 —— pivot 停在基准砖心，移动球自由自转
      const lastIndex = n - 1;
      px = this.tilePositions.getX(lastIndex); py = this.tilePositions.getY(lastIndex);

      if (lastIndex > 0) {
        const prevX = this.tilePositions.getX(lastIndex - 1);
        const prevY = this.tilePositions.getY(lastIndex - 1);
        const startAngle = Math.atan2(prevY - py, prevX - px);
        const extraTime = timeInLevel - (this.tileStartTimes[lastIndex] || 0);
        const bpm = this.tileBPM[lastIndex] || 100;
        const totalAngle = extraTime * (bpm / 60) * Math.PI;
        const isCW = this.tileIsCW[lastIndex];
        const ca = isCW ? startAngle - totalAngle : startAngle + totalAngle;
        mx = px + Math.cos(ca); my = py + Math.sin(ca);
      } else {
        mx = px + 1; my = py;
      }
    } else {
      // 与实况 updatePlanetsPosition 完全同一套公式（stickToFloors / 邻居位置 /
      // SetPlanetRotation 缓动 / Pause 角度校准），只是砖块位置按 t 时刻取样。
      const useStick = this.tileStickToFloors[tileIndex] !== 0;
      if (useStick) {
        const p = tilePosAt(tileIndex, timeInLevel);
        px = p.x; py = p.y;
      } else {
        px = this.tilePositions.getX(tileIndex);
        py = this.tilePositions.getY(tileIndex);
      }

      const st = this.tileStartTimes[tileIndex];
      const dur = this.tileDurations[tileIndex];
      // 时长阈值只用于判断"零时长"（midspin/0°砖）；不能用 0.1ms 这类大阈值，
      // 否则高 BPM（30M BPM 下普通砖仅 2µs）会把 progress 全判成 1，球贴在砖尾不跟谱。
      const progress = dur > 1e-9 ? (timeInLevel - st) / dur : 1;
      const clampedProgress = Math.max(0, Math.min(1, progress));

      let startAngle: number;
      let startDist: number;
      let endDist: number;

      if (useStick) {
        const prev = tileIndex > 0 ? tilePosAt(tileIndex - 1, timeInLevel) : null;
        if (prev) {
          startAngle = Math.atan2(prev.y - py, prev.x - px);
          startDist = Math.hypot(prev.x - px, prev.y - py);
        } else {
          startAngle = this.tileStartAngle[tileIndex];
          startDist = this.tileStartDist[tileIndex];
        }
        const next = tileIndex + 1 < n ? tilePosAt(tileIndex + 1, timeInLevel) : null;
        endDist = next ? Math.hypot(next.x - px, next.y - py) : this.tileEndDist[tileIndex];
      } else {
        startAngle = this.tileStartAngle[tileIndex];
        startDist = this.tileStartDist[tileIndex];
        endDist = this.tileEndDist[tileIndex];
      }

      const planetEase = this.planetEaseAt(tileIndex);
      const easedProgress = (progress >= 0 && planetEase && planetEase !== 'Linear')
        ? this.easedAngleProgress(progress, planetEase, this.planetEasePartsAt(tileIndex), this.planetEaseBehaviorAt(tileIndex))
        : progress;

      let pauseOffset = 0;
      const pOff = this.tilePauseOffset[tileIndex];
      if (pOff) {
        const pd = this.tilePauseTweenDuration[tileIndex];
        const k = pd > 0 ? Math.min(1, Math.max(0, (timeInLevel - st) / pd)) : 1;
        pauseOffset = pOff * EasingFunctions.OutSine(k);
      }

      const ca = startAngle + this.tileTotalAngle[tileIndex] * easedProgress + pauseOffset;
      // 与实况 updatePlanetsPosition 同一套几何：半径 = tileSize×radiusScale（段内插值），
      // Hold 段圆心向 tail − rTail·dir(exit) 平移（球沿长按带走）。不使用砖间实际距离。
      const r0 = this.tileRadiusScale[tileIndex] ?? 1;
      const rTail = this.tileRadiusScale[tileIndex + 1] ?? r0;
      const hp = Math.max(0, Math.min(1, easedProgress));
      const orbitR = r0 + (rTail - r0) * hp;
      let mcx = px;
      let mcy = py;
      if ((this.tileHoldLength[tileIndex] ?? -1) >= 0) {
        const tail = tileIndex + 1 < n ? tilePosAt(tileIndex + 1, timeInLevel) : { x: px, y: py };
        const exitDir = startAngle + this.tileTotalAngle[tileIndex];
        const endCX = tail.x - Math.cos(exitDir) * rTail;
        const endCY = tail.y - Math.sin(exitDir) * rTail;
        mcx = px + (endCX - px) * hp;
        mcy = py + (endCY - py) * hp;
      }
      void clampedProgress; void startDist; void endDist;
      // Hold 段枢轴（chosen）也随圆心滑动（圆心平移同样作用于枢轴球）
      px = mcx;
      py = mcy;
      mx = mcx + Math.cos(ca) * orbitR;
      my = mcy + Math.sin(ca) * orbitR;
    }

    // 角色按该砖实际的行星列表分配（MultiPlanet 之后场上可能不是红蓝；
    // pivot = 列表中的枢轴，mover = 下一个），拖尾因此始终跟对行星的颜色。
    const info = this.getTilePlanetInfo(tileIndex);
    const ids = info.ids;
    const pivotId = ids[info.pivotPos % ids.length];
    const moverId = ids[(info.pivotPos + 1) % ids.length];
    const pivotOut = outById[pivotId];
    if (pivotOut) {
      const w = writtenById[pivotId];
      pivotOut[w * 2] = px;
      pivotOut[w * 2 + 1] = py;
      writtenById[pivotId] = w + 1;
    }
    const moverOut = outById[moverId];
    if (moverOut) {
      const w = writtenById[moverId];
      moverOut[w * 2] = mx;
      moverOut[w * 2 + 1] = my;
      writtenById[moverId] = w + 1;
    }
  }

  // Pre-allocated buffers for trail computation to avoid per-frame GC
  /** 每颗行星（按颜色 id）的采样缓冲；角色按砖的行星列表分配，不再假定红蓝。 */
  private _trailArrById: (Float64Array | null)[] = new Array(8).fill(null);
  private _trailWrittenById: Int32Array = new Int32Array(8);
  private _trailMaxSteps: number = 0;

  // Binary search tile index for a given timeInLevel (seconds). Avoids O(n) linear scans.
  private getTileIndexAtLevelTime(timeInLevel: number): number {
    const times = this.tileStartTimes;
    if (times.length === 0) return 0;
    if (timeInLevel <= times[0]) return 0;
    let lo = 0, hi = times.length - 1, idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (times[mid] <= timeInLevel) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return idx;
  }

  /**
   * 拖尾 = 对时间窗口 [now - 寿命, now] 内的每个采样时刻 seek 出两球坐标，然后连线。
   *
   * 球坐标是时间的纯函数（砖块位置取自时间轴），所以：
   *   - 与帧率无关，低帧率也平滑；
   *   - 历史采样点不会因为之后砖块移动而改变 → 不会抽搐；
   *   - 末端正好是当前时刻的球坐标 → 天然贴合球，无需头部对齐。
   */
  private computePlanetTrails(timeInLevel: number): void {
    if (!this.showTrail) return;
    if (this.tileStartTimes.length < 2) return;

    // 记录本帧所有激活行星的真实坐标（MultiPlanet 段直接用它生成拖尾）
    this.recordTrailHistory(timeInLevel);

    const TRAIL_DURATION = 0.74;   // 拖尾寿命 yf = 74e4 µs
    // MultiPlanet（N>2），或采样窗口跨进/跨出 N>2 段：官方几何复杂，
    // 拖尾改用逐帧真实位置，保证轨迹贴住每颗行星
    const curInfo = this.getTilePlanetInfo(this.currentTileIndex);
    const winInfo = this.getTilePlanetInfo(this.getTileIndexAtLevelTime(timeInLevel - TRAIL_DURATION));
    if (curInfo.ids.length > 2 || winInfo.ids.length > 2) {
      this.buildTrailFromHistory(timeInLevel);
      return;
    }

    // 采样率（点/秒）：固定模式 100（10ms/点）；bpm 模式随当前有效 BPM 提高
    // 采样率（上限 666 → 1.5ms/点）。高 BPM 时一段弧只有几十毫秒，固定 10ms
    // 只采到几个点，连线就是折线；加密后按真实弧线取点，拖尾明显更平滑。
    let sampleRate = 100;
    if (this.trailSampleMode === 'bpm') {
      const bpm = this.getCurrentBPM() || 100;
      sampleRate = Math.max(100, Math.min(666, bpm));
    }
    const INV_INTERVAL = sampleRate;
    const startTime = timeInLevel - TRAIL_DURATION;
    const maxSteps = Math.ceil(TRAIL_DURATION * INV_INTERVAL) + 3;

    // 每颗行星独立缓冲；角色按各砖实际行星列表分配（MultiPlanet 后场上可能不是红蓝）
    if (this._trailMaxSteps < maxSteps) {
      this._trailMaxSteps = maxSteps;
      for (let id = 0; id < this._trailArrById.length; id++) this._trailArrById[id] = null;
    }
    for (const id of this.activePlanetIds) {
      let buf = this._trailArrById[id];
      if (!buf || buf.length < maxSteps * 2) {
        buf = new Float64Array(maxSteps * 2);
        this._trailArrById[id] = buf;
      }
    }
    this._trailWrittenById.fill(0);

    let tileIndex = this.getTileIndexAtLevelTime(startTime);
    for (let s = 0; s < maxSteps - 1; s++) {
      const t = startTime + s / INV_INTERVAL;
      if (t >= timeInLevel) break;
      while (tileIndex + 1 < this.tileStartTimes.length && t >= this.tileStartTimes[tileIndex + 1]) tileIndex++;
      this.computePositionsAtTime(t, tileIndex, this._trailArrById, this._trailWrittenById);
    }
    // 末端精确取当前时刻：头部正好落在球上
    this.computePositionsAtTime(timeInLevel, this.getTileIndexAtLevelTime(timeInLevel), this._trailArrById, this._trailWrittenById);

    let anyWritten = false;
    for (const id of this.activePlanetIds) {
      const planet = this.planetsById[id];
      if (!planet?.trail) continue;
      const buf = this._trailArrById[id];
      const n = this._trailWrittenById[id];
      if (!buf || n < 2) {
        planet.trail.clear();
        continue;
      }
      planet.setTrailPoints(new Float64Array(buf.buffer, 0, n * 2));
      // 点是世界坐标，网格本身不做偏移
      planet.trail.mesh.position.set(0, 0, 0);
      anyWritten = true;
    }
    if (!anyWritten) this.buildTrailFromHistory(timeInLevel);
  }

  /** 当前 level 时间（拖尾诊断用）。 */
  private currentLevelTimeForDiag(): number {
    return this.elapsedTime / 1000 - this.getTimeOrigin();
  }

  /** 直接用逐帧记录的真实位置拼每颗激活行星的拖尾（含 MoveTrack / MultiPlanet）。 */
  private buildTrailFromHistory(timeInLevel: number): void {
    const TRAIL_DURATION = 0.74;
    const minT = timeInLevel - TRAIL_DURATION;
    const maxPts = 120;
    const lastIdx = (this._trailHistHead - 1 + Player.TRAIL_HIST_MAX) % Player.TRAIL_HIST_MAX;
    for (const id of this.activePlanetIds) {
      const planet = this.planetsById[id];
      if (!planet?.trail) continue;
      const hist = this._trailHistById[id];
      const start = this._trailHistStart[id];
      let n = 0;
      if (hist) {
        for (let i = 0; i < this._trailHistCount && n < maxPts; i++) {
          const idx = (lastIdx - i + Player.TRAIL_HIST_MAX) % Player.TRAIL_HIST_MAX;
          if (this._trailHistTime[idx] < minT) break;
          n++;
          if (start >= 0 && idx === start) break; // 行星激活之前的历史不参与
        }
      }
      if (!hist || n < 2) {
        planet.trail.clear();
        continue;
      }
      const arr = new Float64Array(n * 2);
      for (let i = 0; i < n; i++) {
        const idx = (lastIdx - i + Player.TRAIL_HIST_MAX) % Player.TRAIL_HIST_MAX;
        const k = (n - 1 - i) * 2;
        arr[k] = hist[idx * 2];
        arr[k + 1] = hist[idx * 2 + 1];
      }
      planet.setTrailPoints(arr);
      planet.trail.mesh.position.set(0, 0, 0);
    }
  }

  /** 记录所有激活行星的实际位置到环形历史。 */
  private recordTrailHistory(timeInLevel: number): void {
    if (!this.showTrail) return;
    const head = this._trailHistHead;
    for (const id of this.activePlanetIds) {
      const planet = this.planetsById[id];
      if (!planet?.trail) continue;
      let hist = this._trailHistById[id];
      if (!hist) {
        hist = new Float64Array(Player.TRAIL_HIST_MAX * 2);
        this._trailHistById[id] = hist;
      }
      hist[head * 2] = planet.position.x;
      hist[head * 2 + 1] = planet.position.y;
    }
    this._trailHistTime[head] = timeInLevel;
    this._trailHistHead = (head + 1) % Player.TRAIL_HIST_MAX;
    if (this._trailHistCount < Player.TRAIL_HIST_MAX) this._trailHistCount++;
    this._lastTrailFrameMs = timeInLevel;
  }

  /** 清空拖尾历史（seek/重开时调用，避免旧轨迹串到新位置）。 */
  private resetTrailHistory(): void {
    this._trailHistHead = 0;
    this._trailHistCount = 0;
    this._lastTrailFrameMs = -1;
    for (let id = 0; id < this._trailHistStart.length; id++) {
      this._trailHistStart[id] = this.activePlanetIds.indexOf(id) >= 0 ? 0 : -1;
    }
  }

  private removePlanets(): void {
    for (let id = 0; id < this.planetsById.length; id++) {
      const planet = this.planetsById[id];
      if (planet) {
        planet.removeFromScene(this.scene);
        planet.dispose();
        this.planetsById[id] = null;
      }
      const ring = this.planetRingsById[id];
      if (ring) {
        ring.removeFromScene(this.scene);
        ring.dispose();
        this.planetRingsById[id] = null;
      }
    }
    this.planetRed = null;
    this.planetBlue = null;
    this._appliedPlanetListRef = -1;
  }

  private getContainerSize(): { width: number; height: number } {
    if (!this.container) return { width: window.innerWidth, height: window.innerHeight };
    return {
      width: this.container.clientWidth,
      height: this.container.clientHeight,
    };
  }

  private lastVisibleCheckPos = new Vector3(Infinity, Infinity, Infinity);
  private lastVisibleCheckZoom = -1;
  /** 静止早退签名：装饰重建/seek 时置空，强制下一次 updateDecorations 执行。 */
  private _idleDecorSig = '';
  /** 装饰编辑器改过 transform：即使相机/时间静止也强制刷新一次装饰。 */
  private _decorationEditorDirty = false;
  // Sorted ids of the last assigned visible set (avoids re-layering when unchanged)
  private _lastSortedVisible: number[] = [];
  /** 每块砖当前的层级 z（updateVisibleTiles 写入），供 syncFloorDepth 装饰继承。 */
  private _tileLayerZ: Float32Array | null = null;

  private updateVisibleTiles(): void {
    if (!this.scene || !this.levelData.tiles || !this.camera) return;

    const zoom = this.camera.zoom || 1.0;
    
    const distSq = this.cameraPosition.distanceToSquared(this.lastVisibleCheckPos);
    if (distSq < 0.01 && Math.abs(zoom - this.lastVisibleCheckZoom) < 0.01 &&
        this._movedTiles.size === 0 && !this._visibleRefreshPending) {
        return;
    }
    
    this.lastVisibleCheckPos.copy(this.cameraPosition);
    this.lastVisibleCheckZoom = zoom;

    // Lazily initialize tileVisible array
    const totalTiles = this.levelData.tiles.length;
    if (this.tileVisible.length !== totalTiles) {
        this.tileVisible = new Uint8Array(totalTiles);
    }

    // 超大谱面：实例矩阵 float32 在千万级坐标会量化成 1 单位，直线砖直接裂开。
    // 以 10 万单位为步进把 InstancedMesh 本体当浮动原点，实例只存相对坐标。
    if (this.isHugeLevel && this.instancedMeshManager) {
        const step = 100_000;
        const ox = Math.round(this.cameraPosition.x / step) * step;
        const oy = Math.round(this.cameraPosition.y / step) * step;
        this.instancedMeshManager.setRenderOrigin(ox, oy);
    }

    const left = this.cameraPosition.x + this.camera.left / zoom;
    const right = this.cameraPosition.x + this.camera.right / zoom;
    const bottom = this.cameraPosition.y + this.camera.bottom / zoom;
    const top = this.cameraPosition.y + this.camera.top / zoom;
    
    const margin = 2.0;
    const newVisibleSet = new Set<number>();
    const curIdx = this.currentTileIndex;

    if (this.isPlaying || totalTiles > SPATIAL_INDEX_TILE_LIMIT) {
      // 播放路径 / 超大谱面：只扫描"沿路径索引窗口"，用坐标数组直接判可见 ——
      // 不依赖空间网格（67M 砖为网格 Map + 索引数组会吃掉几百 MB 并多一遍全谱循环）。
      // 自我重叠的谱面里，窗口外同屏幕位置的砖是旧圈数/重复的，跳过；
      // 窗口内有界；超大谱面按当前视野世界尺寸放宽（直线段可能同时容纳
      // 上万块砖），但仍有 32k 的硬上限避免重叠路径爆炸。
      let windowSize = Player.VISIBLE_INDEX_WINDOW;
      if (totalTiles > SPATIAL_INDEX_TILE_LIMIT) {
        const worldW = Math.abs((this.camera.right - this.camera.left) / zoom);
        const worldH = Math.abs((this.camera.top - this.camera.bottom) / zoom);
        const needed = Math.ceil(Math.max(worldW, worldH) * 1.5);
        windowSize = Math.max(windowSize, Math.min(Player.HUGE_VISIBLE_INDEX_WINDOW, needed));
      }
      const from = Math.max(0, curIdx - windowSize);
      const to = Math.min(totalTiles - 1, curIdx + windowSize);
      const l = left - margin, r = right + margin, b = bottom - margin, t = top + margin;
      for (let i = from; i <= to; i++) {
        const x = this.tilePositions.getX(i);
        const y = this.tilePositions.getY(i);
        if (x >= l && x <= r && y >= b && y <= t) newVisibleSet.add(i);
      }
    } else {
      // 编辑/预览：按需惰性建网格（播放过的谱面从不为它分配内存）
      if (!this._spatialGridBuilt) {
        this.buildSpatialIndex();
        this._spatialGridBuilt = true;
      }
      const minCellX = Math.floor((left - margin) / this.spatialGridSize);
      const maxCellX = Math.floor((right + margin) / this.spatialGridSize);
      const minCellY = Math.floor((bottom - margin) / this.spatialGridSize);
      const maxCellY = Math.floor((top + margin) / this.spatialGridSize);

      for (let cx = minCellX; cx <= maxCellX; cx++) {
        for (let cy = minCellY; cy <= maxCellY; cy++) {
          const tileIndices = this.spatialGrid.get(cx * 4194304 + (cy + 2097152));
          if (tileIndices) {
            for (let i = 0; i < tileIndices.length; i++) {
              newVisibleSet.add(tileIndices[i]);
            }
          }
        }
      }
    }

    // 被 MoveTrack/PositionTrack 移动过的砖块：原始位置可能不在视野内，按【当前位置】单独判定。
    if (this._movedTiles.size > 0) {
      for (const idx of this._movedTiles) {
        const m = this.tiles.get(String(idx));
        if (!m) continue;
        if (m.position.x >= left - margin && m.position.x <= right + margin &&
            m.position.y >= bottom - margin && m.position.y <= top + margin) {
          newVisibleSet.add(idx);
        }
      }
      this._movedTiles.clear();
    }

    // Fast path: identical visible set → nothing to add/remove/re-layer.
    // (Size alone is not enough — a pan can swap tiles 1:1, so compare ids.)
    const sortedVisible = Array.from(newVisibleSet).sort((a, b) => a - b);
    if (this.visibleTiles.size === newVisibleSet.size &&
        this._lastSortedVisible.length === sortedVisible.length &&
        !this._visibleRefreshPending) {
      let same = true;
      for (let i = 0; i < sortedVisible.length; i++) {
        if (sortedVisible[i] !== this._lastSortedVisible[i]) { same = false; break; }
      }
      if (same) return;
    }

    // Remove tiles no longer visible
    for (const id of this.visibleTiles) {
        const idx = parseInt(id);
        if (!newVisibleSet.has(idx)) {
            const mesh = this.tiles.get(id);
            if (mesh) {
                this.scene.remove(mesh);
            }
            if (this.instancedMeshManager) {
                // 纯实例砖没有 Mesh：直接回收槽位/实例数据，防止高速段实例表无限增长。
                if (this.fastTileIndices.delete(idx)) {
                    this.instancedMeshManager.removeTile(idx);
                } else {
                    this.instancedMeshManager.setTileVisibility(idx, false);
                }
            }
            this.tileVisible[idx] = 0;
            this.dirtyTiles.add(idx);
            this.visibleTiles.delete(id);
        }
    }

    // Add newly visible tiles — use tileVisible array to avoid string allocation.
    // 实例化模式下建一块砖很便宜，硬上限放宽；同时限制每帧时间预算，
    // 防止极端视角一次性建几万块导致长帧。未建完的砖记 pending，
    // **相机静止时下一帧也会继续补**（之前相机不动就直接 return，永远停在 256 块）。
    const hardCap = this.instancedMeshManager
      ? Player.MAX_NEW_TILES_PER_FRAME_INSTANCED
      : Player.MAX_NEW_TILES_PER_FRAME;
    const budgetMs = this.instancedMeshManager ? 8 : 4;
    const budgetStart = performance.now();
    let createdThisFrame = 0;
    let pending = false;
    const fastRadius = 64;
    for (const idx of newVisibleSet) {
      if (this.tileVisible[idx]) continue;
      if (createdThisFrame >= hardCap) { pending = true; break; }
      if (createdThisFrame >= 64 && performance.now() - budgetStart >= budgetMs) {
        pending = true;
        break;
      }

      // 远离播放头且没有事件/图标的砖：只写实例，不建 Mesh。
      const near = Math.abs(idx - curIdx) <= fastRadius;
      const hasVisualEvent = this.tileEvents.has(idx) || this.tileIconOrder.has(idx) ||
        (this.twirlAt[idx] & 1) !== 0;
      if (!near && !hasVisualEvent && this.createFastTileInstance(idx)) {
        this.tileVisible[idx] = 1;
        this.fastTileIndices.add(idx);
        this.visibleTiles.add(idx.toString());
        createdThisFrame++;
        continue;
      }

      const tileMesh = this.getOrCreateTileMesh(idx);
      if (tileMesh) {
        if (!this.instancedMeshManager) {
          this.scene.add(tileMesh);
        } else {
          this.scene.add(tileMesh);
          this.instancedMeshManager.setTileVisibility(idx, true);
          this.instancedMeshManager.setFloorIconType(idx, tileMesh.userData.floorIconType ?? 0, iconScaleForIndex(tileMesh.userData.floorIconType ?? 0));
          this.instancedMeshManager.setFloorIconAngle(idx, tileMesh.userData.floorIconAngle ?? 0);
        }
        this.tileVisible[idx] = 1;
        this.visibleTiles.add(idx.toString());
        this.dirtyTiles.add(idx);
        createdThisFrame++;
      }
    }
    this._visibleRefreshPending = pending;

    // Real-time per-id layering for VISIBLE tiles only (Floor sorting:
    // tile[x].layer > tile[x+1].layer → lower id renders on top). Rank-by-id is
    // encoded as a small z offset; the depth buffer resolves overlapping tiles
    // across all instanced shape batches per instance. O(v log v), v = on-screen
    // tile count (typically a few hundred); skipped entirely when the set is unchanged.
    this._lastSortedVisible = sortedVisible;
    if (this.instancedMeshManager && sortedVisible.length > 0) {
      const n = sortedVisible.length;
      // Band: z ∈ (-0.008 .. +0.09), inside the decoration-safe range
      // (bg decos ≤ -0.01, fg decos ≥ 0.1). Step ≥ ~6e-5 stays resolvable by the
      // depth buffer; shrink adaptively for extremely dense screens.
      const step = Math.min(2e-4, 0.098 / n);
      const tileCount = this.levelData.tiles.length;
      // 67M 砖的逐砖 layerZ 数组是 268MB 常量面板；只对中小谱面保留，
      // 超大谱面的 syncFloorDepth 装饰退化为默认深度（本类谱面通常也没有装饰）。
      const keepLayerZ = tileCount <= SPATIAL_INDEX_TILE_LIMIT;
      if (keepLayerZ && (!this._tileLayerZ || this._tileLayerZ.length < tileCount)) {
        this._tileLayerZ = new Float32Array(tileCount);
      }
      for (let r = 0; r < n; r++) {
        const layerZ = 0.09 - r * step;
        this.instancedMeshManager.setTileLayer(sortedVisible[r], layerZ);
        if (keepLayerZ && this._tileLayerZ && sortedVisible[r] < this._tileLayerZ.length) {
          this._tileLayerZ[sortedVisible[r]] = layerZ;
        }
      }
    }

    if (this.tiles.size > this.maxCachedTiles) {
        // 限流：超高速段每帧都会新增大量砖，全量排序清理不必每帧跑。
        const nowCleanup = performance.now();
        if (nowCleanup - this._lastTileCacheCleanup >= 200) {
            this._lastTileCacheCleanup = nowCleanup;
            this.cleanupTileCache();
        }
    }
  }

  private cleanupTileCache(): void {
    if (this.tiles.size === this.visibleTiles.size) return; // no non-visible tiles to remove

    const tileEntries = Array.from(this.tiles.entries());
    
    tileEntries.sort((a, b) => {
        const distA = a[1].position.distanceToSquared(this.cameraPosition);
        const distB = b[1].position.distanceToSquared(this.cameraPosition);
        return distB - distA;
    });
    
    const toRemoveCount = Math.floor(this.tiles.size * 0.3);
    let removed = 0;
    
    for (let i = 0; i < tileEntries.length && removed < toRemoveCount; i++) {
        const [id, mesh] = tileEntries[i];
        if (!this.visibleTiles.has(id)) {
            if (this.instancedMeshManager) {
                this.instancedMeshManager.removeTile(parseInt(id));
            }
            if (mesh.material instanceof Material && mesh.material !== this.instancedTileMaterial) {
                mesh.material.dispose();
            }
            this.tiles.delete(id);
            if (this.tileVisible.length > parseInt(id)) {
                this.tileVisible[parseInt(id)] = 0;
            }
            removed++;
        }
    }
  }

  /**
   * 超大谱面的"纯实例"快速路径：不建 Mesh、不做图标/材质对象，只写一条
   * InstancedMesh 实例。屏幕上几千块直线砖时，getOrCreateTileMesh 的
   * Mesh/Vector3/Color/图标构造就是 60fps 的主要障碍。
   */
  private createFastTileInstance(index: number): boolean {
    if (!this.isHugeLevel || !this.instancedMeshManager) return false;
    if (this.timelineManager?.getAnimatedTileIndices().has(index)) return false;
    const tiles = this.levelData.tiles;
    const dir = tileDirection(tiles, index);
    const prevDir = index > 0 ? tileDirection(tiles, index - 1) : 0;
    // 999/midspin 的形状键需要 resolve 后的方向，走完整路径。
    if (dir === 999 || prevDir === 999) return false;

    const useHugeDefaults = this.tileColorManager.isHugeMode();
    const cfg = useHugeDefaults
      ? this._fastDefaultConfig
      : this.tileColorManager.getTileRecolorConfig(index);
    const colors = useHugeDefaults
      ? this._fastDefaultColor
      : this.tileColorManager.getTileColor(index);
    if (!cfg || !colors) return false;

    const pred = index > 0 ? (prevDir || 0) - 180 : -180;
    const shapeKey = `${pred}_${dir}_false_${cfg.trackStyle}`;

    let x = this.tilePositions.getX(index);
    let y = this.tilePositions.getY(index);
    let rot = 0;
    let sx = 1, sy = 1;
    if (this._fastUsesPositionTransform && this.positionTrackManager?.hasPositionTrackEvents()) {
      const tr = this.positionTrackManager.getTileTransform(index);
      if (tr) {
        x = tr.position.x; y = tr.position.y;
        rot = tr.rotation * Math.PI / 180;
        sx = tr.scale.x; sy = tr.scale.y;
      }
    }

    this._fastPos.set(x, y, 0);
    this._fastRot.set(0, 0, rot);
    this._fastScale.set(sx, sy, 1);
    const texSeed = cfg.trackStyle === 'Standard' && !this.disableTrackTexture
      ? (((index * 2654435761) >>> 0) % 10) + 1
      : 0;
    this.instancedMeshManager.updateTile(
      index,
      shapeKey,
      this._fastPos,
      this._fastRot,
      this._fastScale,
      colors.color,
      colors.secondaryColor,
      cfg.trackOpacity ?? 1,
      true,
      texSeed,
      0,
      0,
      1,
      0,
    );
    return true;
  }

  private getOrCreateTileMesh(index: number): Mesh | null {
    const id = index.toString();
    if (this.tiles.has(id)) return this.tiles.get(id)!;

    const tiles = this.levelData.tiles;
    if (index < 0 || index >= tileCountOf(tiles)) return null;
    
    const x = this.tilePositions.getX(index);
    const y = this.tilePositions.getY(index);
    
    // Resolve absolute directions for mesh geometry.
    // tile.direction contains raw angleData values (0, 999, etc.)
    // We need to resolve 999 by backtracking to the last non-999 value,
    // matching the ADOFAI library's calculateTilePosition() convention.
    const resolved = this.getResolvedTileDirection(index);
    const prevResolved = index > 0 ? this.getResolvedTileDirection(index - 1) : 0;

    // pred = incoming segment direction (prev tile's resolved direction - 180)
    const pred = index > 0 ? (prevResolved || 0) - 180 : -180;
    const currentDirection = resolved || 0;
    const is999 = (tileDirection(this.levelData.tiles, index) === 999);
    
    // Get track style from tile color config
    const tileConfig = this.tileColorManager.getTileRecolorConfig(index);
    const trackStyle = tileConfig?.trackStyle || 'Standard';

    const shapeKey = `${pred}_${currentDirection}_${is999}_${trackStyle}`;
    let geometry = this.geometryCache.get(shapeKey);

    if (!geometry) {
      const meshData = createTrackMesh(pred, currentDirection, is999, undefined, undefined, undefined, trackStyle);
      if (!meshData || !meshData.faces) return null;

      geometry = new BufferGeometry();
      geometry.setIndex(meshData.faces);
      geometry.setAttribute('position', new Float32BufferAttribute(meshData.vertices, 3));
      geometry.setAttribute('color', new Float32BufferAttribute(meshData.colors, 3));
      const uvCount = Math.floor(meshData.vertices.length / 3);
      const uvArr = meshData.uvs && meshData.uvs.length === uvCount * 2
        ? meshData.uvs
        : Array.from({ length: uvCount * 2 }, (_, i) => (i % 2 === 0 ? 0.5 : 1));
      geometry.setAttribute('uv', new Float32BufferAttribute(uvArr, 2));
      geometry.computeVertexNormals();
      this.geometryCache.set(shapeKey, geometry);
    }

    const colors = this.tileColorManager.getTileColor(index);
    const color = colors?.color || '#ffffff';
    const bgcolor = colors?.secondaryColor || color;

    // 实例化模式：砖的视觉完全由 InstancedMeshManager 绘制，这个 mesh 只是
    // 变换/状态载体（以及编辑器拾取用的几何）。直接复用 geometryCache 里的共享
    // 几何 + 一个共享隐藏材质，跳过 per-tile 的 geometry.clone()、顶点色烘焙和
    // 新建材质 —— 赫兹谱（10 万砖）超高速段每帧要创建/回收大量砖，这是最大的一笔
    // 每砖开销。拾取不受影响：共享几何带完整三角形，Raycaster 只用位置。
    let tileGeo: BufferGeometry;
    let material: MeshBasicMaterial;
    if (this.instancedMeshManager) {
        if (!this.instancedTileMaterial) {
            this.instancedTileMaterial = new MeshBasicMaterial({
                vertexColors: true,
                side: DoubleSide,
                transparent: true,
                depthWrite: false,
                visible: false
            });
        }
        tileGeo = geometry;
        material = this.instancedTileMaterial;
    } else {
        // 非实例化回退路径：clone + 按 mask 烘焙顶点色 + 独立材质
        tileGeo = geometry.clone();
        const sharedColorAttr = geometry.getAttribute('color') as BufferAttribute;
        const colorAttr = tileGeo.getAttribute('color') as BufferAttribute;
        const cFill = new Color(color);
        const cBorder = new Color(bgcolor);
        const colorArray = colorAttr.array;
        const maskArray = sharedColorAttr.array;

        for (let i = 0; i < colorArray.length; i += 3) {
            if (maskArray[i] < 0.5) {
                colorArray[i] = cBorder.r;
                colorArray[i + 1] = cBorder.g;
                colorArray[i + 2] = cBorder.b;
            } else {
                colorArray[i] = cFill.r;
                colorArray[i + 1] = cFill.g;
                colorArray[i + 2] = cFill.b;
            }
        }
        colorAttr.needsUpdate = true;

        // Store mask reference for future color updates
        tileGeo.userData.colorMask = sharedColorAttr;

        material = new MeshBasicMaterial({
            vertexColors: true,
            side: DoubleSide,
            transparent: true,
            depthWrite: false
        });
    }

    const tileMesh = new Mesh(tileGeo, material);

    // Calculate transform from PositionTrack
    let finalPos = new Vector3(x, y, 0);
    let finalRot = new Euler(0, 0, 0);
    let finalScale = new Vector3(1, 1, 1);
    let finalOpacity = 1;

    if (this.positionTrackManager) {
      const transform = this.positionTrackManager.getTileTransform(index);
      if (transform) {
        tileMesh.position.copy(transform.position);
        tileMesh.rotation.z = transform.rotation * (Math.PI / 180); // Convert degrees to radians
        tileMesh.scale.copy(transform.scale);
        
        finalPos.copy(transform.position);
        finalRot.z = transform.rotation * (Math.PI / 180);
        finalScale.copy(transform.scale);

        // Composite MoveTrack opacity with color hex alpha
        const colorOpacity = tileConfig?.trackOpacity ?? 1;
        tileMesh.userData.trackColorOpacity = colorOpacity;
        finalOpacity = transform.opacity * colorOpacity;
        tileMesh.userData.opacity = transform.opacity;

        // Apply combined opacity
        material.opacity = finalOpacity;
        material.transparent = finalOpacity < 0.999;
      }
    } else {
      // Fallback to original position calculation - use stable Z for depth ordering
      const stableZ = 0; // tiles live on the z=0 plane (see depthZ() layer model)
      tileMesh.position.set(x, y, stableZ);
      finalPos.set(x, y, stableZ);
      const colorOpacity = tileConfig?.trackOpacity ?? 1;
      tileMesh.userData.opacity = 1;
      tileMesh.userData.trackColorOpacity = colorOpacity;
      finalOpacity = colorOpacity;
    }

    tileMesh.castShadow = true;
    tileMesh.receiveShadow = true;
    tileMesh.renderOrder = -index;

    // If using instancing, update the manager
    if (this.instancedMeshManager) {
        // Hide individual mesh's own geometry but allow its children (decorations) to be visible
        tileMesh.material.visible = false;
    }
    
    // Add event icons (Twirl, SetSpeed, End) using PNG sprites
    const decoZ = 0.002;
    const initialOpacity = (tileMesh.userData.opacity ?? 1) * (tileMesh.userData.trackColorOpacity ?? 1);
    // Twirl 图标：bit0 = 有 Twirl 事件（Twirl 不进 tileEvents）
    const hasTwirl = (this.twirlAt[index] & 1) === 1;
    let hasSetSpeed = false;

    if (this.tileEvents.has(index)) {
        const events = this.tileEvents.get(index)!;
        events.forEach(e => {
            if (e.eventType === 'SetSpeed') hasSetSpeed = true;
        });
    }

    // Determine floor icon type (for UV-based rendering)
    // ApplyEventsToFloors：该砖自己的 SetFloorIcon 事件优先，并抑制
    // 自动图标（SetSpeed / Twirl / End）—— 即 usedCustomFloorIcon。
    let iconTypeIdx = 0;
    let iconIsSwirl = false;
    let customIconAngleDeg: number | null = null;
    const tileCount = this.levelData.tiles?.length ?? 0;
    const customIconEvent = this.tileEvents.get(index)?.find(e => isEventActive(e) && e.eventType === 'SetFloorIcon');
    if (customIconEvent) {
        const mapped = this.customFloorIconToType(customIconEvent.icon, index);
        iconTypeIdx = mapped ? getIconTypeIndex(mapped) : 0;
        iconIsSwirl = customIconEvent.icon === 'Swirl';
        if (customIconEvent.trackIconAngle !== undefined && customIconEvent.trackIconAngle !== null) {
            customIconAngleDeg = Number(customIconEvent.trackIconAngle);
        }
    } else {
        // 图标优先级：SetSpeed / Twirl / Hold / MultiPlanet 同级，按事件顺序
        // 最先出现的获胜；之后才是落点 Release，最后是末砖 End。
        let iconPicked = false;
        const iconOrder = this.tileIconOrder.get(index);
        if (iconOrder) {
            for (const evType of iconOrder) {
                if (evType === 'Twirl') {
                    if (!hasTwirl) continue;
                    const tileAngle = tileAngleOr(this.levelData.tiles, index, 180);
                    const dir = this.tileIsCW[index] ? 1 : -1;
                    iconTypeIdx = getIconTypeIndex(getTwirlTexture(tileAngle, dir));
                    iconIsSwirl = true;
                    iconPicked = true;
                    break;
                }
                if (evType === 'SetSpeed') {
                    const currentBPM = this.tileBPM[index];
                    const prevBPM = index > 0 ? this.tileBPM[index - 1] : (this.levelData.settings.bpm || 100);
                    const ratio = currentBPM / prevBPM;
                    if (ratio > 1.05 || ratio < 0.95) {
                        iconTypeIdx = getIconTypeIndex(getSetSpeedTexture(ratio));
                    }
                    // SetSpeed 事件无条件占优先级（速度不变时暂无图标，但也不让
                    // 落点 Release 覆盖速度砖）。
                    iconPicked = true;
                    break;
                }
                if (evType === 'Hold') {
                    // holdLength 0 → 短按图标，其余（>0 / -1）→ 长按图标
                    const hl = this.tileHoldLength[index] ?? -1;
                    iconTypeIdx = getIconTypeIndex(hl === 0 ? 'HoldShort' : 'HoldLong');
                    iconPicked = true;
                    break;
                }
                if (evType === 'MultiPlanet') {
                    // new==2 → 两颗；new > old → 变多图标 (b)；new <= old → 变少图标 (a)。
                    // old = 上一砖的球数（首砖按 1 计）。
                    const oldN = index > 0 ? (this.tileNumPlanets[index - 1] || 1) : 1;
                    const newN = this.tileNumPlanets[index] || 1;
                    if (newN === 2) iconTypeIdx = getIconTypeIndex('Planets2');
                    else if (newN > oldN) iconTypeIdx = getIconTypeIndex('Planets3B');
                    else if (newN <= oldN) iconTypeIdx = getIconTypeIndex('Planets3A');
                    iconPicked = true;
                    break;
                }
            }
        }
        // 紧凑模式（Twirl 事件被库剥离）兜底：无顺序数据时按 Twirl → SetSpeed 处理
        if (!iconPicked && hasTwirl) {
            const tileAngle = tileAngleOr(this.levelData.tiles, index, 180);
            const dir = this.tileIsCW[index] ? 1 : -1;
            iconTypeIdx = getIconTypeIndex(getTwirlTexture(tileAngle, dir));
            iconIsSwirl = true;
            iconPicked = true;
        }
        if (!iconPicked && hasSetSpeed) {
            const currentBPM = this.tileBPM[index];
            const prevBPM = index > 0 ? this.tileBPM[index - 1] : (this.levelData.settings.bpm || 100);
            const ratio = currentBPM / prevBPM;
            if (ratio > 1.05 || ratio < 0.95) {
                iconTypeIdx = getIconTypeIndex(getSetSpeedTexture(ratio));
            }
            iconPicked = true;
        }
        // 上一砖有 Hold → 本砖为落点砖，显示 Release（holdLength 0 → short）
        if (!iconPicked && index > 0) {
            const prevHold = this.tileHoldLength[index - 1] ?? -1;
            if (prevHold >= 0) {
                iconTypeIdx = getIconTypeIndex(prevHold === 0 ? 'ReleaseShort' : 'ReleaseLong');
                iconPicked = true;
            }
        }
        if (!iconPicked && index === tileCount - 1) {
            iconTypeIdx = getIconTypeIndex('End');
        }
    }
    // Hide 事件：hideIcon → 该砖不显示图标（SetIconScale(0)）
    if (this.tileHideIcon[index]) iconTypeIdx = 0;
    tileMesh.userData.floorIconType = iconTypeIdx;

    // Compute floor icon angle for shader
    // SetIconAngle(-angle)；我们的 shader 内部对 vFloorIconAngle 取负，
    // 所以这里对 SetFloorIcon 的 trackIconAngle 直接传 +angle（弧度）。
    // Hold/Release/MultiPlanet 图标不随砖块 entry/exit 朝向旋转（角 = 0）；
    // MoveTrack 对砖块的旋转仍会经实例矩阵整体带动图标。
    const floorIconAngle = customIconAngleDeg !== null
        ? customIconAngleDeg * Math.PI / 180
        : isDlcEventIconIndex(iconTypeIdx)
            ? 0
            : this.getFloorIconAngle(index, customIconEvent ? iconIsSwirl : hasTwirl);
    tileMesh.userData.floorIconAngle = floorIconAngle;

    // Update instanced mesh with icon type and direction angle
    if (this.instancedMeshManager) {
        const texSeed = trackStyle === 'Standard' && !this.disableTrackTexture ? Math.random() * 10 + 1 : 0;
        this.instancedMeshManager.updateTile(
            index,
            shapeKey,
            finalPos,
            finalRot,
            finalScale,
            color,
            bgcolor,
            finalOpacity,
            true, // visible
            texSeed,
            iconTypeIdx,
            floorIconAngle,
            iconScaleForIndex(iconTypeIdx),
            this.computeTileGlow(index, index <= this._litThroughFloorIndex)
        );
    }

    this.tiles.set(id, tileMesh);

    // Register tile initial state with MoveTrack manager
    if (this.moveTrackManager) {
      this.moveTrackManager.registerTileInitial(index, tileMesh);
      // 播放中重建的砖（裁剪后重回视野）：补一次时间轴采样，恢复 MoveTrack/动画状态。
      // 加载/编辑器预览阶段（未播放）保持基值，避免 appear 初始态把砖藏起来。
      if (this.isPlaying && !this.isEditorMode) {
        const t = this.elapsedTime / 1000 - this.getTimeOrigin();
        this.moveTrackManager.refreshTile(index, t);
      }
    }

    return tileMesh;
  }

  private updatePlanetsPosition(): void {
    if (!this.planetRed || !this.planetBlue) return;
    
    const currentTimeInSeconds = this.elapsedTime / 1000;
    const settings = this.levelData.settings;
    
    const offset = this.music.hasAudio ? (this.levelData.settings.offset || 0) : 0;
    
    const timeInLevel = currentTimeInSeconds - this.getTimeOrigin();
    // ScalePlanets：逐帧应用行星缩放（含拖尾）
    this.updateScalePlanets(timeInLevel);
    // Hold：更新长按带完成度/主色
    this.updateHoldRenderers(timeInLevel);
    
    if (timeInLevel < 0) {
        // Countdown phase - handled by standard logic
    }
    
    // Playing Phase
    // 手动模式：currentTileIndex 只由判定命中推进，不由时间自动推进。
    // 自动模式：每帧直接按时间轴二分定位（O(log n)）——不再逐砖 while 推进，
    // 超高 BPM 下一帧跨几千砖也不会退化，且 seek/回退天然正确。
    if (!this.manualMode && this.tileStartTimes.length > 0) {
        this.currentTileIndex = this.getTileIndexAtLevelTime(timeInLevel);
        // 自动播放：球落到的新砖块展示"完美！"判定（autoplay 显示 Perfect）
        if (this.currentTileIndex !== this._lastAutoJudgedTile && this.currentTileIndex > 0) {
            this._lastAutoJudgedTile = this.currentTileIndex;
            this.recordMargin(HitMargin.Auto);
            const landedTile = this.tiles.get(String(this.currentTileIndex)) ?? null;
            this.showJudgment(this.currentTileIndex, landedTile, HitMargin.Auto);
            // 准度条：autoplay 0 误差（auto → AddHit(0)）
            const ti = this.currentTileIndex;
            this.hitErrorMeter?.addHit(0, this.tileBPM[ti] || 100, this.songPitch, this.getTileMarginScale(ti), this.judgeConfig());
        }
    }
    
    const tileIndex = this.currentTileIndex;
    
    // Check if we are past the last tile (Infinite Rotation)
    if (tileIndex >= tileCountOf(this.levelData.tiles) - 1) {
        const lastIndex = tileCountOf(this.levelData.tiles) - 1;

        {
             const pivotX = this.tilePositions.getX(lastIndex);
             const pivotY = this.tilePositions.getY(lastIndex);
             this.currentPivotPosition.x = pivotX;
             this.currentPivotPosition.y = pivotY;
             this.holdSlideOffset.x = 0;
             this.holdSlideOffset.y = 0;
             
             let startAngle = 0;
             if (lastIndex > 0) {
                 const prevX = this.tilePositions.getX(lastIndex - 1);
                 const prevY = this.tilePositions.getY(lastIndex - 1);
                 const pdx = prevX - pivotX;
                 const pdy = prevY - pivotY;
                 startAngle = Math.atan2(pdy, pdx);
             }
             
             const extraTime = timeInLevel - this.tileStartTimes[lastIndex];
             const bpm = this.tileBPM[lastIndex] || 100;
             const radiansPerSecond = (bpm / 60) * Math.PI;
             const isCW = this.tileIsCW[lastIndex];
             
             const totalAngle = extraTime * radiansPerSecond;
             
             const currentAngle = isCW ? (startAngle - totalAngle) : (startAngle + totalAngle);
             
             // 无限自转沿用上一砖的 radiusScale（ScaleRadius 是继承态，官方继承到段末）。
             // `tileRadiusScale` 只覆盖到"最后一砖"，退回 1.0 会让半径在段尾突然变大
             // （如 scale=50 时 0.5 → 1.0）。
             const dist = this.tileRadiusScale[lastIndex] ?? this.tileRadiusScale[lastIndex - 1] ?? 1.0;
             this.applyMultiPlanetLayout(lastIndex, pivotX, pivotY, currentAngle, dist, this.tileIsCW[lastIndex] ? -1 : 1, this.getMultiPlanetAngleOffset(lastIndex));
             this.syncActivePlanets(lastIndex);
             
     	    // 枢轴星位置已由 applyMultiPlanetLayout 设置
             for (const id of this.activePlanetIds) this.planetsById[id]?.update(0, timeInLevel);
             this.computePlanetTrails(timeInLevel);
        }
        return;
    }

    // Normal Rotation Logic
    if (tileIndex >= 0 && tileIndex < tileCountOf(this.levelData.tiles)) {
        // Get tile position based on stickToFloors
        // If stickToFloors is false, use original position (planet doesn't follow tile movement)
        // If stickToFloors is true, use actual mesh position (planet follows tile movement)
        const tileId = tileIndex.toString();
        const tileMesh = this.tiles.get(tileId);
        const useStickToFloor = this.tileStickToFloors[tileIndex] !== 0;
        
        let pivotPos: Vector3;
        if (useStickToFloor && tileMesh) {
            // Use actual tile mesh position (may have been moved by PositionTrack/MoveTrack)
            pivotPos = tileMesh.position.clone();
        } else {
            // Use original tile position (planet doesn't follow tile movement)
            pivotPos = new Vector3(this.tilePositions.getX(tileIndex), this.tilePositions.getY(tileIndex), tileMesh ? tileMesh.position.z : 0);
        }

        this.currentPivotPosition.x = pivotPos.x;
        this.currentPivotPosition.y = pivotPos.y;

        // 枢轴星位置由 applyMultiPlanetLayout 统一设置

        // When stickToFloors is enabled, use live mesh positions for the full trajectory
        // so the ball correctly arrives at each tile's actual (possibly moved) position.
        // The pivot follows the current tile, and startDist/endDist adapt to neighbors.
        const startTime = this.tileStartTimes[tileIndex];
        const duration = this.tileDurations[tileIndex];
        // 同 computePositionsAtTime：仅把真正的零时长（midspin）视为瞬时
        const progress = duration > 1e-9 ? (timeInLevel - startTime) / duration : 1;

        let startAngle: number;
        let startDist: number;
        let endDist: number;

        if (useStickToFloor) {
            const prevMesh = tileIndex > 0 ? this.tiles.get((tileIndex - 1).toString()) : null;
            const nextMesh = tileIndex + 1 < tileCountOf(this.levelData.tiles)
                ? this.tiles.get((tileIndex + 1).toString()) : null;

            if (prevMesh && tileIndex > 0) {
                const pdx = prevMesh.position.x - pivotPos.x;
                const pdy = prevMesh.position.y - pivotPos.y;
                startAngle = Math.atan2(pdy, pdx);
                startDist = Math.sqrt(pdx * pdx + pdy * pdy);
            } else {
                startAngle = this.tileStartAngle[tileIndex];
                startDist = this.tileStartDist[tileIndex];
            }

            if (nextMesh) {
                const ndx = nextMesh.position.x - pivotPos.x;
                const ndy = nextMesh.position.y - pivotPos.y;
                endDist = Math.sqrt(ndx * ndx + ndy * ndy);
            } else {
                endDist = this.tileEndDist[tileIndex];
            }
        } else {
            startAngle = this.tileStartAngle[tileIndex];
            startDist = this.tileStartDist[tileIndex];
            endDist = this.tileEndDist[tileIndex];
        }

        const totalAngle = this.tileTotalAngle[tileIndex];
        // 倒计时期间（timeInLevel < tileStartTimes[0] 为负）progress 为负，
        // 球反向绕 tile0 旋转——这正是倒计时动画（c34c790 及更早版本的行为，无问题）。
        // SetPlanetRotation：非 Linear 时把线性进度换成缓动进度（EasedAngle）。
        const planetEase = this.planetEaseAt(tileIndex);
        const easedProgress = (progress >= 0 && planetEase && planetEase !== 'Linear')
            ? this.easedAngleProgress(progress, planetEase, this.planetEasePartsAt(tileIndex), this.planetEaseBehaviorAt(tileIndex))
            : progress;
        // Pause 角度校准：从砖块起始按 OutSine 缓入到校准偏移（隐性星球缓速）
        let pauseOffset = 0;
        const pOff = this.tilePauseOffset[tileIndex];
        if (pOff) {
            const pd = this.tilePauseTweenDuration[tileIndex];
            const elapsed = timeInLevel - startTime;
            const k = pd > 0 ? Math.min(1, Math.max(0, elapsed / pd)) : 1;
            pauseOffset = pOff * EasingFunctions.OutSine(k);
        }
        const currentAngle = startAngle + totalAngle * easedProgress + pauseOffset;

        void startDist; void endDist;
        // 轨道半径恒为 tileSize×radiusScale（cosmeticRadius），**不跟随砖间实际距离**；
        // 段内按 radiusScale[i] → radiusScale[i+1] 插值。
        // Hold 段圆心从砖位平移到 tail − rTail·dir(exit)（与 HoldRenderer 同一几何，球贴合长按带）。
        const r0 = this.tileRadiusScale[tileIndex] ?? 1;
        const rTail = this.tileRadiusScale[tileIndex + 1] ?? r0;
        const hp = Math.max(0, Math.min(1, easedProgress));
        const orbitR = r0 + (rTail - r0) * hp;
        let layoutCX = pivotPos.x;
        let layoutCY = pivotPos.y;
        if ((this.tileHoldLength[tileIndex] ?? -1) >= 0) {
            const tailX = this.tilePositions.getX(tileIndex + 1);
            const tailY = this.tilePositions.getY(tileIndex + 1);
            const exitDir = startAngle + totalAngle;
            const endCX = tailX - Math.cos(exitDir) * rTail;
            const endCY = tailY - Math.sin(exitDir) * rTail;
            layoutCX = pivotPos.x + (endCX - pivotPos.x) * hp;
            layoutCY = pivotPos.y + (endCY - pivotPos.y) * hp;
        }
        // 长按期间相机目标随滑动圆心平移；非长按砖 layout 圆心 = 砖心 → 偏移归零。
        this.holdSlideOffset.x = layoutCX - pivotPos.x;
        this.holdSlideOffset.y = layoutCY - pivotPos.y;

        // 官方多行星布局；角进方向 s = isCW ? −1 : +1，偏移含 midspin 修正
        this.applyMultiPlanetLayout(tileIndex, layoutCX, layoutCY, currentAngle, orbitR, this.tileIsCW[tileIndex] ? -1 : 1, this.getMultiPlanetAngleOffset(tileIndex));
        this.syncActivePlanets(tileIndex);
    }
    
    for (const id of this.activePlanetIds) this.planetsById[id]?.update(0, timeInLevel);
    this.computePlanetTrails(timeInLevel);
  }
  
  private updateCameraFollow(delta: number): void {
      if (!this.planetRed || !this.planetBlue) return;

      const timeInLevel = this.elapsedTime / 1000 - this.getTimeOrigin();
      const currentBPM = (this.tileBPM && this.tileBPM[this.currentTileIndex]) || 100;

      // 长按跟随：长按期间每帧把跟随目标偏移到滑动圆心（仅 followMode 生效）。
      // 进入长按砖时 updateFollowCam 捕获 topos = 砖心，holdOffset 让目标随圆心平移。
      this.cameraController.setHoldOffset(this.holdSlideOffset.x, this.holdSlideOffset.y);

      // Two-layer camera update: rig (camParent) tween + local follow Lerp.
      this.cameraController.update({
          nowSeconds: timeInLevel,
          deltaSeconds: delta,
          bpm: currentBPM,
          pitch: this.songPitch,
          planetWorldPos: { x: this.currentPivotPosition.x, y: this.currentPivotPosition.y },
          currentTileIndex: this.currentTileIndex,
      });

      this.syncCameraFromController();

      // Auto-disable tile texture when zoomed out past threshold
      // (texture is imperceptible on tiny tiles, but still costs GPU bandwidth).
      // Only interferes when the user has NOT explicitly toggled textures off.
      if (!this.disableTrackTexture && this.instancedMeshManager) {
          const zoomThreshold = 300; // ADOFAI zoom > 300 → tiles are very small
          if (this.adoZoom > zoomThreshold) {
              if (!this._textureAutoDisabled) {
                  this._textureAutoDisabled = true;
                  this.instancedMeshManager.setTileTextureEnabled(false);
              }
          } else if (this._textureAutoDisabled) {
              this._textureAutoDisabled = false;
              this.instancedMeshManager.setTileTextureEnabled(true);
          }
      }

      this.updateVisibleTiles();
  }

  /** Push the CameraController state onto the three.js camera. */
  private syncCameraFromController(syncPosition: boolean = true): void {
      if (syncPosition) {
          const camPos = this.cameraController.getCameraPosition();
          this.cameraPosition.x = camPos.x;
          this.cameraPosition.y = camPos.y;
          this.camera.position.x = camPos.x;
          this.camera.position.y = camPos.y;
      }

      const adoZoom = this.cameraController.getCameraZoom();
      this.adoZoom = adoZoom;
      if (adoZoom > 0) {
          // ADOUAC CameraFollow applies the 4.9→5 hit pulse to BaseSize.
          const timeInLevel = this.elapsedTime / 1000 - this.getTimeOrigin();
          const pulse = this.cameraController.getPulseScale(timeInLevel, this.currentTileIndex);
          this.zoom = (100 / adoZoom) / Math.max(1e-6, pulse);
          this.camera.zoom = this.zoom * this.zoomMultiplier;
          this.camera.updateProjectionMatrix();
      }

      this.camera.rotation.z = this.cameraController.getCameraRotation() * (Math.PI / 180);
  }

  public setZoom(logicalZoom: number): void {
    this.cameraController.setCameraZoom(logicalZoom);
    this.zoom = 100 / logicalZoom;
    this.onWindowResize();
  }

  public loadMusic(src: string): void {
    this.music.load(src);
    
    if (this.levelData.settings) {
        if (this.levelData.settings.volume !== undefined) {
            this.music.volume = this.levelData.settings.volume / 100;
        }
        if (this.levelData.settings.pitch !== undefined) {
            this.music.pitch = this.levelData.settings.pitch / 100;
        }
    }
  }

  private loadTileTexture(): void {
    const loader = new TextureLoader();
    const texture = loader.load(tileTextureUrl);
    texture.wrapS = RepeatWrapping;
    texture.wrapT = RepeatWrapping;
    texture.minFilter = LinearFilter;
    texture.magFilter = LinearFilter;
    texture.colorSpace = SRGBColorSpace;
    if (this.instancedMeshManager) {
      // uv = worldPos × scale：scale 越小贴图显示越大，每块砖分到的纹路越少。
      // Standard 轨道默认纹路过密，取 0.3 让特征尺寸约为砖块长度的 3 倍。
      this.instancedMeshManager.setTileTexture(texture, 0.3);
    }

    // 砖块辉度贴图（floor-top-glow.png）：玩家经过该砖后叠加的柔光。
    const glow = loader.load(floorTopGlowUrl);
    glow.colorSpace = SRGBColorSpace;
    glow.minFilter = LinearFilter;
    glow.magFilter = LinearFilter;
    if (this.instancedMeshManager) {
      this.instancedMeshManager.setGlowTexture(glow);
    }

    // 轨道样式渐变条（2×128：沿轨道长度 0→1 明暗渐变）。
    // Neon/NeonLight/Basic/Minimal 的表面色 = 轨道色 × 该条带 —— 这是"Neon 亮头渐隐"的来源。
    const edgeMap: Record<string, Texture> = {};
    for (const [key, url] of Object.entries(trackEdgeUrls as Record<string, string>)) {
      const tex = loader.load(url, () => {
        // 解码完成 → 刷新已建形状（数据 URL 极小，通常首帧内就绪）
        this.instancedMeshManager?.setTrackEdgeTextures(edgeMap);
      });
      tex.colorSpace = SRGBColorSpace;
      tex.minFilter = LinearFilter;
      tex.magFilter = LinearFilter;
      tex.wrapS = ClampToEdgeWrapping;
      tex.wrapT = ClampToEdgeWrapping;
      // 不翻转行：uv.y = 0 直接取条带第一行（贴图顶部 = 边缘/描边环颜色，往内渐到本体色）。
      // 默认 flipY 会把 v=0 映到图片底行，导致"中间亮、边缘黑"反向。
      tex.flipY = false;
      edgeMap[key] = tex;
    }
    if (this.instancedMeshManager) {
      this.instancedMeshManager.setTrackEdgeTextures(edgeMap);
    }
  }

  public loadVideo(src: string, quality: 'low' | 'medium' | 'high' = 'medium'): void {
    // Cleanup old video if exists
    if (this.videoElement) {
        this.videoElement.pause();
        this.videoElement.src = "";
        this.videoElement.load();
        this.videoElement.remove();
        this.videoElement = null;
    }
    if (this.videoTexture) {
        this.videoTexture.dispose();
        this.videoTexture = null;
    }
    if (this.videoMesh) {
        this.videoMesh.removeFromParent();
        if (this.videoMesh.geometry) this.videoMesh.geometry.dispose();
        if (this.videoMesh.material instanceof Material) {
            this.videoMesh.material.dispose();
        }
        this.videoMesh = null;
    }

    const video = document.createElement('video');
    video.src = src;
    video.crossOrigin = 'anonymous';
    video.loop = this.levelData.settings?.loopVideo || false;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';

    this.videoElement = video;

    // Use VideoTexture directly bound to the <video> element.
    // This eliminates the intermediate canvas + ctx.drawImage() CPU overhead,
    // letting the GPU sample directly from decoded video frames (hardware-accelerated).
    // The old canvas-downsampling approach caused stuttering because drawImage()
    // with downscaling is a synchronous CPU-bound operation that blocks the main thread.
    const videoTex = new VideoTexture(video);
    videoTex.colorSpace = SRGBColorSpace;
    videoTex.minFilter = LinearFilter;
    videoTex.magFilter = LinearFilter;
    videoTex.generateMipmaps = false;
    this.videoTexture = videoTex;

    const geometry = new PlaneGeometry(1, 1);
    const material = new MeshBasicMaterial({
        map: this.videoTexture,
        depthWrite: false,
        depthTest: true,
        transparent: false
    });
    this.videoMesh = new Mesh(geometry, material);
    this.videoMesh.position.set(0, 0, -500);
    this.videoMesh.renderOrder = -1000000; // 背景层：背景闪光要压在它上面
    this.addBackgroundObject(this.videoMesh);

    video.onloadedmetadata = () => {
        this.updateVideoSize();
    };

    video.load();
    console.log("Video loaded, offset:", this.videoOffset);
  }

  /**
   * Register a custom decoration image
   * @param filename The filename to reference this image
   * @param url The URL or base64 data URL of the image
   */
  public registerDecorationImage(filename: string, url: string, blob?: Blob, deferLoad?: boolean): void {
    if (this.decorationManager) {
      this.decorationManager.registerCustomImage(filename, url, blob, deferLoad);
    }
  }
  
  /**
   * Register a custom background image for SetCustomBG events
   * @param filename The filename of the image (as referenced in level data)
   * @param url The URL or base64 data URL of the image
   */
  public registerCustomBGImage(filename: string, url: string): void {
    this.customBGImages.set(filename, url);
    // 背景图后注册（ZIP 载入顺序 / 手动载入）：如果它正是当前背景引用的图，
    // 立即重放一次，让背景即时生效。
    const matches = (wanted?: string): boolean =>
      !!wanted && (wanted === filename || wanted.split(/[/\\]/).pop() === filename);
    const ev = this._lastCustomBGEvent;
    if (ev && matches((ev.bgImage ?? ev.image) as string)) {
      this.processCustomBGEvent(ev);
      return;
    }
    // 关卡初始背景（settings.bgImage），此前一直没被应用
    const s: any = this.levelData.settings || {};
    if (matches(s.bgImage)) {
      this.processCustomBGEvent({
        eventType: 'CustomBackground',
        color: s.backgroundColor,
        bgImage: s.bgImage,
        bgImageColor: s.bgImageColor,
        bgDisplayMode: s.bgDisplayMode,
        loopBG: s.bgLooping,
        lockRot: s.bgLockRot,
        scalingRatio: s.scalingRatio,
        parallax: s.bgParallax,
        imageSmoothing: s.bgSmoothing,
      });
    }
  }
  
  /**
   * Preload all decoration textures asynchronously
   * Call this after registering all decoration images and before startPlay
   * @returns Promise resolving to number of textures loaded
   */
  public async preloadDecorationTextures(): Promise<number> {
    if (this.decorationManager) {
      return this.decorationManager.preloadTextures();
    }
    return 0;
  }

  private lastVideoSeekTime: number = 0;
  private syncVideo(): void {
    if (!this.videoElement || !this.isPlaying || this.isPaused) return;

    const settings = this.levelData.settings;

    const timeInLevel = (this.elapsedTime / 1000) - this.getTimeOrigin();

    // 官方 scrVfxPlus.Update：`videoBG.time = songposition_minusi − countdown + vidOffset`，
    // 基准是**倒计时结束**（separateCountdownTime 时 countdown = countdownTicks × 一拍）。
    // 我们的 timeInLevel 基准却是"第一块砖的判定时刻"（getTimeOrigin = cd0 + offsetSec − t1），
    // 于是 timeInLevel = songpos + t1 → 视频会**提前 t1 秒**（≈ 几拍）开始 ✗。
    // 这里把 t1 扣掉，让视频与官方同基准。
    const s0 = this.levelData.settings;
    const sepCd0 = isEnabled(s0.separateCountdownTime);
    const t1 = (sepCd0 && this.tileStartTimes && this.tileStartTimes.length > 1)
        ? this.tileStartTimes[1] : 0;
    const targetVideoTime = timeInLevel - t1 + (this.videoOffset / 1000);

    if (targetVideoTime < 0) {
        if (!this.videoElement.paused) {
            this.videoElement.pause();
            this.videoElement.currentTime = 0;
        }
    } else {
        if (this.videoElement.paused && this.videoElement.readyState >= 2) {
            this.videoElement.play().catch(e => console.warn("Video play failed:", e));
        }

        // 官方 scrVfxPlus.Update：`videoBG.playbackSpeed = cond.song.pitch`。
        // 不同步改速率 → 谱面 pitch≠1 时视频必然越放越偏（"视频背景没对齐"）。
        const rate = this.songPitch && this.songPitch > 0 ? this.songPitch : 1;
        const drift = this.videoElement.currentTime - targetVideoTime;
        const absDrift = Math.abs(drift);

        if (absDrift > 0.03 && absDrift <= 1.0) {
            // 小幅漂移用速率追赶（±15% 以内），比硬 seek 平滑得多
            const corr = Math.max(-0.15, Math.min(0.15, -drift * 0.5));
            this.videoElement.playbackRate = rate * (1 + corr);
        } else {
            this.videoElement.playbackRate = rate;
        }

        // 只有大漂移（跳转 / 卡顿）才硬 seek
        const now = performance.now();
        if (absDrift > 1.0 && now - this.lastVideoSeekTime > 250) {
            this.videoElement.currentTime = targetVideoTime;
            this.lastVideoSeekTime = now;
        }
    }
  }

  /**
   * AutoPlayTiles: 手动模式下，到达 auto 砖块的完美时刻时自动推进，无需玩家按键。
   * nextfloor.auto 时自动判定（infinite margin → HitMargin.Auto）。
   */
  private autoAdvanceAutoTiles(timeInLevel: number): void {
    if (!this.manualMode || this._manualDead) return;
    const n = this.levelData.tiles.length;
    // 用 while 循环处理连续多个 auto 砖块
    let guard = 0;
    while (guard < 64) {
      guard++;
      const tileIndex = this.currentTileIndex;
      if (tileIndex >= n - 1) return;
      if (!this.tileAuto[tileIndex]) return; // 当前砖块不是 auto，停止
      const perfectTime = (this.tileStartTimes[tileIndex] || 0) + (this.tileDurations[tileIndex] || 0);
      if (timeInLevel < perfectTime) return; // 还没到完美时刻
      // 自动推进
      this.currentTileIndex++;
      this._judgeLastCorrectedTile = -1;
      this._consecMisses = 0;
      this.recordMargin(HitMargin.Auto);
      const landedTile = this.tiles.get(String(tileIndex + 1)) ?? null;
      this.showJudgment(tileIndex + 1, landedTile, HitMargin.Auto);
      this.playHitForTile(tileIndex + 1);
      this.hitErrorMeter?.addHit(0, this.tileBPM[tileIndex] || 100, this.songPitch, this.getTileMarginScale(tileIndex + 1), this.judgeConfig());
    }
  }

  /**
   * Convert pathData string to tiles and angleData arrays.
   * pathData is a string where each character encodes a tile's direction angle.
   * Maps characters to degrees using ADOFAI's convention (R=0°, U=90°, L=180°, D=270°, etc.).
   */
  private convertPathDataToTiles(): void {
    const pathData: string | undefined = (this.levelData as any).pathData;
    if (!pathData || typeof pathData !== 'string' || !pathData.length) return;
    if ((this.levelData.tiles?.length ?? 0) > 0) return;

    const angleMap: Record<string, number> = {
      'R': 0,   'E': 45,  'U': 90,  'Q': 135, 'L': 180,
      'Z': 225, 'D': 270, 'C': 315,
      'T': 60,  'G': 120, 'F': 240, 'B': 300,
      'J': 30,  'H': 150, 'N': 210, 'M': 330,
      'p': 15,  'o': 75,  'q': 105, 'W': 165,
      'x': 195, 'V': 255, 'Y': 285, 'A': 345,
    };
    const relativeMap: Record<string, number> = {
      't': 60,   'y': 300,
      'h': 120,  'j': -120,
      '5': 72,   '6': -72,
      '7': 52,   '8': -52,
      '9': -30,
    };

    const angleData: number[] = [];
    for (const ch of pathData) {
      const abs = angleMap[ch];
      if (abs !== undefined) {
        angleData.push(abs);
      } else if (ch === '!') {
        angleData.push(999);
      } else {
        const prev = angleData.length > 0 ? angleData[angleData.length - 1] : 0;
        const rel = relativeMap[ch];
        angleData.push(rel !== undefined ? prev + rel : prev);
      }
    }

    const tiles: any[] = [];
    for (let i = 0; i < angleData.length; i++) {
      tiles.push({
        angle: 180,
        direction: angleData[i],
      });
    }

    (this.levelData as any).tiles = tiles;
    (this.levelData as any).angleData = angleData;
  }

  /**
   * Calculate basic tile positions without PositionTrack
   * This is needed because we skipped ADOFAI-JS's calculateTilePosition()
   */
  private calculateBasicTilePositions(): void {
    const tiles = this.levelData.tiles;
    const angleData = this.levelData.angleData || [];
    const n = tiles ? tiles.length : 0;
    this.tilePositions.ensure(n);
    const compactTiles = isCompactTiles(tiles);

    // Start from (0, 0)
    let currentPos = new Vector2(0, 0);

    // Pre-calculate all angles
    const floats = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      floats[i] = angleData[i] === 999 ? (floats[i - 1] || 0) + 180 : angleData[i];
    }
    // 最后一砖没有下一块：exitAngle 继承上一砖，不能使用文件末尾的
    // 占位 angleData（常见为 0，导致出口恒指向右）。
    if (n > 1) floats[n - 1] = floats[n - 2];

    // Calculate positions
    for (let i = 0; i < n; i++) {
      const angle = floats[i];
      this.tilePositions.x[i] = currentPos.x;
      this.tilePositions.y[i] = currentPos.y;
      // 对象模式：同时保留 tile.position（其余读取点仍在迁移中）
      if (!compactTiles && tiles[i]) tiles[i].position = [currentPos.x, currentPos.y];
      const rad = angle * Math.PI / 180;
      currentPos.x += Math.cos(rad);
      currentPos.y += Math.sin(rad);
    }
  }

  public destroyPlayer(): void {
    this.stopPlay();
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
    }
    this.removeEventListeners();
    this.inputQueue.detach();
    this.inputAttached = false;
    this.judgmentDisplay?.dispose();
    this.judgmentDisplay = null;
    
    // Cleanup video
    if (this.videoElement) {
        this.videoElement.pause();
        this.videoElement.src = "";
        this.videoElement.load();
        this.videoElement.remove();
        this.videoElement = null;
    }
    if (this.videoTexture) {
        this.videoTexture.dispose();
        this.videoTexture = null;
    }
    if (this.videoMesh) {
        this.videoMesh.removeFromParent();
        if (this.videoMesh.geometry) this.videoMesh.geometry.dispose();
        if (this.videoMesh.material instanceof Material) {
            this.videoMesh.material.dispose();
        }
        this.videoMesh = null;
    }

    // Cleanup MoveTrack manager first to reset tiles
    if (this.moveTrackManager) {
      this.moveTrackManager.dispose();
      this.moveTrackManager = null;
    }

    // Cleanup InstancedMeshManager
    if (this.instancedMeshManager) {
      this.instancedMeshManager.dispose();
      this.instancedMeshManager = null;
    }

    // Cleanup Three.js resources
    this.tiles.forEach(mesh => {
        if (mesh.material instanceof Material) {
            mesh.material.dispose();
        }
        mesh.children.length = 0;
    });
    this.tiles.clear();
    this.visibleTiles.clear();
    this.fastTileIndices.clear();
    
    // Dispose geometry cache
    this.geometryCache.forEach(geometry => {
        geometry.dispose();
    });
    this.geometryCache.clear();
    
    for (const planet of this.planetsById) planet?.dispose();
    this.planetsById = new Array(8).fill(null);
    this.planetRed = null;
    this.planetBlue = null;

    this.spatialGrid.clear();

    // Cleanup decoration manager
    if (this.decorationManager) {
      this.decorationManager.dispose();
      this.decorationManager = null;
    }

    if (this.hitsoundManager) {
      this.hitsoundManager.dispose();
    }
    
    if (this.renderTarget) {
      this.renderTarget.dispose();
      this.renderTarget = null;
    }
    if (this.backdropRT) {
      this.backdropRT.dispose();
      this.backdropRT = null;
    }
    if (this.backgroundBaseRT) {
      this.backgroundBaseRT.dispose();
      this.backgroundBaseRT = null;
    }
    if (this.backgroundFinalRT) {
      this.backgroundFinalRT.dispose();
      this.backgroundFinalRT = null;
    }
    if (this.backgroundFilteredRT) {
      this.backgroundFilteredRT.dispose();
      this.backgroundFilteredRT = null;
    }
    this.backgroundBaseScene.clear();
    if (this.blitPass) {
      this.blitPass.dispose();
      this.blitPass = null;
      this.blitCamera = null;
    }
    if (this.filterManager) {
      this.filterManager.dispose();
      this.filterManager = null;
    }
    if (this.bgFilterManager) {
      this.bgFilterManager.dispose();
      this.bgFilterManager = null;
    }
    if (this.bloomEffect) {
      this.bloomEffect.dispose();
          if (this.flashEffect) {
            this.flashEffect.dispose();
            this.flashEffect = null;
          }
      this.bloomEffect = null;
    }
    
    if (this.renderer) {
      if (this.container && this.renderer.domElement && this.renderer.domElement.parentNode === this.container) {
          this.container.removeChild(this.renderer.domElement);
      }
      this.renderer.dispose();
      this.renderer = null as any;
    }
    
    if (this.overlayHUD) {
      this.overlayHUD.dispose();
      this.overlayHUD = null;
    }
    if (this.hitErrorMeter) {
      this.hitErrorMeter.dispose();
      this.hitErrorMeter = null;
    }
    this.disposeHoldRenderers();

    if (this.music) {
      this.music.dispose();
    }
  }
}
