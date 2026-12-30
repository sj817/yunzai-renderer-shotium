import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import Renderer from "../../../lib/renderer/Renderer.js"
import shotium from "@pixel.js/shotium"

const _path = process.cwd()

/**
 * 模板里没有 #container 时退回到 body，与 puppeteer 渲染器的 `page.$("#container") || page.$("body")` 一致
 */
const SELECTORS = ["#container", "body"]

/**
 * 一片最多能有多高（css 像素）
 *
 * Blink 从一个滚动位置最多画这么多行，引擎也按这个值校验 `tile.height`，
 * 超过会连请求一起拒掉，所以在这边夹住。
 */
const MAX_TILE_HEIGHT = 32000

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

export default class Shotium extends Renderer {
  constructor(config = {}) {
    super({
      id: "shotium",
      type: "image",
      render: "screenshot",
    })
    const timeout = parsePositiveInt(config.timeout, 30000)
    const queueTimeout = parseNonNegativeInt(config.queueTimeout, 15000)
    const defaultRequestTimeout = Math.max(60000, timeout + queueTimeout)

    this.config = {
      mode: config.mode === "daemon" ? "daemon" : "inprocess",
      viewport: {
        width: parsePositiveInt(config.viewport?.width, 800),
        height: parsePositiveInt(config.viewport?.height, 600),
      },
      scale: Number.isFinite(Number(config.scale)) && Number(config.scale) > 0 ? Number(config.scale) : 1,
      waitUntil: ["load", "networkidle", "auto"].includes(config.waitUntil) ? config.waitUntil : "load",
      timeout,
      maxConcurrency: parsePositiveInt(config.maxConcurrency, 2),
      maxQueue: parseNonNegativeInt(config.maxQueue, 20),
      queueTimeout,
      requestTimeout: parseNonNegativeInt(config.requestTimeout, defaultRequestTimeout),
      imgType: ["jpeg", "png", "webp"].includes(config.imgType) ? config.imgType : "jpeg",
      quality: parsePositiveInt(config.quality, 90),
      multiPageHeight: parsePositiveInt(config.multiPageHeight, 4000),
      releaseMemoryEvery: parseNonNegativeInt(config.releaseMemoryEvery, 100),
      cacheDir: String(config.cacheDir ?? "").trim(),
      cacheMaxBytes: parseNonNegativeInt(config.cacheMaxBytes, 256 * 1024 * 1024),
      userAgent: String(config.userAgent ?? "").trim(),
      idleTimeoutMs: parseNonNegativeInt(config.idleTimeoutMs, 300000),
      logStats: !!config.logStats,
    }
    /** 截图次数 */
    this.renderNum = 0
    /** 上次触发内存回收时的截图次数 */
    this.lastReleaseRenderNum = 0
    /** 递增任务 ID */
    this.nextTaskId = 0
    /** 正在执行的任务集合（taskId -> ctx），保证乱序完成时状态始终准确 */
    this.activeTasks = new Map()
    /** 已预占槽位、正在进入模板锁回调的任务数 */
    this.startingCount = 0
    /** 正在排队等待（模板路径锁或并发槽位）的任务数 */
    this.waitingCount = 0
    /** 尚未进入执行态的任务集合，供 stop() 统一取消 */
    this.pendingTasks = new Set()
    /** 等待并发槽位的 FIFO 队列 */
    this.waitQueue = []
    /** 本实例下每个模板路径的在途/排队计数，用于同步判断是否会发生路径竞争 */
    this.tplPending = new Map()
    /** 旧版 Miao-Yunzai 缺少 Renderer.withTpl 时的本地路径串行队列 */
    this.tplQueue = new Map()
    /** 运行指标累计值 */
    this.metrics = {
      completed: 0,
      failed: 0,
      rejected: 0,
      timedOut: 0,
      queueTimedOut: 0,
      requestTimedOut: 0,
      cancelled: 0,
      totalWaitMs: 0,
      maxWaitMs: 0,
      totalExecMs: 0,
      maxExecMs: 0,
    }
    /** daemon 模式下的连接 */
    this.client = null
    this.connecting = null
    this.connectGeneration = 0
    /** 引擎是否已经启动（inprocess） */
    this.started = false
  }

