/// <reference types="vite/client" />

interface Window {
  ipcRenderer: import('electron').IpcRenderer
  superscaler: {
    pickDirectory: () => Promise<string | null>
    pickVideoFiles: () => Promise<string[]>
    scanDirectory: (dirPath: string) => Promise<
      { path: string; name: string; supported: boolean }[]
    >
    resolveFxUpscale: () => Promise<
      { ok: true; path: string } | { ok: false; error: string }
    >
    resolveEngines: () => Promise<{
      metal: string | null
      realesrgan: string | null
      topaz: { ffmpeg: string; appRoot: string; modelsDir: string } | null
    }>
    upscaleFile: (opts: {
      filePath: string
      engine: 'metal' | 'topaz' | 'realesrgan'
      width?: number | null
      height?: number | null
      codec?: string
      topazModel?: string
      realesrganScale?: 2 | 3 | 4
      realesrganModel?: string
      realesrganRestoration?: 'none' | 'subtle' | 'film' | 'depth'
    }) => Promise<{
      ok: boolean
      code: number
      error?: string
      stdout: string
      stderr: string
    }>
    cancelUpscale: () => Promise<void>
    onUpscaleLog: (cb: (data: { filePath: string; chunk: string }) => void) => () => void
    onUpscaleProgress: (cb: (data: { filePath: string; percent: number }) => void) => () => void
  }
}
