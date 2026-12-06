import {
  Blending,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MultiplyBlending,
  NormalBlending,
  Object3D,
  PlaneGeometry,
  ShaderMaterial,
  SRGBColorSpace,
  Texture,
} from 'three'
import { isFieldEnabled } from './EventUtils'

export interface ParticleGradientKey { time: number; alpha: number }
export interface ParticleColorKey { time: number; color: string }
export interface ParticleGradient { mode?: string; alphaKeys: ParticleGradientKey[]; colorKeys: ParticleColorKey[] }
export interface ParticleColorConfig {
  color1?: string
  color2?: string
  gradient1?: ParticleGradient
  gradient2?: ParticleGradient
  mode?: string
}
export interface ParticleConfig {
  decorationImage: string
  scale: [number, number]
  shapeType: string
  shapeRadius: number
  arc: number
  arcMode: string
  emissionRate: [number, number]
  particleLifetime: [number, number]
  particleSize: [number, number]
  velocity: [[number, number], [number, number]]
  velocityLimitOverLifetime: [number, number]
  sizeOverLifetime: [number, number]
  color?: string | ParticleColorConfig
  colorOverLifetime?: ParticleColorConfig
  colorOverLifetimeEnabled?: boolean
  startRotation: [number, number]
  rotationOverTime: [number, number]
  randomTextureTiling: [number, number]
  maxParticles: number
  loop: boolean
  playDuration: number
  simulationSpeed: number
  randomSeed: number
  autoPlay: boolean
  simulationSpace: string
  tileSize: number
  camScaleMultiplier: number
  decorationSizeScale?: number
  blending?: Blending
}

interface Particle {
  x: number; y: number; vx: number; vy: number
  life: number; maxLife: number; size: number
  solStart: number; solEnd: number
  dragStart: number; dragEnd: number
  rot: number; rotSpeed: number; frame: number
  worldSpace: boolean
  startR: number; startG: number; startB: number; startA: number
  gradVariant: number
}

