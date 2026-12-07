import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { describe, expect, it } from "vitest"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter((p): p is string => Boolean(p))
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
  return null
}

async function runChromeHarness<T>(
  chromePath: string,
  url: string,
  fn: (evalInPage: <R>(expr: string) => Promise<R>) => Promise<T>
): Promise<T> {
  const userData = mkdtempSync(join(tmpdir(), "bilishot-480p-cap-e2e-"))
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--window-size=1280,860",
      "--remote-debugging-pipe",
      `--user-data-dir=${userData}`,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] }
  )
  const pipeWrite = proc.stdio[3] as NodeJS.WritableStream | null
  const pipeRead = proc.stdio[4] as NodeJS.ReadableStream | null
  if (!pipeWrite || !pipeRead) {
    proc.kill("SIGKILL")
    rmSync(userData, { recursive: true, force: true })
    throw new Error("Failed to open Chrome debugging pipe")
  }
  try {
    let nextId = 1
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
    let rawBuf: Buffer = Buffer.alloc(0)
    pipeRead.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk])
      let nulIdx: number
      while ((nulIdx = rawBuf.indexOf(0)) !== -1) {
        const text = rawBuf.subarray(0, nulIdx).toString("utf8")
        rawBuf = rawBuf.subarray(nulIdx + 1)
        const msg = JSON.parse(text) as { id?: number; result?: unknown; error?: { message?: string } }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"))
          else p.resolve(msg.result)
        }
      }
    })
    const sendCdp = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<Record<string, unknown>>((resolveP, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP timeout: ${method}`))
        }, 25_000)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolveP(v as Record<string, unknown>)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          }
        })
        const payload: Record<string, unknown> = { id, method, params }
        if (sessionId) payload.sessionId = sessionId
        pipeWrite.write(`${JSON.stringify(payload)}\0`)
      })
    const targets = (await sendCdp("Target.getTargets")) as {
      targetInfos: Array<{ targetId: string; type: string }>
    }
    const pageTarget = targets.targetInfos.find((t) => t.type === "page")
    if (!pageTarget) throw new Error("No page target found")
    const attached = (await sendCdp("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true
    })) as { sessionId: string }
    const sid = attached.sessionId
    const evalInPage = async <R,>(expression: string): Promise<R> => {
      const res = (await sendCdp(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sid
      )) as {
        result?: { value?: R }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error"
        )
      }
      return res.result?.value as R
    }
    await sendCdp("Page.enable", {}, sid)
    await sendCdp("Runtime.enable", {}, sid)
    await sendCdp("Page.navigate", { url }, sid)
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      try {
        const ready = await evalInPage<boolean>(
          `(() => window.location.href !== "about:blank" && document.readyState === "complete" && Boolean(window.__BiliShotTest))()`
        )
        if (ready) break
      } catch {
        // keep polling
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    return await fn(evalInPage)
  } finally {
    proc.kill("SIGKILL")
    await new Promise((r) => setTimeout(r, 120))
    try {
      rmSync(userData, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

describe("Scheme B: public Quick Save 480P cap note", () => {
  it("shows the info label + banner for guest 480P caps, keeps multi-tier select, and never overflows", async () => {
    const chromePath = findChromeBinary()
    if (!chromePath) throw new Error("Chrome binary required for E2E regression test")

    const bundleResult = await esbuild.build({
      stdin: {
        contents: `
          import { ClipBarController } from "./src/ui/clip-bar/clip-controller";
          import { OVERLAY_SHADOW_CSS } from "./src/content/player/overlay-styles";
          import { setLanguageMode } from "./src/shared/i18n";
          window.__BiliShotTest = { ClipBarController, OVERLAY_SHADOW_CSS, setLanguageMode };
        `,
        resolveDir: ROOT,
        loader: "ts"
      },
      bundle: true,
      write: false,
      format: "iife",
      target: "chrome111"
    })
    const harnessJs = bundleResult.outputFiles[0].text
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; }
      #player-box { position: relative; width: 760px; height: 480px; background: #111; }
      video { width: 100%; height: 100%; }
    </style></head><body>
      <div class="bpx-player-container" id="player-box"><video id="v"></video></div>
      <script>${harnessJs}</script>
    </body></html>`
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const addr = server.address() as { port: number }

    try {
      const results = await runChromeHarness(
        chromePath,
        `http://127.0.0.1:${addr.port}/video/BV1ezkhzKECA/`,
        async (evalInPage) => {
          return await evalInPage<{
            guest480At480p: {
              selectHidden: boolean
              labelHidden: boolean
              labelText: string
              labelAria: string
              capHidden: boolean
              capText: string
              engineAfterSwitch: string
            }
            true480Only: { capHidden: boolean; selectHidden: boolean; labelHidden: boolean }
            multiTier: { selectHidden: boolean; options: string[]; labelHidden: boolean }
            coexistence: {
              permText: string
              compactCap: string
              barHeight: number
              overflow: boolean
            }
            locales: { enCap: string; zhCap: string; enPerm: string; zhPerm: string }
            micro: { height: number; capVisible: boolean; previewVisible: boolean; saveVisible: boolean }
            geometry: {
              barHeight: number
              barOverflow: boolean
              permText: string
              permClipped: boolean
              capClipped: boolean
              capTextClipped: boolean
              ctaGap: number
              statusKids: Array<{ role: string; clipped: boolean; overflowRight: number }>
              actionKids: Array<{ role: string; clipped: boolean; overflowRight: number }>
            }
          }>(`(async () => {
            const { ClipBarController, OVERLAY_SHADOW_CSS, setLanguageMode } = window.__BiliShotTest;
            const v = document.getElementById("v");
            Object.defineProperty(v, "videoWidth", { value: 852, configurable: true });
            Object.defineProperty(v, "videoHeight", { value: 480, configurable: true });
            Object.defineProperty(v, "readyState", { value: 4, configurable: true });
            Object.defineProperty(v, "duration", { value: 1800, configurable: true });
            Object.defineProperty(v, "currentTime", { value: 65, writable: true, configurable: true });
            Object.defineProperty(v, "paused", { value: true, writable: true, configurable: true });
            Object.defineProperty(v, "muted", { value: true, writable: true, configurable: true });
            Object.defineProperty(v, "playbackRate", { value: 1, writable: true, configurable: true });
            v.pause = () => {};
            window.history.replaceState({}, "", "/video/BV1ezkhzKECA/");

            const mount = (theme) => {
              const host = document.createElement("div");
              host.setAttribute("data-theme", theme);
              host.style.cssText = "position:relative;width:760px;height:260px;";
              const shadow = host.attachShadow({ mode: "open" });
              const st = document.createElement("style");
              st.textContent = OVERLAY_SHADOW_CSS;
              shadow.appendChild(st);
              document.body.appendChild(host);
              return { host, shadow };
            };

            const dash480 = (accept, videos) => ({
              durationSec: 1800,
              rawHadAudio: true,
              acceptQualities: accept,
              video: videos,
              audio: [{ id: 30280, baseUrl: "https://upos-sz-estgoss.bilivideo.com/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }]
            });
            const track = (id, w, h, label) => ({
              id, baseUrl: "https://upos-sz-mirrorcoso1.bilivideo.com/v" + h + ".m4s",
              codecs: "avc1.64001f", mimeType: "video/mp4", width: w, height: h, qualityLabel: label
            });
            const grantOf = (accept, videos) => ({
              ok: true, grantId: "gr_cap", bvid: "BV1ezkhzKECA", cid: 44188,
              authoritativeDurationSec: 1800, isPublicUgc: true, hasDash: true, rawHadAudio: true,
              playInfo: {
                pageUrl: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                bvid: "BV1ezkhzKECA", cid: 44188, routeGeneration: 0, durationSec: 1800,
                isDrm: false, capturedAt: Date.now(), dash: dash480(accept, videos)
              }
            });

            const makeCtrl = (shadow, grant, permGranted) => {
              const ctrl = new ClipBarController({
                getVideo: () => v,
                getMediaSnapshot: () => ({
                  videoEl: v,
                  videoSrc: "blob:https://www.bilibili.com/demo",
                  href: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                  videoKey: "/video/BV1ezkhzKECA/",
                  bvid: "BV1ezkhzKECA",
                  routeGeneration: 0
                }),
                getOverlayRoot: () => shadow,
                isDrmDetected: () => false,
                showToast: () => {},
                checkPermissions: async () => ({ granted: permGranted }),
                verifyPublicMedia: async () => grant,
                clipDash: async () => ({ blob: new Blob([new Uint8Array([0])]), ext: "mp4", actualStartSec: 0, actualEndSec: 15, engine: "dash-remux" }),
                downloadClip: () => {}
              });
              ctrl.getComplianceStatus = () => ({ allowed: true, category: "public-ugc" });
              return ctrl;
            };

            const snapshot = (shadow) => {
              const sel = shadow.querySelector('[data-role="clip-quality-select"]');
              const label = shadow.querySelector('[data-role="clip-quality-cap-label"]');
              const cap = shadow.querySelector('[data-role="clip-quality-cap-note"]');
              return {
                selectHidden: Boolean(sel?.hidden),
                labelHidden: Boolean(label?.hidden),
                labelText: label?.textContent || "",
                labelAria: label?.getAttribute("aria-label") || "",
                capHidden: Boolean(cap?.hidden),
                capText: cap?.textContent || ""
              };
            };

            setLanguageMode("zh");
            const a = mount("light");
            const grantGuest = grantOf([80, 64, 32, 16], [track(32, 852, 480, "480P")]);
            const ctrlA = makeCtrl(a.shadow, grantGuest, true);
            ctrlA.show();
            await new Promise((r) => setTimeout(r, 40));
            const guestSnap = snapshot(a.shadow);
            const switchBtn = a.shadow.querySelector('[data-role="clip-quality-cap-switch"]');
            if (switchBtn && !switchBtn.hidden) switchBtn.click();
            else ctrlA.switchToRecorderEngine();
            const engineAfterSwitch = ctrlA.getPreferredEngine();
            ctrlA.destroy();
            a.host.remove();

            const b = mount("light");
            const ctrlB = makeCtrl(b.shadow, grantOf([32, 16], [track(32, 852, 480, "480P")]), true);
            ctrlB.show();
            await new Promise((r) => setTimeout(r, 40));
            const true480Only = snapshot(b.shadow);
            ctrlB.destroy();
            b.host.remove();

            const c = mount("light");
            const ctrlC = makeCtrl(
              c.shadow,
              grantOf([64, 32], [track(64, 1280, 720, "720P"), track(32, 852, 480, "480P")]),
              true
            );
            ctrlC.show();
            await new Promise((r) => setTimeout(r, 40));
            const selC = c.shadow.querySelector('[data-role="clip-quality-select"]');
            const multiTier = {
              ...snapshot(c.shadow),
              options: Array.from(selC?.options || []).map((o) => o.value + ":" + o.textContent)
            };
            ctrlC.destroy();
            c.host.remove();
            setLanguageMode("en");
            const geo = mount("light");
            geo.host.style.width = "760px";
            const ctrlGeo = makeCtrl(geo.shadow, grantGuest, false);
            ctrlGeo.show();
            await new Promise((r) => setTimeout(r, 40)); // wait ClipBar verify grant in real Chrome
            const geoBar = geo.shadow.querySelector(".bs-clip-bar");
            geoBar.classList.add("bs-clip-external");
            geoBar.classList.remove("bs-clip-compact", "bs-clip-ultra-narrow", "bs-clip-micro");
            geoBar.style.width = "760px";
            await new Promise((r) => requestAnimationFrame(() => r(null)));
            const measureKids = (parent) => {
              if (!parent) return [];
              const pr = parent.getBoundingClientRect();
              return Array.from(parent.children).flatMap((child) => {
                if (child.hidden) return [];
                const cs = getComputedStyle(child);
                if (cs.display === "none" || cs.visibility === "hidden") return [];
                const r = child.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) return [];
                return [{
                  role: child.dataset.role || child.className.split(" ")[0] || child.tagName,
                  clipped: child.scrollWidth > child.clientWidth + 0.5,
                  overflowRight: Math.round((r.right - pr.right) * 100) / 100
                }];
              });
            };
            const permGeo = geo.shadow.querySelector('[data-role="clip-perm-pre-notice"]');
            const saveGeo = geo.shadow.querySelector('[data-role="clip-export-btn"]');
            const capGeo = geo.shadow.querySelector('[data-role="clip-quality-cap-note"]');
            const capTextGeo = geo.shadow.querySelector('[data-role="clip-quality-cap-text"]');
            const permR = permGeo.getBoundingClientRect();
            const saveR = saveGeo.getBoundingClientRect();
            const geometry = {
              barHeight: Math.round(geoBar.getBoundingClientRect().height),
              barOverflow: geoBar.scrollWidth > geoBar.clientWidth + 0.5,
              permText: (permGeo.textContent || "").replace(/\\s+/g, " ").trim(),
              permClipped: permGeo.scrollWidth > permGeo.clientWidth + 0.5,
              capClipped: Boolean(capGeo && !capGeo.hidden && capGeo.scrollWidth > capGeo.clientWidth + 0.5),
              capTextClipped: Boolean(capTextGeo && capTextGeo.scrollWidth > capTextGeo.clientWidth + 0.5),
              ctaGap: Math.round((saveR.left - permR.right) * 100) / 100,
              statusKids: measureKids(geo.shadow.querySelector(".bs-clip-status")),
              actionKids: measureKids(geo.shadow.querySelector(".bs-clip-actions"))
            };
            ctrlGeo.destroy();
            geo.host.remove();

            setLanguageMode("en");
            const d = mount("light");
            d.host.style.width = "390px";
            const ctrlD = makeCtrl(d.shadow, grantGuest, false);
            ctrlD.show();
            await new Promise((r) => setTimeout(r, 40)); // wait ClipBar verify grant in real Chrome
            ctrlD.previewFrameAt("end", 26.3, { immediate: true });
            const bar = d.shadow.querySelector(".bs-clip-bar");
            bar.classList.add("bs-clip-external");
            const perm = d.shadow.querySelector('[data-role="clip-perm-pre-notice"]');
            const cap = d.shadow.querySelector('[data-role="clip-quality-cap-note"]');
            const enCap = cap?.textContent || "";
            const enPerm = perm?.textContent || "";
            setLanguageMode("zh");
            ctrlD.refreshLocale();
            const zhCap = cap?.textContent || "";
            const zhPerm = perm?.textContent || "";
            const coexistence = {
              permText: zhPerm,
              compactCap: zhCap,
              barHeight: Math.round(bar.getBoundingClientRect().height),
              overflow: bar.scrollWidth > bar.clientWidth + 0.5
            };
            bar.classList.add("bs-clip-micro");
            bar.classList.remove("is-micro-expanded");
            await new Promise((r) => requestAnimationFrame(() => r(null)));
            const preview = d.shadow.querySelector('[data-role="clip-preview-btn"]');
            const save = d.shadow.querySelector('[data-role="clip-export-btn"]');
            const foot = d.shadow.querySelector(".bs-clip-foot");
            const capBox = cap ? cap.getBoundingClientRect() : { height: 0 };
            const micro = {
              height: Math.round(bar.getBoundingClientRect().height),
              capVisible: Boolean(
                cap &&
                  !cap.hidden &&
                  getComputedStyle(foot).display !== "none" &&
                  capBox.height > 1
              ),
              previewVisible: Boolean(preview && preview.getBoundingClientRect().width > 8),
              saveVisible: Boolean(save && save.getBoundingClientRect().width > 8)
            };
            ctrlD.destroy();
            d.host.remove();


            return {
              guest480At480p: { ...guestSnap, engineAfterSwitch },
              true480Only,
              multiTier,
              coexistence,
              locales: { enCap, zhCap, enPerm, zhPerm },
              micro,
              geometry
            };
          })()`)
        }
      )

      expect(results.guest480At480p.selectHidden).toBe(true)
      expect(results.guest480At480p.labelHidden).toBe(false)
      expect(results.guest480At480p.labelText).toContain("480P")
      expect(results.guest480At480p.labelAria).toContain("480P")
      expect(results.guest480At480p.capHidden).toBe(false)
      expect(results.guest480At480p.capText).toContain("480P")
      expect(results.guest480At480p.engineAfterSwitch).toBe("recorder")

      expect(results.true480Only.capHidden).toBe(true)
      expect(results.true480Only.selectHidden).toBe(true)
      expect(results.true480Only.labelHidden).toBe(false)

      expect(results.multiTier.selectHidden).toBe(false)
      expect(results.multiTier.labelHidden).toBe(true)
      expect(results.multiTier.options).toEqual(["64:720P", "32:480P"])

      expect(results.locales.enCap).toContain("480P")
      expect(/Max 480P|Guest Quick Save caps at 480P/.test(results.locales.enCap)).toBe(true)
      expect(results.locales.zhCap).toContain("480P")
      expect(/公开最高 480P|游客公开流最高 480P/.test(results.locales.zhCap)).toBe(true)
      expect(results.locales.enPerm).toContain("First Quick Save asks browser permission")
      expect(results.locales.zhPerm).toContain("首次快速保存需浏览器授权")
      expect(results.coexistence.overflow).toBe(false)
      expect(results.micro.height).toBeLessThanOrEqual(56)
      expect(results.micro.capVisible).toBe(false)
      expect(results.micro.previewVisible).toBe(true)
      expect(results.micro.saveVisible).toBe(true)
      expect(results.geometry.permText).toBe("First Quick Save asks browser permission")
      expect(results.geometry.permClipped).toBe(false)
      expect(results.geometry.capClipped).toBe(false)
      expect(results.geometry.capTextClipped).toBe(false)
      expect(results.geometry.ctaGap).toBeGreaterThanOrEqual(8)
      expect(results.geometry.barOverflow).toBe(false)
      expect(results.geometry.barHeight).toBeLessThanOrEqual(228)
      for (const kid of [...results.geometry.statusKids, ...results.geometry.actionKids]) {
        expect(kid.clipped, kid.role).toBe(false)
        expect(kid.overflowRight, kid.role).toBeLessThanOrEqual(0.5)
      }
    } finally {
      server.close()
    }
  }, 45_000)
})