  /** 当前在途渲染名称列表（按精确任务集实时派生，兼容外部读取 shoting） */
  get shoting() {
    return Array.from(this.activeTasks.values(), task => task.name)
  }

  /** 返回当前并发、排队与累计运行指标快照 */
  getMetrics() {
    return {
      active: this.activeTasks.size,
      starting: this.startingCount,
      waiting: this.waitingCount,
      maxConcurrency: this.config.maxConcurrency,
      maxQueue: this.config.maxQueue,
      ...this.metrics,
    }
  }

  /** 引擎启动参数 */
  get startOptions() {
    const options = { cacheMaxBytes: this.config.cacheMaxBytes }
    /** 留空是「用引擎默认目录」，off 才是「关掉」 */
    if (this.config.cacheDir === "off") options.cacheDir = null
    else if (this.config.cacheDir) options.cacheDir = this.config.cacheDir
    if (this.config.userAgent) options.userAgent = this.config.userAgent
    return options
  }

  /** 解析模板对应的临时 HTML 路径，兼容新旧版 Miao-Yunzai */
  getTplPath(name, data) {
    if (typeof Renderer.getTplPath === "function") {
      return Renderer.getTplPath(name, data)
    }
    return `./temp/html/${name}/${data?.saveId ?? name}.html`
  }

  /** 归一化后的模板路径锁 key */
  getTplKey(name, data) {
    return path.resolve(this.getTplPath(name, data))
  }

  /** 判断该模板路径当前是否已被占用 */
  isTplBusy(tplKey) {
    if ((this.tplPending.get(tplKey) || 0) > 0) return true
    if (typeof Renderer.withTpl === "function") {
      return Boolean(Renderer.tplQueue?.has?.(tplKey))
    }
    return this.tplQueue.has(tplKey)
  }

  incrementTplPending(tplKey) {
    this.tplPending.set(tplKey, (this.tplPending.get(tplKey) || 0) + 1)
  }

  decrementTplPending(tplKey) {
    const next = (this.tplPending.get(tplKey) || 0) - 1
    if (next > 0) this.tplPending.set(tplKey, next)
    else this.tplPending.delete(tplKey)
  }

  /**
   * 按生成的 HTML 路径串行执行，避免并发请求互相覆盖临时 HTML。
   * 优先使用 Miao-Yunzai 提供的 Renderer.withTpl() 以共享全局锁，
   * 旧版环境不存在时自动回退到内置队列。
   */
  runWithTpl(name, data, render) {
    if (typeof Renderer.withTpl === "function") {
      return Renderer.withTpl(name, data, render)
    }
    const key = this.getTplKey(name, data)
    const previous = this.tplQueue.get(key) || Promise.resolve()
    let release
    const current = new Promise(resolve => (release = resolve))
    this.tplQueue.set(key, current)
    return previous.then(async () => {
      try {
        return await render()
      } finally {
        release()
        if (this.tplQueue.get(key) === current) this.tplQueue.delete(key)
      }
    })
  }

  /** 清理某个请求挂载的超时定时器与取消监听 */
  cleanupControl(ctx) {
    if (ctx.waitTimer) {
      clearTimeout(ctx.waitTimer)
      ctx.waitTimer = null
    }
    if (ctx.requestTimer) {
      clearTimeout(ctx.requestTimer)
      ctx.requestTimer = null
    }
    if (ctx.signal && ctx.onSignalAbort) {
      ctx.signal.removeEventListener("abort", ctx.onSignalAbort)
      ctx.onSignalAbort = null
    }
  }

