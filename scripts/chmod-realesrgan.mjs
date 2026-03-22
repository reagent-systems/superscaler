#!/usr/bin/env node
import { chmod } from 'node:fs/promises'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = path.join(root, 'vendor/realesrgan/realesrgan-ncnn-vulkan')
try {
  await access(bin)
  await chmod(bin, 0o755)
} catch {
  /* optional vendored binary */
}
