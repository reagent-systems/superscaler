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
    upscaleFile: (opts: {
      filePath: string
      width?: number | null
      height?: number | null
      codec?: string
    }) => Promise<{
      ok: boolean
      code: number
      error?: string
      stdout: string
      stderr: string
    }>
    cancelUpscale: () => Promise<void>
    onUpscaleLog: (cb: (data: { filePath: string; chunk: string }) => void) => () => void
  }
}
