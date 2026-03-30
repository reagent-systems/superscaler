import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

type ItemStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped'

type QueueItem = {
  id: string
  path: string
  name: string
  supported: boolean
  status: ItemStatus
  log: string
  errorMessage?: string
}

function parseOptionalInt(s: string): number | null {
  const t = s.trim()
  if (!t) return null
  const n = parseInt(t, 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Strip common ANSI sequences so we can parse fx-upscale / SwiftTUI progress output. */
function stripAnsi(s: string): string {
  return s
    .replace(/\u001b\[[\d;]*[A-Za-z]/g, '')
    .replace(/\u001b\]8;;[^\u0007]*\u0007/g, '')
    .replace(/\u001b\][\d;]*[^\u0007]*\u0007/g, '')
}

/** Last `12.34%` in the stream (fx-upscale progress line). */
function extractLastPercent(text: string): number | null {
  const clean = stripAnsi(text)
  const matches = [...clean.matchAll(/(\d+(?:\.\d+)?)\s*%/g)]
  if (!matches.length) return null
  const last = matches[matches.length - 1]!
  const n = parseFloat(last[1]!)
  if (!Number.isFinite(n) || n < 0 || n > 100) return null
  return n
}

function batchOverallPercent(
  totalWork: number,
  completedBeforeCurrent: number,
  currentFilePercent: number,
): number {
  if (totalWork <= 0) return 0
  return ((completedBeforeCurrent + currentFilePercent / 100) / totalWork) * 100
}

const sc = () => window.superscaler

export default function App() {
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [widthStr, setWidthStr] = useState('3840')
  const [heightStr, setHeightStr] = useState('2160')
  const [codec, setCodec] = useState<'hevc' | 'prores' | 'h264'>('hevc')
  const [engine, setEngine] = useState<'metal' | 'topaz' | 'realesrgan'>('metal')
  const [topazModel, setTopazModel] = useState('prob-4')
  const [realesrganScale, setRealesrganScale] = useState<2 | 3 | 4>(2)
  const [realesrganModel, setRealesrganModel] = useState('realesrgan-x4plus')
  const [realesrganRestoration, setRealesrganRestoration] = useState<
    'none' | 'subtle' | 'film' | 'depth'
  >('none')
  const [engines, setEngines] = useState<{
    metal: string | null
    realesrgan: string | null
    topaz: { ffmpeg: string; appRoot: string; modelsDir: string } | null
  } | null>(null)
  const [isRunning, setIsRunning] = useState(false)
  const [progress, setProgress] = useState<
    | { kind: 'idle' }
    | {
        kind: 'running'
        totalWork: number
        completedBeforeCurrent: number
        currentFileName: string
        currentFilePercent: number
      }
  >({ kind: 'idle' })
  const abortRef = useRef(false)
  const progressParseBuf = useRef('')
  const engineForLogRef = useRef<'metal' | 'topaz' | 'realesrgan'>('metal')
  const enginesInitRef = useRef(false)

  const refreshEngines = useCallback(async () => {
    const e = await sc().resolveEngines()
    setEngines(e)
    if (!enginesInitRef.current) {
      enginesInitRef.current = true
      if (e.realesrgan) setEngine('realesrgan')
      else if (e.topaz) setEngine('topaz')
      else if (e.metal) setEngine('metal')
      else setEngine('metal')
    }
  }, [])

  useEffect(() => {
    void refreshEngines()
  }, [refreshEngines])

  useEffect(() => {
    return sc().onUpscaleLog(({ chunk }) => {
      if (engineForLogRef.current !== 'metal') return
      progressParseBuf.current = (progressParseBuf.current + chunk).slice(-16000)
      const p = extractLastPercent(progressParseBuf.current)
      if (p == null) return
      setProgress((prev) =>
        prev.kind === 'running' ? { ...prev, currentFilePercent: p } : prev,
      )
    })
  }, [])

  useEffect(() => {
    return sc().onUpscaleProgress(({ percent }) => {
      setProgress((prev) =>
        prev.kind === 'running' ? { ...prev, currentFilePercent: percent } : prev,
      )
    })
  }, [])

  const mergeByPath = useCallback((incoming: Omit<QueueItem, 'id' | 'status' | 'log'>[]) => {
    setQueue((prev) => {
      const map = new Map(prev.map((p) => [p.path, p]))
      for (const row of incoming) {
        const existing = map.get(row.path)
        if (existing) {
          map.set(row.path, {
            ...existing,
            supported: row.supported,
            name: row.name,
          })
        } else {
          map.set(row.path, {
            id: crypto.randomUUID(),
            path: row.path,
            name: row.name,
            supported: row.supported,
            status: 'pending',
            log: '',
          })
        }
      }
      return Array.from(map.values()).sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
      )
    })
  }, [])

  const addFolder = async () => {
    const dir = await sc().pickDirectory()
    if (!dir) return
    const files = await sc().scanDirectory(dir)
    mergeByPath(files)
  }

  const addFiles = async () => {
    const paths = await sc().pickVideoFiles()
    if (!paths.length) return
    const rows = paths.map((p) => {
      const name = p.split(/[/\\]/).pop() ?? p
      const ext = name.toLowerCase().slice(name.lastIndexOf('.'))
      const supported = ['.mp4', '.m4v', '.mov'].includes(ext)
      return { path: p, name, supported }
    })
    mergeByPath(rows)
  }

  const clearCompleted = () => {
    setQueue((q) => q.filter((i) => i.status !== 'done' && i.status !== 'skipped'))
  }

  const removeSelected = () => {
    if (!selected.size) return
    setQueue((q) => q.filter((i) => !selected.has(i.id)))
    setSelected(new Set())
  }

  const toggleSelect = (id: string) => {
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }

  const selectAll = () => {
    setSelected(new Set(queue.map((q) => q.id)))
  }

  const selectNone = () => setSelected(new Set())

  const runBatch = async () => {
    const canRun =
      (engine === 'realesrgan' && engines?.realesrgan) ||
      (engine === 'topaz' && engines?.topaz) ||
      (engine === 'metal' && engines?.metal)
    if (!canRun || isRunning) return
    abortRef.current = false
    engineForLogRef.current = engine

    const w = parseOptionalInt(widthStr)
    const h = parseOptionalInt(heightStr)

    const order = [...queue].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    )

    const totalWork = order.filter((i) => i.supported && i.status !== 'done').length
    if (totalWork === 0) {
      return
    }

    setIsRunning(true)
    let completedBeforeCurrent = 0

    for (const item of order) {
      if (abortRef.current) break
      if (item.status === 'done') continue

      if (!item.supported) {
        setQueue((q) =>
          q.map((x) => (x.id === item.id ? { ...x, status: 'skipped' as const } : x)),
        )
        continue
      }

      setQueue((q) =>
        q.map((x) => (x.id === item.id ? { ...x, status: 'running', log: '' } : x)),
      )

      progressParseBuf.current = ''
      setProgress({
        kind: 'running',
        totalWork,
        completedBeforeCurrent,
        currentFileName: item.name,
        currentFilePercent: 0,
      })

      const result = await sc().upscaleFile({
        filePath: item.path,
        engine,
        width: w,
        height: h,
        codec,
        topazModel: engine === 'topaz' ? topazModel : undefined,
        realesrganScale: engine === 'realesrgan' ? realesrganScale : undefined,
        realesrganModel: engine === 'realesrgan' ? realesrganModel : undefined,
        realesrganRestoration:
          engine === 'realesrgan' ? realesrganRestoration : undefined,
      })

      if (result.ok) {
        setQueue((q) =>
          q.map((x) =>
            x.id === item.id ? { ...x, status: 'done' as const, log: result.stdout + result.stderr } : x,
          ),
        )
        completedBeforeCurrent++
        setProgress((prev) =>
          prev.kind === 'running'
            ? { ...prev, completedBeforeCurrent, currentFilePercent: 100 }
            : prev,
        )
      } else {
        setQueue((q) =>
          q.map((x) =>
            x.id === item.id
              ? {
                  ...x,
                  status: 'error' as const,
                  errorMessage: result.error ?? (result.stderr || 'Unknown error'),
                  log: result.stdout + result.stderr,
                }
              : x,
          ),
        )
        completedBeforeCurrent++
      }
    }

    setIsRunning(false)
    setProgress({ kind: 'idle' })
    progressParseBuf.current = ''
  }

  const stop = () => {
    abortRef.current = true
    void sc().cancelUpscale()
    setIsRunning(false)
    setProgress({ kind: 'idle' })
    progressParseBuf.current = ''
  }

  const counts = useMemo(() => {
    const total = queue.length
    const done = queue.filter((i) => i.status === 'done').length
    const err = queue.filter((i) => i.status === 'error').length
    const skip = queue.filter((i) => i.status === 'skipped').length
    return { total, done, err, skip }
  }, [queue])

  const badge = (s: ItemStatus) => {
    const base = 'text-xs font-medium px-2 py-0.5 rounded-full'
    switch (s) {
      case 'pending':
        return <span className={`${base} bg-zinc-700 text-zinc-200`}>Queued</span>
      case 'running':
        return <span className={`${base} bg-amber-500/20 text-amber-300`}>Running</span>
      case 'done':
        return <span className={`${base} bg-emerald-500/20 text-emerald-300`}>Done</span>
      case 'error':
        return <span className={`${base} bg-rose-500/20 text-rose-300`}>Error</span>
      case 'skipped':
        return <span className={`${base} bg-zinc-600 text-zinc-300`}>Skipped</span>
      default:
        return null
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-zinc-950 via-zinc-900 to-zinc-950 text-zinc-100">
      <div className="mx-auto max-w-6xl px-6 py-8">
        <header className="mb-8 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight text-white">Superscaler</h1>
            <p className="mt-1 max-w-xl text-sm text-zinc-400">
              <strong className="text-zinc-300">Real-ESRGAN</strong> (free, local, neural) is the default when installed.
              Optional:{' '}
              <strong className="text-zinc-300">Topaz Video AI</strong> (paid, licensed) or fast{' '}
              <a
                className="text-amber-400/90 underline decoration-amber-500/30 underline-offset-2 hover:text-amber-300"
                href="https://github.com/finnvoor/fx-upscale"
                target="_blank"
                rel="noreferrer"
              >
                fx-upscale
              </a>{' '}
              (MetalFX, not AI). Outputs use &quot;… Upscaled&quot; next to each source file.
            </p>
          </div>
          <div className="max-w-md text-right text-xs leading-relaxed text-zinc-500">
            {engines ? (
              <>
                {engines.realesrgan ? (
                  <div className="text-emerald-400/90">Real-ESRGAN: {engines.realesrgan}</div>
                ) : (
                  <div className="text-amber-600/90">Real-ESRGAN binary missing (vendor/realesrgan)</div>
                )}
                {engines.topaz ? (
                  <div className="mt-1 text-emerald-400/90">Topaz: {engines.topaz.ffmpeg}</div>
                ) : (
                  <div className="mt-1 text-zinc-600">Topaz not in /Applications</div>
                )}
                {engines.metal ? (
                  <div className="mt-1 text-emerald-400/80">Metal: {engines.metal}</div>
                ) : (
                  <div className="mt-1 text-zinc-600">fx-upscale not on PATH</div>
                )}
              </>
            ) : (
              <span>Checking engines…</span>
            )}
          </div>
        </header>

        <section className="mb-6 rounded-2xl border border-white/10 bg-white/[0.03] p-5 shadow-xl backdrop-blur">
          <div className="flex flex-wrap items-end gap-4">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isRunning}
                onClick={() => void addFolder()}
                className="rounded-xl bg-amber-500/90 px-4 py-2 text-sm font-medium text-zinc-950 shadow hover:bg-amber-400 disabled:opacity-40"
              >
                Add folder…
              </button>
              <button
                type="button"
                disabled={isRunning}
                onClick={() => void addFiles()}
                className="rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-sm font-medium hover:bg-white/10 disabled:opacity-40"
              >
                Add files…
              </button>
              <button
                type="button"
                disabled={isRunning}
                onClick={clearCompleted}
                className="rounded-xl border border-white/10 px-3 py-2 text-sm text-zinc-300 hover:bg-white/5 disabled:opacity-40"
              >
                Clear completed
              </button>
              <button
                type="button"
                disabled={isRunning || !selected.size}
                onClick={removeSelected}
                className="rounded-xl border border-white/10 px-3 py-2 text-sm text-zinc-300 hover:bg-white/5 disabled:opacity-40"
              >
                Remove selected
              </button>
            </div>
            <div className="ml-auto flex flex-wrap gap-2 text-sm">
              <button type="button" onClick={selectAll} className="text-zinc-400 hover:text-white">
                Select all
              </button>
              <span className="text-zinc-600">·</span>
              <button type="button" onClick={selectNone} className="text-zinc-400 hover:text-white">
                None
              </button>
              <span className="text-zinc-600">·</span>
              <button type="button" onClick={() => void refreshEngines()} className="text-zinc-400 hover:text-white">
                Refresh engines
              </button>
            </div>
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <label className="flex flex-col gap-1 text-xs text-zinc-400">
              Engine
              <select
                value={engine}
                onChange={(e) =>
                  setEngine(e.target.value as 'metal' | 'topaz' | 'realesrgan')
                }
                disabled={isRunning}
                className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 text-sm text-white focus:border-amber-500/50 focus:outline-none"
              >
                <option value="realesrgan">
                  Real-ESRGAN (free, neural){!engines?.realesrgan ? ' — not installed' : ''}
                </option>
                <option value="topaz">
                  Topaz Video AI (neural){!engines?.topaz ? ' — not installed' : ''}
                </option>
                <option value="metal">
                  fx-upscale / MetalFX{!engines?.metal ? ' — not installed' : ''}
                </option>
              </select>
            </label>
            {engine === 'realesrgan' && (
              <>
                <label className="flex flex-col gap-1 text-xs text-zinc-400">
                  Neural scale
                  <select
                    value={realesrganScale}
                    onChange={(e) => setRealesrganScale(Number(e.target.value) as 2 | 3 | 4)}
                    disabled={isRunning}
                    className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 text-sm text-white focus:border-amber-500/50 focus:outline-none"
                  >
                    <option value={2}>2×</option>
                    <option value={3}>3×</option>
                    <option value={4}>4×</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs text-zinc-400 sm:col-span-2">
                  Real-ESRGAN model id
                  <input
                    value={realesrganModel}
                    onChange={(e) => setRealesrganModel(e.target.value)}
                    placeholder="realesrgan-x4plus"
                    disabled={isRunning}
                    className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 font-mono text-sm text-white placeholder:text-zinc-600 focus:border-amber-500/50 focus:outline-none"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-zinc-400 sm:col-span-2">
                  Post-upscale restoration
                  <select
                    value={realesrganRestoration}
                    onChange={(e) =>
                      setRealesrganRestoration(e.target.value as typeof realesrganRestoration)
                    }
                    disabled={isRunning}
                    className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 text-sm text-white focus:border-amber-500/50 focus:outline-none"
                  >
                    <option value="none">None</option>
                    <option value="subtle">Subtle (grain + mild sharp + deband)</option>
                    <option value="film">Film (stronger grain)</option>
                    <option value="depth">Depth (micro-contrast, light grain)</option>
                  </select>
                  <span className="text-[11px] leading-snug text-zinc-500">
                    Neural SR often looks flat; FFmpeg adds gradfun (deband), unsharp (local contrast), and noise
                    (texture) before encode — a common DIY “restoration” look. True lighting depth still needs
                    grading or re-lighting.
                  </span>
                </label>
              </>
            )}
            {engine === 'topaz' && (
              <label className="flex flex-col gap-1 text-xs text-zinc-400 sm:col-span-2">
                Topaz model id
                <input
                  value={topazModel}
                  onChange={(e) => setTopazModel(e.target.value)}
                  placeholder="e.g. prob-4, iris-4"
                  disabled={isRunning}
                  className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 font-mono text-sm text-white placeholder:text-zinc-600 focus:border-amber-500/50 focus:outline-none"
                />
              </label>
            )}
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className="flex flex-col gap-1 text-xs text-zinc-400">
              Output width
              <input
                value={widthStr}
                onChange={(e) => setWidthStr(e.target.value)}
                placeholder="e.g. 3840"
                disabled={isRunning}
                className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:border-amber-500/50 focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-zinc-400">
              Output height
              <input
                value={heightStr}
                onChange={(e) => setHeightStr(e.target.value)}
                placeholder="e.g. 2160"
                disabled={isRunning}
                className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:border-amber-500/50 focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-zinc-400">
              Codec
              <select
                value={codec}
                onChange={(e) => setCodec(e.target.value as typeof codec)}
                disabled={isRunning}
                className="rounded-lg border border-white/10 bg-zinc-950/80 px-3 py-2 text-sm text-white focus:border-amber-500/50 focus:outline-none"
              >
                <option value="hevc">HEVC (default)</option>
                <option value="prores">ProRes 422</option>
                <option value="h264">H.264</option>
              </select>
            </label>
            <div className="flex flex-col justify-end gap-2 text-xs text-zinc-500">
              <p>
                Default is <strong className="text-zinc-300">3840×2160</strong> (4K UHD). Real-ESRGAN uses the scale
                factor above, then optionally scales to these dimensions. Clear both dimensions to skip the final
                resize. Neural weights ship in <code className="text-zinc-400">vendor/realesrgan/models</code> (see{' '}
                <code className="text-zinc-400">vendor/realesrgan/VENDOR.md</code>). You still need{' '}
                <strong className="text-zinc-300">ffmpeg</strong> on PATH (<code className="text-zinc-500">brew install ffmpeg</code>
                ). Optional env <code className="text-zinc-400">REALESRGAN_MODELS</code> overrides the models folder.
                Re-running overwrites prior outputs.
              </p>
            </div>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-950/40">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
            <div className="text-sm text-zinc-400">
              Queue: <span className="text-zinc-200">{counts.total}</span> files ·{' '}
              <span className="text-emerald-400/90">{counts.done}</span> done ·{' '}
              <span className="text-rose-400/80">{counts.err}</span> errors ·{' '}
              <span className="text-zinc-500">{counts.skip}</span> skipped
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={
                  isRunning ||
                  queue.length === 0 ||
                  (engine === 'realesrgan' && !engines?.realesrgan) ||
                  (engine === 'topaz' && !engines?.topaz) ||
                  (engine === 'metal' && !engines?.metal)
                }
                onClick={() => void runBatch()}
                className="rounded-xl bg-amber-500/90 px-5 py-2 text-sm font-semibold text-zinc-950 shadow hover:bg-amber-400 disabled:opacity-40"
              >
                {isRunning ? 'Working…' : 'Start queue'}
              </button>
              <button
                type="button"
                disabled={!isRunning}
                onClick={stop}
                className="rounded-xl border border-white/15 px-4 py-2 text-sm text-zinc-200 hover:bg-white/5 disabled:opacity-40"
              >
                Stop
              </button>
            </div>
          </div>

          <div className="max-h-[42vh] overflow-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="sticky top-0 bg-zinc-900/95 text-xs uppercase tracking-wide text-zinc-500">
                <tr>
                  <th className="w-10 px-4 py-3" />
                  <th className="px-4 py-3">Episode / file</th>
                  <th className="w-36 px-4 py-3">Status</th>
                  <th className="px-4 py-3">Note</th>
                </tr>
              </thead>
              <tbody>
                {queue.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-12 text-center text-zinc-500">
                      Add a folder of episodes or pick individual files. Only .mp4, .m4v, and .mov are supported.
                    </td>
                  </tr>
                ) : (
                  queue.map((row) => (
                    <tr key={row.id} className="border-t border-white/5 hover:bg-white/[0.02]">
                      <td className="px-4 py-3 align-top">
                        <input
                          type="checkbox"
                          checked={selected.has(row.id)}
                          onChange={() => toggleSelect(row.id)}
                          aria-label={`Select ${row.name}`}
                        />
                      </td>
                      <td className="px-4 py-3 align-top">
                        <div className="font-medium text-zinc-100">{row.name}</div>
                        <div className="mt-0.5 break-all text-xs text-zinc-500">{row.path}</div>
                        {!row.supported && (
                          <div className="mt-1 text-xs text-amber-400/90">
                            Not supported (use mp4/mov/m4v).
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top">{badge(row.status)}</td>
                      <td className="px-4 py-3 align-top text-xs text-zinc-500">
                        {row.errorMessage ?? ''}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mt-6 rounded-2xl border border-white/10 bg-zinc-950/50 p-5">
          <h2 className="mb-3 text-sm font-medium text-zinc-400">Progress</h2>
          {progress.kind === 'idle' && !isRunning && (
            <p className="text-sm text-zinc-500">Start the queue to see batch and per-file progress here.</p>
          )}
          {progress.kind === 'running' && (
            <div className="space-y-4">
              <div>
                <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <span className="text-zinc-200">
                    File {progress.completedBeforeCurrent + 1} of {progress.totalWork}
                    {progress.totalWork > 0 ? (
                      <span className="text-zinc-500"> · {progress.currentFileName}</span>
                    ) : null}
                  </span>
                  <span className="font-mono text-amber-400/90">
                    {batchOverallPercent(
                      progress.totalWork,
                      progress.completedBeforeCurrent,
                      progress.currentFilePercent,
                    ).toFixed(1)}
                    %
                  </span>
                </div>
                <div
                  className="h-3 w-full overflow-hidden rounded-full bg-zinc-800"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(
                    batchOverallPercent(
                      progress.totalWork,
                      progress.completedBeforeCurrent,
                      progress.currentFilePercent,
                    ),
                  )}
                >
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-amber-600 to-amber-400 transition-[width] duration-150 ease-out"
                    style={{
                      width: `${batchOverallPercent(
                        progress.totalWork,
                        progress.completedBeforeCurrent,
                        progress.currentFilePercent,
                      )}%`,
                    }}
                  />
                </div>
                <p className="mt-1 text-xs text-zinc-500">Overall batch (all queued files in this run)</p>
              </div>
              <div>
                <div className="mb-1 flex justify-between text-sm">
                  <span className="text-zinc-400">Current file</span>
                  <span className="font-mono text-zinc-300">
                    {progress.currentFilePercent.toFixed(1)}%
                  </span>
                </div>
                <div
                  className="h-2 w-full overflow-hidden rounded-full bg-zinc-800/80"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(progress.currentFilePercent)}
                >
                  <div
                    className="h-full rounded-full bg-zinc-500 transition-[width] duration-150 ease-out"
                    style={{ width: `${progress.currentFilePercent}%` }}
                  />
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
