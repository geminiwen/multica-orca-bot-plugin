// 读本机 `multica login` 留下的登录信息。只在用户点了登录或连接时读，用来申请工作区凭证，不保存。
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface Login {
  serverUrl: string
  token: string
}

async function readLogin(path: string): Promise<Login | null> {
  try {
    const { server_url: serverUrl, token } = JSON.parse(await readFile(path, 'utf8'))
    return typeof serverUrl === 'string' && serverUrl && typeof token === 'string' && token ? { serverUrl, token } : null
  } catch {
    return null
  }
}

/** 默认登录，加上 `multica login --profile` 建的那些；每个可能是不同的站点。 */
export async function readLocalLogins(root = join(homedir(), '.multica')): Promise<Login[]> {
  const profiles = await readdir(join(root, 'profiles')).catch(() => [] as string[])
  const paths = [root, ...profiles.sort().map((name) => join(root, 'profiles', name))]
  const logins = (await Promise.all(paths.map((dir) => readLogin(join(dir, 'config.json'))))).filter((l) => l !== null)
  if (logins.length === 0) throw new Error('这台电脑上没有找到 Multica 的登录信息。可以先运行 multica login，或者手动填写')
  return logins
}
