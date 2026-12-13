/** 两种登录的唯一凭据选择者。只读App，私有加密快照位于DSH home而非源码目录。 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, chmod, lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { readFileSync, lstatSync } from 'node:fs'
import { classifyCredentialKind, credentialBaseUrl, loadZhanluCredential } from './credential.js'
import { normalizePlatformSelection, resolvePlatform } from './platform.js'

export const LOGIN_MODES = Object.freeze({
  lingji: { label: '灵畿', baseUrl: 'http://rdcloud.4c.hq.cmcc/cmdevops-aiplus-agent-gateway/aigateway' },
  ecloud: { label: '移动云', baseUrl: 'https://ecloud.10086.cn/api/query/aigateway' },
})

/** 网关地址归一化：去尾斜杠 + 小写主机，避免大小写/尾斜杠差异被误判成陌生网关。 */
function normalizeGatewayUrl(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) return ''
  try {
    const url = new URL(text)
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return text.replace(/\/+$/, '').toLowerCase()
  }
}

/** 网关主机 → 登录方式的兜底表（地址换路径时仍能认出来源）。 */
const LOGIN_HOSTS = Object.freeze({
  'ecloud.10086.cn': 'ecloud',
  'rdcloud.4c.hq.cmcc': 'lingji',
})

/**
 * 按网关地址判定登录方式。
 *
 * 先精确比对 `LOGIN_MODES` 的固定地址；不中时按主机名兜底——1.8.1 起网关
 * 由云会话下发，路径可能带渠道后缀，精确比对会漏判成「不属于已知网关」。
 *
 * @param {Record<string, unknown> | undefined} metadata
 * @returns {'lingji' | 'ecloud' | undefined}
 */
export function classifyLogin(metadata) {
  const url = normalizeGatewayUrl(metadata?.modelBaseUrl ?? metadata?.mobileModelBaseUrl)
  if (url.length === 0) return undefined
  const exact = Object.keys(LOGIN_MODES).find((mode) => normalizeGatewayUrl(LOGIN_MODES[mode].baseUrl) === url)
  if (exact !== undefined) return /** @type {'lingji' | 'ecloud'} */ (exact)
  try {
    const host = new URL(url).host.toLowerCase()
    const mode = LOGIN_HOSTS[host]
    if (mode !== undefined) return /** @type {'lingji' | 'ecloud'} */ (mode)
  } catch {
    // 非法 URL 已经在上一步被归一成字符串，这里没有更多可判断的信息。
  }
  return undefined
}

export function credentialIdentity(credential) {
  // 令牌种类进身份：同一账号从 sk- 切到云会话后目录缓存必须换一份，
  // 否则会拿旧密钥时期的目录去校验新凭据。
  return createHash('sha256')
    .update(JSON.stringify([credential.apiKey, credential.type ?? 'api', credential.metadata.modelBaseUrl]))
    .digest('hex')
}
export class LoginError extends Error {
  constructor(code, message) { super(message); this.code = code }
}
const missing = () => new LoginError('login-missing', '尚未保存该登录凭据，请先在湛卢 App 登录对应账号，再点击“读取当前登录”')

/**
 * App 侧凭据读取失败后的静默期。
 *
 * 湛卢退出登录会直接删掉 `auth_zhanlu.json`（App 内 `d9()` 的实现），退出
 * App 也可能让文件暂时不在。`read()` 每次请求都会顺带尝试刷新快照，不设
 * 静默期就是「每个 token 都 stat 一次不存在的文件」——纯浪费，还会在日志里
 * 刷满 ENOENT。失败结论缓存 60 秒，到期自动重试，App 重新登录后能自愈。
 */
const SOURCE_RETRY_MS = 60_000
function encrypt(value, key) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), body: body.toString('base64') }
}
function decrypt(value, key) {
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'))
  cipher.setAuthTag(Buffer.from(value.tag, 'base64'))
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(value.body, 'base64')), cipher.final()]).toString('utf8'))
}

