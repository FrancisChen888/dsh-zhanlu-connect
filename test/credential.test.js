/**
 * 凭据读取与解密单元测试（含 Windows 平台候选解析）。
 *
 * 全部在临时目录里造密文，不触碰真实湛卢数据。
 *
 * @module dsh-zhanlu-connect/test/credential
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AUTH_FILENAME,
  MASTER_KEY_FILENAME,
  ZhanluCredentialError,
  classifyCredentialKind,
  credentialBaseUrl,
  loadZhanluCredential,
  pickAccountRecord,
  zhanluDataDir,
} from '../src/credential.js'

const GATEWAY = 'https://ecloud.10086.cn/api/query/aigateway'

/** 在目录里造一份 `zhanlu-auth-v1` 形态的凭据；明文用假密钥。 */
async function seedZhanluDir(dir, { login = true } = {}) {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update('sk-test-12345', 'utf8'), cipher.final()])
  await writeFile(join(dir, MASTER_KEY_FILENAME), key)
  await writeFile(join(dir, AUTH_FILENAME), JSON.stringify({
    login,
    key: ciphertext.toString('base64'),
    metadata: {
      modelBaseUrl: GATEWAY,
      userName: 'tester',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      cipherVersion: 'zhanlu-auth-v1',
    },
  }))
}

test('zhanluDataDir: mac 布局尊重 XDG_DATA_HOME', () => {
  assert.equal(zhanluDataDir({ XDG_DATA_HOME: '/tmp/xdg' }, 'mac'), join('/tmp/xdg', 'zhanlu'))
  assert.equal(zhanluDataDir({}, 'mac'), join(homedir(), '.local', 'share', 'zhanlu'))
})

test('zhanluDataDir: windows 布局首选 APPDATA', () => {
  const dir = zhanluDataDir({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'windows')
  assert.equal(dir, join('C:\\Users\\a\\AppData\\Roaming', 'zhanlu'))
})

test('zhanluDataDir: 缺省平台按系统检测', () => {
  const dir = zhanluDataDir({ XDG_DATA_HOME: '/tmp/xdg' })
  const expected = process.platform === 'win32' ? join('/tmp/xdg', 'zhanlu') : join('/tmp/xdg', 'zhanlu')
  assert.equal(dir, expected)
})

test('pickAccountRecord: 兼容新版 accounts 槽位与 active 标记', () => {
  const legacy = { login: true, key: 'k', metadata: { modelBaseUrl: GATEWAY } }
  assert.equal(pickAccountRecord(legacy), legacy, '旧布局原样返回')

  const accounts = {
    accounts: {
      lingji: { key: 'lk', metadata: { modelBaseUrl: 'http://rdcloud.4c.hq.cmcc/x' } },
      ecloud: { key: 'ek', metadata: { modelBaseUrl: GATEWAY }, active: true },
    },
  }
  assert.equal(pickAccountRecord(accounts).key, 'ek', '取 active 槽')
  const empty = { accounts: {} }
  assert.equal(pickAccountRecord(empty), empty, '无可用槽位时回落到顶层对象，按旧布局报错路径继续')

  const noActive = { accounts: { a: { key: '', metadata: {} }, b: { key: 'bk', metadata: { iv: 'x', tag: 'y', cipherVersion: 'zhanlu-auth-v1' } } } }
  assert.equal(pickAccountRecord(noActive).key, 'bk', '缺少 active 时优先可用密文槽')
})

test('loadZhanluCredential: 新版 accounts 布局缺 modelBaseUrl 时回填 mobileModelBaseUrl', async () => {
  const dir = await mkdtemp(join(homedir(), '.dsh-zhanlu-test-'))
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update('sk-test-accounts', 'utf8'), cipher.final()])
  await writeFile(join(dir, MASTER_KEY_FILENAME), key)
  await writeFile(join(dir, AUTH_FILENAME), JSON.stringify({
    accounts: {
      ecloud: {
        type: 'api',
        key: ciphertext.toString('base64'),
        active: true,
        metadata: {
          loginType: 'ecloud_phone',
          mobileModelBaseUrl: GATEWAY,
          iv: iv.toString('base64'),
          tag: cipher.getAuthTag().toString('base64'),
          cipherVersion: 'zhanlu-auth-v1',
        },
      },
    },
  }))
  const credential = await loadZhanluCredential({ dataDir: dir })
  assert.equal(credential.apiKey, 'sk-test-accounts')
  assert.equal(credential.metadata.modelBaseUrl, GATEWAY, '网关地址归一化后可供 classifyLogin 判定')
})

