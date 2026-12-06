import { useCallback, useRef, useState } from "react"
import * as ADOFAI from "adofai"
import { Parsers, Structure } from "adofai"
import type { ILevelData } from "@/lib/Player/types"
import { Player } from "@/lib/Player/Player"
import { LargeFileParser } from "@/lib/LargeFileParser"
import { buildHugeLevel } from "@/lib/HugeLevel"
import type { HitsoundSynthStatus } from "@/lib/Player/HitsoundManager"
import JSZip from "jszip"
import { isAdojas, autoLoadAssets as adojasAutoLoadAssets, getLastFileDir } from "@/lib/fs"
import { extractIlybinData, levelFromIlybinBytes } from "@/lib/ilytx/level"
import { parseTar, getTarEntry } from "@/lib/ilytx/tar"
import type { TarEntry } from "@/lib/ilytx/tar"
import { xzCompress, xzCompressMain, xzDecompress } from "@/lib/ilytx/xz"
import { packIlybin } from "@/lib/ilytx/pack"
import { ILYTX_VERSION, MEMBER_LEVEL, MEMBER_MANIFEST } from "@/lib/ilytx/types"
import type { IlytxExportOptions, IlytxManifest } from "@/lib/ilytx/types"

// 类型导入
type ParseProgressEvent = Structure.ParseProgressEvent;

// 使用 StringParser 作为解析器（小文件）
const StringParser = Parsers.StringParser
const parser = new StringParser()

/**
 * 砖数超过该阈值时，上游库自动切换紧凑砖块存储（CompactTileStore）：
 * 百万砖谱面从"每砖一个对象"（数 GB）变为 typed array + 稀疏事件（数百 MB）。
 * 普通谱面仍走对象模式，行为不变。
 */
const COMPACT_TILES_THRESHOLD = 200_000

// 超大文件阈值 - 用于加载进度分段（>90MB 时装饰/打拍音预合成占用更多进度区间）
const VERY_LARGE_FILE_THRESHOLD = 90 * 1024 * 1024 // 90MB

/** Blob 下载（导出统一走这里）。 */
const downloadBlob = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/**
 * Uint8Array → Blob（TS 5.7 的 Uint8Array<ArrayBufferLike> 不能直接当 BlobPart；
 * tar 成员数据实际都是普通 ArrayBuffer 上的视图，这里做收窄）。
 */
const bytesToBlob = (bytes: Uint8Array, type?: string): Blob =>
  new Blob([bytes as unknown as BlobPart], type !== undefined ? { type } : undefined)

/** 按扩展名推 MIME（内置音频重建 Blob 用）。 */const mimeOf = (name: string): string => {
  const ext = (name.split('.').pop() || '').toLowerCase()
  switch (ext) {
    case 'mp3': return 'audio/mpeg'
    case 'ogg': return 'audio/ogg'
    case 'wav': return 'audio/wav'
    case 'm4a': return 'audio/mp4'
    case 'flac': return 'audio/flac'
    default: return 'application/octet-stream'
  }
}

// 获取加载阶段的显示文本
const getStageText = (stage: string, t: (key: string) => string): string => {
  switch (stage) {
    case 'start':
      return t("loading.stage.start")
    case 'pathData':
      return t("loading.stage.pathData")
    case 'angleData':
    case 'parsing_angleData':
      return t("loading.stage.angleData")
    case 'relativeAngle':
      return t("loading.stage.relativeAngle")
    case 'tilePosition':
      return t("loading.stage.tilePosition")
    case 'complete':
      return t("loading.stage.complete")
    case 'scanning':
      return t("loading.preparingLargeFile")
    case 'parsing_settings':
    case 'parsing_actions':
    case 'parsing_decorations':
      return t("loading.parsingLevel")
    default:
      return t("loading.parsingLevel")
  }
}

interface UseFileHandlersProps {
  setIsLoading: (loading: boolean) => void
  setLoadingProgress: (progress: number) => void
  setLoadingStatus: (status: string) => void
  setLoadingWorkers?: (status: HitsoundSynthStatus | null) => void
  setLoadingDetail?: (detail: string) => void
  setAdofaiFile: (file: any) => void
  initializePlayer: (loadedLevel: any) => Player | null
  settings: any
  t: (key: string) => string
  containerRef: React.RefObject<HTMLDivElement>
  previewerRef: React.MutableRefObject<Player | null>
}

