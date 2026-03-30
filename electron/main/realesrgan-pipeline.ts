import { spawn, type ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readdir, rm, access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { ffprobeDurationSeconds } from './topaz'
import { resolveRealesrganBinary } from './realesrgan-paths'

const execFileAsync = promisify(execFile)

const MODEL_SAFE = /^[a-zA-Z0-9._-]+$/

export function sanitizeRealesrganModel(name: string): string {
  const t = name.trim()
  if (t && MODEL_SAFE.test(t) && t.length < 96) return t
  return 'realesrgan-x4plus'
}

export async function findFfmpeg(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('which', ['ffmpeg'])
    const p = stdout.trim()
    if (p) return p
  } catch {
    /* */
  }
  for (const c of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      await access(c, fsConstants.F_OK)
      return c
    } catch {
      continue
    }
  }
  return null
}

export async function findRealEsrganNcnn(): Promise<string | null> {
  const bundled = await resolveRealesrganBinary()
  if (bundled) return bundled

  try {
    const { stdout } = await execFileAsync('which', ['realesrgan-ncnn-vulkan'])
    const p = stdout.trim()
    if (p) return p
  } catch {
    /* */
  }
  for (const c of ['/opt/homebrew/bin/realesrgan-ncnn-vulkan', '/usr/local/bin/realesrgan-ncnn-vulkan']) {
    try {
      await access(c, fsConstants.F_OK)
      return c
    } catch {
      continue
    }
  }
  return null
}

function parseFps(rate: string): number | null {
  const t = rate.trim()
  const parts = t.split('/')
  if (parts.length === 2) {
    const a = parseFloat(parts[0])
    const b = parseFloat(parts[1])
    if (b !== 0 && Number.isFinite(a)) return a / b
  }
  const n = parseFloat(t)
  return Number.isFinite(n) ? n : null
}