test('loadZhanluCredential: 显式 dataDir 优先级最高', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zhanlu-cred-'))
  const dir = join(root, 'data')
  await mkdir(dir, { recursive: true })
  await seedZhanluDir(dir)
  const credential = await loadZhanluCredential({ dataDir: dir })
  assert.equal(credential.apiKey, 'sk-test-12345')
  assert.equal(credential.metadata.modelBaseUrl, GATEWAY)
  assert.equal(credential.dataDir, dir)
})

test('loadZhanluCredential: windows 平台从 APPDATA 候选解析', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zhanlu-win-'))
  const appdata = join(root, 'AppData', 'Roaming')
  await mkdir(join(appdata, 'zhanlu'), { recursive: true })
  await seedZhanluDir(join(appdata, 'zhanlu'))
  const credential = await loadZhanluCredential({
    platform: 'windows',
    env: { APPDATA: appdata, LOCALAPPDATA: join(root, 'AppData', 'Local'), USERPROFILE: root },
  })
  assert.equal(credential.apiKey, 'sk-test-12345')
  assert.equal(credential.dataDir, join(appdata, 'zhanlu'))
})

test('loadZhanluCredential: mac 平台从 XDG 候选解析', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zhanlu-mac-'))
  const xdg = join(root, 'xdg')
  await mkdir(join(xdg, 'zhanlu'), { recursive: true })
  await seedZhanluDir(join(xdg, 'zhanlu'))
  const credential = await loadZhanluCredential({ platform: 'mac', env: { XDG_DATA_HOME: xdg } })
  assert.equal(credential.apiKey, 'sk-test-12345')
  assert.equal(credential.dataDir, join(xdg, 'zhanlu'))
})

test('loadZhanluCredential: 无任何候选存在时回落首选并报 no-auth-file', async () => {
  await assert.rejects(
    () => loadZhanluCredential({ platform: 'windows', env: { APPDATA: '/nonexistent-appdata' } }),
    (error) => error instanceof ZhanluCredentialError && error.code === 'no-auth-file',
  )
})

test('loadZhanluCredential: login=false 报 signed-out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zhanlu-out-'))
  await seedZhanluDir(root, { login: false })
  await assert.rejects(
    () => loadZhanluCredential({ dataDir: root }),
    (error) => error instanceof ZhanluCredentialError && error.code === 'signed-out',
  )
})

// ---- 湛卢 App 1.8.1：key 是云会话令牌，账号资料搬进 AAD 绑定的 profileCipher ----

