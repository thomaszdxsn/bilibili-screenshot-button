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
  fn: (
    evalInPage: <R>(expr: string) => Promise<R>,
    sendCdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) => Promise<T>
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
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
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
    return await fn(evalInPage, (method, params) => sendCdp(method, params, sid))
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

const INSTALL = `(async () => {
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
        durationSec: 1800, rawHadAudio: true, acceptQualities: accept, video: videos,
        audio: [{ id: 30280, baseUrl: "https://upos.example/a.m4s", codecs: "mp4a.40.2", mimeType: "audio/mp4" }]
      }
    }
  });
  const makeCtrl = (shadow, grant, permGranted, hangDash) => {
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
      clipDash: async (p) => {
        if (hangDash) {
          return await new Promise((resolve, reject) => {
            window.__finishDash = () => resolve({
              blob: new Blob([new Uint8Array([0])]), ext: "mp4",
              actualStartSec: 0, actualEndSec: 15, engine: "dash-remux"
            });
            p.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
        }
        return { blob: new Blob([new Uint8Array([0])]), ext: "mp4", actualStartSec: 0, actualEndSec: 15, engine: "dash-remux" };
      },
      downloadClip: () => {}
    });
    ctrl.getComplianceStatus = () => ({ allowed: true, category: "public-ugc" });
    return ctrl;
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
  const q = (shadow, role) => shadow.querySelector('[data-role="' + role + '"]');
  const visibleKids = (parent) => Array.from(parent.children).filter((el) => {
    if (el.hidden) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const intersect = (a, b) => {
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    const w = Math.max(0, Math.min(ar.right, br.right) - Math.max(ar.left, br.left));
    const h = Math.max(0, Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.bottom > br.top ? br.bottom : br.bottom) - Math.max(ar.top, br.top));
    return w * h;
  };
  const boxIntersect = (ar, br) => {
    const w = Math.max(0, Math.min(ar.right, br.right) - Math.max(ar.left, br.left));
    const h = Math.max(0, Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top));
    return w * h;
  };
  const maxPairIntersection = (parent) => {
    const kids = visibleKids(parent);
    let max = 0;
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        max = Math.max(max, boxIntersect(kids[i].getBoundingClientRect(), kids[j].getBoundingClientRect()));
      }
    }
    return Math.round(max * 100) / 100;
  };
  const textBoxes = (root) => {
    const boxes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (!n.textContent || !n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) boxes.push(r);
    }
    return boxes;
  };
  const maxTextIntersect = (root) => {
    const boxes = textBoxes(root);
    let max = 0;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        max = Math.max(max, boxIntersect(boxes[i], boxes[j]));
      }
    }
    const switchEl = root.querySelector('[data-role="clip-quality-cap-switch"]');
    if (switchEl && !switchEl.hidden && getComputedStyle(switchEl).display !== "none") {
      const sr = switchEl.getBoundingClientRect();
      for (const b of boxes) {
        const parent = switchEl.parentElement;
        if (parent && parent.contains(document.elementFromPoint(b.left + 1, b.top + 1))) {
          /* skip self */
        }
        const textNodeParent = null;
        max = Math.max(max, 0);
      }
      const capText = root.querySelector('[data-role="clip-quality-cap-text"]');
      if (capText) {
        const trs = textBoxes(capText);
        for (const tr of trs) max = Math.max(max, boxIntersect(tr, sr));
      }
    }
    return Math.round(max * 100) / 100;
  };
  const kidGeom = (parent) => visibleKids(parent).map((child) => {
    const r = child.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    return {
      role: child.dataset.role || child.className.split(" ")[0] || child.tagName,
      clipped: child.scrollWidth > child.clientWidth + 0.5,
      overflowRight: Math.round((r.right - pr.right) * 100) / 100
    };
  });
  const pairActions = (actions) => {
    const preview = q(actions, "clip-preview-btn") || actions.querySelector('[data-role="clip-preview-btn"]');
    const loop = actions.querySelector('[data-role="clip-loop-btn"]');
    const perm = actions.querySelector('[data-role="clip-perm-pre-notice"]');
    const save = actions.querySelector('[data-role="clip-export-btn"]');
    const pairs = [];
    const els = [preview, loop, perm, save].filter((el) => el && !el.hidden && getComputedStyle(el).display !== "none");
    for (let i = 0; i < els.length; i++) {
      for (let j = i + 1; j < els.length; j++) {
        pairs.push(Math.round(boxIntersect(els[i].getBoundingClientRect(), els[j].getBoundingClientRect()) * 100) / 100);
      }
    }
    const ctaGap = perm && save && !perm.hidden
      ? Math.round((save.getBoundingClientRect().left - perm.getBoundingClientRect().right) * 100) / 100
      : null;
    return { maxPair: Math.max(0, ...pairs), ctaGap };
  };

  window.__cap = {
    setLanguageMode, makeCtrl, mount, q, grantOf, track, maxPairIntersection, maxTextIntersect,
    kidGeom, pairActions, player,
    grantGuest: grantOf([80, 64, 32, 16], [track(32, 852, 480, "480P")]),
    grantTrue480: grantOf([32, 16], [track(32, 852, 480, "480P")]),
    grantSingleCap: grantOf([80, 64, 32], [track(32, 852, 480, "480P")]),
    grantMultiCap: grantOf([80, 64, 32], [track(64, 1280, 720, "720P"), track(32, 852, 480, "480P")])
  };
  return true;
})()`

