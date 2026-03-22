import { access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'

/**
 * Prefer the copy shipped in vendor/ (dev) or extraResources (packaged), then PATH.
 */
export async function resolveRealesrganBinary(): Promise<string | null> {
  const tryFile = async (p: string): Promise<string | null> => {
    try {
      await access(p, fsConstants.R_OK)
      return p
    } catch {
      return null
    }
  }

  try {
    if (app.isPackaged && process.resourcesPath) {
      const packaged = path.join(process.resourcesPath, 'realesrgan', 'realesrgan-ncnn-vulkan')
      const ok = await tryFile(packaged)
      if (ok) return ok
    }
  } catch {
    /* */
  }

  const mainDir = path.dirname(fileURLToPath(import.meta.url))
  const devBundled = path.join(mainDir, '../../vendor/realesrgan/realesrgan-ncnn-vulkan')
  const devOk = await tryFile(devBundled)
  if (devOk) return devOk

  return null
}
