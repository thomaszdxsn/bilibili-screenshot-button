import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { cpus, platform, release, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import esbuild from "esbuild"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function parseArgs(argv) {
  const out = { save: null, compare: null, rttMs: 20 }
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--save" && argv[i + 1]) out.save = argv[++i]
    else if (argv[i] === "--compare" && argv[i + 1]) out.compare = argv[++i]
    else if (argv[i] === "--rtt" && argv[i + 1]) out.rttMs = Number(argv[++i])
  }
  return out
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [cmd], { encoding: "utf8" }).trim()
      if (resolved && existsSync(resolved)) return resolved
    } catch {
      // ignore
    }
  }
  throw new Error("No Chrome/Chromium binary found for benchmark")
}

function getGitSha() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8"
    }).trim()
  } catch {
    return "unknown"
  }
}

function getChromeVersion(chromePath) {
  try {
    return execFileSync(chromePath, ["--version"], { encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

function generateMediaFixtures(dir) {
  const dashVideoPath = join(dir, "dash-video.m4s")
  const dashAudioPath = join(dir, "dash-audio.m4s")
  const video1080Path = join(dir, "play-1080p.mp4")
  const video4kPath = join(dir, "play-4k.mp4")

  // 1) ~24 MB H.264 fMP4 video with global_sidx (16s @ ~12 Mbps using noisy high-detail testsrc2)
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=duration=16:size=1920x1080:rate=30,noise=alls=38:allf=t:all_seed=42",
      "-threads",
      "1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-b:v",
      "12M",
      "-minrate",
      "12M",
      "-maxrate",
      "12M",
      "-bufsize",
      "24M",
      "-g",
      "60",
      "-keyint_min",
      "60",
      "-sc_threshold",
      "0",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof+global_sidx",
      "-f",
      "mp4",
      dashVideoPath
    ],
    { stdio: "ignore" }
  )

  // 2) Matching 16s AAC fMP4 audio with global_sidx
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=16",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof+global_sidx",
      "-frag_duration",
      "2000000",
      "-f",
      "mp4",
      dashAudioPath
    ],
    { stdio: "ignore" }
  )

  // 3) 4s 1080p MP4 with burned-in dynamic subtitle-like strip for real <video> decode & frame diff
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=duration=4:size=1920x1080:rate=30",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      video1080Path
    ],
    { stdio: "ignore" }
  )

  // 4) 2s 4K (3840x2160) MP4 for 4K screenshot & burst capture benchmark
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=duration=2:size=3840x2160:rate=30",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      video4kPath
    ],
    { stdio: "ignore" }
  )

  return {
    dashVideoBuf: readFileSync(dashVideoPath),
    dashAudioBuf: readFileSync(dashAudioPath),
    video1080Buf: readFileSync(video1080Path),
    video4kBuf: readFileSync(video4kPath)
  }
}

