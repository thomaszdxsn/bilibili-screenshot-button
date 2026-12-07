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
  it("covers true-480 static badge, capped multi-tier, recorder click, no-recorder copy, and narrow four-state geometry", async () => {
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
      #bilibili-player { position: relative; width: 760px; height: 480px; background: #111; }
      video { width: 100%; height: 100%; }
    </style></head><body>
      <div class="bpx-player-container" id="bilibili-player"><video id="v"></video></div>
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
          return await evalInPage<any>(`(async () => {
            const { ClipBarController, OVERLAY_SHADOW_CSS, setLanguageMode } = window.__BiliShotTest;
            const v = document.getElementById("v");
            const player = document.getElementById("bilibili-player");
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

            const waitLayout = async () => {
              window.dispatchEvent(new Event("resize"));
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            };

            const mount = (theme) => {
              const host = document.createElement("div");
              host.id = "bilishot-overlay-host";
              host.setAttribute("data-theme", theme);
              host.style.cssText = "position:absolute;inset:0;";
              const shadow = host.attachShadow({ mode: "open" });
              const st = document.createElement("style");
              st.textContent = OVERLAY_SHADOW_CSS;
              shadow.appendChild(st);
              player.appendChild(host);
              return { host, shadow };
            };

            const track = (id, w, h, label) => ({
              id, baseUrl: "https://upos.example/v" + h + ".m4s", codecs: "avc1.64001f",
              mimeType: "video/mp4", width: w, height: h, qualityLabel: label
            });
            const grantOf = (accept, videos) => ({
              ok: true, grantId: "gr_cap", bvid: "BV1ezkhzKECA", cid: 44188,
              authoritativeDurationSec: 1800, isPublicUgc: true, hasDash: true, rawHadAudio: true,
              playInfo: {
                pageUrl: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                bvid: "BV1ezkhzKECA", cid: 44188, routeGeneration: 0, durationSec: 1800,
                isDrm: false, capturedAt: Date.now(),
                dash: {
                  durationSec: 1800, rawHadAudio: true, acceptQualities: accept,
                  video: videos,
                  audio: [{ id: 30280, baseUrl: "https://upos.example/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }]
                }
              }
            });
            const makeCtrl = (shadow, grant, permGranted) => {
              const ctrl = new ClipBarController({
                getVideo: () => v,
                getMediaSnapshot: () => ({
                  videoEl: v, videoSrc: "blob:https://www.bilibili.com/demo",
                  href: "https://www.bilibili.com/video/BV1ezkhzKECA/",
                  videoKey: "/video/BV1ezkhzKECA/", bvid: "BV1ezkhzKECA", routeGeneration: 0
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

            const visibleKids = (parent) => {
              if (!parent) return [];
              return Array.from(parent.children).filter((el) => {
                if (el.hidden) return false;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
            };
            const kidGeom = (parent) => {
              const pr = parent.getBoundingClientRect();
              return visibleKids(parent).map((child) => {
                const r = child.getBoundingClientRect();
                return {
                  role: child.dataset.role || child.className.split(" ")[0] || child.tagName,
                  clipped: child.scrollWidth > child.clientWidth + 0.5,
                  overflowRight: Math.round((r.right - pr.right) * 100) / 100
                };
              });
            };
            const siblingIntersectionArea = (a, b) => {
              const ar = a.getBoundingClientRect();
              const br = b.getBoundingClientRect();
              const w = Math.max(0, Math.min(ar.right, br.right) - Math.max(ar.left, br.left));
              const h = Math.max(0, Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top));
              return w * h;
            };
            const maxPairIntersection = (parent) => {
              const kids = visibleKids(parent);
              let max = 0;
              for (let i = 0; i < kids.length; i++) {
                for (let j = i + 1; j < kids.length; j++) {
                  max = Math.max(max, siblingIntersectionArea(kids[i], kids[j]));
                }
              }
              return Math.round(max * 100) / 100;
            };
            const activatePreview = (ctrl) => {
              ctrl.previewRestore = {
                video: v,
                snapshot: ctrl.deps.getMediaSnapshot(),
                previewGen: 0, currentTime: 25, paused: true, muted: true, playbackRate: 1
              };
              ctrl.framePreviewPoint = "end";
              ctrl.syncDom();
            };

            const setPlayerWidth = async (w, h) => {
              player.style.width = w + "px";
              player.style.height = (h || 480) + "px";
              await waitLayout();
            };

            const grantGuest = grantOf([80, 64, 32, 16], [track(32, 852, 480, "480P")]);
            const grantTrue480 = grantOf([32, 16], [track(32, 852, 480, "480P")]);
            const grantMultiCap = grantOf(
              [80, 64, 32],
              [track(64, 1280, 720, "720P"), track(32, 852, 480, "480P")]
            );

            setLanguageMode("en");
            await setPlayerWidth(760, 480);
            const a = mount("light");
            const ctrlA = makeCtrl(a.shadow, grantGuest, true);
            ctrlA.show();
            await new Promise((r) => setTimeout(r, 40));
            const switchBtn = a.shadow.querySelector('[data-role="clip-quality-cap-switch"]');
            if (!switchBtn || switchBtn.hidden) throw new Error("cap switch missing");
            switchBtn.click();
            const engineAfterSwitch = ctrlA.getPreferredEngine();
            const backBtn = a.shadow.querySelector('[data-role="clip-toggle-engine-btn"]');
            if (!backBtn || backBtn.hidden) throw new Error("toggle engine missing");
            backBtn.click();
            const engineAfterBack = ctrlA.getPreferredEngine();
            const guestSnap = {
              selectHidden: a.shadow.querySelector('[data-role="clip-quality-select"]').hidden,
              labelHidden: a.shadow.querySelector('[data-role="clip-quality-cap-label"]').hidden,
              labelText: a.shadow.querySelector('[data-role="clip-quality-cap-label"]').textContent,
              capHidden: a.shadow.querySelector('[data-role="clip-quality-cap-note"]').hidden,
              capText: a.shadow.querySelector('[data-role="clip-quality-cap-note"]').textContent,
              engineAfterSwitch,
              engineAfterBack
            };
            ctrlA.destroy();
            a.host.remove();

            const b = mount("light");
            const ctrlB = makeCtrl(b.shadow, grantTrue480, true);
            ctrlB.show();
            await new Promise((r) => setTimeout(r, 40));
            const labelBtn = b.shadow.querySelector('[data-role="clip-quality-cap-label"]');
            const staticEl = b.shadow.querySelector('[data-role="clip-quality-cap-static"]');
            const true480Only = {
              capHidden: b.shadow.querySelector('[data-role="clip-quality-cap-note"]').hidden,
              selectHidden: b.shadow.querySelector('[data-role="clip-quality-select"]').hidden,
              labelHidden: labelBtn.hidden,
              labelTag: labelBtn.tagName,
              staticHidden: staticEl.hidden,
              staticTag: staticEl.tagName,
              staticText: staticEl.textContent.trim(),
              staticAria: staticEl.getAttribute("aria-label") || "",
              hasInfoIcon: Boolean(staticEl.querySelector("svg")),
              staticLooksLikeButton: staticEl.tagName === "BUTTON"
            };
            ctrlB.destroy();
            b.host.remove();

            const c = mount("light");
            const ctrlC = makeCtrl(c.shadow, grantMultiCap, true);
            ctrlC.show();
            await new Promise((r) => setTimeout(r, 40));
            const selC = c.shadow.querySelector('[data-role="clip-quality-select"]');
            const multiTier = {
              selectHidden: selC.hidden,
              options: Array.from(selC.options).map((o) => o.value + ":" + o.textContent),
              labelHidden: c.shadow.querySelector('[data-role="clip-quality-cap-label"]').hidden,
              capHidden: c.shadow.querySelector('[data-role="clip-quality-cap-note"]').hidden,
              capText: c.shadow.querySelector('[data-role="clip-quality-cap-note"]').textContent
            };
            ctrlC.destroy();
            c.host.remove();

            const origSupported = MediaRecorder.isTypeSupported.bind(MediaRecorder);
            MediaRecorder.isTypeSupported = () => false;
            const nr = mount("light");
            const ctrlNr = makeCtrl(nr.shadow, grantGuest, true);
            ctrlNr.show();
            await new Promise((r) => setTimeout(r, 40));
            const noRecorder = {
              switchHidden: nr.shadow.querySelector('[data-role="clip-quality-cap-switch"]').hidden,
              capText: nr.shadow.querySelector('[data-role="clip-quality-cap-text"]').textContent,
              labelAria: nr.shadow.querySelector('[data-role="clip-quality-cap-label"]').getAttribute("aria-label") || ""
            };
            MediaRecorder.isTypeSupported = origSupported;
            ctrlNr.destroy();
            nr.host.remove();

            const fourStateAt = async (width, lang, theme) => {
              setLanguageMode(lang);
              await setPlayerWidth(width, 480);
              const m = mount(theme);
              const ctrl = makeCtrl(m.shadow, grantGuest, false);
              ctrl.show();
              await new Promise((r) => setTimeout(r, 40));
              activatePreview(ctrl);
              await waitLayout();
              const bar = m.shadow.querySelector(".bs-clip-bar");
              const status = m.shadow.querySelector(".bs-clip-status");
              const actions = m.shadow.querySelector(".bs-clip-actions");
              const perm = m.shadow.querySelector('[data-role="clip-perm-pre-notice"]');
              const save = m.shadow.querySelector('[data-role="clip-export-btn"]');
              const preview = m.shadow.querySelector('[data-role="clip-preview-btn"]');
              const permCs = getComputedStyle(perm);
              const out = {
                width,
                lang,
                classes: bar.className,
                barH: Math.round(bar.getBoundingClientRect().height),
                overflow: bar.scrollWidth > bar.clientWidth + 0.5,
                statusIntersect: maxPairIntersection(status),
                statusKids: kidGeom(status),
                actionKids: kidGeom(actions),
                permVisible: Boolean(perm && !perm.hidden && permCs.display !== "none"),
                permText: (perm.textContent || "").replace(/\\s+/g, " ").trim(),
                permClipped: perm.scrollWidth > perm.clientWidth + 0.5,
                previewText: (preview.textContent || "").trim(),
                saveText: (save.textContent || "").trim(),
                ctaGap: Math.round((save.getBoundingClientRect().left - perm.getBoundingClientRect().right) * 100) / 100
              };
              ctrl.destroy();
              m.host.remove();
              return out;
            };

            const four390en = await fourStateAt(390, "en", "light");
            const four520en = await fourStateAt(520, "en", "light");
            const four390zh = await fourStateAt(390, "zh", "dark");
            const four520zh = await fourStateAt(520, "zh", "dark");
            const four760en = await fourStateAt(760, "en", "light");

            setLanguageMode("en");
            await setPlayerWidth(880, 235);
            player.classList.add("bpx-state-web-fullscreen");
            player.setAttribute("data-screen", "web");
            const microMount = mount("light");
            const ctrlMicro = makeCtrl(microMount.shadow, grantGuest, false);
            ctrlMicro.show();
            await new Promise((r) => setTimeout(r, 40));
            await waitLayout();
            const microBar = microMount.shadow.querySelector(".bs-clip-bar");
            const microFoot = microMount.shadow.querySelector(".bs-clip-foot");
            const microPerm = microMount.shadow.querySelector('[data-role="clip-perm-pre-notice"]');
            const microPreview = microMount.shadow.querySelector('[data-role="clip-preview-btn"]');
            const microSave = microMount.shadow.querySelector('[data-role="clip-export-btn"]');
            const micro = {
              classes: microBar.className,
              height: Math.round(microBar.getBoundingClientRect().height),
              footDisplay: getComputedStyle(microFoot).display,
              permDisplay: getComputedStyle(microPerm).display,
              previewText: (microPreview.textContent || "").trim(),
              saveText: (microSave.textContent || "").trim()
            };
            ctrlMicro.destroy();
            microMount.host.remove();

            return {
              guestSnap,
              true480Only,
              multiTier,
              noRecorder,
              four390en,
              four520en,
              four390zh,
              four520zh,
              four760en,
              micro
            };
          })()`)
        }
      )

      expect(results.guestSnap.selectHidden).toBe(true)
      expect(results.guestSnap.labelHidden).toBe(false)
      expect(results.guestSnap.labelText).toContain("480P")
      expect(results.guestSnap.capHidden).toBe(false)
      expect(results.guestSnap.capText).toContain("480P")
      expect(results.guestSnap.engineAfterSwitch).toBe("recorder")
      expect(results.guestSnap.engineAfterBack).toBe("dash")

      expect(results.true480Only.capHidden).toBe(true)
      expect(results.true480Only.selectHidden).toBe(true)
      expect(results.true480Only.labelHidden).toBe(true)
      expect(results.true480Only.staticHidden).toBe(false)
      expect(results.true480Only.staticTag).toBe("SPAN")
      expect(results.true480Only.staticLooksLikeButton).toBe(false)
      expect(results.true480Only.staticText).toBe("480P")
      expect(results.true480Only.hasInfoIcon).toBe(false)
      expect(results.true480Only.staticAria).toBe("Video max quality: 480P")
      expect(results.true480Only.staticAria).not.toMatch(/record|playing|边播/i)

      expect(results.multiTier.selectHidden).toBe(false)
      expect(results.multiTier.labelHidden).toBe(true)
      expect(results.multiTier.options).toEqual(["64:720P", "32:480P"])
      expect(results.multiTier.capHidden).toBe(false)
      expect(results.multiTier.capText).toContain("720P")
      expect(results.multiTier.capText).toContain("1080P")

      expect(results.noRecorder.switchHidden).toBe(true)
      expect(results.noRecorder.capText).not.toMatch(/Record while playing|边播边录|switch player/i)
      expect(results.noRecorder.labelAria).not.toMatch(/record while playing|边播边录/i)

      expect(results.four760en.barH).toBeLessThanOrEqual(228)
      expect(results.four760en.overflow).toBe(false)
      expect(results.four760en.statusIntersect).toBe(0)

      for (const row of [results.four390en, results.four520en, results.four390zh, results.four520zh]) {
        expect(row.overflow, `${row.width}-${row.lang} overflow`).toBe(false)
        expect(row.statusIntersect, `${row.width}-${row.lang} intersect`).toBe(0)
        expect(row.permVisible, `${row.width}-${row.lang} perm`).toBe(true)
        expect(row.permClipped, `${row.width}-${row.lang} perm clip`).toBe(false)
        expect(row.previewText.length, `${row.width}-${row.lang} preview`).toBeGreaterThan(0)
        expect(row.saveText.length, `${row.width}-${row.lang} save`).toBeGreaterThan(0)
        for (const kid of [...row.statusKids, ...row.actionKids]) {
          expect(kid.clipped, `${row.width}-${row.lang} ${kid.role}`).toBe(false)
          expect(kid.overflowRight, `${row.width}-${row.lang} ${kid.role}`).toBeLessThanOrEqual(0.5)
        }
      }
      expect(results.four390en.permText).toMatch(/permission|授权/)
      expect(results.four390zh.permText).toMatch(/授权/)

      expect(results.micro.classes).toContain("bs-clip-micro")
      expect(results.micro.height).toBeLessThanOrEqual(56)
      expect(results.micro.footDisplay).toBe("none")
      expect(results.micro.permDisplay).toBe("none")
      expect(results.micro.previewText).toMatch(/Preview|试看/)
      expect(results.micro.saveText).toMatch(/Save clip|保存片段/)
    } finally {
      server.close()
    }
  }, 45_000)
})
