/**
 * DecorationTextures — 装饰纹理仓。
 *
 * 目标是消灭"装饰因为贴图问题而随机消失/串图/永久不可见"这一整类 bug：
 *
 *   1. **兜底纹理**：图缺失/加载失败 → 用一张显眼的 NotFound 贴图（紫黑格）顶上，
 *      而不是让装饰永久不可见（看不见就没法排查，还会整批消失）。
 *   2. **代次 generation**：clear()/reset 之后，旧的一次异步加载回调会被丢弃，
 *      不会把上一关的纹理糊到新一关的装饰上。
 *   3. **等待者列表**：同一张图多个装饰共用一次加载，加载完成后各自回调
 *      （调用方再用自己的请求号判断是否过期）。
 *   4. **限并发**：装饰艺术图常达 4k~8k²，必须限制同时解码数量，否则 OOM。
 */
import { CanvasTexture, LinearFilter, LinearMipMapLinearFilter, SRGBColorSpace, Texture } from 'three';
import { loadCompressedTexture } from './TextureCompress';

type Waiter = (tex: Texture) => void;

export class DecorationTextureStore {
    private cache: Map<string, Texture> = new Map();
    private waiters: Map<string, Waiter[]> = new Map();
    private loading: Set<string> = new Set();
    private failed: Set<string> = new Set();
    private queue: { name: string; url: string; blob?: Blob }[] = [];
    /** 失败重试计数、原始 URL 与直传 Blob（避免 blob: fetch 偶发失败永久钉成紫黑占位）。 */
    private retries: Map<string, number> = new Map();
    private urls: Map<string, string> = new Map();
    private blobs: Map<string, Blob> = new Map();
    private static readonly MAX_RETRIES = 2;
    private active = 0;
    private retrying = 0;
    private generation = 0;
    private notFoundTex: Texture | null = null;
    private transparentTex: Texture | null = null;
    private placeholderTex: Texture | null = null;

    private static readonly MAX_CONCURRENT = 4;
    /** 装饰纹理最大边长（见 TextureCompress：超限图必须缩到该值再上传）。 */
    public static readonly MAX_DIMENSION = 2048;

    /**
     * 解码后装饰纹理的**总显存预算**。一张边长 D 的 RGBA 纹理 = D²×4 字节；
     * 387 张 2048² 就是 ~2.0GB —— 浏览器会直接丢 WebGL 上下文
     * （症状：canvas 卡死但 React 页面仍流畅）。这里按本关唯一图片数自适应下调。
     *
     * 代价是**画质**：降采样会让高对比剪影的边缘出现明显锯齿（1.71 倍的台阶）。
     * 所以预算取 1GB（尽量保画质），并把下限设在 768 —— 再低锯齿就非常明显了。
     * 图少时（≤ 约 60 张）根本不会触发缩放，保持 2048 原尺寸。
     */
    private static readonly MEMORY_BUDGET_BYTES = 1024 * 1024 * 1024;
    private static readonly MIN_DIMENSION = 768;
    private maxDimension: number = DecorationTextureStore.MAX_DIMENSION;

    /**
     * 按本关**唯一图片数**自适应最大边长（须在首次加载前调用）。
     * 例：387 张 → 每张 ~2.6MB → 边长 ~810 → 对齐 768，总显存 ~0.9GB。
     */
    public setTextureBudget(uniqueImageCount: number): number {
        const count = Math.max(1, uniqueImageCount);
        const perImageBytes = DecorationTextureStore.MEMORY_BUDGET_BYTES / count;
        const rawDim = Math.floor(Math.sqrt(Math.max(1, perImageBytes) / 4));
        const snapped = Math.max(DecorationTextureStore.MIN_DIMENSION, Math.min(
            DecorationTextureStore.MAX_DIMENSION,
            Math.floor(rawDim / 64) * 64,
        ));
        this.maxDimension = snapped;
        return snapped;
    }

    /** 当前生效的最大边长。 */
    public get maxDim(): number { return this.maxDimension; }

    /** 已缓存（含兜底）的纹理；未加载完返回 undefined。 */
    public get(name: string): Texture | undefined {
        return this.cache.get(name);
    }

    public has(name: string): boolean { return this.cache.has(name); }
    /** 已真正加载成功（不是兜底）的纹理数量。 */
    public get loadedCount(): number {
        let n = 0;
        for (const k of this.cache.keys()) if (!this.failed.has(k)) n++;
        return n;
    }
    public get pendingCount(): number { return this.queue.length + this.active + this.retrying; }

    /** 各装饰通用的"无贴图"占位（全透明，用于未导入美术的装饰）。 */
    public get transparent(): Texture {
        if (!this.transparentTex) {
            const canvas = document.createElement('canvas');
            canvas.width = 2; canvas.height = 2;
            this.transparentTex = new CanvasTexture(canvas);
            this.transparentTex.colorSpace = SRGBColorSpace;
        }
        return this.transparentTex;
    }