async function runChromeBenchmarkSession(chromePath, pageUrl, evalFn) {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-perf-chrome-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--enable-unsafe-webgpu",
      "--enable-precise-memory-info",
      "--autoplay-policy=no-user-gesture-required",
      "--js-flags=--expose-gc",
      "--window-size=1440,900",
      "--remote-debugging-pipe",
      `--user-data-dir=${userData}`,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }
  )

  const pipeWrite = proc.stdio[3]
  const pipeRead = proc.stdio[4]
  let stderrBuf = ""
  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString()
  })

  try {
    let nextId = 1
    const pending = new Map()
    let rawBuf = Buffer.alloc(0)

    pipeRead.on("data", (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      let nulIdx
      while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
        const text = rawBuf.subarray(0, nulIdx).toString("utf8")
        rawBuf = rawBuf.subarray(nulIdx + 1)
        const msg = JSON.parse(text)
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
          else p.resolve(msg.result)
        }
      }
    })

    const sendCdp = (method, params = {}, sessionId) =>
      new Promise((resolveP, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP timeout: ${method}\n${stderrBuf}`))
        }, 90_000)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolveP(v)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          }
        })
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
        pipeWrite.write(`${JSON.stringify(payload)}\0`)
      })

    const targetRes = await sendCdp("Target.createTarget", { url: "about:blank" })
    const attachRes = await sendCdp("Target.attachToTarget", {
      targetId: targetRes.targetId,
      flatten: true
    })
    const sid = attachRes.sessionId
    await sendCdp("Page.enable", {}, sid)
    await sendCdp("Runtime.enable", {}, sid)
    await sendCdp("Page.navigate", { url: pageUrl }, sid)

    const evalInPage = async (expression) => {
      const out = await sendCdp(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sid
      )
      if (out.exceptionDetails) {
        throw new Error(
          `Page eval error: ${
            out.exceptionDetails.exception?.description ||
            out.exceptionDetails.text ||
            JSON.stringify(out.exceptionDetails)
          }`
        )
      }
      return out.result?.value
    }

    await evalInPage(`new Promise((r, rej) => {
      const t0 = Date.now();
      const check = () => {
        if (location.href.includes("/video/BV1benchPerf") && document.readyState === "complete" && window.__BenchDeps) {
          r(true);
        } else if (Date.now() - t0 > 15000) {
          rej(new Error("Timed out waiting for benchmark page ready: " + location.href));
        } else {
          setTimeout(check, 15);
        }
      };
      check();
    })`)

    return await evalFn(evalInPage)
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL")
      await new Promise((r) => proc.once("exit", () => r()))
    }
    rmSync(userData, { recursive: true, force: true })
  }
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function round2(n) {
  return Math.round(n * 100) / 100
}

async function main() {
  const args = parseArgs(process.argv)
  const chromePath = findChromeBinary()
  const chromeVersion = getChromeVersion(chromePath)
  const gitSha = getGitSha()
  const cpuModel = cpus()[0]?.model || "unknown"

  const tempDir = mkdtempSync(join(tmpdir(), "bilishot-bench-media-"))
  console.log(`[bench] Generating real FFmpeg fMP4 (~24 MB) + 1080p + 4K media fixtures...`)
  const fixtures = generateMediaFixtures(tempDir)
  console.log(
    `[bench] Fixtures ready: dashVideo=${(fixtures.dashVideoBuf.byteLength / 1048576).toFixed(2)} MiB, dashAudio=${(
      fixtures.dashAudioBuf.byteLength / 1048576
    ).toFixed(2)} MiB`
  )

  // Build harness bundle from real src/ modules
  const bundle = await esbuild.build({
    absWorkingDir: ROOT,
    stdin: {
      contents: `
        import { attachClipFetchPortHandler } from "./src/background/clip-port-handler.ts";
        import { clipDashStreamToMp4 } from "./src/core/clipper/dash-clipper.ts";
        import { remuxDashToMp4 } from "./src/core/clipper/mp4-remuxer.ts";
        import { parseBoxes, parseSidxBox, selectSegmentsForRange } from "./src/core/clipper/sidx-parser.ts";
        import * as FrameCapturerMod from "./src/core/frame-capturer.ts";
        import * as ExporterMod from "./src/core/exporter.ts";
        import * as StitchEngineMod from "./src/core/stitch-engine.ts";
        import * as SubDetectorMod from "./src/core/subtitle-change-detector.ts";
        import { BiliShotPlayerController } from "./src/content/player/player-controller.ts";
        import { setLocaleOverride } from "./src/shared/i18n.ts";

        (window as any).__BenchDeps = {
          attachClipFetchPortHandler,
          clipDashStreamToMp4,
          remuxDashToMp4,
          parseBoxes,
          parseSidxBox,
          selectSegmentsForRange,
          FrameCapturerMod,
          ExporterMod,
          StitchEngineMod,
          SubDetectorMod,
          BiliShotPlayerController,
          setLocaleOverride
        };
      `,
      resolveDir: ROOT,
      loader: "ts"
    },
    bundle: true,
    format: "iife",
    target: "chrome111",
    write: false
  })
  const harnessCode = bundle.outputFiles[0].text

  let rangeRequestsServed = 0
  let maxConcurrentRangeRequests = 0
  let activeServerRangeRequests = 0
  let remuxVerifyBlobBuf = null

  const server = createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0]
    res.setHeader("Access-Control-Allow-Origin", "*")
    res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type")
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Range, Content-Length, Accept-Ranges"
    )
    if (req.method === "OPTIONS") {
      res.writeHead(204)
      res.end()
      return
    }

    if (urlPath === "/upload-mp4" && req.method === "POST") {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        remuxVerifyBlobBuf = Buffer.concat(chunks)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ ok: true, bytes: remuxVerifyBlobBuf.byteLength }))
      })
      return
    }

    if (urlPath === "/reset-range-stats") {
      rangeRequestsServed = 0
      maxConcurrentRangeRequests = 0
      activeServerRangeRequests = 0
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (urlPath === "/range-stats") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          rangeRequestsServed,
          maxConcurrentRangeRequests
        })
      )
      return
    }

    if (urlPath === "/harness.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
      res.end(harnessCode)
      return
    }

    if (urlPath.startsWith("/video/BV1benchPerf")) {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Bench Video_哔哩哔哩_bilibili</title>
        <style>
          body { margin: 0; background: #121013; color: #fff; font-family: sans-serif; }
          #bilibili-player { position: relative; width: 1120px; height: 630px; background: #000; }
          .bpx-player-video-wrap { width: 100%; height: 595px; }
          .bpx-player-control-bottom { height: 35px; display: flex; align-items: center; justify-content: flex-end; }
          .bpx-player-control-bottom-right { display: flex; align-items: center; height: 35px; }
          .bpx-player-ctrl-btn { width: 36px; height: 22px; display: inline-flex; }
        </style>
      </head><body>
        <h1 class="video-title">BiliShot Performance Benchmark</h1>
        <a class="up-name">PerfLab</a>
        <div id="bilibili-player" class="bpx-player-container">
          <div class="bpx-player-primary-area">
            <div class="bpx-player-video-area">
              <div class="bpx-player-video-wrap">
                <video id="bench-video" crossorigin="anonymous" muted playsinline style="width:100%;height:100%"></video>
              </div>
              <div class="bpx-player-subtitle-wrap">
                <div class="bpx-player-subtitle-panel-major-group">
                  <span class="bpx-player-subtitle-panel-text" id="bench-cc" style="display:inline-block;padding:2px 6px">初始测试字幕</span>
                </div>
              </div>
              <div class="bpx-player-control-bottom">
                <div class="bpx-player-control-bottom-right">
                  <div class="bpx-player-ctrl-btn bpx-player-ctrl-quality"></div>
                  <div class="bpx-player-ctrl-btn bpx-player-ctrl-volume"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div id="commentapp"></div>
        <video id="video-4k" crossorigin="anonymous" muted playsinline style="position:fixed;left:-9999px;width:320px;height:180px"></video>
        <script src="/harness.js"></script>
      </body></html>`
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
      return
    }

    const mediaMap = {
      "/dash-video.m4s": fixtures.dashVideoBuf,
      "/dash-audio.m4s": fixtures.dashAudioBuf,
      "/play-1080p.mp4": fixtures.video1080Buf,
      "/play-4k.mp4": fixtures.video4kBuf
    }
    const buf = mediaMap[urlPath]
    if (!buf) {
      res.writeHead(404)
      res.end("Not found")
      return
    }

    const rangeHeader = req.headers.range
    const isDashRange = urlPath.startsWith("/dash-")
    if (rangeHeader) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim())
      if (!m) {
        res.writeHead(416)
        res.end()
        return
      }
      const start = Number(m[1])
      const requestedEnd = m[2] ? Number(m[2]) : buf.byteLength - 1
      const end = Math.min(requestedEnd, buf.byteLength - 1)
      const slice = buf.subarray(start, end + 1)

      if (isDashRange) {
        rangeRequestsServed++
        activeServerRangeRequests++
        if (activeServerRangeRequests > maxConcurrentRangeRequests) {
          maxConcurrentRangeRequests = activeServerRangeRequests
        }
        setTimeout(() => {
          res.writeHead(206, {
            "Content-Type": "video/iso.segment",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${buf.byteLength}`,
            "Content-Length": String(slice.byteLength)
          })
          res.end(slice, () => {
            activeServerRangeRequests = Math.max(0, activeServerRangeRequests - 1)
          })
        }, args.rttMs)
        return
      }

      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${buf.byteLength}`,
        "Content-Length": String(slice.byteLength)
      })
      res.end(slice)
      return
    }

    res.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": String(buf.byteLength),
      "Accept-Ranges": "bytes"
    })
    res.end(buf)
  })

  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    console.log(`[bench] Launching Chrome (${chromeVersion}) against ${baseUrl}...`)
    const pageMetrics = await runChromeBenchmarkSession(
      chromePath,
      `${baseUrl}/video/BV1benchPerf/`,
      async (evalInPage) => {
        return await evalInPage(`(async () => {
          const baseUrl = ${JSON.stringify(baseUrl)};
          const {
            attachClipFetchPortHandler,
            clipDashStreamToMp4,
            remuxDashToMp4,
            parseBoxes,
            parseSidxBox,
            selectSegmentsForRange,
            FrameCapturerMod,
            ExporterMod,
            StitchEngineMod,
            SubDetectorMod,
            BiliShotPlayerController,
            setLocaleOverride
          } = window.__BenchDeps;

          setLocaleOverride("zh");

          const median = (arr) => {
            const s = [...arr].sort((a, b) => a - b);
            const m = Math.floor(s.length / 2);
            return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
          };
          const forceGc = async () => {
            if (typeof window.gc === "function") {
              window.gc();
              await new Promise((r) => setTimeout(r, 20));
              window.gc();
            }
          };

          // Prevent actual browser file downloads during benchmark
          const capturedDownloads = [];
          const origClick = HTMLAnchorElement.prototype.click;
          HTMLAnchorElement.prototype.click = function () {
            if (this.download) {
              capturedDownloads.push({ filename: this.download, href: this.href });
              return;
            }
            return origClick.call(this);
          };

          // Check WebGPU environment
          let webgpuStatus = { available: false, vendor: "", architecture: "" };
          if (navigator.gpu) {
            try {
              const adapter = await navigator.gpu.requestAdapter();
              if (adapter) {
                webgpuStatus = {
                  available: true,
                  vendor: adapter.info?.vendor || "gpu",
                  architecture: adapter.info?.architecture || ""
                };
              }
            } catch {}
          }

          // =========================================================================
          // PILLAR 1: Quick Save (~24.5 MB fMP4 over 20ms RTT HTTP Range + IPC + Remux)
          // =========================================================================
          const vProbeResp = await fetch(baseUrl + "/dash-video.m4s", {
            headers: { Range: "bytes=0-65535" }
          });
          const vProbe = new Uint8Array(await vProbeResp.arrayBuffer());
          const vBoxes = parseBoxes(vProbe);
          const vMoov = vBoxes.find((b) => b.type === "moov");
          const vSidxBox = vBoxes.find((b) => b.type === "sidx");

          const aProbeResp = await fetch(baseUrl + "/dash-audio.m4s", {
            headers: { Range: "bytes=0-65535" }
          });
          const aProbe = new Uint8Array(await aProbeResp.arrayBuffer());
          const aBoxes = parseBoxes(aProbe);
          const aMoov = aBoxes.find((b) => b.type === "moov");
          const aSidxBox = aBoxes.find((b) => b.type === "sidx");

          const cdnVideoUrl = "https://upos-sz-mirror.bilivideo.com/upgcxcode/bench-video.m4s";
          const cdnAudioUrl = "https://upos-sz-mirror.bilivideo.com/upgcxcode/bench-audio.m4s";

          let ipcMessagesSent = 0;
          let ipcSerializeMsTotal = 0;
          let useZeroRttMemoryFetch = false;
          let fullVidForMem = null;
          let fullAudForMem = null;

          // Realistic Chrome MV3 runtime.Port JSON IPC harness (uses MessageChannel + JSON stringify/parse)
          window.chrome = window.chrome || {};
          window.chrome.storage = window.chrome.storage || {
            local: {
              get: (_k, cb) => cb && cb({}),
              set: (_v, cb) => cb && cb()
            },
            onChanged: { addListener() {}, removeListener() {} }
          };
          window.chrome.runtime = {
            lastError: undefined,
            sendMessage: (_msg, cb) => cb && cb({ ok: true }),
            connect: ({ name }) => {
              if (name !== "bilishot-clip-fetch") throw new Error("Unexpected port " + name);
              const ch = new MessageChannel();
              const clientListeners = [];
              const bgListeners = [];
              const clientDisc = [];
              const bgDisc = [];
              let closed = false;

              ch.port1.onmessage = (ev) => {
                const t0 = performance.now();
                const parsed = JSON.parse(ev.data);
                ipcSerializeMsTotal += performance.now() - t0;
                for (const cb of clientListeners) cb(parsed);
              };
              ch.port2.onmessage = (ev) => {
                const parsed = JSON.parse(ev.data);
                for (const cb of bgListeners) cb(parsed);
              };

              const bgPort = {
                postMessage(msg) {
                  if (closed) return;
                  ipcMessagesSent++;
                  const t0 = performance.now();
                  const str = JSON.stringify(msg);
                  ipcSerializeMsTotal += performance.now() - t0;
                  ch.port2.postMessage(str);
                },
                disconnect() {
                  if (closed) return;
                  closed = true;
                  ch.port1.close();
                  ch.port2.close();
                  for (const cb of clientDisc) cb();
                  for (const cb of bgDisc) cb();
                },
                onMessage: { addListener: (cb) => bgListeners.push(cb) },
                onDisconnect: { addListener: (cb) => bgDisc.push(cb) }
              };

              attachClipFetchPortHandler(bgPort, {
                hasClipPermissions: async () => true,
                resolveGrant: () => ({ allowedUrls: new Set([cdnVideoUrl, cdnAudioUrl]) }),
                acquireDnrLease: async () => {},
                releaseDnrLease: async () => {},
                registerActiveAbort: () => {},
                unregisterActiveAbort: () => {},
                fetchImpl: async (url, init) => {
                  if (useZeroRttMemoryFetch && fullVidForMem && fullAudForMem) {
                    const src = url === cdnVideoUrl ? fullVidForMem : fullAudForMem;
                    const m = /^bytes=(\\d+)-(\\d+)$/.exec(init?.headers?.Range || "");
                    const s = Number(m[1]);
                    const e = Math.min(Number(m[2]), src.byteLength - 1);
                    const sub = src.slice(s, e + 1);
                    return new Response(sub, {
                      status: 206,
                      headers: {
                        "Content-Range": "bytes " + s + "-" + e + "/" + src.byteLength,
                        "Content-Length": String(sub.byteLength)
                      }
                    });
                  }
                  const mapped =
                    url === cdnVideoUrl
                      ? baseUrl + "/dash-video.m4s"
                      : url === cdnAudioUrl
                        ? baseUrl + "/dash-audio.m4s"
                        : url;
                  return fetch(mapped, init);
                }
              });

              return {
                postMessage(msg) {
                  if (closed) return;
                  ch.port1.postMessage(JSON.stringify(msg));
                },
                disconnect() {
                  bgPort.disconnect();
                },
                onMessage: { addListener: (cb) => clientListeners.push(cb) },
                onDisconnect: { addListener: (cb) => clientDisc.push(cb) }
              };
            }
          };

          const playInfo = {
            pageUrl: location.href,
            bvid: "BV1benchPerf",
            cid: 1001,
            routeGeneration: 0,
            durationSec: 16,
            isDrm: false,
            capturedAt: Date.now(),
            dash: {
              durationSec: 16,
              rawHadAudio: true,
              video: [
                {
                  id: 80,
                  baseUrl: cdnVideoUrl,
                  codecs: "avc1.640028",
                  mimeType: "video/mp4",
                  width: 1920,
                  height: 1080,
                  bandwidth: 12_000_000,
                  initializationRange: "0-" + (vMoov.end - 1),
                  indexRange: vSidxBox.offset + "-" + (vSidxBox.end - 1)
                }
              ],
              audio: [
                {
                  id: 30280,
                  baseUrl: cdnAudioUrl,
                  codecs: "mp4a.40.2",
                  mimeType: "audio/mp4",
                  bandwidth: 128_000,
                  initializationRange: "0-" + (aMoov.end - 1),
                  indexRange: aSidxBox.offset + "-" + (aSidxBox.end - 1)
                }
              ]
            }
          };

          // Warmup 1 run
          await clipDashStreamToMp4({
            grantId: "gr_bench",
            playInfo,
            videoWidth: 1920,
            videoHeight: 1080,
            startSec: 0,
            endSec: 16
          });

          const quickE2eRuns = [];
          const quickIpcJsonRuns = [];
          const quickIpcMsgCounts = [];
          const quickPeakHeapMB = [];
          let exportedMp4Bytes = 0;
          let lastClipBlob = null;

          for (let r = 0; r < 3; r++) {
            await fetch(baseUrl + "/reset-range-stats");
            await forceGc();
            const baseHeap = performance.memory ? performance.memory.usedJSHeapSize : 0;
            let maxHeap = baseHeap;
            const heapSampler = setInterval(() => {
              if (performance.memory && performance.memory.usedJSHeapSize > maxHeap) {
                maxHeap = performance.memory.usedJSHeapSize;
              }
            }, 8);

            ipcMessagesSent = 0;
            ipcSerializeMsTotal = 0;
            const t0 = performance.now();
            const clipRes = await clipDashStreamToMp4({
              grantId: "gr_bench",
              playInfo,
              videoWidth: 1920,
              videoHeight: 1080,
              startSec: 0,
              endSec: 16
            });
            const elapsed = performance.now() - t0;
            clearInterval(heapSampler);
            if (performance.memory && performance.memory.usedJSHeapSize > maxHeap) {
              maxHeap = performance.memory.usedJSHeapSize;
            }

            quickE2eRuns.push(elapsed);
            quickIpcJsonRuns.push(ipcSerializeMsTotal);
            quickIpcMsgCounts.push(ipcMessagesSent);
            quickPeakHeapMB.push(Math.max(0, (maxHeap - baseHeap) / 1048576));
            exportedMp4Bytes = clipRes.blob.size;
            lastClipBlob = clipRes.blob;
          }

          const serverRangeStats = await (await fetch(baseUrl + "/range-stats")).json();
          if (lastClipBlob) {
            await fetch(baseUrl + "/upload-mp4", {
              method: "POST",
              body: await lastClipBlob.arrayBuffer()
            });
          }

          // Pure remuxDashToMp4 CPU benchmark on full ~24.5 MB buffers
          const fullVidBuf = new Uint8Array(await (await fetch(baseUrl + "/dash-video.m4s")).arrayBuffer());
          const fullAudBuf = new Uint8Array(await (await fetch(baseUrl + "/dash-audio.m4s")).arrayBuffer());
          fullVidForMem = fullVidBuf;
          fullAudForMem = fullAudBuf;

          // Pure IPC + Base64 + Concat + Remux (0ms network RTT) benchmark
          useZeroRttMemoryFetch = true;
          await clipDashStreamToMp4({
            grantId: "gr_bench",
            playInfo,
            videoWidth: 1920,
            videoHeight: 1080,
            startSec: 0,
            endSec: 16
          });
          const ipcZeroRttRuns = [];
          for (let i = 0; i < 3; i++) {
            const t0 = performance.now();
            await clipDashStreamToMp4({
              grantId: "gr_bench",
              playInfo,
              videoWidth: 1920,
              videoHeight: 1080,
              startSec: 0,
              endSec: 16
            });
            ipcZeroRttRuns.push(performance.now() - t0);
          }
          useZeroRttMemoryFetch = false;

          const vSidx = parseSidxBox(fullVidBuf.subarray(vSidxBox.offset, vSidxBox.end), vSidxBox.offset);
          const aSidx = parseSidxBox(fullAudBuf.subarray(aSidxBox.offset, aSidxBox.end), aSidxBox.offset);
          const vSel = selectSegmentsForRange(vSidx.segments, 0, 16, { requireSap: true });
          const aSel = selectSegmentsForRange(aSidx.segments, vSel.actualStartSec, vSel.actualEndSec, {
            snapToleranceSec: 0.04,
            requireSap: false
          });
          const remuxInput = {
            videoInit: fullVidBuf.slice(0, vMoov.end),
            videoMedia: fullVidBuf.slice(vSel.byteStart, vSel.byteEnd + 1),
            videoMediaOffset: vSel.byteStart,
            audioInit: fullAudBuf.slice(0, aMoov.end),
            audioMedia: fullAudBuf.slice(aSel.byteStart, aSel.byteEnd + 1),
            audioMediaOffset: aSel.byteStart
          };
          remuxDashToMp4(remuxInput); // warmup
          const remuxRuns = [];
          for (let i = 0; i < 7; i++) {
            const t0 = performance.now();
            remuxDashToMp4(remuxInput);
            remuxRuns.push(performance.now() - t0);
          }

          // =========================================================================
          // PILLAR 2, 3, 4: Load Real 1080p & 4K Videos into HTMLVideoElement
          // =========================================================================
          const video1080 = document.getElementById("bench-video");
          const video4k = document.getElementById("video-4k");

          const loadVideoReady = (v, src) =>
            new Promise((resolve, reject) => {
              v.src = src;
              v.onloadeddata = async () => {
                try {
                  v.currentTime = 0.5;
                  await new Promise((r) => {
                    v.addEventListener("seeked", r, { once: true });
                  });
                  resolve(true);
                } catch (e) {
                  reject(e);
                }
              };
              v.onerror = () => reject(new Error("Video load error: " + src));
              v.load();
            });

          await Promise.all([
            loadVideoReady(video1080, baseUrl + "/play-1080p.mp4"),
            loadVideoReady(video4k, baseUrl + "/play-4k.mp4")
          ]);

          const playerCtrl = new BiliShotPlayerController();
          await playerCtrl.init();

          // Helper to measure main-thread rAF stalls and busy time during an async operation
          const measureWithMainThreadTracker = async (fn) => {
            let rafTicks = 0;
            let maxRafGapMs = 0;
            let lastRaf = performance.now();
            let running = true;
            const loop = (now) => {
              if (!running) return;
              const gap = now - lastRaf;
              if (rafTicks > 0 && gap > maxRafGapMs) maxRafGapMs = gap;
              lastRaf = now;
              rafTicks++;
              requestAnimationFrame(loop);
            };
            requestAnimationFrame(loop);

            const t0 = performance.now();
            const p = fn();
            const syncDispatchMs = performance.now() - t0;
            const result = await p;
            // Give 1 rAF to catch trailing main-thread tasks
            await new Promise((r) => requestAnimationFrame(() => r()));
            running = false;
            const totalMs = performance.now() - t0;
            return { syncDispatchMs, totalMs, maxRafGapMs, result };
          };

          // Warmup capture
          {
            const c = FrameCapturerMod.captureVideoFrame(video1080, { overlaySubtitle: true });
            await ExporterMod.canvasToBlob(c.canvas, "png");
          }

          // 2A) 1080p Screenshot via real BiliShotPlayerController.captureAndSave("png")
          const shot1080Sync = [];
          const shot1080Total = [];
          const shot1080MaxRaf = [];
          for (let i = 0; i < 5; i++) {
            const m = await measureWithMainThreadTracker(() => playerCtrl.captureAndSave("png"));
            shot1080Sync.push(m.syncDispatchMs);
            shot1080Total.push(m.totalMs);
            shot1080MaxRaf.push(m.maxRafGapMs);
          }

          // 2B) 4K Screenshot (temporarily point findVideo to video4k)
          const origFindVideo = playerCtrl.findVideo.bind(playerCtrl);
          playerCtrl.findVideo = () => video4k;
          // Warmup 4K
          await playerCtrl.captureAndSave("png");

          const shot4kSync = [];
          const shot4kTotal = [];
          const shot4kMaxRaf = [];
          for (let i = 0; i < 5; i++) {
            const m = await measureWithMainThreadTracker(() => playerCtrl.captureAndSave("png"));
            shot4kSync.push(m.syncDispatchMs);
            shot4kTotal.push(m.totalMs);
            shot4kMaxRaf.push(m.maxRafGapMs);
          }

          // 5x 4K Burst Add-Frame
          const stitchCtrl = playerCtrl.stitchController;
          stitchCtrl.clearQueue({ allowUndo: false, silent: true });
          const burst4k = await measureWithMainThreadTracker(async () => {
            for (let i = 0; i < 5; i++) {
              await stitchCtrl.addCurrentFrame({ silent: true });
            }
          });
          stitchCtrl.clearQueue({ allowUndo: false, silent: true });
          playerCtrl.findVideo = origFindVideo;

          // =========================================================================
          // PILLAR 3: 20x 1080p Subtitle Stitch & Workbench Interactive Redraw
          // =========================================================================
          const ccSpan = document.getElementById("bench-cc");
          for (let i = 0; i < 20; i++) {
            video1080.currentTime = Math.min(3.8, 0.1 + i * 0.18);
            await new Promise((r) => video1080.addEventListener("seeked", r, { once: true }));
            ccSpan.textContent = "第 " + (i + 1) + " 句台词性能压测样本 Subtitle Line #" + (i + 1);
            await stitchCtrl.addCurrentFrame({ silent: true });
          }

          // Track createImageBitmap calls during preview & workbench drag!
          let bitmapDecodeCount = 0;
          const origCreateImageBitmap = window.createImageBitmap.bind(window);
          window.createImageBitmap = function (...args) {
            bitmapDecodeCount++;
            return origCreateImageBitmap(...args);
          };

          // 3A) Full 20-frame PNG stitch export (via saveCurrentStitch("png"))
          const stitchExportRuns = [];
          const stitchExportRafGaps = [];
          const stitchExportDecodeCounts = [];
          for (let i = 0; i < 3; i++) {
            bitmapDecodeCount = 0;
            const m = await measureWithMainThreadTracker(() => stitchCtrl.saveCurrentStitch("png"));
            stitchExportRuns.push(m.totalMs);
            stitchExportRafGaps.push(m.maxRafGapMs);
            stitchExportDecodeCounts.push(bitmapDecodeCount);
          }

          // 3B) Capsule 160px Mini-Preview on 20 frames
          const miniPreviewRuns = [];
          for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            await stitchCtrl.runSingleFlightMiniPreview();
            miniPreviewRuns.push(performance.now() - t0);
          }

          // 3C) Open Workbench -> 30 rapid 120Hz pointermove seam drags on Slice #2
          stitchCtrl.openWorkbench();
          await new Promise((r) => setTimeout(r, 250)); // wait initial slice renders
          const shadow = document.getElementById("bilishot-overlay-host").shadowRoot;
          const topSeams = shadow.querySelectorAll(".bs-seam-handle.top");
          const targetSeam = topSeams[0];
          const seamRect = targetSeam.getBoundingClientRect();

          bitmapDecodeCount = 0;
          const seamDragMetrics = await measureWithMainThreadTracker(async () => {
            let syncHandlerSumMs = 0;
            const downEv = new PointerEvent("pointerdown", {
              bubbles: true,
              cancelable: true,
              pointerId: 1,
              clientX: seamRect.left + 40,
              clientY: seamRect.top + 4
            });
            const tDown = performance.now();
            targetSeam.dispatchEvent(downEv);
            syncHandlerSumMs += performance.now() - tDown;

            for (let step = 1; step <= 30; step++) {
              const moveEv = new PointerEvent("pointermove", {
                bubbles: true,
                cancelable: true,
                pointerId: 1,
                clientX: seamRect.left + 40,
                clientY: seamRect.top + 4 + (step % 10) * 2
              });
              const tMove = performance.now();
              window.dispatchEvent(moveEv);
              syncHandlerSumMs += performance.now() - tMove;
              await new Promise((r) => setTimeout(r, 8));
            }
            const upEv = new PointerEvent("pointerup", {
              bubbles: true,
              cancelable: true,
              pointerId: 1
            });
            const tUp = performance.now();
            window.dispatchEvent(upEv);
            syncHandlerSumMs += performance.now() - tUp;
            await new Promise((r) => setTimeout(r, 80));
            return { syncHandlerSumMs };
          });
          const seamDragDecodes = bitmapDecodeCount;

          // 3D) Global Height Slider 15 rapid input events across 20 slices
          const heightSlider = shadow.querySelector('[data-role="tb-height-input"]');
          bitmapDecodeCount = 0;
          let sliderSyncSumMs = 0;
          const sliderTotalStart = performance.now();
          for (let step = 0; step < 15; step++) {
            heightSlider.value = String(14 + (step % 12));
            const tIn = performance.now();
            heightSlider.dispatchEvent(new Event("input", { bubbles: true }));
            sliderSyncSumMs += performance.now() - tIn;
          }
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await new Promise((r) => setTimeout(r, 120));
          const sliderSettleMs = performance.now() - sliderTotalStart;
          const sliderDecodes = bitmapDecodeCount;

          window.createImageBitmap = origCreateImageBitmap;
          stitchCtrl.closeWorkbench();

          // =========================================================================
          // PILLAR 2: Auto-Subtitle Detection (CPU getImageData vs WebGPU + Paused Wakeups)
          // =========================================================================
          const cpuSampler = new SubDetectorMod.VideoSubtitleSampler();
          const cpuDet = new SubDetectorMod.SubtitleChangeDetector();
          cpuSampler.sample(video4k); // warmup
          const cpu4kSampleRuns = [];
          for (let i = 0; i < 40; i++) {
            const t0 = performance.now();
            const luma = cpuSampler.sample(video4k);
            if (luma) cpuDet.evaluate(luma, i * 220);
            cpu4kSampleRuns.push(performance.now() - t0);
          }
          cpuSampler.dispose();

          let webgpuBench = {
            supported: false,
            nonNullEvals: 0,
            initCompileMs: null,
            mainThreadDispatchMs: null,
            totalFrameEvalMs: null
          };
          if (typeof SubDetectorMod.WebGpuSubtitleDetector === "function") {
            const gpuDet = new SubDetectorMod.WebGpuSubtitleDetector();
            const tInit0 = performance.now();
            const ready = await gpuDet.init();
            const initCompileMs = performance.now() - tInit0;
            if (ready) {
              // Ensure real 4K frame source produces non-null GPU evaluations even in headless mode
              let gpuSource = video4k;
              const warmDec = await gpuDet.evaluateFrame(gpuSource, 0);
              if (warmDec === null) {
                const oc4k = new OffscreenCanvas(3840, 2160);
                const octx4k = oc4k.getContext("2d");
                octx4k.drawImage(video4k, 0, 0, 3840, 2160);
                gpuSource = oc4k;
                await gpuDet.evaluateFrame(gpuSource, 0);
              }
              const syncRuns = [];
              const asyncRuns = [];
              let nonNullEvals = 0;
              for (let i = 1; i <= 40; i++) {
                const t0 = performance.now();
                const p = gpuDet.evaluateFrame(gpuSource, i * 220);
                syncRuns.push(performance.now() - t0);
                const dec = await p;
                if (dec !== null) nonNullEvals++;
                asyncRuns.push(performance.now() - t0);
              }
              webgpuBench = {
                supported: nonNullEvals > 0,
                nonNullEvals,
                initCompileMs,
                mainThreadDispatchMs: median(syncRuns),
                totalFrameEvalMs: median(asyncRuns)
              };
            }
            gpuDet.destroy();
          }

          // Measure paused wakeup count over 2000ms while Stitch has frames + autoCaptureArmed!
          video1080.pause();
          stitchCtrl.pollVisibleCcSubtitle();
          if (!stitchCtrl.isAutoCaptureArmed()) {
            stitchCtrl.toggleAutoCapture();
          }
          await new Promise((r) => setTimeout(r, 60));

          let pausedPollWakeups = 0;
          const origPollCc = stitchCtrl.pollVisibleCcSubtitle.bind(stitchCtrl);
          const origPollAuto = stitchCtrl.pollAutoCcTick.bind(stitchCtrl);
          stitchCtrl.pollVisibleCcSubtitle = function (...a) {
            pausedPollWakeups++;
            return origPollCc(...a);
          };
          stitchCtrl.pollAutoCcTick = function (...a) {
            pausedPollWakeups++;
            return origPollAuto(...a);
          };
          await new Promise((r) => setTimeout(r, 2000));
          stitchCtrl.pollVisibleCcSubtitle = origPollCc;
          stitchCtrl.pollAutoCcTick = origPollAuto;
          stitchCtrl.stopAutoCapture();

          // =========================================================================
          // PILLAR 4: DOM Mutation Storm & Forced Layout Reads
          // =========================================================================
          let ensureInjectedCalls = 0;
          let layoutReadCalls = 0;
          const origEnsure = playerCtrl.ensureInjected.bind(playerCtrl);
          playerCtrl.ensureInjected = function (...a) {
            ensureInjectedCalls++;
            return origEnsure(...a);
          };
          const origGetCS = window.getComputedStyle.bind(window);
          window.getComputedStyle = function (...a) {
            layoutReadCalls++;
            return origGetCS(...a);
          };
          const origGBR = Element.prototype.getBoundingClientRect;
          Element.prototype.getBoundingClientRect = function (...a) {
            layoutReadCalls++;
            return origGBR.apply(this, a);
          };

          const commentRoot = document.getElementById("commentapp");
          const ctrlBottom = document.querySelector(".bpx-player-control-bottom");
          // 1) 100 mutations outside player + 60 rapid time-text mutations inside player across 20 frames
          for (let frame = 0; frame < 20; frame++) {
            for (let k = 0; k < 5; k++) {
              const d = document.createElement("span");
              d.textContent = "c" + frame + "_" + k;
              commentRoot.appendChild(d);
            }
            for (let k = 0; k < 3; k++) {
              ctrlBottom.dataset.tick = frame + "_" + k;
              const tNode = document.createElement("i");
              ctrlBottom.appendChild(tNode);
              tNode.remove();
            }
            await new Promise((r) => requestAnimationFrame(() => r()));
          }

          window.getComputedStyle = origGetCS;
          Element.prototype.getBoundingClientRect = origGBR;
          playerCtrl.ensureInjected = origEnsure;
          playerCtrl.destroy();

          const totalFetchedMB =
            (remuxInput.videoInit.byteLength +
              remuxInput.videoMedia.byteLength +
              remuxInput.audioInit.byteLength +
              remuxInput.audioMedia.byteLength) /
            1048576;
          const medianQuickE2eMs = median(quickE2eRuns);

          return {
            webgpuStatus,
            quickSave: {
              payloadMB: Math.round(totalFetchedMB * 100) / 100,
              exportedMB: Math.round((exportedMp4Bytes / 1048576) * 100) / 100,
              e2eMedianMs: Math.round(medianQuickE2eMs * 100) / 100,
              throughputMBps: Math.round((totalFetchedMB / (medianQuickE2eMs / 1000)) * 100) / 100,
              ipcOnlyMedianMs: Math.round(Math.max(0, median(ipcZeroRttRuns) - median(remuxRuns)) * 100) / 100,
              zeroRttTotalMedianMs: Math.round(median(ipcZeroRttRuns) * 100) / 100,
              ipcJsonMs: Math.round(median(quickIpcJsonRuns) * 100) / 100,
              ipcMessageCount: Math.round(median(quickIpcMsgCounts)),
              remuxCpuMedianMs: Math.round(median(remuxRuns) * 100) / 100,
              peakHeapDeltaMB: Math.round(median(quickPeakHeapMB) * 100) / 100,
              maxConcurrentRangeRequests: serverRangeStats.maxConcurrentRangeRequests,
              rangeRequestsServed: serverRangeStats.rangeRequestsServed
            },
            screenshot: {
              shot1080pSyncMs: Math.round(median(shot1080Sync) * 100) / 100,
              shot1080pTotalMs: Math.round(median(shot1080Total) * 100) / 100,
              shot1080pMaxRafGapMs: Math.round(median(shot1080MaxRaf) * 100) / 100,
              shot4kSyncMs: Math.round(median(shot4kSync) * 100) / 100,
              shot4kTotalMs: Math.round(median(shot4kTotal) * 100) / 100,
              shot4kMaxRafGapMs: Math.round(median(shot4kMaxRaf) * 100) / 100,
              burst4k5xTotalMs: Math.round(burst4k.totalMs * 100) / 100,
              burst4k5xMaxRafGapMs: Math.round(burst4k.maxRafGapMs * 100) / 100
            },
            stitch20: {
              exportTotalMs: Math.round(median(stitchExportRuns) * 100) / 100,
              exportMaxRafGapMs: Math.round(median(stitchExportRafGaps) * 100) / 100,
              exportDecodeCount: Math.round(median(stitchExportDecodeCounts)),
              miniPreviewMs: Math.round(median(miniPreviewRuns) * 100) / 100,
              seamDragSyncHandlersMs: Math.round(seamDragMetrics.result.syncHandlerSumMs * 100) / 100,
              seamDragMaxRafGapMs: Math.round(seamDragMetrics.maxRafGapMs * 100) / 100,
              seamDragDecodeCount: seamDragDecodes,
              slider15SyncHandlersMs: Math.round(sliderSyncSumMs * 100) / 100,
              slider15SettleMs: Math.round(sliderSettleMs * 100) / 100,
              slider15DecodeCount: sliderDecodes
            },
            subtitleDetect: {
              cpu4kSampleEvalMedianMs: Math.round(median(cpu4kSampleRuns) * 100) / 100,
              webgpuSupported: webgpuBench.supported,
              webgpuNonNullEvals: webgpuBench.nonNullEvals,
              webgpuInitCompileMs:
                webgpuBench.initCompileMs !== null ? Math.round(webgpuBench.initCompileMs * 100) / 100 : null,
              webgpuMainThreadSyncMs:
                webgpuBench.mainThreadDispatchMs !== null
                  ? Math.round(webgpuBench.mainThreadDispatchMs * 1000) / 1000
                  : null,
              webgpuTotalAsyncMs:
                webgpuBench.totalFrameEvalMs !== null
                  ? Math.round(webgpuBench.totalFrameEvalMs * 100) / 100
                  : null,
              pausedWakeupsPer2Sec: pausedPollWakeups
            },
            domObserver: {
              ensureInjectedCalls20Frames: ensureInjectedCalls,
              layoutReadCalls20Frames: layoutReadCalls
            }
          };
        })()`)
      }
    )

    // Verify exported MP4 via real ffprobe + ffmpeg -xerror (fail-closed with non-zero exit!)
    let ffmpegVerified = false
    let ffprobeStreams = []
    if (remuxVerifyBlobBuf && remuxVerifyBlobBuf.byteLength > 0) {
      const verifyPath = join(tempDir, "bench-exported.mp4")
      writeFileSync(verifyPath, remuxVerifyBlobBuf)
      const probeCheck = spawnSync(
        "ffprobe",
        ["-v", "error", "-show_streams", "-show_format", "-of", "json", verifyPath],
        { encoding: "utf8" }
      )
      const probeOk =
        probeCheck.status === 0 &&
        (() => {
          try {
            const pj = JSON.parse(probeCheck.stdout || "{}")
            ffprobeStreams = Array.isArray(pj.streams)
              ? pj.streams.map((s) => `${s.codec_type}:${s.codec_name}`)
              : []
            return (
              ffprobeStreams.some((s) => s.startsWith("video:")) &&
              ffprobeStreams.some((s) => s.startsWith("audio:"))
            )
          } catch {
            return false
          }
        })()
      const decodeCheck = spawnSync(
        "ffmpeg",
        ["-v", "error", "-xerror", "-i", verifyPath, "-map", "0", "-f", "null", "-"],
        { encoding: "utf8" }
      )
      ffmpegVerified =
        probeOk && decodeCheck.status === 0 && (decodeCheck.stderr || "").trim() === ""
    }
    if (!ffmpegVerified) {
      throw new Error(
        `[bench] Exported MP4 failed strict ffprobe + ffmpeg -xerror verification (streams=${JSON.stringify(ffprobeStreams)})`
      )
    }
    if (
      pageMetrics.subtitleDetect.webgpuSupported &&
      pageMetrics.subtitleDetect.webgpuNonNullEvals !== 40
    ) {
      throw new Error(
        `[bench] WebGPU evaluation regression: expected 40 non-null evaluations, got ${pageMetrics.subtitleDetect.webgpuNonNullEvals}`
      )
    }

    const report = {
      timestamp: new Date().toISOString(),
      gitSha,
      env: {
        cpu: cpuModel,
        os: `${platform()} ${release()}`,
        node: process.version,
        chrome: chromeVersion,
        simulatedRttMs: args.rttMs,
        webgpu: pageMetrics.webgpuStatus
      },
      ffmpegStrictDecodeOk: ffmpegVerified,
      metrics: pageMetrics
    }

    console.log("\n=== BiliShot Performance Benchmark Results ===")
    console.log(JSON.stringify(report, null, 2))

    if (args.save) {
      writeFileSync(args.save, JSON.stringify(report, null, 2))
      console.log(`\n[bench] Saved JSON report -> ${args.save}`)
    }

    if (args.compare && existsSync(args.compare)) {
      const before = JSON.parse(readFileSync(args.compare, "utf8"))
      printComparisonTable(before, report)
    }
  } finally {
    server.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function fmtDelta(beforeVal, afterVal, unit = "ms", lowerIsBetter = true) {
  if (beforeVal === null || beforeVal === undefined || afterVal === null || afterVal === undefined) {
    return `${beforeVal ?? "N/A"} -> ${afterVal ?? "N/A"}`
  }
  if (beforeVal === 0) return `0${unit} -> ${afterVal}${unit}`
  const pct = ((afterVal - beforeVal) / beforeVal) * 100
  const sign = pct > 0 ? "+" : ""
  const ratio = afterVal > 0 ? (beforeVal / afterVal).toFixed(2) + "x" : "∞"
  return `${beforeVal}${unit} -> ${afterVal}${unit} (${sign}${pct.toFixed(1)}%, ${
    lowerIsBetter ? ratio + " faster" : (afterVal / beforeVal).toFixed(2) + "x"
  })`
}

function printComparisonTable(before, after) {
  const b = before.metrics
  const a = after.metrics
  console.log(`\n=== Before (${before.gitSha}) vs After (${after.gitSha}) ===`)
  console.log(`Quick Save E2E (${a.quickSave.payloadMB} MB @ ${after.env.simulatedRttMs}ms RTT): ${fmtDelta(b.quickSave.e2eMedianMs, a.quickSave.e2eMedianMs)}`)
  console.log(`Quick Save Throughput: ${fmtDelta(b.quickSave.throughputMBps, a.quickSave.throughputMBps, " MB/s", false)}`)
  console.log(`Quick Save IPC JSON Time: ${fmtDelta(b.quickSave.ipcJsonMs, a.quickSave.ipcJsonMs)}`)
  console.log(`Quick Save IPC Messages: ${b.quickSave.ipcMessageCount} -> ${a.quickSave.ipcMessageCount}`)
  console.log(`remuxDashToMp4 CPU: ${fmtDelta(b.quickSave.remuxCpuMedianMs, a.quickSave.remuxCpuMedianMs)}`)
  console.log(`Quick Save Peak Heap Delta: ${fmtDelta(b.quickSave.peakHeapDeltaMB, a.quickSave.peakHeapDeltaMB, " MB")}`)
  console.log(`1080p Shot Sync Dispatch: ${fmtDelta(b.screenshot.shot1080pSyncMs, a.screenshot.shot1080pSyncMs)}`)
  console.log(`4K Shot Sync Dispatch: ${fmtDelta(b.screenshot.shot4kSyncMs, a.screenshot.shot4kSyncMs)}`)
  console.log(`4K 5x Burst Max rAF Stall: ${fmtDelta(b.screenshot.burst4k5xMaxRafGapMs, a.screenshot.burst4k5xMaxRafGapMs)}`)
  console.log(`20x1080p Stitch Export: ${fmtDelta(b.stitch20.exportTotalMs, a.stitch20.exportTotalMs)}`)
  console.log(`20x1080p Mini-Preview: ${fmtDelta(b.stitch20.miniPreviewMs, a.stitch20.miniPreviewMs)}`)
  console.log(`Workbench 30x Seam Drag Decodes: ${b.stitch20.seamDragDecodeCount} -> ${a.stitch20.seamDragDecodeCount}`)
  console.log(`Workbench 15x Slider Decodes: ${b.stitch20.slider15DecodeCount} -> ${a.stitch20.slider15DecodeCount}`)
  console.log(`Subtitle 4K Detect (CPU vs WebGPU Sync): ${b.subtitleDetect.cpu4kSampleEvalMedianMs}ms -> ${a.subtitleDetect.webgpuMainThreadSyncMs ?? a.subtitleDetect.cpu4kSampleEvalMedianMs}ms`)
  console.log(`Paused Poll Wakeups (2s): ${b.subtitleDetect.pausedWakeupsPer2Sec} -> ${a.subtitleDetect.pausedWakeupsPer2Sec}`)
  console.log(`Player DOM Layout Reads (20 frames): ${b.domObserver.layoutReadCalls20Frames} -> ${a.domObserver.layoutReadCalls20Frames}`)
}

main().catch((err) => {
  console.error("[bench] Fatal error:", err)
  process.exit(1)
})