async function findFfprobePath(): Promise<string | null> {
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

async function ffprobeFps(inputPath: string): Promise<number | null> {
  const ffprobe = await findFfprobePath()
  if (!ffprobe) return null
  try {
    const { stdout } = await execFileAsync(ffprobe, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=r_frame_rate',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ])
    return parseFps(stdout)
  } catch {
    return null
  }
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

function outputVideoPath(inputPath: string, codec: string): string {
  const dir = path.dirname(inputPath)
  const ext = path.extname(inputPath)
  const stem = path.basename(inputPath, ext)
  const outExt = codec === 'prores' ? '.mov' : '.mp4'
  return path.join(dir, `${stem} Upscaled${outExt}`)
}

function parseFfmpegTimeToSeconds(line: string): number | null {
  const m = line.match(/time=(\d+):(\d+):(\d+\.\d+)/)
  if (!m) return null
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3])
}

/** Common SR weakness: oversmooth + banding → reads as “no depth”. Mitigate with deband + local contrast + grain. */
export const REALESRGAN_RESTORATION_PRESETS = {
  none: { deband: 0, unsharp: 0, grain: 0 },
  subtle: { deband: 0.75, unsharp: 0.45, grain: 10 },
  film: { deband: 1.05, unsharp: 0.36, grain: 18 },
  depth: { deband: 0.6, unsharp: 0.72, grain: 5 },
} as const

export type RealesrganRestorationPreset = keyof typeof REALESRGAN_RESTORATION_PRESETS

function buildEncodeVideoFilter(opts: {
  targetWidth: number | null
  targetHeight: number | null
  restoration: { deband: number; unsharp: number; grain: number }
}): string {
  const { targetWidth: tw, targetHeight: th, restoration: r } = opts
  const parts: string[] = []

  if (tw != null && th != null && tw > 0 && th > 0) {
    parts.push(`scale=${tw}:${th}:flags=lanczos`)
  }
  if (r.deband > 0) {
    const strength = Math.min(2.2, 0.52 + r.deband * 0.55)
    parts.push(`gradfun=strength=${strength}:radius=18`)
  }
  if (r.unsharp > 0) {
    const a = Math.min(1.55, r.unsharp)
    parts.push(`unsharp=5:5:${a}:5:5:0.0`)
  }
  if (r.grain > 0) {
    const g = Math.min(90, Math.round(r.grain))
    parts.push(`noise=alls=${g}:allf=u`)
  }
  parts.push('format=yuv420p')
  return parts.join(',')
}

export async function runRealEsrganPipeline(opts: {
  event: IpcMainInvokeEvent
  filePath: string
  codec: string
  scale: 2 | 3 | 4
  model: string
  targetWidth: number | null
  targetHeight: number | null
  restorationPreset?: RealesrganRestorationPreset
  assignActive: (c: ChildProcess | null) => void
  isAborted: () => boolean
}): Promise<{ ok: boolean; code: number; error?: string; stdout: string; stderr: string }> {
  const {
    event,
    filePath,
    codec,
    scale,
    model,
    targetWidth,
    targetHeight,
    restorationPreset = 'none',
    assignActive,
    isAborted,
  } = opts

  const rsg = await findRealEsrganNcnn()
  const ffmpeg = await findFfmpeg()
  if (!rsg) {
    return {
      ok: false,
      code: -1,
      error:
        'realesrgan-ncnn-vulkan not found. The app should ship a copy under vendor/realesrgan; otherwise install from github.com/xinntao/Real-ESRGAN-ncnn-vulkan and add the binary to PATH.',
      stdout: '',
      stderr: '',
    }
  }
  if (!ffmpeg) {
    return {
      ok: false,
      code: -1,
      error: 'ffmpeg not found. Install: brew install ffmpeg',
      stdout: '',
      stderr: '',
    }
  }

  const modelName = sanitizeRealesrganModel(model)
  const modelsDirDefault = path.join(path.dirname(rsg), 'models')
  let modelArg: string[] = []
  const modelsOverride = process.env.REALESRGAN_MODELS?.trim()
  if (modelsOverride) {
    try {
      await access(modelsOverride, fsConstants.F_OK)
      modelArg = ['-m', modelsOverride]
    } catch {
      /* */
    }
  }
  if (modelArg.length === 0) {
    try {
      await access(modelsDirDefault, fsConstants.F_OK)
      modelArg = ['-m', modelsDirDefault]
    } catch {
      /* realesrgan uses ./models or cwd */
    }
  }

  const durationSec = await ffprobeDurationSeconds(filePath)
  const fps = (await ffprobeFps(filePath)) ?? 24
  const outVideo = outputVideoPath(filePath, codec)
  let workDir = ''
  let combinedStdout = ''
  let combinedStderr = ''

  const sendPhase = (pct: number, phase: string) => {
    event.sender.send('upscale-log', {
      filePath,
      chunk: `[realesrgan] ${phase} (${pct.toFixed(0)}%)\n`,
    })
    event.sender.send('upscale-progress', { filePath, percent: Math.min(100, pct) })
  }

  const runSpawn = (
    cmd: string,
    args: string[],
    onStderr?: (s: string, duration: number | null) => void,
    duration: number | null = null,
  ): Promise<number> => {
    return new Promise((resolve, reject) => {
      if (isAborted()) {
        reject(new Error('Cancelled'))
        return
      }
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
      assignActive(child)
      let errBuf = ''
      child.stderr?.on('data', (d) => {
        const s = d.toString()
        errBuf += s
        event.sender.send('upscale-log', { filePath, chunk: s })
        if (onStderr) onStderr(s, duration)
      })
      child.stdout?.on('data', (d) => {
        event.sender.send('upscale-log', { filePath, chunk: d.toString() })
      })
      child.on('error', (e) => {
        assignActive(null)
        reject(e)
      })
      child.on('close', (code) => {
        assignActive(null)
        combinedStderr += errBuf
        if (code === 0) resolve(0)
        else reject(new Error(errBuf || `exit ${code}`))
      })
    })
  }

  try {
    workDir = await mkdtemp(path.join(tmpdir(), 'superscaler-rsg-'))
    const framesIn = path.join(workDir, 'in')
    const framesOut = path.join(workDir, 'out')
    await mkdir(framesIn, { recursive: true })
    await mkdir(framesOut, { recursive: true })

    const framePattern = path.join(framesIn, 'frame_%08d.png')

    // 1) Extract frames
    sendPhase(2, 'extracting frames')
    await runSpawn(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'info', '-i', filePath, '-vsync', '0', framePattern],
      (chunk, dur) => {
        if (!dur) return
        const lines = chunk.split('\n')
        for (const line of lines) {
          const t = parseFfmpegTimeToSeconds(line)
          if (t != null && dur > 0) {
            const p = 2 + (t / dur) * 6
            sendPhase(p, 'extracting frames')
          }
        }
      },
      durationSec,
    )

    if (isAborted()) throw new Error('Cancelled')

    const inFiles = (await readdir(framesIn)).filter((f) => f.endsWith('.png'))
    if (inFiles.length === 0) {
      throw new Error('No video frames extracted (unsupported format or audio-only file).')
    }
    const totalIn = inFiles.length

    // 2) Real-ESRGAN (neural upscale)
    sendPhase(10, 'neural upscale (Real-ESRGAN)')
    const rsgArgs = [
      '-i',
      framesIn,
      '-o',
      framesOut,
      '-n',
      modelName,
      '-s',
      String(scale),
      '-f',
      'png',
      ...modelArg,
      '-t',
      '0',
    ]

    await new Promise<void>((resolve, reject) => {
      if (isAborted()) {
        reject(new Error('Cancelled'))
        return
      }
      const child = spawn(rsg, rsgArgs, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
      assignActive(child)
      let errBuf = ''
      let poll: ReturnType<typeof setInterval> | undefined

      const tick = async () => {
        if (isAborted()) return
        try {
          const done = (await readdir(framesOut)).filter((f) => f.endsWith('.png')).length
          const p = 10 + (done / Math.max(1, totalIn)) * 75
          sendPhase(p, 'neural upscale (Real-ESRGAN)')
        } catch {
          /* */
        }
      }
      poll = setInterval(() => void tick(), 700)

      child.stderr?.on('data', (d) => {
        const s = d.toString()
        errBuf += s
        combinedStderr += s
        event.sender.send('upscale-log', { filePath, chunk: s })
      })
      child.stdout?.on('data', (d) => {
        event.sender.send('upscale-log', { filePath, chunk: d.toString() })
      })
      child.on('error', (e) => {
        if (poll) clearInterval(poll)
        assignActive(null)
        reject(e)
      })
      child.on('close', (code) => {
        if (poll) clearInterval(poll)
        assignActive(null)
        if (code === 0) resolve()
        else reject(new Error(errBuf || `realesrgan exited ${code}`))
      })
    })

    if (isAborted()) throw new Error('Cancelled')

    // 3) Encode + mux audio; optional scale to target resolution
    sendPhase(88, 'encoding video')
    const venc = videoEncodeArgs(codec === 'prores' ? 'prores' : codec === 'h264' ? 'h264' : 'hevc')
    const upPattern = path.join(framesOut, 'frame_%08d.png')

    const rest =
      REALESRGAN_RESTORATION_PRESETS[restorationPreset] ?? REALESRGAN_RESTORATION_PRESETS.none
    const vf = buildEncodeVideoFilter({
      targetWidth,
      targetHeight,
      restoration: rest,
    })

    const encArgs = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'info',
      '-r',
      String(fps),
      '-i',
      upPattern,
      '-i',
      filePath,
      '-map',
      '0:v:0',
      '-map',
      '1:a?',
      '-vf',
      vf,
      ...venc,
      '-c:a',
      'copy',
      '-shortest',
      outVideo,
    ]

    await runSpawn(
      ffmpeg,
      encArgs,
      (chunk, dur) => {
        if (!dur) return
        for (const line of chunk.split('\n')) {
          const t = parseFfmpegTimeToSeconds(line)
          if (t != null && dur > 0) {
            const p = 88 + (t / dur) * 12
            sendPhase(p, 'encoding video')
          }
        }
      },
      durationSec,
    )

    sendPhase(100, 'done')
    return { ok: true, code: 0, stdout: combinedStdout, stderr: combinedStderr }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === 'Cancelled' || msg.includes('Cancelled')) {
      return { ok: false, code: -1, error: 'Cancelled', stdout: combinedStdout, stderr: combinedStderr }
    }
    return {
      ok: false,
      code: -1,
      error: msg,
      stdout: combinedStdout,
      stderr: combinedStderr,
    }
  } finally {
    if (workDir) {
      try {
        await rm(workDir, { recursive: true, force: true })
      } catch {
        /* */
      }
    }
  }
}