  /** 将任务从 starting / waiting 转为 active，并记录等待耗时 */
  transitionToActive(ctx) {
    if (ctx.state === "starting") {
      this.startingCount--
    } else if (ctx.state === "waiting") {
      this.waitingCount--
    } else {
      return
    }
    this.pendingTasks.delete(ctx)
    if (ctx.waitTimer) {
      clearTimeout(ctx.waitTimer)
      ctx.waitTimer = null
    }
    ctx.state = "active"
    ctx.startedAt = Date.now()
    ctx.waitMs = ctx.startedAt - ctx.createdAt
    this.metrics.totalWaitMs += ctx.waitMs
    if (ctx.waitMs > this.metrics.maxWaitMs) this.metrics.maxWaitMs = ctx.waitMs
    this.activeTasks.set(ctx.id, ctx)
  }

  /** 幂等释放任务的排队/预占/执行名额与路径计数，并在有空闲槽位时唤醒下一个等待者 */
  releaseTaskReservation(ctx) {
    if (ctx.state === "done") return
    const prev = ctx.state
    ctx.state = "done"
    this.pendingTasks.delete(ctx)
    this.decrementTplPending(ctx.tplKey)

    if (ctx.waiter) {
      const idx = this.waitQueue.indexOf(ctx.waiter)
      if (idx !== -1) this.waitQueue.splice(idx, 1)
      ctx.waiter.cancelled = true
      ctx.waiter = null
    }

    if (prev === "starting") {
      this.startingCount--
      this.drainWaitQueue()
    } else if (prev === "waiting") {
      this.waitingCount--
    } else if (prev === "active") {
      this.activeTasks.delete(ctx.id)
      this.drainWaitQueue()
    }
  }

  /** 按 FIFO 唤醒等待并发槽位的任务 */
  drainWaitQueue() {
    while (
      this.waitQueue.length > 0 &&
      this.activeTasks.size + this.startingCount < this.config.maxConcurrency
    ) {
      const waiter = this.waitQueue.shift()
      if (!waiter || waiter.cancelled) continue
      waiter.ctx.waiter = null
      this.transitionToActive(waiter.ctx)
      waiter.resolve()
    }
  }

  /** 获取并发执行槽位；已预占（starting）直接转入执行，否则排队等待 */
  acquireSlot(ctx) {
    if (ctx.abandoned || ctx.cancelError) {
      return Promise.reject(ctx.cancelError || new Error("截图请求已取消"))
    }
    if (ctx.state === "starting") {
      this.transitionToActive(ctx)
      return Promise.resolve()
    }
    if (this.activeTasks.size + this.startingCount < this.config.maxConcurrency) {
      this.transitionToActive(ctx)
      return Promise.resolve()
    }
    ctx.phase = "slot_wait"
    return new Promise((resolve, reject) => {
      const waiter = { ctx, resolve, reject, cancelled: false }
      ctx.waiter = waiter
      this.waitQueue.push(waiter)
    })
  }