class SeededRandom {
  private state: number
  constructor(seed: number) { this.state = (seed >>> 0) || 0x6d2b79f5 }
  reset(seed: number): void { this.state = (seed >>> 0) || 0x6d2b79f5 }
  next(): number {
    let t = this.state += 0x6d2b79f5
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  range(a: number, b: number): number { return a + this.next() * (b - a) }
}

function parseHexColorAlpha(value: string | undefined, out: Color): number {
  const raw = String(value || 'ffffff').replace(/^#/, '')
  const hex6 = raw.slice(0, 6).padEnd(6, 'f')
  const r = parseInt(hex6.slice(0, 2), 16) / 255
  const g = parseInt(hex6.slice(2, 4), 16) / 255
  const b = parseInt(hex6.slice(4, 6), 16) / 255
  out.setRGB(
    Number.isFinite(r) ? r : 1,
    Number.isFinite(g) ? g : 1,
    Number.isFinite(b) ? b : 1,
    SRGBColorSpace,
  )
  if (raw.length >= 8) {
    const a = parseInt(raw.slice(6, 8), 16) / 255
    return Number.isFinite(a) ? a : 1
  }
  return 1
}

function cloneParticleConfig(cfg: ParticleConfig): ParticleConfig {
  return {
    ...cfg,
    scale: [cfg.scale[0], cfg.scale[1]],
    emissionRate: [cfg.emissionRate[0], cfg.emissionRate[1]],
    particleLifetime: [cfg.particleLifetime[0], cfg.particleLifetime[1]],
    particleSize: [cfg.particleSize[0], cfg.particleSize[1]],
    velocity: [
      [cfg.velocity[0][0], cfg.velocity[0][1]],
      [cfg.velocity[1][0], cfg.velocity[1][1]],
    ],
    velocityLimitOverLifetime: [cfg.velocityLimitOverLifetime[0], cfg.velocityLimitOverLifetime[1]],
    sizeOverLifetime: [cfg.sizeOverLifetime[0], cfg.sizeOverLifetime[1]],
    startRotation: [cfg.startRotation[0], cfg.startRotation[1]],
    rotationOverTime: [cfg.rotationOverTime[0], cfg.rotationOverTime[1]],
    randomTextureTiling: [cfg.randomTextureTiling[0], cfg.randomTextureTiling[1]],
    color: typeof cfg.color === 'object' && cfg.color ? { ...cfg.color } : cfg.color,
    colorOverLifetime: cfg.colorOverLifetime ? { ...cfg.colorOverLifetime } : undefined,
  }
}

export class ParticleDecorationSystem {
  private particles: Particle[] = []
  private pool: Particle[] = []
  private emitAccum = 0
  private burstAccum = 0
  private durationTimer = 0
  private started = false
  private simulationTime = 0
  private rng: SeededRandom
  private mesh: InstancedMesh | null = null
  private capacity = 0
  private dummy = new Object3D()
  private matrix = new Matrix4()
  private baseColor1 = new Color(0xffffff)
  private baseColor2 = new Color(0xffffff)
  private baseAlpha1 = 1
  private baseAlpha2 = 1
  private sampledColor = new Color()
  private colorKeys1: { time: number; color: Color; alpha: number }[] = []
  private alphaKeys1: { time: number; alpha: number }[] = []
  private colorKeys2: { time: number; color: Color; alpha: number }[] = []
  private alphaKeys2: { time: number; alpha: number }[] = []
  private startColorMode = 'Color'
  private startColor1 = new Color(0xffffff)
  private startColor2 = new Color(0xffffff)
  private startAlpha1 = 1
  private startAlpha2 = 1
  private readonly parent: Object3D
  private readonly worldParent: Object3D | null
  private readonly initialCfg: ParticleConfig
  private cfg: ParticleConfig
  private texture: Texture
  private readonly cols: number
  private readonly rows: number
  private readonly quadW: number
  private readonly quadH: number
  private visible = true
  private _tmpColor = new Color()

  constructor(parent: Object3D, cfg: ParticleConfig, texture: Texture, worldParent?: Object3D) {
    this.parent = parent
    this.worldParent = worldParent ?? null
    this.initialCfg = cloneParticleConfig(cfg)
    this.cfg = cfg
    this.texture = texture
    this.rng = new SeededRandom(cfg.randomSeed)
    this.cols = Math.max(1, Math.round(cfg.randomTextureTiling[0]) || 1)
    this.rows = Math.max(1, Math.round(cfg.randomTextureTiling[1]) || 1)
    const image = texture.image as { width?: number; height?: number } | undefined
    const ud = texture.userData as { origWidth?: number; origHeight?: number } | undefined
    const oW = Number(ud?.origWidth), oH = Number(ud?.origHeight)
    const hasOrig = Number.isFinite(oW) && Number.isFinite(oH) && oW > 0 && oH > 0
    const origW = hasOrig ? oW : (image?.width || 100)
    const origH = hasOrig ? oH : (image?.height || 100)
    // Unity ParticleSystem billboard = 1×1 世界单位（非按原图像素放大到数十倍）× 长宽比归一化
    const frameW = Math.max(1, origW / this.cols)
    const frameH = Math.max(1, origH / this.rows)
    const maxFrame = Math.max(frameW, frameH)
    const sizeScale = cfg.decorationSizeScale ?? 1
    this.quadW = (frameW / maxFrame) * sizeScale
    this.quadH = (frameH / maxFrame) * sizeScale
    this.parseStartColor()
    this.parseGradient()
    this.buildMesh(Math.min(256, Math.max(1, cfg.maxParticles)))
  }

  private get meshParent(): Object3D {
    const isWorld = this.cfg.simulationSpace.toLowerCase() === 'world'
    return (isWorld && this.worldParent) ? this.worldParent : this.parent
  }

  private parseStartColor(): void {
    const raw = this.cfg.color
    if (!raw) {
      this.startColorMode = 'Color'
      this.startColor1.setRGB(1, 1, 1)
      this.startColor2.setRGB(1, 1, 1)
      this.startAlpha1 = 1
      this.startAlpha2 = 1
      return
    }
    if (typeof raw === 'string') {
      this.startColorMode = 'Color'
      this.startAlpha1 = parseHexColorAlpha(raw, this.startColor1)
      this.startColor2.copy(this.startColor1)
      this.startAlpha2 = this.startAlpha1
      return
    }
    this.startColorMode = raw.mode || 'Color'
    this.startAlpha1 = parseHexColorAlpha(raw.color1, this.startColor1)
    this.startAlpha2 = raw.color2
      ? parseHexColorAlpha(raw.color2, this.startColor2)
      : this.startAlpha1
    if (!raw.color2) this.startColor2.copy(this.startColor1)
  }

  private parseGradient(): void {
    if (this.cfg.colorOverLifetimeEnabled === false) {
      this.colorKeys1 = [{ time: 0, color: new Color(1, 1, 1), alpha: 1 }]
      this.alphaKeys1 = [{ time: 0, alpha: 1 }, { time: 1, alpha: 1 }]
      this.colorKeys2 = [{ time: 0, color: new Color(1, 1, 1), alpha: 1 }]
      this.alphaKeys2 = [{ time: 0, alpha: 1 }, { time: 1, alpha: 1 }]
      return
    }
    const source = this.cfg.colorOverLifetime || {}
    this.baseAlpha1 = parseHexColorAlpha(source.color1, this.baseColor1)
    this.baseAlpha2 = source.color2
      ? parseHexColorAlpha(source.color2, this.baseColor2)
      : this.baseAlpha1
    if (!source.color2) this.baseColor2.copy(this.baseColor1)

    const buildKeys = (grad: ParticleGradient | undefined, baseC: Color, baseA: number) => {
      const ck = (grad?.colorKeys || []).map((key) => {
        const color = new Color()
        const alpha = parseHexColorAlpha(key.color, color)
        return { time: key.time, color, alpha }
      }).sort((a, b) => a.time - b.time)
      const ak = [...(grad?.alphaKeys || [])].sort((a, b) => a.time - b.time)
      if (!ck.length) ck.push({ time: 0, color: baseC.clone(), alpha: baseA })
      if (!ak.length) ak.push({ time: 0, alpha: baseA }, { time: 1, alpha: baseA })
      return { ck, ak }
    }

    const g1 = buildKeys(source.gradient1, this.baseColor1, this.baseAlpha1)
    this.colorKeys1 = g1.ck
    this.alphaKeys1 = g1.ak
    const g2 = buildKeys(source.gradient2 ?? source.gradient1, this.baseColor2, this.baseAlpha2)
    this.colorKeys2 = g2.ck
    this.alphaKeys2 = g2.ak
  }

  private buildMesh(capacity: number): void {
    this.capacity = Math.max(1, Math.min(capacity, Math.min(this.cfg.maxParticles || 1000, 8192)))
    const geometry = new PlaneGeometry(this.quadW, this.quadH)
    geometry.setAttribute('aColor', new InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3))
    geometry.setAttribute('aAlpha', new InstancedBufferAttribute(new Float32Array(this.capacity), 1))
    geometry.setAttribute('aFrame', new InstancedBufferAttribute(new Float32Array(this.capacity), 1))
    const blending = this.cfg.blending ?? NormalBlending
    const material = new ShaderMaterial({
      uniforms: {
        uMap: { value: this.texture },
        uGrid: { value: [this.cols, this.rows] },
        uPremultiply: { value: blending === MultiplyBlending ? 1 : 0 },
      },
      vertexShader: `
        attribute vec3 aColor; attribute float aAlpha; attribute float aFrame;
        uniform vec2 uGrid; varying vec2 vUv; varying vec3 vColor; varying float vAlpha;
        void main(){
          float col=mod(aFrame,uGrid.x); float row=floor(aFrame/uGrid.x);
          vUv=(uv+vec2(col,uGrid.y-1.0-row))/uGrid; vColor=aColor; vAlpha=aAlpha;
          gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uMap; uniform float uPremultiply;
        varying vec2 vUv; varying vec3 vColor; varying float vAlpha;
        void main(){
          vec4 t=texture2D(uMap,vUv);
          float a=t.a*vAlpha;
          if(a<0.004) discard;
          vec3 rgb=t.rgb*vColor;
          if(uPremultiply>0.5) rgb*=a;
          gl_FragColor=vec4(rgb,a);
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending,
      premultipliedAlpha: blending === MultiplyBlending,
    })
    this.mesh = new InstancedMesh(geometry, material, this.capacity)
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    this.mesh.frustumCulled = false
    this.mesh.count = 0
    this.meshParent.add(this.mesh)
  }

  public setTexture(tex: Texture): void {
    this.texture = tex
    if (this.mesh) {
      const mat = this.mesh.material as ShaderMaterial
      if (mat.uniforms?.uMap) mat.uniforms.uMap.value = tex
    }
  }

  public resetConfig(): void {
    const saved = cloneParticleConfig(this.initialCfg)
    this.cfg = saved
    this.rng.reset(saved.randomSeed)
    this.simulationTime = 0
    this.durationTimer = 0
    this.emitAccum = 0
    this.burstAccum = 0
    this.parseStartColor()
    this.parseGradient()
    this.syncSpaceParent()
  }

  private syncSpaceParent(): void {
    if (!this.mesh) return
    const target = this.meshParent
    if (this.mesh.parent !== target) target.add(this.mesh)
  }

  private ensureCapacity(needed: number): void {
    if (!this.mesh || needed <= this.capacity) return
    const max = Math.min(this.cfg.maxParticles || 1000, 8192)
    if (this.capacity >= max) return
    const old = this.mesh
    const oldOrder = old.renderOrder
    old.removeFromParent(); old.geometry.dispose(); (old.material as ShaderMaterial).dispose()
    this.buildMesh(Math.min(max, Math.max(needed, this.capacity * 2)))
    const rebuilt = this.mesh as InstancedMesh | null
    if (rebuilt) rebuilt.renderOrder = oldOrder
  }

  private sampleColor(keys: { time: number; color: Color }[], t: number): Color {
    if (keys.length === 1) return this.sampledColor.copy(keys[0].color)
    let i = 0
    while (i < keys.length - 2 && t > keys[i + 1].time) i++
    const a = keys[i], b = keys[i + 1]
    const f = Math.max(0, Math.min(1, (t - a.time) / Math.max(1e-6, b.time - a.time)))
    return this.sampledColor.copy(a.color).lerp(b.color, f)
  }

  private sampleAlpha(keys: { time: number; alpha: number }[], t: number): number {
    if (keys.length === 1) return keys[0].alpha
    let i = 0
    while (i < keys.length - 2 && t > keys[i + 1].time) i++
    const a = keys[i], b = keys[i + 1]
    const f = Math.max(0, Math.min(1, (t - a.time) / Math.max(1e-6, b.time - a.time)))
    return a.alpha + (b.alpha - a.alpha) * f
  }

  /** AddParticle.autoPlay: false 时只能由 SetParticle(start) / 显式 play 启动。 */
  public get autoPlay(): boolean {
    return this.cfg.autoPlay
  }

  /** 调试用：是否真的开始发射，以及当前存活粒子数。 */
  public get debugState(): { autoPlay: boolean; started: boolean; count: number; meshVisible: boolean } {
    return {
      autoPlay: this.cfg.autoPlay,
      started: this.started,
      count: this.particles.length,
      meshVisible: !!this.mesh?.visible,
    }
  }

  public play(restart = false): void {
    if (restart) this.clearParticles()
    if (this.started && !restart) return
    this.started = true; this.durationTimer = 0; this.emitAccum = 0
  }
  public restart(): void { this.rng.reset(this.cfg.randomSeed); this.simulationTime = 0; this.play(true) }
  public stop(clear = true): void { this.started = false; if (clear) this.clearParticles() }
  private clearParticles(): void { this.pool.push(...this.particles); this.particles.length = 0; this.emitAccum = 0; this.burstAccum = 0; if (this.mesh) this.mesh.count = 0 }
  public setVisible(value: boolean): void { this.visible = value; if (this.mesh) this.mesh.visible = value }

  /** EmitParticle：立刻补发 count 个粒子（即使 autoPlay:false / 已停止也会立即发射）。 */
  public burst(count: number): void {
    const n = Number(count)
    if (!Number.isFinite(n) || n <= 0) return
    this.burstAccum += Math.floor(n)
  }

  /**
   * SetParticle：按 disabled 门控覆盖当前粒子参数（完整支持官方字段）。
   */
  public applySetParticle(event: any): void {
    const c = this.cfg as any
    const num = (v: any): number | undefined =>
      (v === undefined || v === null || v === '' ? undefined : Number(v))
    const vec = (v: any, dst: [number, number] | undefined): void => {
      if (!dst) return
      if (Array.isArray(v)) {
        if (v[0] != null) dst[0] = Number(v[0])
        if (v[1] != null) dst[1] = Number(v[1])
      } else if (v != null && v !== '') { dst[0] = dst[1] = Number(v) }
    }
    if (event.maxParticles !== undefined && isFieldEnabled(event, 'maxParticles')) {
      const mp = num(event.maxParticles)
      if (mp !== undefined) c.maxParticles = mp
    }
    if (event.particleLifetime !== undefined && isFieldEnabled(event, 'particleLifetime')) {
      vec(event.particleLifetime, c.particleLifetime)
    }
    if (event.particleSize !== undefined && isFieldEnabled(event, 'particleSize')) {
      vec(event.particleSize, c.particleSize)
    }
    if (event.sizeOverLifetime !== undefined && isFieldEnabled(event, 'sizeOverLifetime')) {
      vec(event.sizeOverLifetime, c.sizeOverLifetime)
    }
    if (event.rotationOverTime !== undefined && isFieldEnabled(event, 'rotationOverTime')) {
      vec(event.rotationOverTime, c.rotationOverTime)
    }
    if (event.velocityLimitOverLifetime !== undefined && isFieldEnabled(event, 'velocityLimitOverLifetime')) {
      vec(event.velocityLimitOverLifetime, c.velocityLimitOverLifetime)
    }
    if (event.velocity !== undefined && isFieldEnabled(event, 'velocity') && Array.isArray(event.velocity)) {
      if (Array.isArray(event.velocity[0])) vec(event.velocity[0], c.velocity[0])
      if (Array.isArray(event.velocity[1])) vec(event.velocity[1], c.velocity[1])
    }
    if (event.shapeType !== undefined && isFieldEnabled(event, 'shapeType')) {
      c.shapeType = String(event.shapeType)
    }
    if (event.shapeRadius !== undefined && isFieldEnabled(event, 'shapeRadius')) {
      const sr = num(event.shapeRadius)
      if (sr !== undefined) c.shapeRadius = sr
    }
    if (event.arc !== undefined && isFieldEnabled(event, 'arc')) {
      const a = num(event.arc)
      if (a !== undefined) c.arc = a
    }
    if (event.arcMode !== undefined && isFieldEnabled(event, 'arcMode')) {
      c.arcMode = String(event.arcMode)
    }
    if (event.emissionRate !== undefined && isFieldEnabled(event, 'emissionRate')) {
      vec(event.emissionRate, c.emissionRate)
    }
    if (event.simulationSpeed !== undefined && isFieldEnabled(event, 'simulationSpeed')) {
      const ss = num(event.simulationSpeed)
      if (ss !== undefined) c.simulationSpeed = ss
    }
    if (event.color !== undefined && isFieldEnabled(event, 'color')) {
      c.color = event.color
      this.parseStartColor()
    }
    if (event.colorOverLifetime !== undefined && isFieldEnabled(event, 'colorOverLifetime')) {
      c.colorOverLifetimeEnabled = true
      c.colorOverLifetime = event.colorOverLifetime
      this.parseGradient()
    }
  }

  /** SetDepth：renderer.sortingOrder = -depth（映射为 renderOrder）。 */
  public setRenderOrder(order: number): void { if (this.mesh) this.mesh.renderOrder = order }
  /** SetScale：MoveDecorations 的 scale 改发射区域 shape.scale。 */
  public setShapeScale(sx: number | undefined, sy: number | undefined): void {
    if (sx !== undefined) this.cfg.scale[0] = sx * 100
    if (sy !== undefined) this.cfg.scale[1] = sy * 100
  }
  public setCamScaleMultiplier(value: number): void { this.cfg.camScaleMultiplier = value }

  public update(dt: number, parentPos: { x: number; y: number }, parentRot: number, parentScale: number): void {
    const step = Math.max(0, dt) * Math.max(0, this.cfg.simulationSpeed) / 100
    this.simulationTime += step
    if (this.burstAccum >= 1) {
      const totalBurst = Math.floor(this.burstAccum)
      this.burstAccum -= totalBurst
      for (let b = 0; b < totalBurst; b++) {
        this.emitOne(parentPos, parentRot, b, totalBurst)
      }
    }
    if (this.started) {
      this.durationTimer += step
      if (!this.cfg.loop && this.durationTimer >= this.cfg.playDuration) this.started = false
      else if (this.cfg.loop && this.cfg.playDuration > 0) this.durationTimer %= this.cfg.playDuration
      if (this.started) {
        this.emitAccum += this.rng.range(this.cfg.emissionRate[0], this.cfg.emissionRate[1]) * step
        while (this.emitAccum >= 1) { this.emitAccum -= 1; this.emitOne(parentPos, parentRot, 0, 1) }
      }
    }

    const alive: Particle[] = []
    for (const particle of this.particles) {
      particle.life += step
      if (particle.life >= particle.maxLife) { this.pool.push(particle); continue }
      const t = Math.min(1, particle.life / particle.maxLife)
      const drag = particle.dragStart + (particle.dragEnd - particle.dragStart) * t
      const damping = Math.exp(-drag * step)
      particle.vx *= damping; particle.vy *= damping
      particle.x += particle.vx * step; particle.y += particle.vy * step; particle.rot += particle.rotSpeed * step
      alive.push(particle)
    }
    this.particles = alive
    this.render(parentPos, parentRot, parentScale)
  }

  private render(parentPos: { x: number; y: number }, parentRot: number, parentScale: number): void {
    this.ensureCapacity(this.particles.length)
    if (!this.mesh) return
    const count = Math.min(this.capacity, this.particles.length)
    this.mesh.count = count; this.mesh.visible = this.visible
    const geometry = this.mesh.geometry
    const colors = geometry.getAttribute('aColor') as InstancedBufferAttribute
    const alphas = geometry.getAttribute('aAlpha') as InstancedBufferAttribute
    const frames = geometry.getAttribute('aFrame') as InstancedBufferAttribute
    const isWorldRoot = this.cfg.simulationSpace.toLowerCase() === 'world' && !!this.worldParent
    const cos = Math.cos(parentRot), sin = Math.sin(parentRot)
    for (let i = 0; i < count; i++) {
      const particle = this.particles[i]
      const t = Math.min(1, particle.life / particle.maxLife)
      const size = particle.size * (particle.solStart + (particle.solEnd - particle.solStart) * t)
      let x = particle.x, y = particle.y, rotation = particle.rot
      if (!particle.worldSpace && isWorldRoot) {
        const rx = x * cos - y * sin, ry = x * sin + y * cos
        x = parentPos.x + rx; y = parentPos.y + ry; rotation += parentRot
      }
      const worldMul = (particle.worldSpace || isWorldRoot) ? parentScale : 1
      const scale = size * worldMul * this.cfg.camScaleMultiplier
      this.dummy.position.set(x, y, 0); this.dummy.rotation.set(0, 0, rotation); this.dummy.scale.set(scale, scale, 1); this.dummy.updateMatrix()
      this.matrix.copy(this.dummy.matrix); this.mesh.setMatrixAt(i, this.matrix)
      const cKeys = particle.gradVariant === 1 ? this.colorKeys2 : this.colorKeys1
      const aKeys = particle.gradVariant === 1 ? this.alphaKeys2 : this.alphaKeys1
      const col = this.sampleColor(cKeys, t)
      colors.setXYZ(i, col.r * particle.startR, col.g * particle.startG, col.b * particle.startB)
      alphas.setX(i, this.sampleAlpha(aKeys, t) * particle.startA)
      frames.setX(i, particle.frame)
    }
    this.mesh.instanceMatrix.needsUpdate = true; colors.needsUpdate = true; alphas.needsUpdate = true; frames.needsUpdate = true
  }

  private emitOne(parentPos: { x: number; y: number }, parentRot: number, burstIdx: number, burstTotal: number): void {
    if (this.particles.length >= Math.min(this.cfg.maxParticles || 1000, 8192)) return
    const p = this.pool.pop() || {} as Particle
    const sx = this.cfg.scale[0] / 100 * this.cfg.tileSize
    const sy = this.cfg.scale[1] / 100 * this.cfg.tileSize
    if (this.cfg.shapeType.toLowerCase() === 'circle') {
      const arc = Math.max(0, Math.min(360, this.cfg.arc || 360)) * Math.PI / 180
      const mode = this.cfg.arcMode.toLowerCase()
      let angle = this.rng.range(0, arc)
      if (arc > 0) {
        if (mode === 'loop') {
          angle = this.simulationTime % arc
        } else if (mode === 'pingpong') {
          const cycle = this.simulationTime % (2 * arc)
          angle = cycle <= arc ? cycle : (2 * arc - cycle)
        } else if (mode === 'burstspread' && burstTotal > 1) {
          angle = (burstIdx / burstTotal) * arc
        }
      }
      const radius = Math.sqrt(this.rng.next()) * this.cfg.shapeRadius * this.cfg.tileSize
      p.x = Math.cos(angle) * radius * sx
      p.y = Math.sin(angle) * radius * sy
    } else {
      p.x = this.rng.range(-sx / 2, sx / 2); p.y = this.rng.range(-sy / 2, sy / 2)
    }
    p.worldSpace = this.cfg.simulationSpace.toLowerCase() === 'world'
    if (p.worldSpace && this.worldParent) {
      const cos = Math.cos(parentRot), sin = Math.sin(parentRot)
      const x = p.x * cos - p.y * sin, y = p.x * sin + p.y * cos
      p.x = parentPos.x + x; p.y = parentPos.y + y
    }
    p.maxLife = Math.max(0.001, this.rng.range(this.cfg.particleLifetime[0], this.cfg.particleLifetime[1])); p.life = 0
    p.size = this.rng.range(this.cfg.particleSize[0], this.cfg.particleSize[1]) * 0.01
    p.solStart = this.cfg.sizeOverLifetime[0] * 0.01
    p.solEnd = this.cfg.sizeOverLifetime[1] * 0.01
    p.dragStart = this.cfg.velocityLimitOverLifetime[0] * 0.01
    p.dragEnd = this.cfg.velocityLimitOverLifetime[1] * 0.01
    p.vx = this.rng.range(this.cfg.velocity[0][0], this.cfg.velocity[1][0]) * this.cfg.tileSize
    p.vy = this.rng.range(this.cfg.velocity[0][1], this.cfg.velocity[1][1]) * this.cfg.tileSize
    if (p.worldSpace && this.worldParent) {
      const cos = Math.cos(parentRot), sin = Math.sin(parentRot), vx = p.vx * cos - p.vy * sin
      p.vy = p.vx * sin + p.vy * cos; p.vx = vx
    }
    p.rot = this.rng.range(this.cfg.startRotation[0], this.cfg.startRotation[1]) * Math.PI / 180
    // 官方 rotationOverTime 直接传弧度/秒
    p.rotSpeed = this.rng.range(this.cfg.rotationOverTime[0], this.cfg.rotationOverTime[1])
    p.frame = Math.floor(this.rng.next() * this.cols * this.rows)
    if (this.startColorMode === 'TwoColors') {
      const f = this.rng.next()
      this._tmpColor.copy(this.startColor1).lerp(this.startColor2, f)
      p.startR = this._tmpColor.r; p.startG = this._tmpColor.g; p.startB = this._tmpColor.b
      p.startA = this.startAlpha1 + (this.startAlpha2 - this.startAlpha1) * f
    } else if (this.startColorMode === 'RandomColor') {
      this._tmpColor.setHSL(this.rng.next(), 0.85, 0.6)
      p.startR = this._tmpColor.r; p.startG = this._tmpColor.g; p.startB = this._tmpColor.b; p.startA = 1
    } else {
      p.startR = this.startColor1.r; p.startG = this.startColor1.g; p.startB = this.startColor1.b; p.startA = this.startAlpha1
    }
    p.gradVariant = (this.cfg.colorOverLifetime?.mode === 'TwoColors' || this.cfg.colorOverLifetime?.mode === 'TwoGradients')
      ? (this.rng.next() < 0.5 ? 0 : 1)
      : 0
    this.particles.push(p)
  }

  public dispose(): void {
    if (this.mesh) { this.mesh.removeFromParent(); this.mesh.geometry.dispose(); (this.mesh.material as ShaderMaterial).dispose(); this.mesh = null }
    this.particles.length = 0; this.pool.length = 0
  }
}