export function useFileHandlers({
  setIsLoading,
  setLoadingProgress,
  setLoadingStatus,
  setLoadingWorkers,
  setLoadingDetail,
  setAdofaiFile,
  initializePlayer,
  settings,
  t,
  containerRef,
  previewerRef
}: UseFileHandlersProps) {

  // 加载进度明细（如 "6635/131072"）：节流到 ~12 次/秒、且只在文本变化时 setState，
  // 避免高频 React 重渲染反而拖慢加载。
  const progressDetailRef = useRef<{ last: number; text: string }>({ last: 0, text: '' })
  const updateProgressDetail = (current?: number, total?: number): void => {
    if (typeof current !== 'number' || typeof total !== 'number' || total <= 0) return
    const text = `${current}/${total}`
    if (text === progressDetailRef.current.text) return
    const now = performance.now()
    const done = current >= total
    if (!done && now - progressDetailRef.current.last < 80) return
    progressDetailRef.current.last = now
    progressDetailRef.current.text = text
    setLoadingDetail?.(text)
  }
  const resetProgressDetail = (): void => {
    progressDetailRef.current.text = ''
    progressDetailRef.current.last = 0
    setLoadingDetail?.('')
  }

  // —— 导出内置资源跟踪（.ilytx 弹窗勾选时打包；加载新谱面时清空）——
  const audioBlobRef = useRef<Blob | null>(null)
  const audioNameRef = useRef<string>('song')
  const assetBlobsRef = useRef<Map<string, { blob: Blob; kind: 'decor' | 'bg' }>>(new Map())

  // —— 导出弹窗状态 ——
  const [exportDialogOpen, setExportDialogOpen] = useState(false)
  const [exportInfo, setExportInfo] = useState<{ hasAudio: boolean; assetCount: number } | null>(null)

  // —— ZIP 内多谱面选择 ——
  // 以前按 level/main/backup 优先级自动挑一个；多关卡压缩包会静默加载错谱面。
  // 现在把 zip 内所有 .adofai 列给用户选（只有一个时仍直接加载）。
  const [zipLevelChoices, setZipLevelChoices] = useState<Array<{ path: string; size: number }> | null>(null)
  const zipChoiceResolveRef = useRef<((path: string | null) => void) | null>(null)

  const chooseZipLevel = useCallback((choices: Array<{ path: string; size: number }>): Promise<string | null> => {
    if (choices.length === 0) return Promise.resolve(null)
    if (choices.length === 1) return Promise.resolve(choices[0].path)
    setZipLevelChoices(choices)
    return new Promise<string | null>((resolve) => {
      zipChoiceResolveRef.current = resolve
    })
  }, [])

  const handleZipLevelChoice = useCallback((path: string | null): void => {
    setZipLevelChoices(null)
    const resolve = zipChoiceResolveRef.current
    zipChoiceResolveRef.current = null
    resolve?.(path)
  }, [])

  // 辅助函数：初始化玩家、分帧创建装饰物并合成打拍音
  const initializePlayerWithHitsounds = async (loadedLevel: any, isVeryLargeFile: boolean = false): Promise<void> => {
    const player = initializePlayer(loadedLevel)

    // 装饰物：按"谱面载入方式"设置分帧/异步创建（sync 同步，async/worker 逐帧），并展示进度
    if (player) {
      const decoFrom = isVeryLargeFile ? 85 : 95
      const decoTo = isVeryLargeFile ? 93 : 97
      setLoadingStatus(t("loading.buildingDecorations"))
      let lastPct = -1
      await player.buildDecorationsAsync(settings.loadMethod, (fraction) => {
        // 只在整数百分比变化时刷新 React 状态，避免每帧 setState 触发整页重渲染
        const pct = Math.round(decoFrom + (decoTo - decoFrom) * fraction)
        if (pct !== lastPct) {
          lastPct = pct
          setLoadingProgress(pct)
        }
      })
    }

    // Synthesize hitsounds with progress display
    if (previewerRef.current) {
      const hsFrom = isVeryLargeFile ? 93 : 97
      const hsSpan = isVeryLargeFile ? 6 : 3
      setLoadingProgress(hsFrom)
      setLoadingStatus(t("loading.synthesizingHitsounds"))

      await previewerRef.current.preSynthesizeHitsoundsWithProgress(
        (percent) => {
          setLoadingProgress(hsFrom + (percent / 100) * hsSpan)
        },
        (status) => {
          setLoadingWorkers?.(status)
        }
      )
      setLoadingWorkers?.(null)
    }
  }

  // 大文件加载 - 使用 LargeFileParser 直接从 ArrayBuffer 解析
  /**
   * 大文件：用自制字节级 LargeFileParser 直接解析 ArrayBuffer。
   * 官方 StringParser/ArrayBufferParser 都会把整份数据解码成一个字符串，
   * 超过 V8 字符串上限（约 537M 字符 ≈ 512MB ASCII）的文件（如 611MB 谱面）
   * 必然失败；LargeFileParser 全程按字节扫描、逐对象切片，不建整份字符串。
   * 科学计数法角度（1.17e-38）已修复，不会再丢后方 Twirl。
   */
  const loadLargeFile = async (arrayBuffer: ArrayBuffer, isVeryLargeFile: boolean = false): Promise<void> => {
    console.log('[DEBUG] Using LargeFileParser for large file')
    setLoadingStatus("正在预处理大文件...")
    setLoadingProgress(0)

    try {
      // 创建大文件解析器。angleData 直接写 Float32Array（67M 值谱面下，
      // 旧路径每个数字都要拼一个 JS 字符串再 push 进 number[]）。
      const largeFileParser = new LargeFileParser((stage, percent) => {
        setLoadingStatus(getStageText(stage, t))
        setLoadingProgress(Math.round(percent * 0.8))
      }, { angleDataTyped: true })

      // 解析文件
      const parsedData = largeFileParser.parse(arrayBuffer)
      console.log('[DEBUG] LargeFileParser result:', {
        hasAngleData: !!parsedData.angleData,
        angleDataLength: parsedData.angleData?.length,
        typedAngleData: parsedData.angleData instanceof Float32Array,
        hasSettings: !!parsedData.settings,
        hasActions: !!parsedData.actions,
        actionsLength: parsedData.actions?.length
      })

      // 大物量快速组装：跳过 Level.load()/createTiles 的中间对象与临时数组。
      if (parsedData.angleData instanceof Float32Array && parsedData.angleDataFull) {
        setLoadingProgress(80)
        setLoadingStatus(t("loading.buildingScene"))
        const level = await buildHugeLevel(parsedData, {
          onProgress: (fraction) => setLoadingProgress(80 + Math.round(fraction * 5)),
        })

        setLoadingProgress(85)
        setLoadingStatus(t("loading.buildingScene"))
        await initializePlayerWithHitsounds(level, isVeryLargeFile)
        await adojasAutoLoad(level)

        setLoadingProgress(100)
        window.showNotification?.("success", t("editor.notifications.loadSuccess"))
        setIsLoading(false)
        setLoadingProgress(0)
        setLoadingStatus("")
        return
      }

      // 回退：没有 angleData 的超大文件（例如仅 pathData）
      const level = new ADOFAI.Level(parsedData as any, undefined, { compactTiles: COMPACT_TILES_THRESHOLD })

      // 监听进度事件
      level.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
        setLoadingProgress(80 + Math.round(progressEvent.percent * 0.05))
        setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
      })

      level.on("load", async (loadedLevel: any): Promise<void> => {
        // 计算瓦片位置
        loadedLevel.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
          setLoadingProgress(80 + Math.round(progressEvent.percent * 0.05))
          setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
        })
        // loadedLevel.calculateTilePosition() // Skip - using our own position calculation in PositionTrackManager

        setLoadingProgress(85)
        setLoadingStatus(t("loading.buildingScene"))

        // Initialize player and synthesize hitsounds
        await initializePlayerWithHitsounds(loadedLevel, isVeryLargeFile)
        await adojasAutoLoad(loadedLevel)

        setLoadingProgress(100)
        window.showNotification?.("success", t("editor.notifications.loadSuccess"))
        setIsLoading(false)
        setLoadingProgress(0)
        setLoadingStatus("")
      })

      await level.load()

    } catch (error) {
      console.error('[DEBUG] LargeFileParser error:', error)
      throw error
    }
  }

  // Synchronous loading (blocks UI) - for small files
  const loadSync = (content: string): void => {
    const level = new ADOFAI.Level(content, parser, { compactTiles: COMPACT_TILES_THRESHOLD })

    // 监听进度事件
    level.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
      setLoadingProgress(progressEvent.percent)
      setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
    })

    level.on("load", async (loadedLevel: any): Promise<void> => {
      // 计算瓦片位置时也会触发进度事件
      loadedLevel.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
        setLoadingProgress(progressEvent.percent)
        setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
      })
      // loadedLevel.calculateTilePosition() // Skip - using our own position calculation in PositionTrackManager

      setLoadingProgress(95)
      setLoadingStatus(t("loading.buildingScene"))

      // Initialize player and synthesize hitsounds
      await initializePlayerWithHitsounds(loadedLevel)
      await adojasAutoLoad(loadedLevel)

      setLoadingProgress(100)
      window.showNotification?.("success", t("editor.notifications.loadSuccess"))
      setIsLoading(false)
      setLoadingProgress(0)
      setLoadingStatus("")
    })

    level.load()
  }

  /**
   * ADOJAS 原生模式：关卡加载完成后，自动从文件系统读取引用的音频/视频/装饰。
   */
  const adojasAutoLoad = async (loadedLevel: any): Promise<void> => {
    if (!isAdojas()) return
    const levelDir = getLastFileDir()
    if (!levelDir || !previewerRef.current) return

    console.log('[ADOJAS] Auto-loading assets from:', levelDir)

    await adojasAutoLoadAssets(loadedLevel, levelDir, {
      loadMusic: (url) => {
        try { previewerRef.current?.loadMusic(url) } catch {}
      },
      loadVideo: (url) => {
        try { previewerRef.current?.loadVideo(url) } catch {}
      },
      registerDecorationImage: (name, url, blob, deferLoad) => {
        try { previewerRef.current?.registerDecorationImage?.(name, url, blob, deferLoad) } catch {}
      },
      registerCustomBGImage: (name, url) => {
        try { previewerRef.current?.registerCustomBGImage?.(name, url) } catch {}
      },
      preloadDecorationTextures: async () => {
        try { return (await previewerRef.current?.preloadDecorationTextures?.()) ?? 0 } catch { return 0 }
      },
    })
  }

  // Asynchronous loading (non-blocking)
  const loadAsync = async (content: string): Promise<void> => {
    const level = new ADOFAI.Level(content, parser, { compactTiles: COMPACT_TILES_THRESHOLD })

    // 监听进度事件
    level.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
      setLoadingProgress(progressEvent.percent)
      setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
    })

    level.on("load", async (loadedLevel: any): Promise<void> => {
      // 计算瓦片位置时也会触发进度事件
      loadedLevel.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
        setLoadingProgress(progressEvent.percent)
        setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
      })
      // loadedLevel.calculateTilePosition() // Skip - using our own position calculation in PositionTrackManager

      setLoadingProgress(95)
      setLoadingStatus(t("loading.buildingScene"))

      // Initialize player and synthesize hitsounds
      await initializePlayerWithHitsounds(loadedLevel)
      await adojasAutoLoad(loadedLevel)

      setLoadingProgress(100)
      window.showNotification?.("success", t("editor.notifications.loadSuccess"))
      setIsLoading(false)
      setLoadingProgress(0)
      setLoadingStatus("")
    })

    await level.load()
  }

  // "Worker" 加载方式。
  //
  // 历史上这里把整个已解析 level structured-clone 给 levelLoaderWorker 做
  // precomputeLevelData，再连 levelData 一起 clone 回来 —— 而主线程从未使用该结果
  // （Player 在 initializePlayerWithHitsounds 里全部自算）。对 100 万砖谱面，仅两次
  // 克隆就是几百 MB，UI 还长时间停在 "loading.precomputing"（该 i18n key 甚至不存在）。
  // 现在直接走异步解析路径。
  const loadWithWorker = async (content: string): Promise<void> => {
    console.log('[DEBUG] loadMethod=worker → 直接异步加载（预计算 worker 已移除）')
    return loadAsync(content)
  }

  // ZIP file loading - extract and auto-load level, audio, and decorations
  const loadFromZip = async (arrayBuffer: ArrayBuffer): Promise<void> => {
    setLoadingStatus(t("loading.extractingZip"))
    setLoadingProgress(5)
    resetProgressDetail()

    try {
      const zip = await JSZip.loadAsync(arrayBuffer)
      const files = Object.keys(zip.files)
      console.log('[ZIP] Found files:', files)

      // 列出 zip 内所有 .adofai，让用户选择（只有 1 个时直接进入）。
      const adofaiCandidates = files
        .filter((f) => !zip.files[f]?.dir && f.toLowerCase().endsWith('.adofai'))
        .map((path) => ({
          path,
          size: Number((zip.file(path) as any)?._data?.uncompressedSize) || 0,
        }))
        .sort((a, b) => a.path.localeCompare(b.path))

      if (adofaiCandidates.length === 0) {
        throw new Error('No .adofai file found in ZIP')
      }

      setLoadingStatus(t("loading.chooseLevel"))
      const picked = await chooseZipLevel(adofaiCandidates)
      if (!picked) {
        // 用户取消选择：关闭加载状态，不改变当前谱面。
        setIsLoading(false)
        setLoadingProgress(0)
        setLoadingStatus("")
        return
      }

      const adofaiFile = picked
      console.log('[ZIP] Using adofai file:', adofaiFile)
      setLoadingProgress(10)
      setLoadingStatus(t("loading.parsingLevel"))

      // Extract as bytes: a >90MB adofai must not be decoded into one JS string
      // (V8 max string length; StringParser also builds a 67M-element number[]).
      const adofaiBytes = await zip.file(adofaiFile)?.async('uint8array')
      if (!adofaiBytes) {
        throw new Error('Failed to extract adofai file')
      }
      const isHugeAdofai = adofaiBytes.length > VERY_LARGE_FILE_THRESHOLD

      const finishLoadedLevel = async (loadedLevel: any, isVeryLarge: boolean = false): Promise<void> => {
        loadedLevel.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
          setLoadingProgress(10 + Math.round(progressEvent.percent * 0.5))
          setLoadingStatus(getStageText(progressEvent.stage, t))
      updateProgressDetail(progressEvent.current, progressEvent.total)
        })
        // loadedLevel.calculateTilePosition() // Skip - using our own position calculation in PositionTrackManager

        setLoadingProgress(60)
        setLoadingStatus(t("loading.buildingScene"))

        // Initialize player and synthesize hitsounds
        await initializePlayerWithHitsounds(loadedLevel, isVeryLarge)

        setLoadingProgress(70)

        // Auto-load audio if specified in settings
        const settings = loadedLevel.settings || {}
        const songFilename = settings.songFilename
        if (songFilename) {
          // Try to find the audio file in ZIP
          const audioExtensions = ['.mp3', '.ogg', '.wav', '.m4a', '.flac']
          for (const ext of audioExtensions) {
            const audioFile = files.find(f => {
              const name = f.toLowerCase()
              const songName = songFilename.toLowerCase()
              // Match exact filename or with extension
              return name === songName ||
                name === songName + ext ||
                name.endsWith('/' + songName) ||
                name.endsWith('/' + songName + ext) ||
                // Match just the filename part if songFilename has path
                name.endsWith(songName.split('/').pop()?.toLowerCase() + ext)
            })

            if (audioFile) {
              console.log('[ZIP] Found audio file:', audioFile)
              const audioBlob = await zip.file(audioFile)?.async('blob')
              if (audioBlob && previewerRef.current) {
                const audioUrl = URL.createObjectURL(audioBlob)
                previewerRef.current.loadMusic(audioUrl)
                audioBlobRef.current = audioBlob
                audioNameRef.current = audioFile.split('/').pop() || 'song'
                window.showNotification?.("info", t("editor.notifications.audioAutoLoaded"))
                break
              }
            }
          }
        }

        setLoadingProgress(80)

        // Auto-load decoration images
        // Collect all decoration image filenames from the level
        const decorationImages = new Set<string>()

        // 老格式 AddDecoration 可能把图片名放在 decText（官方 FixDefaultValues
        // 会迁移到 decorationImage）；图片收集也必须同步兼容，否则 ZIP 里图片
        // 永远不会注册，装饰会一直透明。
        const decorImageOf = (dec: any): string => {
          const img = dec?.decorationImage
            || (dec?.eventType === 'AddDecoration' && typeof dec?.decText === 'string' ? dec.decText : '')
          return typeof img === 'string' ? img : ''
        }

        // Check root decorations
        const rootDecorations = loadedLevel.decorations || loadedLevel.__decorations || []
        rootDecorations.forEach((dec: any) => {
          const img = decorImageOf(dec)
          if (img) decorationImages.add(img)
        })

        // Check tile decorations
        const tiles = loadedLevel.tiles
        if (tiles) {
          if (tiles.decorationsByFloor && typeof tiles.decorationsByFloor.forEach === 'function') {
            // 紧凑存储：装饰稀疏 Map
            for (const [, decos] of tiles.decorationsByFloor) {
              for (const dec of decos) {
                const img = decorImageOf(dec)
                if (img) decorationImages.add(img)
              }
            }
          } else {
            tiles.forEach((tile: any) => {
              if (tile.addDecorations) {
                tile.addDecorations.forEach((dec: any) => {
                  const img = decorImageOf(dec)
                  if (img) decorationImages.add(img)
                })
              }
            })
          }
        }

        // MoveDecorations 能在播放中换图（decorationImage）—— 这类图不会出现在
        // decorations 数组里（例：Rainbowanderer 的 1-text-2..5.png）。
        // 漏掉它们 → 换图时找不到图 → 透明兜底 → 表现为"换图后装饰消失"。
        ;(loadedLevel.actions || []).forEach((ev: any) => {
          const img = ev?.decorationImage
          if (typeof img === 'string' && img) decorationImages.add(img)
        })

        console.log('[ZIP] Decoration images needed:', Array.from(decorationImages))

        // Load decoration images from ZIP
        const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']
        let loadedImages = 0

        // 确定性挑选：精确路径 > basename 匹配；同级候选里路径更浅、字典序更小者优先。
        // 否则 a/0.png 与 a/[Dynamic Decoration 1]/0.png 之类同名文件会随机命中。
        const pickZipImage = (imageName: string): string | null => {
          const targetName = imageName.toLowerCase().replace(/\\/g, '/')
          const base = targetName.split('/').pop() || targetName
          let best: string | null = null
          let bestKind = 3
          for (const f of files) {
            if (!imageExtensions.some(ext => f.toLowerCase().endsWith(ext))) continue
            const n = f.toLowerCase()
            const kind =
              (n === targetName || n === targetName + extOf(n) ||
                n.endsWith('/' + targetName) || n.endsWith('/' + targetName + extOf(n))) ? 0 :
              (n === base || n === base + extOf(n) ||
                n.endsWith('/' + base) || n.endsWith('/' + base + extOf(n))) ? 1 : 3
            if (kind > bestKind) continue
            const depth = n.split('/').length
            const curDepth = best ? best.toLowerCase().split('/').length : Infinity
            if (kind < bestKind || depth < curDepth || (depth === curDepth && n < best!.toLowerCase())) {
              best = f
              bestKind = kind
            }
          }
          // extOf: 候选文件自身的扩展名（保持原逻辑"引用可缺扩展名"的宽松性）
          function extOf(cand: string): string {
            const m = cand.match(/\.[a-z0-9]+$/)
            return m ? m[0] : ''
          }
          return best
        }

        for (const imageName of decorationImages) {
          const imageFile = pickZipImage(imageName)
          if (imageFile) {
            console.log('[ZIP] Found decoration image:', imageFile)
            const imageBlob = await zip.file(imageFile)?.async('blob')
            if (imageBlob && previewerRef.current?.registerDecorationImage) {
              const imageUrl = URL.createObjectURL(imageBlob)
              // 同时注册：ZIP 内完整路径（嵌套文件夹精确命中）+ JSON 引用名（basename 兜底）
              // ZIP 批量注册先 deferLoad，等所有资产注册完毕后由 preloadDecorationTextures 统一受控解码。
              previewerRef.current.registerDecorationImage(imageFile, imageUrl, imageBlob, true)
              if (imageName !== imageFile) {
                previewerRef.current.registerDecorationImage(imageName, imageUrl, imageBlob, true)
              }
              assetBlobsRef.current.set(imageName, { blob: imageBlob, kind: 'decor' })
              loadedImages++
            }
          }
        }

        // Preload decoration textures
        if (loadedImages > 0 && previewerRef.current?.preloadDecorationTextures) {
          setLoadingStatus(t("loading.preloadingTextures"))
          await previewerRef.current.preloadDecorationTextures()
          window.showNotification?.("info", `${t("editor.notifications.decorationsAutoLoaded").replace("{count}", String(loadedImages))}`)
        }

        // Auto-load custom background images from settings and SetCustomBG events
        const bgImages = new Set<string>()

        // Check level settings for bgImage
        const bgImage = settings.bgImage
        if (bgImage) {
          bgImages.add(bgImage)
        }

        // 自定义背景：事件是 CustomBackground（字段 bgImage）；兼容旧的 SetCustomBG/image
        const actions = loadedLevel.actions || []
        actions.forEach((action: any) => {
          if (action.eventType === 'CustomBackground' || action.eventType === 'SetCustomBG') {
            const img = action.bgImage || action.image
            if (img) bgImages.add(img)
          }
        })

        console.log('[ZIP] Custom BG images needed:', Array.from(bgImages))

        // Load custom background images from ZIP
        for (const bgImageName of bgImages) {
          for (const ext of imageExtensions) {
            const imageFile = files.find(f => {
              const name = f.toLowerCase()
              const targetName = bgImageName.toLowerCase()
              return name === targetName ||
                name === targetName + ext ||
                name.endsWith('/' + targetName) ||
                name.endsWith('/' + targetName + ext) ||
                name.endsWith('/' + bgImageName.split('/').pop()?.toLowerCase() + ext) ||
                name.endsWith(bgImageName.split('/').pop()?.toLowerCase() + ext)
            })

            if (imageFile) {
              console.log('[ZIP] Found custom BG image:', imageFile)
              const imageBlob = await zip.file(imageFile)?.async('blob')
              if (imageBlob && previewerRef.current?.registerCustomBGImage) {
                const imageUrl = URL.createObjectURL(imageBlob)
                const filename = bgImageName.split('/').pop() || bgImageName
                previewerRef.current.registerCustomBGImage(filename, imageUrl)
                assetBlobsRef.current.set(filename, { blob: imageBlob, kind: 'bg' })
              }
              break
            }
          }
        }

        setLoadingProgress(100)
        window.showNotification?.("success", t("editor.notifications.zipLoadSuccess"))
        setIsLoading(false)
        setLoadingProgress(0)
        setLoadingStatus("")
      }

      if (isHugeAdofai) {
        // 大物量 ZIP：typed 字节解析 + 紧凑 Level 直接组装，完全不经过
        // JS 字符串 / StringParser / Level.load()。
        const hugeParser = new LargeFileParser((stage, percent) => {
          setLoadingStatus(getStageText(stage, t))
          setLoadingProgress(10 + Math.round(percent * 0.45))
        }, { angleDataTyped: true })
        const parsed = hugeParser.parse(
          (adofaiBytes.byteOffset === 0 && adofaiBytes.byteLength === adofaiBytes.buffer.byteLength
            ? adofaiBytes.buffer
            : adofaiBytes.slice().buffer) as ArrayBuffer,
        )
        if (!(parsed.angleData instanceof Float32Array) || !parsed.angleDataFull) {
          throw new Error('Large adofai has no angleData (pathData-only huge levels are not supported yet)')
        }
        setLoadingProgress(56)
        setLoadingStatus(t("loading.buildingScene"))
        const hugeLevel = await buildHugeLevel(parsed, {
          onProgress: (fraction) => setLoadingProgress(56 + Math.round(fraction * 4)),
        })
        await finishLoadedLevel(hugeLevel, true)
        return
      }

      const adofaiContent = new TextDecoder('utf-8').decode(adofaiBytes)
      const level = new ADOFAI.Level(adofaiContent, parser, { compactTiles: COMPACT_TILES_THRESHOLD })
      level.on("parse:progress", (progressEvent: ParseProgressEvent): void => {
        setLoadingProgress(10 + Math.round(progressEvent.percent * 0.5))
        setLoadingStatus(getStageText(progressEvent.stage, t))
        updateProgressDetail(progressEvent.current, progressEvent.total)
      })
      level.on("load", (loadedLevel: any) => { void finishLoadedLevel(loadedLevel, false) })
      await level.load()

    } catch (error) {
      console.error('[ZIP] Loading error:', error)
      window.showNotification?.("error", `${t("editor.notifications.zipLoadError")}: ${error}`)
      setIsLoading(false)
      setLoadingProgress(0)
      setLoadingStatus("")
    }
  }

  /**
   * .ilytx 加载：xz 解压 → tar 拆包 → ilybin 直接组装 Level。
   *
   * 相比 .adofai 路径省掉：整份 JSON 字节扫描/字符串解码、createTiles 相对角度
   * 状态机、Twirl 剥离 —— 反序列化是 typed array 的 memcpy（677 万砖 ≈ 250ms）。
   * 内置音频/装饰图按 manifest 成员自动挂载（与 ZIP 路径行为一致）。
   */
  const loadFromIlytx = async (arrayBuffer: ArrayBuffer): Promise<void> => {
    setLoadingStatus(t("loading.decompressingIlytx"))
    setLoadingProgress(3)
    resetProgressDetail()

    try {
      const tarBytes = await xzDecompress(new Uint8Array(arrayBuffer))
      setLoadingProgress(35)
      setLoadingStatus(t("loading.parsingLevel"))

      const members = parseTar(tarBytes)
      const levelBytes = getTarEntry(members, MEMBER_LEVEL)
      if (!levelBytes) throw new Error(`missing ${MEMBER_LEVEL}`)

      let manifest: IlytxManifest | null = null
      const manifestBytes = getTarEntry(members, MEMBER_MANIFEST)
      if (manifestBytes) {
        manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as IlytxManifest
        if (manifest.version > ILYTX_VERSION) {
          throw new Error(`unsupported ilytx version ${manifest.version} (app supports <= ${ILYTX_VERSION})`)
        }
      }
      console.log('[ilytx] members:', members.map(m => m.name), 'manifest:', manifest)

      setLoadingProgress(45)
      const level = levelFromIlybinBytes(levelBytes)
      setLoadingStatus(t("loading.buildingScene"))
      setLoadingProgress(60)

      // 初始化玩家 + 分帧装饰 + 打拍音预合成（与 .adofai 路径一致）
      const isBigLevel = (level.tiles?.length ?? 0) > COMPACT_TILES_THRESHOLD
      await initializePlayerWithHitsounds(level, isBigLevel)
      setLoadingProgress(85)

      // 内置音频
      const audioEntry = members.find(m => m.name.startsWith('audio/'))
      if (audioEntry && previewerRef.current) {
        const blob = bytesToBlob(audioEntry.data, mimeOf(audioEntry.name))
        audioBlobRef.current = blob
        audioNameRef.current = audioEntry.name.slice(audioEntry.name.indexOf('/') + 1)
        previewerRef.current.loadMusic(URL.createObjectURL(blob))
        window.showNotification?.("info", t("editor.notifications.audioAutoLoaded"))
      }

      // 内置装饰/背景图（成员名 = 级别引用名，注册即可命中）
      let registered = 0
      for (const m of members) {
        if (m.name.startsWith('decor/')) {
          const name = m.name.slice('decor/'.length)
          const blob = bytesToBlob(m.data)
          const url = URL.createObjectURL(blob)
          previewerRef.current?.registerDecorationImage?.(name, url, blob, true)
          assetBlobsRef.current.set(name, { blob, kind: 'decor' })
          registered++
        } else if (m.name.startsWith('bg/')) {
          const name = m.name.slice('bg/'.length)
          const blob = bytesToBlob(m.data)
          const url = URL.createObjectURL(blob)
          previewerRef.current?.registerCustomBGImage?.(name, url)
          assetBlobsRef.current.set(name, { blob, kind: 'bg' })
          registered++
        }
      }
      if (registered > 0 && previewerRef.current?.preloadDecorationTextures) {
        setLoadingStatus(t("loading.preloadingTextures"))
        await previewerRef.current.preloadDecorationTextures()
      }

      setLoadingProgress(100)
      window.showNotification?.("success", t("editor.notifications.ilytxLoadSuccess"))
      setIsLoading(false)
      setLoadingProgress(0)
      setLoadingStatus("")
    } catch (error) {
      console.error('[ilytx] Loading error:', error)
      window.showNotification?.("error", `${t("editor.notifications.ilytxLoadError")}: ${error}`)
      setIsLoading(false)
      setLoadingProgress(0)
      setLoadingStatus("")
    }
  }

  // 文件加载处理
  const handleFileLoad = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const file = event.target.files?.[0]
      if (!file) return

      setIsLoading(true)
      setLoadingProgress(0)
      setLoadingStatus(t("loading.parsingLevel"))
      resetProgressDetail()

      const reader = new FileReader()

      reader.onload = async (e): Promise<void> => {
        try {
          console.log('[DEBUG] File loaded, starting parse...')

          // Get ArrayBuffer directly
          const arrayBuffer = e.target?.result as ArrayBuffer
          const fileSize = arrayBuffer?.byteLength || 0
          console.log('[DEBUG] ArrayBuffer size:', fileSize)

          // 换谱面 → 清空上一份谱面的内置资源跟踪（音频/装饰图）
          audioBlobRef.current = null
          assetBlobsRef.current.clear()

          const fileName = file.name.toLowerCase()

          // Check if file is .ilytx (binary container: xz(tar(ilybin + assets)))
          if (fileName.endsWith('.ilytx')) {
            console.log('[DEBUG] Detected .ilytx file')
            await loadFromIlytx(arrayBuffer)
            return
          }

          const isZip = fileName.endsWith('.zip') ||
            file.type === 'application/zip' ||
            file.type === 'application/x-zip-compressed' ||
            file.type === 'application/x-zip'

          if (isZip) {
            console.log('[DEBUG] Detected ZIP file')
            await loadFromZip(arrayBuffer)
            return
          }

          // 判断是否为超大文件 (>90MB)：仅用于进度分段
          const isVeryLargeFile = fileSize > VERY_LARGE_FILE_THRESHOLD
          console.log('[DEBUG] Is very large file:', isVeryLargeFile, '(threshold:', VERY_LARGE_FILE_THRESHOLD, ')')

          // 大文件：走自制字节级 LargeFileParser（不整份解码成字符串；
          // 611MB 这类超过 V8 字符串上限 ~537M 字符的谱面，官方 String/ArrayBufferParser
          // 都会在 TextDecoder.decode 时直接失败）。科学计数法角度丢失已修复。
          if (isVeryLargeFile) {
            console.log('[DEBUG] Using LargeFileParser')
            await loadLargeFile(arrayBuffer, true)
            return
          }

          // 小文件：转换为字符串后走 StringParser
          const content = new TextDecoder('utf-8').decode(arrayBuffer)
          console.log('[DEBUG] Content length:', content?.length)

          // Choose loading method based on settings
          if (settings.loadMethod === 'worker') {
            console.log('[DEBUG] Using worker loading')
            await loadWithWorker(content)
          } else if (settings.loadMethod === 'async') {
            console.log('[DEBUG] Using async loading')
            await loadAsync(content)
          } else {
            console.log('[DEBUG] Using sync loading')
            loadSync(content)
          }
        } catch (error) {
          console.error('[DEBUG] Loading error:', error)
          window.showNotification?.("error", t("editor.notifications.loadError"))
          console.error(error)
          setIsLoading(false)
          setLoadingProgress(0)
          setLoadingStatus("")
        }
      }

      reader.onerror = (): void => {
        window.showNotification?.("error", t("editor.notifications.fileReadError"))
        setIsLoading(false)
        setLoadingProgress(0)
        setLoadingStatus("")
      }

      // Always use readAsArrayBuffer
      reader.readAsArrayBuffer(file)
    },
    [t, settings, initializePlayer, setIsLoading, setLoadingProgress, setLoadingStatus]
  )

  // 音频加载处理
  const handleAudioLoad = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const file = event.target.files?.[0]
      if (!file) return

      const url = URL.createObjectURL(file)

      if (previewerRef.current) {
        previewerRef.current.loadMusic(url)
        audioBlobRef.current = file
        audioNameRef.current = file.name
        window.showNotification?.("success", "Audio loaded successfully")
      } else {
        window.showNotification?.("warning", "Please load a level first")
      }
    },
    [previewerRef]
  )

  // 视频加载处理
  const handleVideoLoad = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const file = event.target.files?.[0]
      if (!file) return

      const url = URL.createObjectURL(file)

      if (previewerRef.current) {
        previewerRef.current.loadVideo(url)
        window.showNotification?.("success", "Video loaded successfully")
      } else {
        window.showNotification?.("warning", "Please load a level first")
      }
    },
    [previewerRef]
  )

  // 装饰图片加载处理（支持多选）
  const handleDecorationLoad = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const files = event.target.files
      if (!files || files.length === 0) return

      if (!previewerRef.current) {
        window.showNotification?.("warning", "Please load a level first")
        return
      }

      // Register each decoration image
      const loadedFiles: string[] = []
      for (let i = 0; i < files.length; i++) {
        const file = files[i]
        const url = URL.createObjectURL(file)
        // 文件夹上传时用相对路径作 key，避免不同子目录的同名文件互相覆盖
        const relPath = (file as any).webkitRelativePath as string | undefined
        const filename = (relPath && relPath.length > 0) ? relPath : file.name

        // Register with decoration manager
        if (previewerRef.current.registerDecorationImage) {
          previewerRef.current.registerDecorationImage(filename, url, file, true)
          loadedFiles.push(filename)
          assetBlobsRef.current.set(filename, { blob: file, kind: 'decor' })
        }
      }

      if (loadedFiles.length > 0) {
        // Preload textures asynchronously
        if (previewerRef.current.preloadDecorationTextures) {
          previewerRef.current.preloadDecorationTextures().then((count) => {
            window.showNotification?.("success", `Loaded ${loadedFiles.length} decoration image(s), ${count} textures preloaded`)
          })
        } else {
          window.showNotification?.("success", `Loaded ${loadedFiles.length} decoration image(s)`)
        }
      }
    },
    [previewerRef]
  )

  // 背景图片加载处理
  const handleBGImageLoad = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>): void => {
      const files = event.target.files
      if (!files || files.length === 0) return

      if (!previewerRef.current) {
        window.showNotification?.("warning", "Please load a level first")
        return
      }

      // Register each background image
      const loadedFiles: string[] = []
      for (let i = 0; i < files.length; i++) {
        const file = files[i]
        const url = URL.createObjectURL(file)
        const filename = file.name

        // Register with player for SetCustomBG events
        if (previewerRef.current.registerCustomBGImage) {
          previewerRef.current.registerCustomBGImage(filename, url)
          loadedFiles.push(filename)
          assetBlobsRef.current.set(filename, { blob: file, kind: 'bg' })
        }
      }

      if (loadedFiles.length > 0) {
        window.showNotification?.("success", `Loaded ${loadedFiles.length} background image(s): ${loadedFiles.join(', ')}`)
      }
    },
    [previewerRef]
  )

  // —— 导出：打开导出弹窗（格式 / 内置音频 / 内置装饰图 / xz 等级）——
  const handleExport = useCallback((): void => {
    const level = (previewerRef.current as unknown as { levelData?: unknown } | null)?.levelData
    if (!previewerRef.current || !level) {
      window.showNotification?.("error", t("editor.notifications.noFileToExport"))
      return
    }
    setExportInfo({
      hasAudio: !!audioBlobRef.current,
      assetCount: assetBlobsRef.current.size,
    })
    setExportDialogOpen(true)
  }, [t, previewerRef])

  const handleExportCancel = useCallback((): void => {
    setExportDialogOpen(false)
  }, [])

  const handleExportConfirm = useCallback(
    async (opts: IlytxExportOptions): Promise<void> => {
      setExportDialogOpen(false)
      const level = (previewerRef.current as unknown as { levelData?: any } | null)?.levelData
      if (!level) {
        window.showNotification?.("error", t("editor.notifications.noFileToExport"))
        return
      }

      setIsLoading(true)
      setLoadingProgress(0)
      setLoadingStatus("")
      resetProgressDetail()

      try {
        // 文件名：songFilename/song 去扩展名与路径，兜底 "level"
        const rawName = String(level.settings?.songFilename || level.settings?.song || 'level')
        const base = (rawName.split('/').pop() || 'level').replace(/\.[a-z0-9]+$/i, '') || 'level'

        if (opts.format === 'adofai') {
          // 库自身的文本导出（原先的 JSON.stringify(levelData) 是坏的：typed array/Map 序列化后不可用）
          setLoadingStatus(t("loading.exportingAdofai"))
          setLoadingProgress(30)
          const text = level.export('string') as string
          setLoadingProgress(90)
          downloadBlob(new Blob([text], { type: 'application/json' }), `${base}.adofai`)
        } else {
          // 1) 主线程只做轻量提取（Level 对象无法克隆进 worker）
          setLoadingStatus(t("loading.encodingIlybin"))
          const extracted = extractIlybinData(level)

          const enc = new TextEncoder()
          const manifest: IlytxManifest = {
            format: 'ilytx',
            version: ILYTX_VERSION,
            generator: 'adojas',
            created: Date.now(),
            tileCount: level.tiles?.length ?? 0,
            songFilename: level.settings?.songFilename,
            decor: [],
            bg: [],
          }

          let tar: Uint8Array
          let viaWorker: boolean
          {
            // 2) 编码 + tar 打包：优先 worker（677 万砖的 varint 编码与百 MB 级
            //    memcpy 在主线程会把 UI 卡死）；worker 不可用（file://、CSP、
            //    旧浏览器）时 packIlybin 自动回退主线程 —— 导出始终可用。
            //    entries 在块尾出作用域，音频/图片大 buffer 随即可回收。
            const entries: TarEntry[] = []
            if (opts.embedAudio && audioBlobRef.current) {
              const name = audioNameRef.current || 'song'
              entries.push({ name: `audio/${name}`, data: new Uint8Array(await audioBlobRef.current.arrayBuffer()) })
              manifest.audio = name
            }
            if (opts.embedDecor) {
              for (const [name, entry] of assetBlobsRef.current) {
                const buf = new Uint8Array(await entry.blob.arrayBuffer())
                if (entry.kind === 'bg') {
                  entries.push({ name: `bg/${name}`, data: buf })
                  manifest.bg.push(name)
                } else {
                  entries.push({ name: `decor/${name}`, data: buf })
                  manifest.decor.push(name)
                }
              }
            }
            entries.unshift({ name: MEMBER_MANIFEST, data: enc.encode(JSON.stringify(manifest)) })

            const packed = await packIlybin(extracted, entries)
            tar = packed.tar
            viaWorker = packed.viaWorker
          }
          setLoadingProgress(20)

          // 3) xz 压缩：worker 池并行；进度节流（大谱面每次 setState 都是整页
          //    重渲染，逐块上报会把主线程淹掉）。worker 不可用/中途出错 →
          //    主线程分块压缩（每块让出事件循环），两条路都保证导出跑完。
          setLoadingStatus(t("loading.compressingIlytx"))
          let lastPct = 20
          let lastUi = 0
          const onXzProgress = (done: number, totalChunks: number): void => {
            const pct = 20 + Math.round((done / totalChunks) * 75)
            if (pct === lastPct) return
            const now = performance.now()
            if (pct < 95 && now - lastUi < 300) return
            lastPct = pct
            lastUi = now
            setLoadingProgress(pct)
            updateProgressDetail(done, totalChunks)
          }
          const compressOpts = { level: opts.xzLevel, onProgress: onXzProgress }
          let xz: Uint8Array | null = null
          if (viaWorker) {
            try {
              xz = await xzCompress(tar, compressOpts)
            } catch (err) {
              console.warn('[ilytx] xz worker pool failed, falling back to main thread:', err)
            }
          }
          if (!xz) xz = await xzCompressMain(tar, compressOpts)
          downloadBlob(bytesToBlob(xz, 'application/x-ilytx'), `${base}.ilytx`)
        }

        setLoadingProgress(100)
        window.showNotification?.("success", t("editor.notifications.exportSuccess"))
      } catch (error) {
        console.error('[export] error:', error)
        window.showNotification?.("error", `${t("editor.notifications.exportError")}: ${error}`)
      } finally {
        setIsLoading(false)
        setLoadingProgress(0)
        setLoadingStatus("")
        resetProgressDetail()
      }
    },
    [t, previewerRef, setIsLoading, setLoadingProgress, setLoadingStatus]
  )

  return {
    handleFileLoad,
    handleAudioLoad,
    handleVideoLoad,
    handleDecorationLoad,
    handleBGImageLoad,
    handleExport,
    handleExportCancel,
    handleExportConfirm,
    exportDialogOpen,
    exportInfo,
    zipLevelChoices,
    handleZipLevelChoice
  }
}