  /**
   * 触发排队超时、整体超时或请求取消（幂等）。
   * 无论任务处于排队还是执行阶段，都会立即向调用方返回 false；
   * 若底层原生/daemon 渲染已发出，槽位与模板锁会在后台等底层收尾后再释放，避免覆写临时 HTML。
   */
  triggerControlError(ctx, code, customMessage) {
    if (ctx.cancelError) return ctx.cancelError

    const now = Date.now()
    const elapsedMs = now - ctx.createdAt
    const waitMs = ctx.startedAt ? ctx.waitMs : elapsedMs

    let message = customMessage
    if (code === "QUEUE_TIMEOUT") {
      this.metrics.queueTimedOut++
      this.metrics.timedOut++
      message =
        message ||
        `排队超时 (${waitMs}ms >= ${ctx.queueTimeout}ms，执行中:${this.activeTasks.size}/${this.config.maxConcurrency} 排队:${this.waitingCount}/${this.config.maxQueue})`
      logger.error(`[图片生成][${ctx.name}] ${message}`)
    } else if (code === "REQUEST_TIMEOUT") {
      this.metrics.requestTimedOut++
      this.metrics.timedOut++
      message =
        message ||
        `截图总超时 (${elapsedMs}ms >= ${ctx.requestTimeout}ms，阶段:${ctx.phase}，等待:${waitMs}ms)`
      logger.error(`[图片生成][${ctx.name}] ${message}`)
    } else {
      this.metrics.cancelled++
      message = message || `截图请求已取消 (阶段:${ctx.phase}，耗时:${elapsedMs}ms)`
      logger.warn(`[图片生成][${ctx.name}] ${message}`)
    }

    const err = new Error(message)
    err.code = code
    ctx.cancelError = err
    this.cleanupControl(ctx)

    if (ctx.state === "starting" || ctx.state === "waiting") {
      ctx.abandoned = true
      const waiter = ctx.waiter
      this.releaseTaskReservation(ctx)
      waiter?.reject(err)
      ctx.finishCaller(false)
    } else if (ctx.state === "active") {
      ctx.onInFlightCancel?.(err)
      /** 仅当底层原生/daemon 渲染已发出时才立刻先行返回；否则让本轮微任务先完成 finally 释放槽位与模板锁 */
      if (ctx.pendingCapture) ctx.finishCaller(false)
    } else {
      ctx.finishCaller(false)
    }

    return err
  }

  /** 检查请求是否已取消或耗尽 deadline */
  throwIfCancelled(ctx) {
    if (ctx.cancelError) throw ctx.cancelError
    if (ctx.signal?.aborted) {
      throw this.triggerControlError(ctx, "CANCELLED")
    }
    if (Number.isFinite(ctx.requestDeadline) && Date.now() >= ctx.requestDeadline) {
      throw this.triggerControlError(ctx, "REQUEST_TIMEOUT")
    }
  }

  /** 将异步操作与请求取消/总超时竞争，并确保底层延迟报错不会成为未处理 rejection */
  raceWithCancel(ctx, promise) {
    if (ctx.cancelError) {
      promise.catch(() => {})
      return Promise.reject(ctx.cancelError)
    }
    return new Promise((resolve, reject) => {
      let done = false
      const cleanup = () => {
        if (ctx.onInFlightCancel === onCancel) ctx.onInFlightCancel = null
      }
      const onCancel = err => {
        if (done) return
        done = true
        cleanup()
        reject(err)
      }
      ctx.onInFlightCancel = onCancel
      promise.then(
        val => {
          if (done) return
          done = true
          cleanup()
          resolve(val)
        },
        err => {
          if (done) return
          done = true
          cleanup()
          reject(err)
        },
      )
    })
  }

  /**
   * 进程内引擎：第一次截图时启动，之后一直常驻
   */
  startInprocess() {
    if (this.started) return true
    const result = shotium.start(this.startOptions)
    this.started = true
    logger.info(
      `shotium 引擎已启动 (进程内) cache=${result.cacheActive ? result.cacheDir : "已关闭"}`,
    )
    return true
  }

  /**
   * daemon 引擎：连上已有的守护进程，没有就拉起一个；断开后下次截图时重连
   */
  async connectDaemon() {
    if (this.client && !this.client.closed) return this.client
    if (!this.connecting) {
      const generation = this.connectGeneration
      const pending = shotium.daemon
        .connect({ ...this.startOptions, idleTimeoutMs: this.config.idleTimeoutMs })
        .then(client => {
          if (generation !== this.connectGeneration) {
            client.close()
            throw new Error("shotium 引擎正在关闭")
          }
          this.client = client
          client.once("close", () => {
            if (this.client === client) this.client = null
            logger.warn("shotium 守护进程连接已断开，下次截图时重连")
          })
          logger.info("shotium 引擎已连接 (守护进程)")
          return client
        })
        .finally(() => {
          if (this.connecting === pending) this.connecting = null
        })
      this.connecting = pending
    }
    return this.connecting
  }

