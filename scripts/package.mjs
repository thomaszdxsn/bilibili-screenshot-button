import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { zipSync } from "fflate"

const ROOT = resolve(import.meta.dirname, "..")
const DIST_DIR = join(ROOT, "build", "chrome-mv3-prod")
const ZIP_PATH = join(ROOT, "build", "chrome-mv3-prod.zip")

function collectFiles(dir, baseDir, acc = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectFiles(full, baseDir, acc)
    } else {
      const rel = relative(baseDir, full).replace(/\\/g, "/")
      acc[rel] = new Uint8Array(readFileSync(full))
    }
  }
  return acc
}

const files = collectFiles(DIST_DIR, DIST_DIR)
const zipped = zipSync(files, { level: 9 })
writeFileSync(ZIP_PATH, zipped)

const sizeKB = (statSync(ZIP_PATH).size / 1024).toFixed(1)
console.log(`[BiliShot] Packaged ${Object.keys(files).length} files (${sizeKB} KB) -> ${ZIP_PATH}`)