export class LoginStore {
  /**
   * @param {object} params
   * @param {string} params.directory 快照目录（DSH home 下，平台无关）
   * @param {string} [params.dataDir] 湛卢数据目录显式覆盖（优先级最高）
   * @param {unknown} [params.platform] 平台选择（auto | mac | windows）；缺省按系统检测
   * @param {(options?: object) => Promise<object>} [params.loadSource] 注入用于测试
   */
  constructor({ directory, dataDir, loadSource = loadZhanluCredential, platform }) {
    this.directory = directory; this.dataDir = dataDir; this.loadSource = loadSource
    this.platformSelection = normalizePlatformSelection(platform)
    this.platform = resolvePlatform(this.platformSelection)
    // `preferFallback` 记住「网关拒收云会话令牌、应改用留档 sk- 凭据」这一结论：
    // 落盘能让下次启动直接走对路，不必先吃一个 401 再翻牌。
    this.state = { version: 1, active: null, slots: {}, preferFallback: false }; this.tail = Promise.resolve(); this.loaded = false
    this.revision = 0
    /**
     * App 侧凭据的可用性（只描述「能不能从湛卢读」，不描述「能不能用网关」）。
     *
     * `ok === null` 表示还没试过；`ok === false` 时在 {@link SOURCE_RETRY_MS}
     * 内跳过重试。UI 用它解释「为什么账号信息停在旧值」。
     *
     * @type {{ ok: boolean | null, code?: string, message?: string, checkedAt: number }}
     */
    this.sourceState = { ok: null, checkedAt: 0 }
    this.sourceRetryMs = SOURCE_RETRY_MS
  }
  /** 切换平台选择（auto | mac | windows）；只影响 App 数据目录的解析，不动快照。 */
  setPlatform(selection) {
    this.platformSelection = normalizePlatformSelection(selection)
    this.platform = resolvePlatform(this.platformSelection)
    return this.platform
  }
  // 仅为启动期模型校验提供已绑定身份；不创建文件、不解密App原文件。
  // POSIX 权限位检查只在有 POSIX 权限语义的平台上执行：Windows 的 mode 位是
  // 合成值（文件 0o666、目录 0o777），`mode & 0o077` 恒非零——照搬会让 peek()
  // 在 Windows 上永远返回 null，已保存的登录凭据全部失效（v0.3.2 的实际 bug）。
  #posixGuard(info) {
    if (this.platform === 'windows') return true
    return !(info.mode & 0o077)
  }
  peek() {
    try {
      const root = lstatSync(this.directory)
      if (!root.isDirectory() || root.isSymbolicLink() || !this.#posixGuard(root)) return null
      for (const name of ['vault.key', 'logins.json']) {
        const info = lstatSync(join(this.directory, name))
        if (!info.isFile() || info.isSymbolicLink() || !this.#posixGuard(info)) return null
      }
      const state = JSON.parse(readFileSync(join(this.directory, 'logins.json'), 'utf8'))
      if (state.version !== 1 || !Object.hasOwn(LOGIN_MODES, state.active)) return null
      const credential = decrypt(state.slots[state.active], readFileSync(join(this.directory, 'vault.key')))
      if (!credential.apiKey || classifyLogin(credential.metadata) !== state.active) return null
      return { ...credential, mode: state.active }
    } catch { return null }
  }
  serial(fn) {
    const next = this.tail.then(fn); this.tail = next.catch(() => {}); return next
  }
  async regular(path) {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) throw new LoginError('vault-unsafe', '登录存储不是普通文件，已停止读取')
    // Windows 没有 POSIX 权限位，chmod 无意义（且在部分 ACL 下报 EPERM），跳过。
    if (this.platform === 'windows') return
    await chmod(path, 0o600)
  }
  async init() {
    if (this.loaded) return
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const info = await lstat(this.directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new LoginError('vault-unsafe', '登录存储目录不安全')
    if (this.platform !== 'windows') await chmod(this.directory, 0o700)
    const keyPath = join(this.directory, 'vault.key')
    try { await this.regular(keyPath); this.key = await readFile(keyPath) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      try { await writeFile(keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 }) }
      catch (e) { if (e.code !== 'EEXIST') throw e }
      await this.regular(keyPath); this.key = await readFile(keyPath)
    }
    if (this.key.length !== 32) throw new LoginError('vault-invalid', '登录存储密钥无效，请检查本地存储')
    const path = join(this.directory, 'logins.json')
    try {
      await this.regular(path)
      const parsed = JSON.parse(await readFile(path, 'utf8'))
      if (parsed.version !== 1 || !parsed.slots || (parsed.active !== null && !LOGIN_MODES[parsed.active])) throw new Error()
      this.state = { ...parsed, preferFallback: parsed.preferFallback === true }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new LoginError('vault-invalid', '登录存储损坏，已停止切换，未覆盖旧文件')
    }
    this.loaded = true
  }
  async persist(next) {
    const target = join(this.directory, 'logins.json'), tmp = `${target}.${randomBytes(8).toString('hex')}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
      await rename(tmp, target)
    } finally { await unlink(tmp).catch(() => {}) }
    this.state = next; this.revision++
  }
  /**
   * 解出某个登录方式的凭据。
   *
   * `which='fallback'` 时返回上次被云会话替换掉的 sk- 凭据（见 `captureSource`）：
   * 1.8.1 的落盘只有云会话令牌，万一网关仍只认虚拟密钥，这条退路能救回来。
   *
   * @param {'lingji' | 'ecloud'} mode
   * @param {'primary' | 'fallback'} [which]
   * @returns {{ apiKey: string, type: string, metadata: Record<string, unknown>, cloudSession?: object, baseUrl?: string, mode: string }}
   */
  decode(mode, which = 'primary') {
    const slot = this.state.slots[mode]
    if (!slot) throw missing()
    if (which === 'fallback') {
      const previous = slot.previous
      if (!previous || typeof previous.apiKey !== 'string' || previous.apiKey.length === 0) {
        throw new LoginError('login-missing', '该登录方式没有可用的备用凭据')
      }
      return { ...previous, type: previous.type ?? 'api', mode }
    }
    try {
      const value = decrypt(slot, this.key)
      if (typeof value.apiKey !== 'string' || !value.apiKey) throw new Error()
      const metadata = { .../** @type {Record<string, unknown>} */ (value.metadata ?? {}) }
      // 网关地址优先用凭据自带（云会话下发），缺失时才回落到该登录方式的固定地址。
      const baseUrl = credentialBaseUrl({ metadata, cloudSession: value.cloudSession }) ?? LOGIN_MODES[mode].baseUrl
      metadata.modelBaseUrl = baseUrl
      if (classifyLogin(metadata) !== mode) throw new Error()
      const type = typeof value.type === 'string' ? value.type : classifyCredentialKind(undefined, value.apiKey)
      return { apiKey: value.apiKey, type, metadata, cloudSession: value.cloudSession, baseUrl, mode }
    } catch { throw new LoginError('vault-invalid', '该登录凭据无法解密或与网关不匹配，请重新读取对应登录') }
  }
  /**
   * 从湛卢 App 读一次凭据并更新快照。
   *
   * 无静默期，并且**无论成功还是失败都更新 {@link sourceState}**：用户点
   * 「读取当前登录」失败时，UI 也能立刻看到原因，而不是等一次顺带刷新。
   *
   * @returns {Promise<string>}
   */
  async captureSource() {
    const now = Date.now()
    try {
      return await this.#captureSourceOnce()
    } catch (error) {
      this.sourceState = {
        ok: false,
        code: /** @type {any} */ (error)?.code,
        message: error instanceof Error ? error.message : String(error),
        checkedAt: now,
      }
      throw error
    }
  }

  /**
   * `captureSource` 的实际实现（不维护状态，便于两条入口复用）。
   *
   * @returns {Promise<string>}
   */
  async #captureSourceOnce() {
    const credential = await this.loadSource({ dataDir: this.dataDir, platform: this.platformSelection })
    const type = typeof credential.type === 'string'
      ? credential.type
      : classifyCredentialKind(undefined, credential.apiKey)
    // 1.8.1 起落盘的是云会话令牌（UUID，type=zhanlu_session），不再是 sk- 虚拟密钥。
    // 旧版本这里只认 sk-，会把 1.8.1 的登录整个挡在门外（快照永不更新）。
    if (typeof credential.apiKey !== 'string' || credential.apiKey.length === 0 || (type !== 'api' && type !== 'session')) {
      throw new LoginError(
        'credential-unusable',
        '湛卢当前落盘的令牌既不是 sk- 虚拟密钥也不是云会话令牌，已保留原有可用凭据未覆盖',
      )
    }
    const cloudChannel = credential.cloudSession?.channel
    const mode = classifyLogin(credential.metadata)
      ?? (cloudChannel === 'ecloud' || cloudChannel === 'lingji' ? cloudChannel : undefined)
    if (!mode) throw new LoginError('login-unknown', '当前登录的网关不属于灵畿或移动云，未保存凭据')
    let old = null
    // 仅以刚从App成功解密、且网关已匹配的新凭据修复损坏slot；不猜测旧密文。
    try { old = this.state.slots[mode] ? this.decode(mode) : null } catch { /* 新的有效源允许修复该模式 */ }
    const baseUrl = credentialBaseUrl(credential) ?? LOGIN_MODES[mode].baseUrl
    const changed = old === null
      || old.type !== type
      || old.apiKey !== credential.apiKey
      || old.baseUrl !== baseUrl
    if (changed) {
      // 用云会话替换 sk- 快照前，先把旧 sk- 凭据留档：网关若仍要求虚拟密钥，
      // 运行时可以退回它（见 index 的 fallback 逻辑），不必让用户重新登录。
      const previous = old !== null && old.type === 'api' && type !== 'api'
        ? { apiKey: old.apiKey, type: old.type, metadata: old.metadata, baseUrl: old.baseUrl, savedAt: Date.now() }
        : this.state.slots[mode]?.previous
      const next = {
        ...this.state,
        active: this.state.active ?? mode,
        // 令牌真的换了（重新登录/轮换）就清掉上次的退让结论：新令牌值得再试一次。
        preferFallback: old !== null && old.apiKey !== credential.apiKey
          ? false
          : this.state.preferFallback === true,
        slots: {
          ...this.state.slots,
          [mode]: {
            ...encrypt({ apiKey: credential.apiKey, type, metadata: credential.metadata, cloudSession: credential.cloudSession }, this.key),
            savedAt: Date.now(),
            ...(previous ? { previous } : {}),
          },
        },
      }
      await this.persist(next)
    }
    return mode
  }

  /**
   * 带静默期的 `captureSource`。
   *
   * 只给「顺带刷新」用（{@link read}）：失败过一次就在 {@link SOURCE_RETRY_MS}
   * 内不再碰 App 的文件，直接抛缓存的失败原因。
   *
   * 用户显式点「读取当前登录」时走**不带**静默期的 {@link captureSource}——
   * 那种场景必须真的读一次，不能拿 60 秒前的结论敷衍。
   *
   * @returns {Promise<string>}
   */
  async captureSourceThrottled() {
    const now = Date.now()
    if (this.sourceState.ok === false && now - this.sourceState.checkedAt < this.sourceRetryMs) {
      const cached = new LoginError(
        this.sourceState.code ?? 'source-unavailable',
        this.sourceState.message ?? '湛卢 App 侧凭据暂不可用',
      )
      // 标记为「按静默期跳过」，调用方据此避免把陈旧的失败写进状态。
      cached.skipped = true
      throw cached
    }
    // captureSource 自己维护 sourceState（含失败分支），这里直接透传即可。
    const mode = await this.captureSource()
    this.sourceState = { ok: true, checkedAt: Date.now() }
    return mode
  }
  async read() {
    return this.serial(async () => {
      await this.init()
      // App切换另一种登录时可留档，但不能覆盖用户明确选择的active。
      try { await this.captureSourceThrottled() } catch (e) { if (!this.state.active || !this.state.slots[this.state.active]) throw e }
      if (!this.state.active) throw missing()
      // 已判定网关只认虚拟密钥时直接给留档 sk-：不必每个调用方各自记得这个开关。
      if (this.state.preferFallback === true) {
        try { return this.decode(this.state.active, 'fallback') } catch { /* 无留档则继续用主凭据 */ }
      }
      return this.decode(this.state.active)
    })
  }
  /**
   * 读取备用凭据（被云会话替换掉的 sk- 快照）。
   *
   * 读不到就抛 `login-missing`：调用方据此保持主凭据，不做任何猜测。
   *
   * @returns {Promise<object>}
   */
  async readFallback() {
    return this.serial(async () => {
      await this.init()
      if (!this.state.active) throw missing()
      return this.decode(this.state.active, 'fallback')
    })
  }
  async capture() {
    return this.serial(async () => { await this.init(); await this.captureSource(); return this.status() })
  }
  async select(mode) {
    return this.serial(async () => {
      if (!Object.hasOwn(LOGIN_MODES, mode)) throw new LoginError('login-invalid', '请选择灵畿或移动云')
      await this.init()
      try { await this.captureSource() } catch { /* 已保存凭据允许离线切换；绝不跨模式兜底 */ }
      const credential = this.decode(mode)
      if (this.state.active !== mode) await this.persist({ ...this.state, active: mode })
      return credential
    })
  }
  /** 是否已决定改用留档的 sk- 凭据（网关拒收云会话令牌）。 */
  get preferFallback() {
    return this.state.preferFallback === true
  }

  /**
   * 记录／清除「改用留档 sk- 凭据」的结论。
   *
   * 只由目录刷新在收到 401/403 时调用；结论落盘，下次启动直接生效，
   * 不必先吃一个 401 再翻牌。
   *
   * @param {boolean} value
   * @returns {Promise<boolean>} 落盘后的取值
   */
  async setPreferFallback(value) {
    return this.serial(async () => {
      await this.init()
      const next = value === true
      if ((this.state.preferFallback === true) === next) return this.preferFallback
      await this.persist({ ...this.state, preferFallback: next })
      return this.preferFallback
    })
  }

  status() {
    return {
      active: this.state.active,
      /** 是否已决定改用留档 sk-（网关拒收云会话令牌）。 */
      preferFallback: this.state.preferFallback === true,
      /**
       * App 侧凭据读取状态：`ok` 为 true 表示刚从湛卢读到并刷新了快照；
       * false 表示读不到（App 退出登录/未运行），此时用的是 DSH 自己的快照，
       * **不影响网关调用**。
       */
      source: {
        ok: this.sourceState.ok,
        code: this.sourceState.code,
        message: this.sourceState.message,
        checkedAt: this.sourceState.checkedAt || null,
      },
      modes: Object.entries(LOGIN_MODES).map(([id, info]) => ({
        id, ...info, saved: !!this.state.slots[id], savedAt: this.state.slots[id]?.savedAt ?? null,
      })),
    }
  }
}