  /** 发起一次底层截图，在被外层超时/取消打断时记录 pendingCapture 以便后台安全收尾 */
  async runCapture(ctx, startFn) {
    this.throwIfCancelled(ctx)
    const promise = Promise.resolve(startFn())
    ctx.pendingCapture = promise
    promise.catch(() => {})
    try {
      const result = await this.raceWithCancel(ctx, promise)
      ctx.pendingCapture = null
      return result
    } catch (err) {
      if (!ctx.cancelError) ctx.pendingCapture = null
      throw err
    }
  }

  /** 根据整体请求剩余预算收紧传给引擎的 pageGotoParams.timeout */
  withRemainingTimeout(options, ctx) {
    if (!Number.isFinite(ctx.requestDeadline)) return options
    const remaining = ctx.requestDeadline - Date.now()
    if (remaining <= 0) {
      throw this.triggerControlError(ctx, "REQUEST_TIMEOUT")
    }
    const baseTimeout = options.pageGotoParams?.timeout ?? this.config.timeout
    const timeout = Math.max(1, Math.min(baseTimeout, remaining))
    return {
      ...options,
      pageGotoParams: {
        ...options.pageGotoParams,
        timeout,
      },
    }
  }

  /**
   * 交给引擎截一次
   * @param method 引擎方法名：screenshot 整张 / screenshotTiles 分片
   * @param options shotium 的 ScreenshotOptions / ScreenshotTilesOptions
   * @param ctx 本次请求上下文
   */
  async shot(method, options, ctx) {
    this.throwIfCancelled(ctx)
    if (this.config.mode === "daemon") {
      ctx.phase = "connect"
      const client = await this.raceWithCancel(ctx, this.connectDaemon())
      this.throwIfCancelled(ctx)
      const attemptOptions = this.withRemainingTimeout(options, ctx)
      ctx.phase = "render"
      try {
        return await this.runCapture(ctx, () => client[method](attemptOptions))
      } catch (err) {
        if (ctx.cancelError) throw ctx.cancelError
        /** 连接还在，说明是渲染本身的错误（选择器没匹配、超时等），原样抛出 */
        if (!client.closed) throw err
        /** 连接断了才重连一次再试 */
        if (this.client === client) this.client = null
        ctx.phase = "connect"
        const nextClient = await this.raceWithCancel(ctx, this.connectDaemon())
        this.throwIfCancelled(ctx)
        const retryOptions = this.withRemainingTimeout(options, ctx)
        ctx.phase = "render"
        return await this.runCapture(ctx, () => nextClient[method](retryOptions))
      }
    }
    const attemptOptions = this.withRemainingTimeout(options, ctx)
    ctx.phase = "render"
    this.startInprocess()
    return await this.runCapture(ctx, () => shotium[method](attemptOptions))
  }

  /**
   * 截容器：优先 #container，没有再退回 body
   * @param method 引擎方法名
   * @param options 不含 selector 的引擎参数
   * @param ctx 本次请求上下文
   */
  async shotContainer(method, options, ctx) {
    let lastErr
    for (const selector of SELECTORS) {
      this.throwIfCancelled(ctx)
      try {
        return await this.shot(method, { ...options, selector }, ctx)
      } catch (err) {
        if (ctx.cancelError) throw ctx.cancelError
        lastErr = err
        if (!/no element matches the selector/.test(String(err?.message || err))) throw err
      }
    }
    throw lastErr
  }

  /**
   * 把调用方的 pageGotoParams 归一成引擎的参数
   * @param params 调用方传入的 pageGotoParams
   */
  gotoParams(params = {}) {
    let waitUntil = this.config.waitUntil
    if (waitUntil === "auto") {
      const list = [].concat(params.waitUntil || [])
      waitUntil = list.some(v => String(v).startsWith("networkidle")) ? "networkidle" : "load"
    }
    const timeout = Number(params.timeout) > 0 ? Number(params.timeout) : this.config.timeout
    return { waitUntil, timeout }
  }

