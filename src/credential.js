/**
 * 湛卢（Zhanlu）凭据读取与解密。
 *
 * 湛卢把网关凭据以 AES-256-GCM 密文写在数据目录的
 * `auth_zhanlu.json`，主密钥是同目录的
 * `.zhanlu-auth.key`（32 字节原始密钥，权限 600）。
 *
 * 数据目录按平台解析（见 `./platform.js`）：macOS/Linux 走 XDG 布局，
 * Windows 依次探测 `%APPDATA%` / `%LOCALAPPDATA%` 等候选；可用
 * `platform` 选择显式指定 mac/windows，用 `dataDir` 直接指定目录。
 *
 * 密文写法（对齐湛卢 `zl` 内 `Dm6` 实现）：
 *   - algorithm  : aes-256-gcm
 *   - key        : .zhanlu-auth.key 的 32 字节原始内容（不做 KDF、不派生）
 *   - iv         : metadata.iv，base64，12 字节
 *   - authTag    : metadata.tag，base64，16 字节
 *   - AAD        : 无
 *   - ciphertext : 顶层 key 字段，base64
 *   - 版本标记   : metadata.cipherVersion === 'zhanlu-auth-v1'
 *
 * 关键点：ciphertext 与 authTag 必须分开传入，把 tag 拼进密文会导致
 * `unable to authenticate data`。这一点在探测阶段踩过坑，勿改回。
 *
 * @module dsh-zhanlu-connect/credential
 */

import { createDecipheriv } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_PLATFORM, resolvePlatform, zhanluDataDirCandidates } from './platform.js'

/** 本模块认识的密文版本；其他版本一律拒绝而不是猜测。 */
export const CIPHER_VERSION = 'zhanlu-auth-v1'

/**
 * 第二密文块的版本（湛卢 App 1.8.1 起）。
 *
 * 新版把账号资料、网关地址与云会话从 `metadata` 搬进了
 * `metadata.profileCipher`：同样是 AES-256-GCM + `.zhanlu-auth.key`，
 * 但**必须带 AAD** 才解得开（{@link PROFILE_AAD}）。`key` 字段仍然无 AAD。
 */
export const PROFILE_CIPHER_VERSION = 'zhanlu-credential-v1'

/** profile 密文的 AAD；与 App 端常量 `zhanlu-profile-v2` 必须逐字一致。 */
export const PROFILE_AAD = 'zhanlu-profile-v2'

/** 主密钥长度（AES-256）。 */
const MASTER_KEY_BYTES = 32

/** GCM 规范 IV 长度。 */
const GCM_IV_BYTES = 12

/** GCM 认证标签长度。 */
const GCM_TAG_BYTES = 16

/** 记录湛卢凭据的文件名。 */
export const AUTH_FILENAME = 'auth_zhanlu.json'

/** 记录主密钥的文件名。 */
export const MASTER_KEY_FILENAME = '.zhanlu-auth.key'

/**
 * 湛卢数据目录（首选候选）。
 *
 * 按平台候选列表解析（见 {@link zhanluDataDirCandidates}）：macOS/Linux 走
 * XDG 布局并尊重 `XDG_DATA_HOME`；Windows 依次候选 `%APPDATA%` 等位置。
 * 这里返回**首选候选**（不探测存在性）——只展示路径、不读凭据的场景用它；
 * 真正读取凭据时走 {@link loadZhanluCredential} 的按序探测。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {unknown} [platform] 平台选择（auto | mac | windows）；缺省按系统检测
 * @returns {string}
 */
export function zhanluDataDir(env = process.env, platform = DEFAULT_PLATFORM) {
  return zhanluDataDirCandidates(resolvePlatform(platform), env)[0]
}

/**
 * 按候选列表解析出实际可用的数据目录。
 *
 * `dataDir` 显式指定时原样使用（测试与手工排障用）；否则按平台候选列表
 * 探测：取第一个存在 `auth_zhanlu.json` 的候选，都不存在时回落首选候选，
 * 让错误提示指向最可能的位置而不是含糊的「没找到」。
 *
 * @param {object} [options]
 * @param {string} [options.dataDir] 覆盖数据目录（优先级最高）
 * @param {unknown} [options.platform] 平台选择（auto | mac | windows）
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<string>}
 */
