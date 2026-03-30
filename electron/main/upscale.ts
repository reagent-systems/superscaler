import { ipcMain, dialog } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readdir, access, unlink } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { findTopazBundle, runTopazUpscale, sanitizeTopazModel } from './topaz'
import { findRealEsrganNcnn, runRealEsrganPipeline } from './realesrgan-pipeline'

const execFileAsync = promisify(execFile)

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov'])
const FX_SUPPORTED = new Set(['.mp4', '.m4v', '.mov'])

let activeProcess: ChildProcess | null = null
let pipelineAborted = false

function assignActiveProcess(c: ChildProcess | null) {
  activeProcess = c
}

async function findFxUpscale(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('which', ['fx-upscale'])
    const p = stdout.trim()
    if (p) return p
  } catch {
    /* not on PATH */
  }
  const candidates = ['/opt/homebrew/bin/fx-upscale', '/usr/local/bin/fx-upscale']
  for (const c of candidates) {
    try {
      await access(c, fsConstants.F_OK)
      return c
    } catch {
      continue
    }
  }
  return null
}

async function unlinkIfExists(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (e: unknown) {
    const code = e && typeof e === 'object' && 'code' in e ? (e as NodeJS.ErrnoException).code : ''
    if (code !== 'ENOENT') throw e
  }
}

/** Remove likely &quot;… Upscaled&quot; outputs (any common extension) before re-run. */
async function removeUpscaledOutputsIfPresent(inputPath: string): Promise<void> {
  const dir = path.dirname(inputPath)
  const ext = path.extname(inputPath)
  const stem = path.basename(inputPath, ext)
  const base = `${stem} Upscaled`
  for (const e of ['.mp4', '.mov', '.m4v']) {
    await unlinkIfExists(path.join(dir, `${base}${e}`))
  }
}

export function registerUpscaleIpc() {
  ipcMain.handle('pick-directory', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ['openDirectory'],
    })
    if (canceled || !filePaths[0]) return null
    return filePaths[0]
  })

  ipcMain.handle('pick-video-files', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Video', extensions: ['mp4', 'm4v', 'mov', 'mkv', 'avi'] },
        { name: 'All files', extensions: ['*'] },
      ],
    })
    if (canceled) return []
    return filePaths
  })

  ipcMain.handle(
    'scan-directory',
    async (_, dirPath: string) => {
      const entries = await readdir(dirPath, { withFileTypes: true })
      const files: { path: string; name: string; supported: boolean }[] = []
      for (const e of entries) {
        if (!e.isFile()) continue
        const ext = path.extname(e.name).toLowerCase()
        if (!VIDEO_EXT.has(ext)) continue
        const full = path.join(dirPath, e.name)
        files.push({
          path: full,
          name: e.name,
          supported: FX_SUPPORTED.has(ext),
        })
      }
      files.sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
      )
      return files
    },
  )

  ipcMain.handle('resolve-fx-upscale', async () => {
    const bin = await findFxUpscale()
    if (bin) return { ok: true as const, path: bin }
    return {
      ok: false as const,
      error: 'fx-upscale not found. Install: brew install finnvoor/tools/fx-upscale',
    }
  })

  ipcMain.handle('resolve-engines', async () => {
    const metal = await findFxUpscale()
    const topaz = await findTopazBundle()
    const realesrgan = await findRealEsrganNcnn()
    return {
      metal,
      realesrgan,
      topaz: topaz
        ? { ffmpeg: topaz.ffmpeg, appRoot: topaz.appRoot, modelsDir: topaz.modelsDir }
        : null,
    }
  })

  ipcMain.handle(
    'upscale-file',
    async (
      event,
      opts: {
        filePath: string
        engine: 'metal' | 'topaz' | 'realesrgan'
        width?: number | null
        height?: number | null
        codec?: string
        topazModel?: string
        realesrganScale?: 2 | 3 | 4
        realesrganModel?: string
        realesrganRestoration?: 'none' | 'subtle' | 'film' | 'depth'
      },
    ) => {
      const { filePath, width, height, codec = 'hevc', engine, topazModel } = opts
      pipelineAborted = false

      try {
        await removeUpscaledOutputsIfPresent(filePath)
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        return {
          ok: false as const,
          code: -1,
          error: `Could not remove existing output: ${msg}`,
          stdout: '',
          stderr: '',
        }
      }

      if (engine === 'realesrgan') {
        return runRealEsrganPipeline({
          event,
          filePath,
          codec,
          scale: opts.realesrganScale ?? 2,
          model: opts.realesrganModel ?? 'realesrgan-x4plus',
          targetWidth: width ?? null,
          targetHeight: height ?? null,
          restorationPreset: opts.realesrganRestoration ?? 'none',
          assignActive: assignActiveProcess,
          isAborted: () => pipelineAborted,
        })
      }

      if (engine === 'topaz') {
        const bundle = await findTopazBundle()
        if (!bundle) {
          return {
            ok: false as const,
            code: -1,
            error:
              'Topaz Video AI not found. Install it from topazlabs.com (bundled ffmpeg is required).',
            stdout: '',
            stderr: '',
          }
        }
        const model = sanitizeTopazModel(topazModel ?? 'prob-4')
        return runTopazUpscale({
          event,
          bundle,
          filePath,
          width: width ?? null,
          height: height ?? null,
          codec,
          topazModel: model,
          assignActive: assignActiveProcess,
        })
      }

      const bin = await findFxUpscale()
      if (!bin) {
        return {
          ok: false as const,
          code: -1,
          error: 'fx-upscale not found',
          stdout: '',
          stderr: '',
        }
      }

      const args: string[] = [filePath]
      if (width != null && width > 0) args.push('--width', String(width))
      if (height != null && height > 0) args.push('--height', String(height))
      if (codec && codec !== 'hevc') args.push('--codec', codec)

      return new Promise<{
        ok: boolean
        code: number
        error?: string
        stdout: string
        stderr: string
      }>((resolve) => {
        let settled = false
        const finish = (result: {
          ok: boolean
          code: number
          error?: string
          stdout: string
          stderr: string
        }) => {
          if (settled) return
          settled = true
          activeProcess = null
          resolve(result)
        }

        const child = spawn(bin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        })
        activeProcess = child

        let stdout = ''
        let stderr = ''
        const send = (chunk: string) => {
          event.sender.send('upscale-log', { filePath, chunk })
        }

        child.stdout?.on('data', (d) => {
          const s = d.toString()
          stdout += s
          send(s)
        })
        child.stderr?.on('data', (d) => {
          const s = d.toString()
          stderr += s
          send(s)
        })

        child.on('error', (err) => {
          finish({
            ok: false,
            code: -1,
            error: err.message,
            stdout,
            stderr,
          })
        })

        child.on('close', (code) => {
          const ok = code === 0
          finish({
            ok,
            code: code ?? -1,
            stdout,
            stderr,
            error: ok ? undefined : stderr || `Process exited with code ${code}`,
          })
        })
      })
    },
  )

  ipcMain.handle('cancel-upscale', () => {
    pipelineAborted = true
    if (activeProcess) {
      activeProcess.kill('SIGTERM')
      activeProcess = null
    }
  })
}