  /**
   * `shotium` 截图
   * @param name 模板名（plugin/path）
   * @param data 模板参数
   * @param data.tplFile 模板路径，必传
   * @param data.saveId  生成 html 名称，为空按 Miao-Yunzai 规则回退
   * @param data.imgType  生成图片类型：jpeg，png，webp
   * @param data.quality  图片质量 0-100，jpeg / webp 可传，默认 90
   * @param data.omitBackground  隐藏默认的白色背景，背景透明。jpeg 无 alpha 通道会忽略
   * @param data.path   截图保存路径。如果是相对路径，则从当前路径解析。不指定时不落盘
   * @param data.multiPage 是否分页截图，默认 false
   * @param data.multiPageHeight 分页状态下单张高度（css 像素），默认取配置
   * @param data.pageGotoParams 页面加载参数，waitUntil 只在配置为 auto 时生效
   * @param data.queueTimeout 可选，按次覆盖排队超时（毫秒）
   * @param data.requestTimeout 可选，按次覆盖端到端总超时（毫秒）
   * @param data.signal 可选，标准 AbortSignal，用于取消排队或渲染请求
   * @return img 不做 segment 包裹；multiPage 时返回数组；失败返回 false
   */
  async screenshot(name, data = {}) {
    data = data || {}
    const createdAt = Date.now()
    const signal = data.signal && typeof data.signal.aborted === "boolean" ? data.signal : null

    if (signal?.aborted) {
      this.metrics.cancelled++
      logger.warn(`[图片生成][${name}] 截图请求已取消 (阶段:admit，耗时:0ms)`)
      return false
    }

    const tplKey = this.getTplKey(name, data)
    const pathBusy = this.isTplBusy(tplKey)
    const canStartNow =
      !pathBusy && this.activeTasks.size + this.startingCount < this.config.maxConcurrency

    if (!canStartNow && this.waitingCount >= this.config.maxQueue) {
      this.metrics.rejected++
      logger.warn(
        `[图片生成][${name}] 渲染队列已满，拒绝请求 (执行中:${this.activeTasks.size}/${this.config.maxConcurrency} 排队:${this.waitingCount}/${this.config.maxQueue} 累计拒绝:${this.metrics.rejected})`,
      )
      return false
    }

    const queueTimeout = parseNonNegativeInt(data.queueTimeout, this.config.queueTimeout)
    const requestTimeout = parseNonNegativeInt(data.requestTimeout, this.config.requestTimeout)
    const queueDeadline = queueTimeout > 0 ? createdAt + queueTimeout : Infinity
    const requestDeadline = requestTimeout > 0 ? createdAt + requestTimeout : Infinity

    return new Promise(resolve => {
      const ctx = {
        id: ++this.nextTaskId,
        name,
        tplKey,
        createdAt,
        startedAt: 0,
        waitMs: 0,
        phase: "tpl_lock",
        state: canStartNow ? "starting" : "waiting",
        abandoned: false,
        settled: false,
        cancelError: null,
        signal,
        onSignalAbort: null,
        queueTimeout,
        requestTimeout,
        queueDeadline,
        requestDeadline,
        waitTimer: null,
        requestTimer: null,
        waiter: null,
        onInFlightCancel: null,
        pendingCapture: null,
        finishCaller: result => {
          if (ctx.settled) return
          ctx.settled = true
          this.cleanupControl(ctx)
          resolve(result)
        },
      }

      this.incrementTplPending(tplKey)
      this.pendingTasks.add(ctx)
      if (canStartNow) {
        this.startingCount++
      } else {
        this.waitingCount++
      }

      if (Number.isFinite(queueDeadline) && queueDeadline <= requestDeadline) {
        ctx.waitTimer = setTimeout(
          () => this.triggerControlError(ctx, "QUEUE_TIMEOUT"),
          Math.max(0, queueDeadline - Date.now()),
        )
      }
      if (Number.isFinite(requestDeadline)) {
        ctx.requestTimer = setTimeout(
          () => this.triggerControlError(ctx, "REQUEST_TIMEOUT"),
          Math.max(0, requestDeadline - Date.now()),
        )
      }
      if (signal) {
        ctx.onSignalAbort = () => this.triggerControlError(ctx, "CANCELLED")
        signal.addEventListener("abort", ctx.onSignalAbort, { once: true })
      }

      let tplPromise
      try {
        tplPromise = Promise.resolve(
          this.runWithTpl(name, data, async () => {
            if (ctx.abandoned || ctx.cancelError) return false
            try {
              await this.acquireSlot(ctx)
              return await this.captureScreenshot(name, data, ctx)
            } catch (err) {
              if (!ctx.cancelError) {
                this.metrics.failed++
                logger.error(`[图片生成][${name}] 图片生成失败`, err)
              }
              return false
            } finally {
              this.cleanupControl(ctx)
              if (ctx.pendingCapture) {
                await ctx.pendingCapture.catch(() => {})
                ctx.pendingCapture = null
              }
              if (ctx.startedAt) {
                const execMs = Date.now() - ctx.startedAt
                this.metrics.totalExecMs += execMs
                if (execMs > this.metrics.maxExecMs) this.metrics.maxExecMs = execMs
              }
              this.releaseTaskReservation(ctx)
              this.releaseMemory()
            }
          }),
        )
      } catch (err) {
        tplPromise = Promise.reject(err)
      }

      tplPromise.then(
        result => {
          ctx.finishCaller(result)
        },
        err => {
          if (!ctx.cancelError) {
            this.metrics.failed++
            logger.error(`[图片生成][${name}] 图片生成失败`, err)
          }
          this.releaseTaskReservation(ctx)
          ctx.finishCaller(false)
        },
      )
    })
  }