async function resolveAuthDataDir(options = {}) {
  if (options.dataDir !== undefined && options.dataDir.length > 0) return options.dataDir
  const env = options.env ?? process.env
  const platform = resolvePlatform(options.platform)
  const candidates = zhanluDataDirCandidates(platform, env)
  for (const candidate of candidates) {
    try {
      await access(join(candidate, AUTH_FILENAME))
      return candidate
    } catch {
      // 该候选没有凭据文件，继续下一个；都不存在时回落首选。
    }
  }
  return candidates[0]
}

/**
 * 凭据不可用的原因，用封闭枚举表达。
 *
 * 界面与日志按 code 分支，不去匹配 message 文案——文案会改，code 不会。
 *
 * @typedef {'no-auth-file'
 *   | 'no-master-key'
 *   | 'master-key-bad-length'
 *   | 'malformed-auth-file'
 *   | 'not-encrypted'
 *   | 'unsupported-cipher-version'
 *   | 'decrypt-failed'
 *   | 'signed-out'} ZhanluCredentialFailureCode
 */

/** 读取凭据失败时抛出的错误，带稳定 code 与可读原因。 */
export class ZhanluCredentialError extends Error {
  /**
   * @param {ZhanluCredentialFailureCode} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'ZhanluCredentialError'
    this.code = code
  }
}

/**
 * 判断一个解析后的凭据对象是否是加密形态。
 *
 * 与湛卢 `reA()` 的判据一致：cipherVersion 必须恰好等于本版本，
 * 且 iv/tag 都是非空字符串。
 *
 * @param {unknown} metadata
 * @returns {boolean}
 */
export function isEncryptedCredential(metadata) {
  if (metadata === null || typeof metadata !== 'object') return false
  const m = /** @type {Record<string, unknown>} */ (metadata)
  return (
    m.cipherVersion === CIPHER_VERSION &&
    typeof m.iv === 'string' &&
    m.iv.length > 0 &&
    typeof m.tag === 'string' &&
    m.tag.length > 0
  )
}

/**
 * 用主密钥解开一段 `zhanlu-auth-v1` 密文。
 *
 * @param {object} params
 * @param {Buffer} params.masterKey 32 字节原始密钥
 * @param {string} params.ciphertextBase64 顶层 key 字段
 * @param {string} params.ivBase64 metadata.iv
 * @param {string} params.tagBase64 metadata.tag
 * @returns {string} 明文
 */
export function decryptCredential({ masterKey, ciphertextBase64, ivBase64, tagBase64 }) {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new ZhanluCredentialError(
      'master-key-bad-length',
      `${MASTER_KEY_FILENAME} must be ${MASTER_KEY_BYTES} bytes, got ${masterKey.length}`,
    )
  }
  const iv = Buffer.from(ivBase64, 'base64')
  const tag = Buffer.from(tagBase64, 'base64')
  if (iv.length !== GCM_IV_BYTES) {
    throw new ZhanluCredentialError('decrypt-failed', `iv must be ${GCM_IV_BYTES} bytes, got ${iv.length}`)
  }
  if (tag.length !== GCM_TAG_BYTES) {
    throw new ZhanluCredentialError('decrypt-failed', `auth tag must be ${GCM_TAG_BYTES} bytes, got ${tag.length}`)
  }
  let plain
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
    decipher.setAuthTag(tag)
    plain = Buffer.concat([
      decipher.update(Buffer.from(ciphertextBase64, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch (error) {
    // 把底层 OpenSSL 文案统一成稳定 code，调用方只认 code。
    throw new ZhanluCredentialError(
      'decrypt-failed',
      `无法解密湛卢凭据（主密钥与密文不匹配或密文已损坏）: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (plain.trim().length === 0) {
    throw new ZhanluCredentialError('signed-out', '解密结果为空，湛卢凭据无效')
  }
  return plain
}

/**
 * 取出并归一化 `metadata.profileCipher`。
 *
 * App 把它存成 JSON 字符串（不是对象）：`{cipherVersion, iv, tag, data}`。
 * 非法形态一律抛 `malformed-profile`——静默忽略会让「账号信息全空」变成
 * 一道难查的悬案（1.8.1 首次登录就踩过这个坑）。
 *
 * @param {Record<string, unknown>} metadata
 * @returns {{ cipherVersion: string, iv: string, tag: string, data: string } | undefined}
 */
export function parseProfileCipher(metadata) {
  const raw = metadata?.profileCipher
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ZhanluCredentialError('malformed-profile', '湛卢 profileCipher 不是字符串')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ZhanluCredentialError(
      'malformed-profile',
      `湛卢 profileCipher 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new ZhanluCredentialError('malformed-profile', '湛卢 profileCipher 不是对象')
  }
  const blob = /** @type {Record<string, unknown>} */ (parsed)
  // App 端允许两代标记：`cipherVersion` 或旧的 `version: 1`。
  const version = typeof blob.cipherVersion === 'string'
    ? blob.cipherVersion
    : blob.version === 1 ? PROFILE_CIPHER_VERSION : undefined
  if (version !== PROFILE_CIPHER_VERSION) {
    throw new ZhanluCredentialError(
      'unsupported-profile-version',
      `不支持的 profile 密文版本：${String(version)}（本插件只认识 ${PROFILE_CIPHER_VERSION}）`,
    )
  }
  for (const field of ['iv', 'tag', 'data']) {
    if (typeof blob[field] !== 'string' || /** @type {string} */ (blob[field]).length === 0) {
      throw new ZhanluCredentialError('malformed-profile', `湛卢 profileCipher 缺少 ${field}`)
    }
  }
  return {
    cipherVersion: version,
    iv: /** @type {string} */ (blob.iv),
    tag: /** @type {string} */ (blob.tag),
    data: /** @type {string} */ (blob.data),
  }
}

/**
 * 解开 profile 密文块（AAD 绑定）。
 *
 * 返回的对象是「键 → 字符串」的扁平表：账号资料字段直接拍平，
 * `cloudSession` 是被序列化成字符串的嵌套对象（由 {@link parseCloudSession} 再解一层）。
 *
 * @param {object} params
 * @param {Buffer} params.masterKey 32 字节主密钥
 * @param {{ iv: string, tag: string, data: string }} params.blob
 * @returns {Record<string, string>}
 */
export function decryptProfile({ masterKey, blob }) {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new ZhanluCredentialError(
      'master-key-bad-length',
      `${MASTER_KEY_FILENAME} must be ${MASTER_KEY_BYTES} bytes, got ${masterKey.length}`,
    )
  }
  const iv = Buffer.from(blob.iv, 'base64')
  const tag = Buffer.from(blob.tag, 'base64')
  if (iv.length !== GCM_IV_BYTES) {
    throw new ZhanluCredentialError('decrypt-failed', `profile iv must be ${GCM_IV_BYTES} bytes, got ${iv.length}`)
  }
  if (tag.length !== GCM_TAG_BYTES) {
    throw new ZhanluCredentialError('decrypt-failed', `profile auth tag must be ${GCM_TAG_BYTES} bytes, got ${tag.length}`)
  }
  let plain
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
    // 顺序不能换：setAAD 必须在 update 之前，且 AAD 要么全给要么不给。
    decipher.setAAD(Buffer.from(PROFILE_AAD))
    decipher.setAuthTag(tag)
    plain = Buffer.concat([
      decipher.update(Buffer.from(blob.data, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch (error) {
    throw new ZhanluCredentialError(
      'decrypt-failed',
      `无法解密湛卢 profile（AAD 不匹配或密文已损坏）: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(plain)
  } catch (error) {
    throw new ZhanluCredentialError(
      'decrypt-failed',
      `湛卢 profile 明文不是 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ZhanluCredentialError('decrypt-failed', '湛卢 profile 明文不是对象')
  }
  /** @type {Record<string, string>} */
  const out = {}
  for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (parsed))) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

/**
 * 解析 profile 里的 `cloudSession`（1.8.1 起的云会话），并挑出可用网关。
 *
 * 结构（实测）：
 * ```
 * { sessionId, channel, cloudBaseUrl, refreshToken, refreshExpiresAt,
 *   gateways: [{ id: 'official', baseUrl: 'https://…/aigateway' }] }
 * ```
 *
 * 校验 `sessionId` 与凭据 `key` 明文一致：两者一旦不等，说明文件被改过或
 * 语义变了，宁可当作没有云会话，也不要用错密钥去打网关。
 *
 * @param {Record<string, string> | undefined} profile
 * @param {string} [sessionId] 凭据 key 的明文
 * @returns {{ sessionId?: string, channel?: string, cloudBaseUrl?: string, refreshToken?: string, refreshExpiresAt?: number, gateways: Array<{ id: string, baseUrl: string }> } | undefined}
 */
export function parseCloudSession(profile, sessionId) {
  const raw = profile?.cloudSession
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const session = /** @type {Record<string, unknown>} */ (parsed)
  const id = typeof session.sessionId === 'string' ? session.sessionId : undefined
  if (sessionId !== undefined && id !== undefined && id !== sessionId) return undefined
  const gateways = Array.isArray(session.gateways)
    ? session.gateways
      .filter((entry) => entry !== null && typeof entry === 'object')
      .map((entry) => /** @type {Record<string, unknown>} */ (entry))
      .filter((entry) => typeof entry.baseUrl === 'string' && /** @type {string} */ (entry.baseUrl).length > 0)
      .map((entry) => ({
        id: typeof entry.id === 'string' ? entry.id : 'default',
        baseUrl: /** @type {string} */ (entry.baseUrl),
      }))
    : []
  return {
    sessionId: id,
    channel: typeof session.channel === 'string' ? session.channel : undefined,
    cloudBaseUrl: typeof session.cloudBaseUrl === 'string' ? session.cloudBaseUrl : undefined,
    refreshToken: typeof session.refreshToken === 'string' ? session.refreshToken : undefined,
    refreshExpiresAt: typeof session.refreshExpiresAt === 'number' ? session.refreshExpiresAt : undefined,
    gateways,
  }
}

/**
 * 凭据对应的模型网关根地址。
 *
 * 优先级：云会话里的 `official` 网关 → 云会话第一个网关 → metadata 自带地址。
 * 1.8.1 起地址真的会变（App 可按渠道下发不同网关），因此不能只看 metadata。
 *
 * @param {{ metadata?: Record<string, unknown>, cloudSession?: { gateways?: Array<{ id: string, baseUrl: string }> } }} credential
 * @returns {string | undefined}
 */
export function credentialBaseUrl(credential) {
  const gateways = credential?.cloudSession?.gateways ?? []
  const preferred = gateways.find((entry) => entry.id === 'official') ?? gateways[0]
  if (preferred !== undefined && preferred.baseUrl.length > 0) return preferred.baseUrl
  const meta = credential?.metadata ?? {}
  for (const key of ['modelBaseUrl', 'mobileModelBaseUrl']) {
    const value = meta[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * 云会话令牌（1.8.1 起）的形态：标准 UUID。
 *
 * 只用来**判断类型**，不当作校验——真正的合法性由网关裁决。
 */
export const SESSION_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 判定凭据种类：`api`（sk- 虚拟密钥）还是 `session`（云会话令牌）。
 *
 * 判定顺序：落盘的 `type` 声明 → 令牌形态。1.8.1 落盘写的是
 * `type: "zhanlu_session"`；更早的版本没有这个字段，只能看令牌。
 *
 * @param {unknown} declaredType 落盘里的 `type` 字段
 * @param {string} token 解密后的令牌明文
 * @returns {'api' | 'session' | 'unknown'}
 */
export function classifyCredentialKind(declaredType, token) {
  const declared = typeof declaredType === 'string' ? declaredType.trim().toLowerCase() : ''
  if (declared.includes('session')) return 'session'
  if (declared === 'api' || declared === 'virtual-key' || declared === 'virtualkey') return 'api'
  if (typeof token === 'string' && token.startsWith('sk-')) return 'api'
  if (typeof token === 'string' && SESSION_TOKEN_PATTERN.test(token)) return 'session'
  return 'unknown'
}

/**
 * 兼容两种落盘布局：
 *
 *   v1（旧）：`{ login, key, metadata }` —— 顶层直接放凭据。
 *   v2（2026-11 起实测）：`{ accounts: { ecloud: { type, key, metadata, active } } }`
 *          —— 凭据按登录方式分槽，`active: true` 标当前账号。
 *
 * 拿不到账号槽时原样返回顶层，让下游按旧布局的报错路径继续（错误信息不退化）。
 *
 * @param {Record<string, unknown>} root
 * @returns {Record<string, unknown>}
 */
export function pickAccountRecord(root) {
  const accounts = root?.accounts
  if (accounts === null || typeof accounts !== 'object') return root
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (accounts))
    .filter((pair) => pair[1] !== null && typeof pair[1] === 'object')
    .map((pair) => /** @type {[string, Record<string, unknown>]} */ (pair))
    .filter((pair) => typeof pair[1].key === 'string' && pair[1].key.length > 0
      && pair[1].metadata !== null && typeof pair[1].metadata === 'object')
  if (entries.length === 0) return root
  const active = entries.find((pair) => pair[1].active === true)
  if (active !== undefined) return active[1]
  // 没有 active 标记时优先能解密的密文版本，其次取第一个槽。
  const encrypted = entries.find((pair) => isEncryptedCredential(pair[1].metadata))
  return (encrypted ?? entries[0])[1]
}

/**
 * 读取并解密湛卢网关凭据。
 *
 * 只读，不改动湛卢任何文件。失败一律抛 {@link ZhanluCredentialError}，
 * 调用方据 code 决定降级行为。
 *
 * @param {object} [options]
 * @param {string} [options.dataDir] 覆盖数据目录（测试用；优先级最高）
 * @param {unknown} [options.platform] 平台选择（auto | mac | windows）；缺省按系统检测
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<{ apiKey: string, metadata: Record<string, unknown>, dataDir: string, authPath: string }>}
 */
export async function loadZhanluCredential(options = {}) {
  const dataDir = await resolveAuthDataDir(options)
  const authPath = join(dataDir, AUTH_FILENAME)
  const keyPath = join(dataDir, MASTER_KEY_FILENAME)

  let raw
  try {
    raw = await readFile(authPath, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      throw new ZhanluCredentialError('no-auth-file', `未找到湛卢凭据文件：${authPath}`)
    }
    throw new ZhanluCredentialError(
      'malformed-auth-file',
      `读取湛卢凭据失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ZhanluCredentialError(
      'malformed-auth-file',
      `湛卢凭据不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw new ZhanluCredentialError('malformed-auth-file', '湛卢凭据顶层不是对象')
  }
  const record = /** @type {Record<string, unknown>} */ (pickAccountRecord(parsed))
  const root = /** @type {Record<string, unknown>} */ (parsed)
  const metadata = record.metadata
  if (metadata === null || typeof metadata !== 'object') {
    throw new ZhanluCredentialError('malformed-auth-file', '湛卢凭据缺少 metadata')
  }
  // 新版落盘只写 mobileModelBaseUrl（没有 modelBaseUrl）；网关地址归一化后
  // 交给下游 classifyLogin/凭据身份判定，否则会被误判为「不属于已知网关」。
  const meta = { .../** @type {Record<string, unknown>} */ (metadata) }
  if (typeof meta.modelBaseUrl !== 'string' || meta.modelBaseUrl.length === 0) {
    const fallbackUrl = [meta.mobileModelBaseUrl, meta.marketplaceBaseUrl]
      .find((value) => typeof value === 'string' && value.length > 0)
    if (fallbackUrl !== undefined) meta.modelBaseUrl = fallbackUrl
  }

  // 未登录时湛卢把 login 置为 false；此时既不该报解密失败，也不该发请求。
  // 新版落盘把状态放在顶层 login 或各账号的 active 上，两处都要认。
  if (record.login === false || root.login === false) {
    throw new ZhanluCredentialError('signed-out', '湛卢处于未登录状态（login=false）')
  }

  if (!isEncryptedCredential(meta)) {
    const version = meta.cipherVersion
    if (typeof version === 'string' && version.length > 0 && version !== CIPHER_VERSION) {
      throw new ZhanluCredentialError(
        'unsupported-cipher-version',
        `不支持的凭据密文版本：${version}（本插件只认识 ${CIPHER_VERSION}）`,
      )
    }
    throw new ZhanluCredentialError(
      'not-encrypted',
      '湛卢凭据不是预期的加密形态（缺少 cipherVersion/iv/tag）',
    )
  }

  const ciphertext = record.key
  if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
    throw new ZhanluCredentialError('malformed-auth-file', '湛卢凭据缺少密文 key 字段')
  }

  let masterKey
  try {
    masterKey = await readFile(keyPath)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      throw new ZhanluCredentialError('no-master-key', `未找到湛卢主密钥：${keyPath}`)
    }
    throw new ZhanluCredentialError(
      'no-master-key',
      `读取湛卢主密钥失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const apiKey = decryptCredential({
    masterKey,
    ciphertextBase64: ciphertext,
    ivBase64: /** @type {string} */ (meta.iv),
    tagBase64: /** @type {string} */ (meta.tag),
  })

  // 1.8.1 起账号资料、网关地址与云会话都在第二个密文块里（AAD 绑定）：
  // 不解它就只能拿到一个 UUID 令牌和空 metadata，界面会「有登录没信息」。
  const profileCipher = parseProfileCipher(meta)
  /** @type {Record<string, string> | undefined} */
  let profile
  if (profileCipher !== undefined) {
    profile = decryptProfile({ masterKey, blob: profileCipher })
    for (const [field, value] of Object.entries(profile)) {
      // cloudSession 单独导出给传输层用，不拍平进 metadata（避免被日志打印）。
      if (field === 'cloudSession') continue
      meta[field] = value
    }
  }
  // 密文块本身不进 metadata：它没有下游用途，泄漏到日志只是风险。
  delete meta.profileCipher

  const type = classifyCredentialKind(record.type, apiKey)
  const cloudSession = parseCloudSession(profile, apiKey)
  const baseUrl = credentialBaseUrl({ metadata: meta, cloudSession })
  // 网关地址以云会话下发为准：换渠道/换网关时 metadata 里的旧地址会过期。
  if (baseUrl !== undefined) meta.modelBaseUrl = baseUrl

  return { apiKey, type, metadata: meta, profile, cloudSession, baseUrl, dataDir, authPath }
}

/**
 * 只读取湛卢网关地址与账号信息，不解密凭据。
 *
 * 用于离线降级路径：即使网关不可达也应当能显示账号身份与失败原因。
 *
 * @param {object} [options]
 * @param {string} [options.dataDir] 覆盖数据目录（优先级最高）
 * @param {unknown} [options.platform] 平台选择（auto | mac | windows）；缺省按系统检测
 * @returns {Promise<{ modelBaseUrl?: string, marketplaceBaseUrl?: string, userName?: string, email?: string, telephone?: string, organization?: string, team?: string, loginType?: string } | undefined>}
 */
export function projectZhanluIdentity(meta) {
  if (meta === null || typeof meta !== 'object') return undefined
  const out = {}
  for (const key of ['modelBaseUrl', 'marketplaceBaseUrl', 'userName', 'email', 'telephone',
    'organization', 'team', 'loginType', 'loginEnv', 'accountSpace']) {
    const value = meta[key]
    if (typeof value === 'string' && value.length > 0) out[key] = value
  }
  return out
}

export async function readZhanluIdentity(options = {}) {
  const dataDir = await resolveAuthDataDir(options)
  try {
    const raw = await readFile(join(dataDir, AUTH_FILENAME), 'utf8')
    const parsed = JSON.parse(raw)
    const meta = parsed?.metadata
    return projectZhanluIdentity(meta)
  } catch {
    return undefined
  }
}
