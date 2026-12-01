import { cpSync, existsSync, mkdirSync, rmSync, statSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import esbuild from "esbuild"

const ROOT = resolve(import.meta.dirname, "..")
const OUT_DIR = join(ROOT, "build", "chrome-mv3-prod")
const isWatch = process.argv.includes("--watch")

function copyStaticAssets() {
  mkdirSync(OUT_DIR, { recursive: true })
  cpSync(join(ROOT, "src", "manifest.json"), join(OUT_DIR, "manifest.json"))
  cpSync(join(ROOT, "_locales"), join(OUT_DIR, "_locales"), { recursive: true })
  cpSync(join(ROOT, "assets", "icons"), join(OUT_DIR, "icons"), { recursive: true })
  cpSync(join(ROOT, "src", "popup", "popup.html"), join(OUT_DIR, "popup.html"))
  cpSync(join(ROOT, "src", "popup", "popup.css"), join(OUT_DIR, "popup.css"))
  cpSync(
    join(ROOT, "src", "popup", "permission.html"),
    join(OUT_DIR, "permission.html")
  )
}

function getDirSizeBytes(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      total += getDirSizeBytes(full)
    } else {
      total += statSync(full).size
    }
  }
  return total
}

async function run() {
  if (existsSync(OUT_DIR) && !isWatch) {
    rmSync(OUT_DIR, { recursive: true, force: true })
  }
  mkdirSync(OUT_DIR, { recursive: true })

  const commonConfig = {
    bundle: true,
    minify: !isWatch,
    sourcemap: isWatch ? "inline" : false,
    target: ["chrome111"],
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": JSON.stringify(isWatch ? "development" : "production")
    }
  }

  const builds = [
    {
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "content", "index.ts")],
      outfile: join(OUT_DIR, "content.js"),
      format: "iife"
    },
    {
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "content", "page-bridge.ts")],
      outfile: join(OUT_DIR, "page-bridge.js"),
      format: "iife"
    },
    {
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "background", "index.ts")],
      outfile: join(OUT_DIR, "background.js"),
      format: "esm"
    },
    {
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "popup", "popup.ts")],
      outfile: join(OUT_DIR, "popup.js"),
      format: "iife"
    },
    {
      ...commonConfig,
      entryPoints: [join(ROOT, "src", "popup", "permission.ts")],
      outfile: join(OUT_DIR, "permission.js"),
      format: "iife"
    }
  ]

  copyStaticAssets()

  if (isWatch) {
    const contexts = await Promise.all(builds.map((cfg) => esbuild.context(cfg)))
    await Promise.all(contexts.map((ctx) => ctx.watch()))
    console.log(`[BiliShot] Watching for changes -> ${OUT_DIR}`)
    return
  }

  const start = Date.now()
  await Promise.all(builds.map((cfg) => esbuild.build(cfg)))
  const sizeKB = (getDirSizeBytes(OUT_DIR) / 1024).toFixed(1)
  console.log(
    `[BiliShot] Built chrome-mv3-prod in ${Date.now() - start}ms (${sizeKB} KB) -> ${OUT_DIR}`
  )
}

run().catch((err) => {
  console.error("[BiliShot] Build failed:", err)
  process.exit(1)
})