/** 造一份 1.8.1 形态的落盘：`type=zhanlu_session` + `profileCipher`（AAD）。 */
async function seedSessionDir(dir, { tamperAad = false } = {}) {
  const key = randomBytes(32)
  const sessionId = '8dbd78dd-e179-4883-bb0d-1bdeed43f5ff'
  const iv = randomBytes(12)
  const keyCipher = createCipheriv('aes-256-gcm', key, iv)
  const keyText = Buffer.concat([keyCipher.update(sessionId, 'utf8'), keyCipher.final()])

  const piv = randomBytes(12)
  const profileCipher = createCipheriv('aes-256-gcm', key, piv)
  profileCipher.setAAD(Buffer.from(tamperAad ? 'wrong-aad' : 'zhanlu-profile-v2'))
  const profile = {
    loginType: 'ecloud_phone',
    loginEnv: 'mobile',
    email: 'tester@example.com',
    userName: 'tester',
    modelBaseUrl: GATEWAY,
    marketplaceBaseUrl: 'https://ecloud.10086.cn/api/query/zhanlu-cloud',
    cloudSession: JSON.stringify({
      sessionId,
      channel: 'ecloud',
      cloudBaseUrl: 'https://ecloud.10086.cn/api/query/zhanlu-cloud',
      refreshToken: `${sessionId}.refresh`,
      refreshExpiresAt: 1799767016442,
      gateways: [{ id: 'official', baseUrl: GATEWAY }],
    }),
  }
  const profileText = Buffer.concat([profileCipher.update(JSON.stringify(profile), 'utf8'), profileCipher.final()])

  await writeFile(join(dir, MASTER_KEY_FILENAME), key)
  await writeFile(join(dir, AUTH_FILENAME), JSON.stringify({
    accounts: {
      ecloud: {
        type: 'zhanlu_session',
        active: true,
        key: keyText.toString('base64'),
        metadata: {
          loginType: 'ecloud_phone',
          loginEnv: 'mobile',
          profileCipher: JSON.stringify({
            cipherVersion: 'zhanlu-credential-v1',
            iv: piv.toString('base64'),
            tag: profileCipher.getAuthTag().toString('base64'),
            data: profileText.toString('base64'),
          }),
          cipherVersion: 'zhanlu-auth-v1',
          iv: iv.toString('base64'),
          tag: keyCipher.getAuthTag().toString('base64'),
        },
      },
    },
  }))
  return { sessionId }
}

test('loadZhanluCredential: 1.8.1 云会话形态解出 session 令牌、profile 与网关列表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhanlu-session-'))
  const { sessionId } = await seedSessionDir(dir)
  const credential = await loadZhanluCredential({ dataDir: dir })
  assert.equal(credential.apiKey, sessionId, 'key 明文就是云会话 id')
  assert.equal(credential.type, 'session')
  // profile 字段必须回填进 metadata，否则设置页「有登录没账号信息」。
  assert.equal(credential.metadata.userName, 'tester')
  assert.equal(credential.metadata.email, 'tester@example.com')
  assert.equal(credential.metadata.profileCipher, undefined, 'profileCipher 密文不进 metadata')
  assert.equal(credential.cloudSession?.sessionId, sessionId)
  assert.equal(credential.cloudSession?.gateways?.[0]?.baseUrl, GATEWAY)
  assert.equal(credential.cloudSession?.refreshExpiresAt, 1799767016442)
  assert.equal(credential.baseUrl, GATEWAY, '网关地址取自云会话下发的 gateways')
  assert.equal(credential.metadata.modelBaseUrl, GATEWAY)
})

test('loadZhanluCredential: profileCipher 的 AAD 不匹配时报 decrypt-failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhanlu-session-bad-'))
  await seedSessionDir(dir, { tamperAad: true })
  await assert.rejects(
    () => loadZhanluCredential({ dataDir: dir }),
    (error) => error instanceof ZhanluCredentialError && error.code === 'decrypt-failed',
  )
})

test('classifyCredentialKind: 声明优先，其次看令牌形态', () => {
  assert.equal(classifyCredentialKind('zhanlu_session', '8dbd78dd-e179-4883-bb0d-1bdeed43f5ff'), 'session')
  assert.equal(classifyCredentialKind(undefined, 'sk-abc123'), 'api')
  assert.equal(classifyCredentialKind(undefined, '8dbd78dd-e179-4883-bb0d-1bdeed43f5ff'), 'session')
  assert.equal(classifyCredentialKind(undefined, 'zhanlu-identity-token'), 'unknown')
})

test('credentialBaseUrl: 优先 official 网关，回落 metadata', () => {
  assert.equal(
    credentialBaseUrl({
      metadata: { modelBaseUrl: 'https://stale.example/aigateway' },
      cloudSession: { gateways: [{ id: 'alt', baseUrl: 'https://alt.example/aigateway' }, { id: 'official', baseUrl: GATEWAY }] },
    }),
    GATEWAY,
  )
  assert.equal(credentialBaseUrl({ metadata: { modelBaseUrl: GATEWAY } }), GATEWAY)
  assert.equal(credentialBaseUrl({}), undefined)
})