  /** 执行已取得模板路径锁与并发槽位的截图 */
  async captureScreenshot(name, data, ctx) {
    this.throwIfCancelled(ctx)

    ctx.phase = "deal_tpl"
    const savePath = this.dealTpl(name, data)
    if (!savePath) {
      this.metrics.failed++
      return false
    }
    this.throwIfCancelled(ctx)

    const pageHeight = Number(data.multiPageHeight) || this.config.multiPageHeight
    const type = data.multiPage ? "jpeg" : data.imgType || this.config.imgType

    const options = {
      file: pathToFileURL(path.resolve(_path, savePath)).href,
      type,
      viewport: { ...this.config.viewport },
      scale: this.config.scale,
      pageGotoParams: this.gotoParams(data.pageGotoParams),
      /** 模板通过相对路径引用各插件 resources 目录下的图片和字体，file:// 文档必须放开子资源读取 */
      allowFileAccess: true,
    }
    if (type !== "png") options.quality = Number(data.quality) || this.config.quality
    if (data.omitBackground && type !== "jpeg") options.omitBackground = true

    let ret = []
    if (!data.multiPage) {
      const result = await this.shotContainer("screenshot", options, ctx)
      if (ctx.cancelError || ctx.settled) return false
      ret.push(result.image)
      this.renderNum++
      logger.mark(
        `[图片生成][${name}][${this.renderNum}次] ${this.kb(result.image)} ${logger.green(`${Date.now() - ctx.createdAt}ms`)}${this.stats(result, ctx)}`,
      )
    } else {
      ret = await this.screenshotPages(name, options, pageHeight, ctx)
      if (ctx.cancelError || ctx.settled) return false
    }

    if (ret.length === 0 || !ret[0]) {
      this.metrics.failed++
      logger.error(`[图片生成][${name}] 图片生成为空`)
      return false
    }

    /** 图片已就绪，先摘除定时器与取消监听，避免在落盘或收尾微任务间隙被误判超时 */
    this.cleanupControl(ctx)

    if (data.path) {
      ctx.phase = "save"
      try {
        const file = path.resolve(_path, data.path)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, ret[0])
      } catch (err) {
        logger.error(`[图片生成][${name}] 图片保存失败 ${data.path}`, err)
      }
    }

