// 读本机 `multica login` 留下的登录信息。只在用户点了按钮时读，用来申请工作区凭证，不保存。
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface Login {
  serverUrl: string
  token: string
}

export async function readLocalLogin(path = join(homedir(), '.multica', 'config.json')): Promise<Login> {
  let config: Record<string, unknown> | null = null
  try {
    config = JSON.parse(await readFile(path, 'utf8'))
  } catch {}
  const { server_url: serverUrl, token } = config ?? {}
  if (typeof serverUrl !== 'string' || !serverUrl || typeof token !== 'string' || !token) {
    throw new Error('这台电脑上没有找到 Multica 的登录信息。可以先运行 multica login，或者在下面手动填写')
  }
  return { serverUrl, token }
}