describe("Scheme B: public Quick Save 480P cap note", () => {
  it("covers true-480 static badge, capped busy/invalid, recorder click, no-recorder copy, viewport four-state, and fullscreen micro", async () => {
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
      #bilibili-player { position: relative; width: 100%; height: 480px; background: #111; }
      video { width: 100%; height: 100%; }
    </style></head><body>
      <button id="enter-fs" type="button" style="position:fixed;left:0;top:0;z-index:2147483647;width:24px;height:24px">fs</button>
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
        async (evalInPage, sendCdp) => {
          const setViewport = async (w: number, h = 800) => {
            await sendCdp("Emulation.setDeviceMetricsOverride", {
              width: w,
              height: h,
              deviceScaleFactor: 1,
              mobile: false
            })
            await evalInPage(
              `(async () => { window.dispatchEvent(new Event("resize")); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); })()`
            )
          }
          const clickRole = async (role: string) => {
            const box = await evalInPage<{ ok: boolean; x: number; y: number }>(
              `(() => {
                const host = document.getElementById("bilishot-overlay-host");
                const el = host && host.shadowRoot && host.shadowRoot.querySelector('[data-role="${role}"]');
                if (!el) return { ok: false, x: 0, y: 0 };
                const r = el.getBoundingClientRect();
                return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
              })()`
            )
            if (!box.ok) throw new Error("missing role " + role)
            await sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y })
            await sendCdp("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: box.x,
              y: box.y,
              button: "left",
              clickCount: 1
            })
            await sendCdp("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: box.x,
              y: box.y,
              button: "left",
              clickCount: 1
            })
          }

          await evalInPage(INSTALL)
          await setViewport(760)

          const guestSnap = await evalInPage<any>(`(async () => {
            const C = window.__cap;
            C.setLanguageMode("en");
            const a = C.mount("light");
            window.__live = a;
            const ctrl = C.makeCtrl(a.shadow, C.grantGuest, true, false);
            window.__ctrl = ctrl;
            ctrl.show();
            await new Promise((r) => setTimeout(r, 40));
            return {
              selectHidden: C.q(a.shadow, "clip-quality-select").hidden,
              labelHidden: C.q(a.shadow, "clip-quality-cap-label").hidden,
              labelText: C.q(a.shadow, "clip-quality-cap-label").textContent,
              capHidden: C.q(a.shadow, "clip-quality-cap-note").hidden
            };
          })()`)
          await clickRole("clip-quality-cap-switch")
          const engineAfterSwitch = await evalInPage<string>(`window.__ctrl.getPreferredEngine()`)
          await clickRole("clip-toggle-engine-btn")
          const engineAfterBack = await evalInPage<string>(`window.__ctrl.getPreferredEngine()`)
          await evalInPage(`window.__ctrl.destroy(); window.__live.host.remove();`)

          const true480Only = await evalInPage<any>(`(async () => {
            const C = window.__cap;
            const b = C.mount("light");
            const ctrl = C.makeCtrl(b.shadow, C.grantTrue480, true, false);
            ctrl.show();
            await new Promise((r) => setTimeout(r, 40));
            const staticEl = C.q(b.shadow, "clip-quality-cap-static");
            const labelBtn = C.q(b.shadow, "clip-quality-cap-label");
            const out = {
              capHidden: C.q(b.shadow, "clip-quality-cap-note").hidden,
              selectHidden: C.q(b.shadow, "clip-quality-select").hidden,
              labelHidden: labelBtn.hidden,
              staticHidden: staticEl.hidden,
              staticTag: staticEl.tagName,
              staticText: staticEl.textContent.trim(),
              staticAria: staticEl.getAttribute("aria-label") || "",
              staticTab: staticEl.tabIndex,
              hasInfoIcon: Boolean(staticEl.querySelector("svg")),
              staticLooksLikeButton: staticEl.tagName === "BUTTON"
            };
            window.__true480 = { ctrl, ...b, staticEl };
            return out;
          })()`)
          const staticBox = await evalInPage<{ x: number; y: number }>(
            `(() => { const r = window.__true480.staticEl.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })()`
          )
          await sendCdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: staticBox.x,
            y: staticBox.y,
            button: "left",
            clickCount: 1
          })
          await sendCdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: staticBox.x,
            y: staticBox.y,
            button: "left",
            clickCount: 1
          })
          const true480AfterClick = await evalInPage<any>(`({
            capHidden: window.__true480.shadow.querySelector('[data-role="clip-quality-cap-note"]').hidden,
            activeIsStatic: window.__true480.shadow.activeElement === window.__true480.staticEl
          })`)
          await evalInPage(`window.__true480.ctrl.destroy(); window.__true480.host.remove();`)

          const singleCap = await evalInPage<any>(`(async () => {
            const C = window.__cap;
            const m = C.mount("light");
            const ctrl = C.makeCtrl(m.shadow, C.grantSingleCap, true, false);
            ctrl.show();
            await new Promise((r) => setTimeout(r, 40));
            const out = {
              selectHidden: C.q(m.shadow, "clip-quality-select").hidden,
              labelHidden: C.q(m.shadow, "clip-quality-cap-label").hidden,
              labelText: C.q(m.shadow, "clip-quality-cap-label").textContent.trim(),
              capText: C.q(m.shadow, "clip-quality-cap-note").textContent
            };
            ctrl.destroy(); m.host.remove();
            return out;
          })()`)

          const multiTier = await evalInPage<any>(`(async () => {
            const C = window.__cap;
            const c = C.mount("light");
            const ctrl = C.makeCtrl(c.shadow, C.grantMultiCap, true, false);
            ctrl.show();
            await new Promise((r) => setTimeout(r, 40));
            const sel = C.q(c.shadow, "clip-quality-select");
            const out = {
              selectHidden: sel.hidden,
              options: Array.from(sel.options).map((o) => o.value + ":" + o.textContent),
              capText: C.q(c.shadow, "clip-quality-cap-note").textContent
            };
            ctrl.destroy(); c.host.remove();
            return out;
          })()`)

          const noRecorder = await evalInPage<any>(`(async () => {
            const C = window.__cap;
            const orig = MediaRecorder.isTypeSupported.bind(MediaRecorder);
            MediaRecorder.isTypeSupported = () => false;
            const nr = C.mount("light");
            const ctrl = C.makeCtrl(nr.shadow, C.grantGuest, true, false);
            ctrl.show();
            await new Promise((r) => setTimeout(r, 40));
            const outEn = {
              switchHidden: C.q(nr.shadow, "clip-quality-cap-switch").hidden,
              capText: C.q(nr.shadow, "clip-quality-cap-text").textContent,
              labelAria: C.q(nr.shadow, "clip-quality-cap-label").getAttribute("aria-label") || ""
            };
            C.setLanguageMode("zh");
            ctrl.refreshLocale();
            const outZh = {
              capText: C.q(nr.shadow, "clip-quality-cap-text").textContent,
              compact: C.q(nr.shadow, "clip-quality-cap-note").classList.contains("is-compact")
                ? C.q(nr.shadow, "clip-quality-cap-text").textContent
                : null
            };
            MediaRecorder.isTypeSupported = orig;
            ctrl.destroy(); nr.host.remove();
            C.setLanguageMode("en");
            return { outEn, outZh };
          })()`)

          const busyInvalid = await evalInPage<any>(`(async () => {
            const C = window.__cap;
            C.setLanguageMode("en");
            const m = C.mount("light");
            const ctrl = C.makeCtrl(m.shadow, C.grantSingleCap, true, true);
            ctrl.show();
            await new Promise((r) => setTimeout(r, 40));
            const before = {
              tag: C.q(m.shadow, "clip-quality-cap-label").tagName,
              hidden: C.q(m.shadow, "clip-quality-cap-label").hidden,
              aria: C.q(m.shadow, "clip-quality-cap-label").getAttribute("aria-label") || "",
              staticHidden: C.q(m.shadow, "clip-quality-cap-static").hidden
            };
            window.__busy = { ctrl, ...m };
            return before;
          })()`)
          await clickRole("clip-export-btn")
          const waitFlag = async (expr: string, want: boolean) => {
            const deadline = Date.now() + 4000
            while (Date.now() < deadline) {
              if ((await evalInPage<boolean>(expr)) === want) return
              await new Promise((r) => setTimeout(r, 20))
            }
            throw new Error("timeout waiting for " + expr + " === " + want)
          }
          await waitFlag("window.__busy.ctrl.isBusy()", true)
          const duringExport = await evalInPage<any>(`(() => {
            const C = window.__cap;
            const m = window.__busy;
            const label = C.q(m.shadow, "clip-quality-cap-label");
            const staticEl = C.q(m.shadow, "clip-quality-cap-static");
            return {
              busy: window.__busy.ctrl.isBusy(),
              labelHidden: label.hidden,
              aria: label.getAttribute("aria-label") || "",
              staticHidden: staticEl.hidden,
              tabIndex: label.tabIndex
            };
          })()`)
          await evalInPage(`window.__finishDash && window.__finishDash()`)
          await waitFlag("window.__busy.ctrl.isBusy()", false)
          const afterExport = await evalInPage<any>(`(() => {
            const C = window.__cap;
            const label = C.q(window.__busy.shadow, "clip-quality-cap-label");
            return { aria: label.getAttribute("aria-label") || "", hidden: label.hidden };
          })()`)
          await evalInPage(`window.__busy.shadow.getElementById("bs-clip-end").focus()`)
          await sendCdp("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "a",
            code: "KeyA",
            modifiers: 2,
            windowsVirtualKeyCode: 65
          })
          await sendCdp("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "a",
            code: "KeyA",
            modifiers: 2,
            windowsVirtualKeyCode: 65
          })
          await sendCdp("Input.insertText", { text: "00:10" })
          await sendCdp("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13
          })
          await sendCdp("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13
          })
          const invalidRange = await evalInPage<any>(`(() => {
            const C = window.__cap;
            const label = C.q(window.__busy.shadow, "clip-quality-cap-label");
            const staticEl = C.q(window.__busy.shadow, "clip-quality-cap-static");
            const out = {
              aria: label.getAttribute("aria-label") || "",
              labelHidden: label.hidden,
              staticHidden: staticEl.hidden,
              tabIndex: label.tabIndex
            };
            window.__busy.ctrl.destroy();
            window.__busy.host.remove();
            return out;
          })()`)

          const fourState = async (width: number, lang: string, theme: string) => {
            await setViewport(width, 800)
            await evalInPage(
              `(async () => {
                const C = window.__cap;
                C.setLanguageMode("${lang}");
                const m = C.mount("${theme}");
                const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false);
                ctrl.show();
                await new Promise((r) => setTimeout(r, 40));
                window.__four = { ctrl, ...m };
              })()`
            )
            await clickRole("clip-end-minus")
            await waitFlag(
              'document.getElementById("bilishot-overlay-host").shadowRoot.querySelector(\'[data-role="clip-frame-preview-pill"]\').hidden === false',
              true
            )
            const out = await evalInPage<any>(
              `(() => {
                const C = window.__cap;
                const m = window.__four;
                const bar = m.shadow.querySelector(".bs-clip-bar");
                const status = m.shadow.querySelector(".bs-clip-status");
                const actions = m.shadow.querySelector(".bs-clip-actions");
                const perm = C.q(m.shadow, "clip-perm-pre-notice");
                const save = C.q(m.shadow, "clip-export-btn");
                const preview = C.q(m.shadow, "clip-preview-btn");
                const permCs = getComputedStyle(perm);
                const pairs = C.pairActions(actions);
                return {
                  width: ${width},
                  lang: "${lang}",
                  innerWidth: window.innerWidth,
                  classes: bar.className,
                  barH: Math.round(bar.getBoundingClientRect().height),
                  overflow: bar.scrollWidth > bar.clientWidth + 0.5,
                  statusIntersect: C.maxPairIntersection(status),
                  textIntersect: C.maxTextIntersect(status),
                  statusKids: C.kidGeom(status),
                  actionKids: C.kidGeom(actions),
                  actionPair: pairs.maxPair,
                  ctaGap: pairs.ctaGap,
                  permVisible: Boolean(perm && !perm.hidden && permCs.display !== "none"),
                  permText: (perm.textContent || "").replace(/\\s+/g, " ").trim(),
                  permClipped: perm.scrollWidth > perm.clientWidth + 0.5,
                  previewText: (preview.textContent || "").trim(),
                  saveText: (save.textContent || "").trim(),
                  pill: C.q(m.shadow, "clip-frame-preview-pill").hidden === false
                };
              })()`
            )
            await evalInPage(`window.__four.ctrl.destroy(); window.__four.host.remove();`)
            return out
          }

          const default390 = await (async () => {
            await setViewport(390, 800)
            return evalInPage<any>(`(async () => {
              const C = window.__cap;
              C.setLanguageMode("en");
              const m = C.mount("light");
              const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false);
              ctrl.show();
              await new Promise((r) => setTimeout(r, 40));
              window.dispatchEvent(new Event("resize"));
              await new Promise((r) => requestAnimationFrame(() => r(null)));
              const perm = C.q(m.shadow, "clip-perm-pre-notice");
              const out = {
                permVisible: !perm.hidden && getComputedStyle(perm).display !== "none",
                permText: (perm.textContent || "").trim(),
                innerWidth: window.innerWidth
              };
              ctrl.destroy(); m.host.remove();
              return out;
            })()`)
          })()

          const four390en = await fourState(390, "en", "light")
          const four520en = await fourState(520, "en", "light")
          const four390zh = await fourState(390, "zh", "dark")
          const four520zh = await fourState(520, "zh", "dark")
          const four760en = await fourState(760, "en", "light")

          await setViewport(930, 235)
          await evalInPage(`(async () => {
            const C = window.__cap;
            C.setLanguageMode("en");
            const player = C.player;
            player.style.height = "235px";
            const m = C.mount("light");
            const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false);
            ctrl.show();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            document.getElementById("enter-fs").addEventListener("click", () => {
              void document.documentElement.requestFullscreen();
            }, { once: true });
            window.__micro = { ctrl, ...m };
          })()`)
          await sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 12, y: 12 })
          await sendCdp("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: 12,
            y: 12,
            button: "left",
            clickCount: 1
          })
          await sendCdp("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: 12,
            y: 12,
            button: "left",
            clickCount: 1
          })
          const enteredFs = await evalInPage<boolean>("Boolean(document.fullscreenElement)")
          if (!enteredFs) {
            await evalInPage(`window.__cap.player.setAttribute("data-screen", "full")`)
          }
          const micro = await evalInPage<any>(`(async () => {
            window.dispatchEvent(new Event("resize"));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const C = window.__cap;
            const m = window.__micro;
            const bar = m.shadow.querySelector(".bs-clip-bar");
            const foot = m.shadow.querySelector(".bs-clip-foot");
            const perm = C.q(m.shadow, "clip-perm-pre-notice");
            const preview = C.q(m.shadow, "clip-preview-btn");
            const save = C.q(m.shadow, "clip-export-btn");
            const out = {
              fullscreen: Boolean(document.fullscreenElement),
              screenAttr: C.player.getAttribute("data-screen"),
              classes: bar.className,
              height: Math.round(bar.getBoundingClientRect().height),
              footDisplay: getComputedStyle(foot).display,
              permDisplay: getComputedStyle(perm).display,
              previewText: (preview.textContent || "").trim(),
              saveText: (save.textContent || "").trim()
            };
            if (document.fullscreenElement) await document.exitFullscreen();
            m.ctrl.destroy(); m.host.remove();
            return out;
          })()`)

          return {
            guestSnap: { ...guestSnap, engineAfterSwitch, engineAfterBack },
            true480Only,
            true480AfterClick,
            singleCap,
            multiTier,
            noRecorder,
            busyInvalid,
            duringExport,
            afterExport,
            invalidRange,
            default390,
            four390en,
            four520en,
            four390zh,
            four520zh,
            four760en,
            micro
          }
        }
      )

      expect(results.guestSnap.selectHidden).toBe(true)
      expect(results.guestSnap.labelHidden).toBe(false)
      expect(results.guestSnap.engineAfterSwitch).toBe("recorder")
      expect(results.guestSnap.engineAfterBack).toBe("dash")

      expect(results.true480Only.capHidden).toBe(true)
      expect(results.true480Only.staticHidden).toBe(false)
      expect(results.true480Only.staticTag).toBe("SPAN")
      expect(results.true480Only.hasInfoIcon).toBe(false)
      expect(results.true480Only.staticAria).toBe("Video max quality: 480P")
      expect(results.true480AfterClick.capHidden).toBe(true)
      expect(results.true480AfterClick.activeIsStatic).toBe(false)

      expect(results.singleCap.selectHidden).toBe(true)
      expect(results.singleCap.labelHidden).toBe(false)
      expect(results.singleCap.labelText).toContain("480P")
      expect(results.singleCap.capText).toContain("480P")

      expect(results.multiTier.selectHidden).toBe(false)
      expect(results.multiTier.options).toEqual(["64:720P", "32:480P"])
      expect(results.multiTier.capText).toContain("720P")
      expect(results.multiTier.capText).toContain("1080P")

      expect(results.noRecorder.outEn.switchHidden).toBe(true)
      expect(results.noRecorder.outEn.capText).not.toMatch(/Record while playing|边播边录|switch player/i)
      expect(results.noRecorder.outEn.labelAria).not.toMatch(/record while playing|边播边录/i)
      expect(results.noRecorder.outZh.capText).not.toMatch(/边播边录/)

      expect(results.duringExport.busy).toBe(true)
      expect(results.duringExport.labelHidden).toBe(false)
      expect(results.duringExport.staticHidden).toBe(true)
      expect(results.duringExport.aria).not.toMatch(/Video max quality/)
      expect(results.duringExport.aria).toMatch(/Quick Save caps at 480P/)
      expect(results.afterExport.aria).toMatch(/Quick Save caps at 480P|record while playing/i)
      expect(results.invalidRange.labelHidden).toBe(false)
      expect(results.invalidRange.staticHidden).toBe(true)
      expect(results.invalidRange.aria).not.toMatch(/Video max quality/)
      expect(results.invalidRange.aria).toMatch(/Quick Save caps at 480P/)

      expect(results.default390.innerWidth).toBe(390)
      expect(results.default390.permVisible).toBe(true)
      expect(results.default390.permText).toMatch(/permission|授权/)

      expect(results.four760en.innerWidth).toBe(760)
      expect(results.four760en.barH).toBeLessThanOrEqual(228)
      expect(results.four760en.ctaGap).toBeGreaterThanOrEqual(8)
      expect(results.four760en.pill).toBe(true)

      for (const row of [results.four390en, results.four520en, results.four390zh, results.four520zh, results.four760en]) {
        expect(row.overflow, `${row.width}-${row.lang} overflow`).toBe(false)
        expect(row.statusIntersect, `${row.width}-${row.lang} intersect`).toBe(0)
        expect(row.textIntersect, `${row.width}-${row.lang} text`).toBe(0)
        expect(row.actionPair, `${row.width}-${row.lang} actions`).toBe(0)
        expect(row.permVisible, `${row.width}-${row.lang} perm`).toBe(true)
        expect(row.permClipped, `${row.width}-${row.lang} perm clip`).toBe(false)
        expect(row.previewText.length).toBeGreaterThan(0)
        expect(row.saveText.length).toBeGreaterThan(0)
        for (const kid of [...row.statusKids, ...row.actionKids]) {
          expect(kid.clipped, `${row.width}-${row.lang} ${kid.role}`).toBe(false)
          expect(kid.overflowRight, `${row.width}-${row.lang} ${kid.role}`).toBeLessThanOrEqual(0.5)
        }
      }

      expect(results.micro.fullscreen || results.micro.screenAttr === "full").toBe(true)
      expect(results.micro.classes).toContain("bs-clip-micro")
      expect(results.micro.height).toBeLessThanOrEqual(56)
      expect(results.micro.footDisplay).toBe("none")
      expect(results.micro.permDisplay).toBe("none")
      expect(results.micro.previewText).toMatch(/Preview|试看/)
      expect(results.micro.saveText).toMatch(/Save clip|保存片段/)
    } finally {
      server.close()
    }
  }, 60_000)
})