    ctx.phase = "done"
    this.metrics.completed++
    return data.multiPage ? ret : ret[0]
  }

  /**
   * 分片截图
   *
   * puppeteer 那边是「改视窗高度、滚动、重截几次」，一次 multiPage 要重新布局 N 遍；
   * 这里交给引擎的 screenshotTiles()：文档只加载、布局、光栅化一次，
   * 引擎在光栅化的过程中按行切开、逐片编码，同一时刻只存在一片的位图。
   * 每一片都是同一次布局的结果，不会出现分片之间对不上的情况。
   *
   * 片数是 ceil(高度 / 单片高度)，最后一片是余数；
   * puppeteer 那边用的是 round，最后一片不足半页时会并进上一页，这里不并。
   *
   * @param name 模板名
   * @param options 引擎参数
   * @param pageHeight 单张高度（css 像素）
   * @param ctx 本次请求上下文
   */
  async screenshotPages(name, options, pageHeight, ctx) {
    const height = Math.min(MAX_TILE_HEIGHT, Math.max(1, Math.round(pageHeight)))
    const result = await this.shotContainer("screenshotTiles", { ...options, tile: { height } }, ctx)
    if (ctx.cancelError || ctx.settled) return []
    const ret = result.tiles.map(tile => tile.image).filter(Boolean)

    ret.forEach((image, i) => {
      this.renderNum++
      logger.mark(`[图片生成][${name}][${i + 1}/${ret.length}] ${this.kb(image)}`)
    })
    logger.mark(`[图片生成][${name}] 处理完成${this.stats(result, ctx)}`)
    return ret
  }

  /** 每 releaseMemoryEvery 张把引擎能重建的内存还给系统，对应 puppeteer 的定期重启 */
  releaseMemory() {
    const every = this.config.releaseMemoryEvery
    if (
      !every ||
      this.renderNum - this.lastReleaseRenderNum < every ||
      this.activeTasks.size > 0 ||
      this.startingCount > 0 ||
      this.waitingCount > 0
    ) {
      return
    }
    this.lastReleaseRenderNum = this.renderNum
    if (this.config.mode === "daemon") {
      /** 守护进程客户端不暴露 releaseMemory（由守护进程自身按空闲计时回收） */
      if (typeof this.client?.releaseMemory === "function") {
        this.client.releaseMemory({ releaseWorkingSet: false }).catch(() => {})
      }
    } else if (this.started) {
      shotium.releaseMemory({ releaseWorkingSet: false })
    }
  }

  /** 计算图片大小 */
  kb(buf) {
    return `${(buf.length / 1024).toFixed(2)}KB`
  }

  /** 引擎侧与队列统计 */
  stats(result, ctx) {
    if (!this.config.logStats) return ""
    const parts = []
    if (ctx) {
      const execMs = ctx.startedAt ? Date.now() - ctx.startedAt : 0
      parts.push(`等待:${ctx.waitMs}ms 执行:${execMs}ms`)
    }
    if (result?.stats) {
      const s = result.stats
      parts.push(
        `请求:${s.requests}(缓存${s.fromCache}/失败${s.failed}) 引擎:${s.timing.total.toFixed(1)}ms`,
      )
    }
    return parts.length > 0 ? ` ${parts.join(" ")}` : ""
  }

  /** 关闭引擎，并取消当前仍在排队等待的任务 */
  async stop() {
    for (const ctx of Array.from(this.pendingTasks)) {
      this.triggerControlError(ctx, "CANCELLED", "shotium 引擎正在关闭，已取消排队中的请求")
    }
    if (this.config.mode === "daemon") {
      this.connectGeneration++
      this.connecting = null
      this.client?.close()
      this.client = null
      return
    }
    if (this.started) {
      this.started = false
      await shotium.stop()
    }
  }
}