    /** 纯色装饰（无贴图但走 backdrop 之类）用的 1x1 白纹理。 */
    public get placeholder(): Texture {
        if (!this.placeholderTex) {
            const canvas = document.createElement('canvas');
            canvas.width = 1; canvas.height = 1;
            const ctx = canvas.getContext('2d');
            if (ctx) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 1, 1); }
            this.placeholderTex = new CanvasTexture(canvas);
            this.placeholderTex.colorSpace = SRGBColorSpace;
        }
        return this.placeholderTex;
    }

    /** 加载失败时的兜底贴图：明显不正常，方便一眼看出是哪张图没加载成功。 */
    public get notFound(): Texture {
        if (!this.notFoundTex) {
            const S = 32;
            const canvas = document.createElement('canvas');
            canvas.width = S; canvas.height = S;
            const ctx = canvas.getContext('2d');
            if (ctx) {
                ctx.fillStyle = '#ff00ff';
                ctx.fillRect(0, 0, S, S);
                ctx.fillStyle = '#000000';
                ctx.fillRect(0, 0, S / 2, S / 2);
                ctx.fillRect(S / 2, S / 2, S / 2, S / 2);
            }
            this.notFoundTex = new CanvasTexture(canvas);
            this.notFoundTex.colorSpace = SRGBColorSpace;
        }
        return this.notFoundTex;
    }

    /**
     * 请求一张装饰纹理。
     * - 已缓存 → 立刻回调（同步）。
     * - 缺少 url 或之前失败过 → 回调 NotFound 兜底（装饰仍然可见）。
     * - 否则入队（限并发），加载完成后回调；失败回调 NotFound。
     * `onLoad` 可能在本次调用中同步触发，调用方自行处理即可。
     */
    public request(name: string, url: string | undefined, onLoad: Waiter, blob?: Blob): void {
        const cached = this.cache.get(name);
        if (cached) { onLoad(cached); return; }
        if (!url || this.failed.has(name)) { onLoad(this.notFound); return; }

        let list = this.waiters.get(name);
        if (!list) { list = []; this.waiters.set(name, list); }
        list.push(onLoad);
        this.urls.set(name, url);
        if (blob) this.blobs.set(name, blob);

        if (!this.loading.has(name)) {
            this.queue.push({ name, url, blob: blob ?? this.blobs.get(name) });
            this.pump();
        }
    }

    /** 直接放入一张已就绪的纹理（如文本 canvas 纹理）。 */
    public set(name: string, tex: Texture): void {
        this.cache.set(name, tex);
    }

    /** 让某张图及其变体键失效（重新导入/覆盖同名图时用），下次 request 会重新加载。 */
    public invalidate(name: string): void {
        const prefix = name + '|';
        for (const k of Array.from(this.cache.keys())) {
            if (k === name || k.startsWith(prefix)) {
                const old = this.cache.get(k);
                // 兜底纹理是共享的，不能 dispose
                if (old && old !== this.notFoundTex && old !== this.transparentTex && old !== this.placeholderTex) old.dispose();
                this.cache.delete(k);
            }
        }
        for (const k of Array.from(this.failed)) {
            if (k === name || k.startsWith(prefix)) this.failed.delete(k);
        }
        for (const k of Array.from(this.retries.keys())) {
            if (k === name || k.startsWith(prefix)) this.retries.delete(k);
        }
        for (const k of Array.from(this.urls.keys())) {
            if (k === name || k.startsWith(prefix)) this.urls.delete(k);
        }
        for (const k of Array.from(this.blobs.keys())) {
            if (k === name || k.startsWith(prefix)) this.blobs.delete(k);
        }
    }

    /** 新一关/重置：丢弃进行中的回调，清掉全部缓存。 */
    public clear(): void {
        this.generation++;
        this.queue.length = 0;
        this.waiters.clear();
        this.loading.clear();
        this.failed.clear();
        this.retries.clear();
        this.urls.clear();
        this.blobs.clear();
        this.retrying = 0;
        for (const tex of this.cache.values()) {
            if (tex !== this.notFoundTex && tex !== this.transparentTex && tex !== this.placeholderTex) tex.dispose();
        }
        this.cache.clear();
    }

    public dispose(): void {
        this.clear();
        this.notFoundTex?.dispose(); this.notFoundTex = null;
        this.transparentTex?.dispose(); this.transparentTex = null;
        this.placeholderTex?.dispose(); this.placeholderTex = null;
    }

    private pump(): void {
        while (this.active < DecorationTextureStore.MAX_CONCURRENT && this.queue.length > 0) {
            const job = this.queue.shift()!;
            if (this.cache.has(job.name) || this.loading.has(job.name)) continue;
            this.loading.add(job.name);
            this.active++;
            const gen = this.generation;
            loadCompressedTexture(job.url, this.maxDimension, job.blob ?? this.blobs.get(job.name))
                .then(tex => this.finish(job.name, tex, gen))
                .catch(err => {
                    console.warn('[Decoration] texture load failed:', job.name, err);
                    this.finish(job.name, null, gen);
                });
        }
    }

    private finish(name: string, tex: Texture | null, gen: number): void {
        this.loading.delete(name);
        this.active--;
        // 已经 clear()/重置过 → 丢弃这次结果（不能把上一关的纹理带进来）
        if (gen !== this.generation) {
            if (tex && tex !== this.notFoundTex && tex !== this.transparentTex && tex !== this.placeholderTex) {
                tex.dispose();
            }
            this.pump();
            return;
        }

        if (!tex) {
            const attempt = this.retries.get(name) ?? 0;
            if (attempt < DecorationTextureStore.MAX_RETRIES) {
                this.retries.set(name, attempt + 1);
                this.retrying++;
                setTimeout(() => {
                    this.retrying = Math.max(0, this.retrying - 1);
                    if (gen !== this.generation || this.cache.has(name) || this.loading.has(name)) return;
                    const u = this.urls.get(name);
                    if (u) {
                        this.queue.push({ name, url: u, blob: this.blobs.get(name) });
                        this.pump();
                    } else {
                        this.finish(name, null, gen);
                    }
                }, 150 * (attempt + 1));
                this.pump();
                return;
            }
            this.retries.delete(name);
            this.failed.add(name);
        } else {
            this.retries.delete(name);
            this.failed.delete(name);
        }

        const out = tex ?? this.notFound;
        this.cache.set(name, out);

        const list = this.waiters.get(name);
        this.waiters.delete(name);
        if (list) for (const w of list) w(out);
        this.pump();
    }
}
