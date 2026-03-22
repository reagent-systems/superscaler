import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'

const execFileAsync = promisify(execFile)

const TOPAZ_APP_CANDIDATES = [
  '/Applications/Topaz Video AI.app',
  '/Applications/Topaz Video Enhance AI.app',
]

export type TopazBundle = {
  appRoot: string
  ffmpeg: string
  modelsDir: string
}

export async function findTopazBundle(): Promise<TopazBundle | null> {
  for (const appRoot of TOPAZ_APP_CANDIDATES) {
    const ffmpeg = path.join(appRoot, 'Contents/MacOS/ffmpeg')
    const modelsDir = path.join(appRoot, 'Contents/Resources/models')
    try {
      await access(ffmpeg, fsConstants.R_OK)
      await access(modelsDir, fsConstants.F_OK)
      return { appRoot, ffmpeg, modelsDir }
    } catch {
      continue
    }
  }
  return null
}

async function findFfprobe(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('which', ['ffprobe'])
    const p = stdout.trim()
    if (p) return p
  } catch {
    /* */
  }
  for (const c of ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe']) {
    try {
      await access(c, fsConstants.F_OK)
      return c
    } catch {
      continue
    }
  }
  return null
}

export async function ffprobeDurationSeconds(inputPath: string): Promise<number | null> {
  const ffprobe = await findFfprobe()
  if (!ffprobe) return null
  try {
    const { stdout } = await execFileAsync(ffprobe, [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ])
    const d = parseFloat(stdout.trim())
    return Number.isFinite(d) && d > 0 ? d : null
  } catch {
    return null
  }
}

const MODEL_SAFE = /^[a-zA-Z0-9._-]+$/

export function sanitizeTopazModel(model: string): string {
  const t = model.trim()
  if (!t || !MODEL_SAFE.test(t)) return 'prob-4'
  return t
}

function buildTvaiFilter(opts: {
  width: number | null
  height: number | null
  model: string
}): string {
  const m = sanitizeTopazModel(opts.model)
  const w = opts.width
  const h = opts.height
  if (w != null && w > 0 && h != null && h > 0) {
    return `tvai_up=model=${m}:scale=0:w=${w}:h=${h}`
  }
  if (w != null && w > 0) {
    return `tvai_up=model=${m}:scale=0:w=${w}:h=0`
  }
  if (h != null && h > 0) {
    return `tvai_up=model=${m}:scale=0:w=0:h=${h}`
  }
  return `tvai_up=model=${m}:scale=2`
}

function videoEncodeArgs(codec: string): string[] {
  switch (codec) {
    case 'prores':
      return ['-c:v', 'prores_ks', '-profile:v', '3']
    case 'h264':
      return ['-c:v', 'h264_videotoolbox', '-b:v', '25M', '-allow_sw', '1']
    default:
      return ['-c:v', 'hevc_videotoolbox', '-b:v', '18M', '-allow_sw', '1']
  }
}

export function topazOutputPath(inputPath: string, codec: string): string {
  const dir = path.dirname(inputPath)
  const ext = path.extname(inputPath)
  const stem = path.basename(inputPath, ext)
  const outExt = codec === 'prores' ? '.mov' : '.mp4'
  return path.join(dir, `${stem} Upscaled${outExt}`)
}

type RunTopazOpts = {
  event: IpcMainInvokeEvent
  bundle: TopazBundle
  filePath: string
  width: number | null
  height: number | null
  codec: string
  topazModel: string
  assignActive: (c: ChildProcess | null) => void
}

export function runTopazUpscale(opts: RunTopazOpts): Promise<{
  ok: boolean
  code: number
  error?: string
  stdout: string
  stderr: string
}> {
  const { event, bundle, filePath, width, height, codec, topazModel, assignActive } = opts
  const vf = buildTvaiFilter({ width, height, model: topazModel })
  const outPath = topazOutputPath(filePath, codec)
  const vargs = videoEncodeArgs(codec === 'prores' ? 'prores' : codec === 'h264' ? 'h264' : 'hevc')

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-progress',
    'pipe:1',
    '-nostats',
    '-i',
    filePath,
    '-vf',
    vf,
    ...vargs,
    '-c:a',
    'copy',
    outPath,
  ]

  const env = {
    ...process.env,
    TVAI_MODEL_DATA_DIR: bundle.modelsDir,
    TVAI_MODEL_DIR: bundle.modelsDir,
  }

  return new Promise((resolve) => {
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
      assignActive(null)
      resolve(result)
    }

    void (async () => {
      let durationSec: number | null = null
      try {
        durationSec = await ffprobeDurationSeconds(filePath)
      } catch {
        durationSec = null
      }

      let child: ChildProcess
      try {
        child = spawn(bundle.ffmpeg, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        })
      } catch (e: unknown) {
        finish({
          ok: false,
          code: -1,
          error: e instanceof Error ? e.message : String(e),
          stdout: '',
          stderr: '',
        })
        return
      }
      assignActive(child)

      let stdout = ''
      let stderr = ''
      let progressBuf = ''

      const sendProgress = (percent: number) => {
        event.sender.send('upscale-progress', {
          filePath,
          percent: Math.min(100, Math.max(0, percent)),
        })
      }

      child.stdout?.on('data', (d) => {
        const s = d.toString()
        stdout += s
        progressBuf += s
        const lines = progressBuf.split('\n')
        progressBuf = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.replace(/\r$/, '')
          if (trimmed.startsWith('out_time_ms=')) {
            const ms = parseInt(trimmed.slice('out_time_ms='.length), 10)
            if (durationSec && Number.isFinite(ms) && ms >= 0) {
              sendProgress((ms / 1000 / durationSec) * 100)
            }
          }
        }
      })

      child.stderr?.on('data', (d) => {
        const s = d.toString()
        stderr += s
        event.sender.send('upscale-log', { filePath, chunk: s })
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
        if (ok) sendProgress(100)
        finish({
          ok,
          code: code ?? -1,
          stdout,
          stderr,
          error: ok ? undefined : stderr || `ffmpeg exited with code ${code}`,
        })
      })
    })()
  })
}
