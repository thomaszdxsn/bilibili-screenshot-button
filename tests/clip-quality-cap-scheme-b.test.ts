import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { beforeAll, describe, expect, it } from "vitest"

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
  const textLineRects = (root) => {
    const boxes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (!n.textContent || !n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const list = range.getClientRects();
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (r.width > 0 && r.height > 0) {
          boxes.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height });
        }
      }
    }
    return boxes;
  };
  const maxTextIntersect = (root) => {
    const boxes = textLineRects(root);
    let max = 0;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        max = Math.max(max, boxIntersect(boxes[i], boxes[j]));
      }
    }
    const switchEl = root.querySelector('[data-role="clip-quality-cap-switch"]');
    if (switchEl && !switchEl.hidden && getComputedStyle(switchEl).display !== "none") {
      const sr = switchEl.getBoundingClientRect();
      const capText = root.querySelector('[data-role="clip-quality-cap-text"]');
      if (capText) {
        for (const tr of textLineRects(capText)) max = Math.max(max, boxIntersect(tr, sr));
      }
    }
    const parentRect = root.getBoundingClientRect();
    for (const b of boxes) {
      if (b.right > parentRect.right + 0.5 || b.left < parentRect.left - 0.5) max = Math.max(max, 1);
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
  const paintedEl = (el) => {
    if (!el || el.hidden) return false;
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) <= 0) return false;
      node = node.parentElement;
    }
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
    }
    return true;
  };
  const pairActions = (actions) => {
    const preview = actions.querySelector('[data-role="clip-preview-btn"]');
    const loop = actions.querySelector('[data-role="clip-loop-btn"]');
    const perm = actions.querySelector('[data-role="clip-perm-pre-notice"]');
    const save = actions.querySelector('[data-role="clip-export-btn"]');
    const pairs = [];
    const els = [preview, loop, perm, save].filter(paintedEl);
    for (let i = 0; i < els.length; i++) {
      for (let j = i + 1; j < els.length; j++) {
        pairs.push(Math.round(boxIntersect(els[i].getBoundingClientRect(), els[j].getBoundingClientRect()) * 100) / 100);
      }
    }
    const sameRow = paintedEl(perm) && paintedEl(save) && Math.abs(perm.getBoundingClientRect().top - save.getBoundingClientRect().top) < 8;
    const ctaGap = paintedEl(perm) && paintedEl(save)
      ? Math.round((save.getBoundingClientRect().left - perm.getBoundingClientRect().right) * 100) / 100
      : null;
    return {
      maxPair: Math.max(0, ...pairs, 0),
      ctaGap,
      sameRow,
      previewVisible: paintedEl(preview),
      loopVisible: paintedEl(loop),
      permVisible: paintedEl(perm),
      saveVisible: paintedEl(save)
    };
  };
  const rowTextAudit = (owners) => {
    let lineCount = 0;
    let overflow = 0;
    let hit = 0;
    let missingLines = 0;
    let missing = 0;
    const paintedOwners = [];
    for (const owner of owners) {
      if (!paintedEl(owner)) {
        missing++;
        missingLines++;
        continue;
      }
      paintedOwners.push(owner);
    }
    for (const owner of paintedOwners) {
      const ownerBox = owner.getBoundingClientRect();
      const walker = document.createTreeWalker(owner, NodeFilter.SHOW_TEXT);
      let n;
      let ownerLines = 0;
      while ((n = walker.nextNode())) {
        if (!n.textContent || !n.textContent.trim()) continue;
        let cur = n.parentElement;
        let paintedText = false;
        while (cur) {
          const cs = getComputedStyle(cur);
          if (cs.display === "none" || cs.visibility !== "visible" || parseFloat(cs.opacity) <= 0) break;
          if (cs.display !== "contents" && typeof cur.checkVisibility === "function") {
            if (cur.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) !== true) break;
          }
          if (cur === owner) {
            paintedText = true;
            break;
          }
          cur = cur.parentElement;
        }
        if (!paintedText) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const list = range.getClientRects();
        for (let i = 0; i < list.length; i++) {
          const r = list[i];
          if (r.width <= 0 || r.height <= 0) continue;
          ownerLines++;
          lineCount++;
          if (r.left < ownerBox.left - 0.5 || r.right > ownerBox.right + 0.5 || r.top < ownerBox.top - 0.5 || r.bottom > ownerBox.bottom + 0.5) overflow++;
          for (const other of paintedOwners) {
            if (other === owner) continue;
            hit = Math.max(hit, boxIntersect(r, other.getBoundingClientRect()));
          }
        }
      }
      if (ownerLines === 0) missingLines++;
    }
    return { lineCount, overflow, hit: Math.round(hit * 100) / 100, missingLines, missing };
  };
  const hitCenters = (els, shadow) => {
    const host = document.getElementById("bilishot-overlay-host");
    return els.map((el) => {
      const role = (el && (el.dataset.role || el.className)) || "missing";
      const visOk = paintedEl(el);
      if (!visOk) {
        return { role, visOk: false, innerOk: false, outerOk: false, innerRole: "", ok: false };
      }
      const b = el.getBoundingClientRect();
      const cx = (b.left + b.right) / 2;
      const cy = (b.top + b.bottom) / 2;
      const inner = shadow.elementFromPoint(cx, cy);
      const outer = document.elementFromPoint(cx, cy);
      const innerOk = Boolean(inner && (inner === el || el.contains(inner)));
      const outerOk = Boolean(host && outer === host);
      return {
        role,
        visOk,
        innerOk,
        outerOk,
        innerRole: inner && ((inner.dataset && inner.dataset.role) || inner.className || inner.nodeName),
        cx: Math.round(cx),
        cy: Math.round(cy),
        boxL: Math.round(b.left),
        boxR: Math.round(b.right),
        boxT: Math.round(b.top),
        boxB: Math.round(b.bottom),
        ok: visOk && innerOk && outerOk
      };
    });
  };

  const capSnap = (shadow) => {
    const painted = paintedEl;
    const label = q(shadow, "clip-quality-cap-label");
    const staticEl = q(shadow, "clip-quality-cap-static");
    const note = q(shadow, "clip-quality-cap-note");
    const save = q(shadow, "clip-export-btn");
    const switchBtn = q(shadow, "clip-quality-cap-switch");
    const toggle = q(shadow, "clip-toggle-engine-btn");
    const endErrEl = shadow.querySelectorAll(".bs-inline-field-err")[1];
    const noteBox = note.getBoundingClientRect();
    const saveBox = save.getBoundingClientRect();
    const errBox = endErrEl ? endErrEl.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      labelHidden: label.hidden,
      labelText: (label.textContent || "").trim(),
      labelAria: label.getAttribute("aria-label") || "",
      labelTitle: label.title || "",
      labelTab: label.tabIndex,
      staticHidden: staticEl.hidden,
      staticText: (staticEl.textContent || "").trim(),
      staticAria: staticEl.getAttribute("aria-label") || "",
      staticTitle: staticEl.title || "",
      staticTab: staticEl.tabIndex,
      staticTag: staticEl.tagName,
      staticPointer: getComputedStyle(staticEl).pointerEvents,
      hasInfoIcon: Boolean(staticEl.querySelector("svg")),
      noteHidden: note.hidden,
      noteDisplay: getComputedStyle(note).display,
      noteVisible: painted(note),
      noteW: noteBox.width,
      noteH: noteBox.height,
      noteOpacity: Number(getComputedStyle(note).opacity),
      capText: (q(shadow, "clip-quality-cap-text").textContent || "").trim(),
      switchHidden: switchBtn.hidden,
      switchVisible: painted(switchBtn),
      toggleHidden: toggle.hidden,
      saveDisabled: save.disabled,
      saveHidden: save.hidden,
      saveVisible: painted(save),
      saveDisplay: getComputedStyle(save).display,
      saveVisibility: getComputedStyle(save).visibility,
      saveW: saveBox.width,
      saveH: saveBox.height,
      saveOpacity: Number(getComputedStyle(save).opacity),
      saveHit: hitCenters([save], shadow)[0],
      statusText: (shadow.querySelector(".bs-clip-status") && shadow.querySelector(".bs-clip-err")
        ? shadow.querySelector(".bs-clip-err").textContent
        : (shadow.querySelector(".bs-clip-status") || { textContent: "" }).textContent) || "",
      endErr: (endErrEl || { textContent: "" }).textContent || "",
      endErrHidden: Boolean((endErrEl || { hidden: true }).hidden),
      endErrVisible: painted(endErrEl),
      endErrW: errBox.width,
      endErrH: errBox.height,
      inputA: (shadow.getElementById("bs-clip-start") || { value: "" }).value,
      inputB: (shadow.getElementById("bs-clip-end") || { value: "" }).value
    };
  };

  window.__cap = {
    setLanguageMode, makeCtrl, mount, q, grantOf, track, maxPairIntersection, maxTextIntersect,
    kidGeom, pairActions, capSnap, rowTextAudit, hitCenters, paintedEl, player,
    grantGuest: grantOf([80, 64, 32, 16], [track(32, 852, 480, "480P")]),
    grantTrue480: grantOf([32, 16], [track(32, 852, 480, "480P")]),
    grantSingleCap: grantOf([80, 64, 32], [track(32, 852, 480, "480P")]),
    grantMultiCap: grantOf([80, 64, 32], [track(64, 1280, 720, "720P"), track(32, 852, 480, "480P")])
  };
  return true;
})()`

let pageHtml = ""
let chromePath = ""

beforeAll(async () => {
  chromePath = findChromeBinary() || ""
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
  pageHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; }
      #bilibili-player { position: relative; width: 100%; height: 480px; background: #111; }
      video { width: 100%; height: 100%; }
    </style></head><body>
      <button id="enter-fs" type="button" style="position:fixed;left:0;top:0;z-index:2147483647;width:24px;height:24px">fs</button>
      <div class="bpx-player-container" id="bilibili-player"><video id="v"></video></div>
      <script>${harnessJs}</script>
    </body></html>`
})

async function withPage<T>(
  fn: (
    evalInPage: <R>(expr: string) => Promise<R>,
    sendCdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  ) => Promise<T>
): Promise<T> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(pageHtml)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const addr = server.address() as { port: number }
  try {
    return await runChromeHarness(chromePath, `http://127.0.0.1:${addr.port}/video/BV1ezkhzKECA/`, fn)
  } finally {
    server.close()
  }
}

function sessionTools(
  evalInPage: <R>(expr: string) => Promise<R>,
  sendCdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
) {
  const waitFlag = async (expr: string, want: boolean, ms = 4000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((await evalInPage<boolean>(expr)) === want) return
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error("timeout waiting for " + expr + " === " + want)
  }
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
  const mouseAt = async (x: number, y: number, clickCount = 1) => {
    await sendCdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
    await sendCdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount,
      buttons: 1
    })
    await sendCdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount
    })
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
    await mouseAt(box.x, box.y, 1)
  }
  const key = async (params: Record<string, unknown>) => {
    await sendCdp("Input.dispatchKeyEvent", params)
  }
  const typeInput = async (id: string, text: string) => {
    const box = await evalInPage<{ x: number; y: number }>(
      `(() => {
        const el = document.getElementById("bilishot-overlay-host").shadowRoot.getElementById("${id}");
        el.focus();
        const r = el.getBoundingClientRect();
        return { x: r.x + Math.min(12, r.width / 2), y: r.y + r.height / 2 };
      })()`
    )
    for (const count of [1, 2, 3]) await mouseAt(box.x, box.y, count)
    await key({
      type: "keyDown",
      key: "a",
      code: "KeyA",
      modifiers: 4,
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65
    })
    await key({
      type: "keyUp",
      key: "a",
      code: "KeyA",
      modifiers: 4,
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65
    })
    await key({
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8
    })
    await key({
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8
    })
    const emptied = await evalInPage<string>(
      `document.getElementById("bilishot-overlay-host").shadowRoot.getElementById("${id}").value`
    )
    if (emptied !== "") {
      for (let i = 0; i < emptied.length + 4; i++) {
        await key({
          type: "keyDown",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8
        })
        await key({
          type: "keyUp",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8
        })
      }
    }
    const cleared = await evalInPage<string>(
      `document.getElementById("bilishot-overlay-host").shadowRoot.getElementById("${id}").value`
    )
    if (cleared !== "") throw new Error("failed to clear #" + id + " got " + JSON.stringify(cleared))
    await sendCdp("Input.insertText", { text })
    await key({
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    })
    await key({
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    })
  }
  return { waitFlag, setViewport, clickRole, mouseAt, typeInput }
}

describe("Scheme B: public Quick Save 480P cap note", () => {
  it("covers true-480 static badge, capped multi-tier, recorder click, no-recorder compact ZH, and viewport four-state geometry", async () => {
    const results: any = await withPage(async (evalInPage, sendCdp) => {
      const { waitFlag, setViewport, clickRole, typeInput } = sessionTools(evalInPage, sendCdp)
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
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return C.capSnap(a.shadow);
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
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const snap = C.capSnap(b.shadow);
        window.__true480 = { ctrl, ...b, staticEl: C.q(b.shadow, "clip-quality-cap-static") };
        return snap;
      })()`)
      const staticBox = await evalInPage<{ x: number; y: number }>(
        `(() => { const r = window.__true480.staticEl.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })()`
      )
      await sessionTools(evalInPage, sendCdp).mouseAt(staticBox.x, staticBox.y, 1)
      const true480AfterClick = await evalInPage<any>(`({
        ...window.__cap.capSnap(window.__true480.shadow),
        activeIsStatic: window.__true480.shadow.activeElement === window.__true480.staticEl
      })`)
      await evalInPage(`window.__true480.ctrl.destroy(); window.__true480.host.remove();`)

      const singleCap = await evalInPage<any>(`(async () => {
        const C = window.__cap;
        const m = C.mount("light");
        const ctrl = C.makeCtrl(m.shadow, C.grantSingleCap, true, false);
        ctrl.show();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const out = C.capSnap(m.shadow);
        ctrl.destroy(); m.host.remove();
        return out;
      })()`)

      const multiTier = await evalInPage<any>(`(async () => {
        const C = window.__cap;
        const c = C.mount("light");
        const ctrl = C.makeCtrl(c.shadow, C.grantMultiCap, true, false);
        ctrl.show();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
        C.setLanguageMode("en");
        const nr = C.mount("light");
        const ctrl = C.makeCtrl(nr.shadow, C.grantGuest, true, false);
        ctrl.show();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const outEn = C.capSnap(nr.shadow);
        C.setLanguageMode("zh");
        ctrl.refreshLocale();
        const outZh = C.capSnap(nr.shadow);
        MediaRecorder.isTypeSupported = orig;
        ctrl.destroy(); nr.host.remove();
        C.setLanguageMode("en");
        return { outEn, outZh };
      })()`)

      const fourState = async (width: number, lang: string, theme: string, noRec = false) => {
        await setViewport(width, 900)
        await evalInPage(
          `(async () => {
            const C = window.__cap;
            window.__restoreRec = MediaRecorder.isTypeSupported.bind(MediaRecorder);
            if (${noRec ? "true" : "false"}) MediaRecorder.isTypeSupported = () => false;
            C.setLanguageMode("${lang}");
            const m = C.mount("${theme}");
            const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false);
            ctrl.show();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            window.dispatchEvent(new Event("resize"));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
            const loop = C.q(m.shadow, "clip-loop-btn");
            const switchBtn = C.q(m.shadow, "clip-quality-cap-switch");
            const capTextEl = C.q(m.shadow, "clip-quality-cap-text");
            const note = C.q(m.shadow, "clip-quality-cap-note");
            const pairs = C.pairActions(actions);
            const snap = C.capSnap(m.shadow);
            const row4Owners = ${noRec ? "true" : "false"} ? [capTextEl] : [capTextEl, switchBtn];
            const hitEls = ${noRec ? "true" : "false"} ? [perm, preview, loop, save] : [switchBtn, perm, preview, loop, save];
            const row4Audit = C.rowTextAudit(row4Owners);
            const row5Audit = C.rowTextAudit([perm, preview, loop, save]);
            const hits = C.hitCenters(hitEls, m.shadow);
            return {
              width: ${width},
              lang: "${lang}",
              innerWidth: window.innerWidth,
              classes: bar.className,
              barH: Math.round(bar.getBoundingClientRect().height * 100) / 100,
              overflow: bar.scrollWidth > bar.clientWidth + 0.5,
              statusIntersect: C.maxPairIntersection(status),
              textIntersect: C.maxTextIntersect(status),
              row4Audit,
              row5Audit,
              hits,
              noteVisible: snap.noteVisible,
              switchVisible: snap.switchVisible,
              statusKids: C.kidGeom(status),
              actionKids: C.kidGeom(actions),
              actionPair: pairs.maxPair,
              ctaGap: pairs.ctaGap,
              sameRow: pairs.sameRow,
              previewVisible: pairs.previewVisible,
              loopVisible: pairs.loopVisible,
              permVisible: pairs.permVisible,
              saveVisible: pairs.saveVisible,
              permText: (perm.textContent || "").replace(/\\s+/g, " ").trim(),
              permClipped: perm.scrollWidth > perm.clientWidth + 0.5,
              previewText: (preview.textContent || "").trim(),
              saveText: (save.textContent || "").trim(),
              pill: C.q(m.shadow, "clip-frame-preview-pill").hidden === false,
              capText: snap.capText,
              switchHidden: snap.switchHidden,
              toggleHidden: snap.toggleHidden
            };
          })()`
        )
        await evalInPage(
          `MediaRecorder.isTypeSupported = window.__restoreRec; window.__four.ctrl.destroy(); window.__four.host.remove();`
        )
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
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          window.dispatchEvent(new Event("resize"));
          await new Promise((r) => requestAnimationFrame(() => r(null)));
          const perm = C.q(m.shadow, "clip-perm-pre-notice");
          const cs = getComputedStyle(perm);
          const r = perm.getBoundingClientRect();
          const out = {
            permVisible: !perm.hidden && cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0,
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
      const four390zhNoRec = await fourState(390, "zh", "dark", true)
      await setViewport(760)
      const runBusyLang = async (lang: string) => {
        await evalInPage(
          "(async () => { const C = window.__cap; C.setLanguageMode(\"" +
            lang +
            "\"); const m = C.mount(\"light\"); const ctrl = C.makeCtrl(m.shadow, C.grantSingleCap, true, true); ctrl.show(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); window.__busy = { ctrl, ...m }; })()"
        )
        const before = await evalInPage(`window.__cap.capSnap(window.__busy.shadow)`)
        await clickRole("clip-export-btn")
        await waitFlag("window.__busy.ctrl.isBusy()", true)
        const during = await evalInPage(
          `({ busy: window.__busy.ctrl.isBusy(), ...window.__cap.capSnap(window.__busy.shadow) })`
        )
        await evalInPage(`window.__finishDash && window.__finishDash()`)
        await waitFlag("window.__busy.ctrl.isBusy()", false)
        const after = await evalInPage(
          `({ busy: window.__busy.ctrl.isBusy(), ...window.__cap.capSnap(window.__busy.shadow) })`
        )
        await evalInPage(`window.__busy.ctrl.destroy(); window.__busy.host.remove();`)
        return { before, during, after }
      }
      const busyEn = await runBusyLang("en")
      const busyZh = await runBusyLang("zh")
      const runRangeLang = async (lang: string) => {
        await evalInPage(
          "(async () => { const C = window.__cap; C.setLanguageMode(\"" +
            lang +
            "\"); const m = C.mount(\"light\"); const ctrl = C.makeCtrl(m.shadow, C.grantSingleCap, true, false); ctrl.show(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); window.__busy = { ctrl, ...m }; })()"
        )
        await typeInput("bs-clip-start", "00:50")
        await typeInput("bs-clip-end", "00:10")
        const snap = await evalInPage(`window.__cap.capSnap(window.__busy.shadow)`)
        await evalInPage(`window.__busy.ctrl.destroy(); window.__busy.host.remove();`)
        return snap
      }
      const rangeEn = await runRangeLang("en")
      const rangeZh = await runRangeLang("zh")
      const runIllegalLang = async (lang: string) => {
        await evalInPage(
          "(async () => { const C = window.__cap; C.setLanguageMode(\"" +
            lang +
            "\"); const m = C.mount(\"light\"); const ctrl = C.makeCtrl(m.shadow, C.grantSingleCap, true, false); ctrl.show(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); window.__busy = { ctrl, ...m }; })()"
        )
        await typeInput("bs-clip-end", "not-a-time")
        await evalInPage(`(async () => {
          const el = document.getElementById("bilishot-overlay-host").shadowRoot.querySelector('[data-role="clip-export-btn"]');
          const anims = typeof el.getAnimations === "function" ? el.getAnimations() : [];
          await Promise.race([
            Promise.all(anims.map((a) => a.finished.catch(() => {}))),
            new Promise((r) => setTimeout(r, 800))
          ]);
        })()`)
        const snap = await evalInPage(`window.__cap.capSnap(window.__busy.shadow)`)
        await evalInPage(`window.__busy.ctrl.destroy(); window.__busy.host.remove();`)
        return snap
      }
      const illegalEn = await runIllegalLang("en")
      const illegalZh = await runIllegalLang("zh")
      const runLiveResize = async (lang: string) => {
        await setViewport(1365, 900)
        await evalInPage(
          "(async () => { const C = window.__cap; C.setLanguageMode(\"" +
            lang +
            "\"); const m = C.mount(\"light\"); const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false); ctrl.show(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); window.__liveResize = { ctrl, ...m }; })()"
        )
        const snapAt = async () =>
          evalInPage(`(() => {
            const C = window.__cap;
            const m = window.__liveResize;
            const bar = m.shadow.querySelector(".bs-clip-bar");
            const status = m.shadow.querySelector(".bs-clip-status");
            const actions = m.shadow.querySelector(".bs-clip-actions");
            const switchBtn = C.q(m.shadow, "clip-quality-cap-switch");
            const perm = C.q(m.shadow, "clip-perm-pre-notice");
            const save = C.q(m.shadow, "clip-export-btn");
            const preview = C.q(m.shadow, "clip-preview-btn");
            const loop = C.q(m.shadow, "clip-loop-btn");
            const pairs = C.pairActions(actions);
            const snap = C.capSnap(m.shadow);
            return {
              innerWidth: window.innerWidth,
              compact: bar.classList.contains("bs-clip-compact"),
              ultra: bar.classList.contains("bs-clip-ultra-narrow"),
              capText: snap.capText,
              noteH: snap.noteH,
              ctaGap: pairs.ctaGap,
              sameRow: pairs.sameRow,
              row4Audit: C.rowTextAudit([C.q(m.shadow, "clip-quality-cap-text"), switchBtn]),
              row5Audit: C.rowTextAudit([perm, preview, loop, save]),
              hits: C.hitCenters([C.q(m.shadow, "clip-quality-cap-note"), switchBtn, perm, preview, loop, save], m.shadow),
              permVisible: pairs.permVisible,
              noteVisible: snap.noteVisible,
              switchVisible: snap.switchVisible
            };
          })()`)
        const waitCompact = async (want: boolean) => {
          const deadline = Date.now() + 1500
          while (Date.now() < deadline) {
            const v = await evalInPage<boolean>(
              `document.getElementById("bilishot-overlay-host").shadowRoot.querySelector(".bs-clip-bar").classList.contains("bs-clip-compact")`
            )
            if (v === want) return
            await new Promise((r) => setTimeout(r, 20))
          }
          throw new Error("compact class did not become " + want)
        }
        await waitCompact(false)
        const wideOpen = await snapAt()
        await setViewport(520, 900)
        await waitCompact(true)
        const at520 = await snapAt()
        await setViewport(1365, 900)
        await waitCompact(false)
        const from520 = await snapAt()
        await setViewport(390, 900)
        await waitCompact(true)
        const at390 = await snapAt()
        await setViewport(1365, 900)
        await waitCompact(false)
        const from390 = await snapAt()
        await evalInPage(`window.__liveResize.ctrl.destroy(); window.__liveResize.host.remove();`)
        return { wideOpen, at520, from520, at390, from390 }
      }
      const liveEn = await runLiveResize("en")
      const liveZh = await runLiveResize("zh")


      return {
        guestSnap: { ...guestSnap, engineAfterSwitch, engineAfterBack },
        true480Only,
        true480AfterClick,
        singleCap,
        multiTier,
        noRecorder,
        default390,
        four390en,
        four520en,
        four390zh,
        four520zh,
        four760en,
        four390zhNoRec,
        busyEn,
        busyZh,
        rangeEn,
        rangeZh,
        illegalEn,
        illegalZh,
        liveEn,
        liveZh
      }
    })

    expect(results.guestSnap.labelHidden).toBe(false)
    expect(results.guestSnap.engineAfterSwitch).toBe("recorder")
    expect(results.guestSnap.engineAfterBack).toBe("dash")

    expect(results.true480Only.noteHidden).toBe(true)
    expect(results.true480Only.staticHidden).toBe(false)
    expect(results.true480Only.staticTag).toBe("SPAN")
    expect(results.true480Only.hasInfoIcon).toBe(false)
    expect(results.true480Only.staticAria).toBe("Video max quality: 480P")
    expect(results.true480Only.staticTitle).toBe("Video max quality: 480P")
    expect(results.true480Only.staticTab).toBe(-1)
    expect(results.true480Only.staticPointer).toBe("none")
    expect(results.true480AfterClick.noteHidden).toBe(true)
    expect(results.true480AfterClick.activeIsStatic).toBe(false)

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

    expect(results.default390.innerWidth).toBe(390)
    expect(results.default390.permVisible).toBe(true)
    expect(results.default390.permText).toMatch(/permission|授权/)

    expect(results.four760en.innerWidth).toBe(760)
    expect(results.four760en.barH).toBeLessThanOrEqual(228)
    expect(results.four760en.sameRow).toBe(true)
    expect(results.four760en.ctaGap).toBeGreaterThanOrEqual(8)
    expect(results.four760en.pill).toBe(true)

    for (const row of [
      results.four390en,
      results.four520en,
      results.four390zh,
      results.four520zh,
      results.four760en
    ]) {
      expect(row.innerWidth, `${row.width}-${row.lang} innerWidth`).toBe(row.width)
      expect(row.overflow, `${row.width}-${row.lang} overflow`).toBe(false)
      expect(row.statusIntersect, `${row.width}-${row.lang} intersect`).toBe(0)
      expect(row.textIntersect, `${row.width}-${row.lang} text`).toBe(0)
      expect(row.row4Audit.lineCount, `${row.width}-${row.lang} row4 lines`).toBeGreaterThan(0)
      expect(row.row4Audit.overflow, `${row.width}-${row.lang} row4 overflow`).toBe(0)
      expect(row.row4Audit.hit, `${row.width}-${row.lang} row4 hit`).toBe(0)
      expect(row.row4Audit.missingLines, `${row.width}-${row.lang} row4 missing`).toBe(0)
      expect(row.row4Audit.missing, `${row.width}-${row.lang} row4 owners`).toBe(0)
      expect(row.row5Audit.lineCount, `${row.width}-${row.lang} row5 lines`).toBeGreaterThan(0)
      expect(row.row5Audit.overflow, `${row.width}-${row.lang} row5 overflow`).toBe(0)
      expect(row.row5Audit.hit, `${row.width}-${row.lang} row5 hit`).toBe(0)
      expect(row.row5Audit.missingLines, `${row.width}-${row.lang} row5 missing`).toBe(0)
      expect(row.row5Audit.missing, `${row.width}-${row.lang} row5 owners`).toBe(0)
      for (const h of row.hits) {
        expect(h.ok, `${row.width}-${row.lang} ${h.role} vis=${h.visOk} in=${h.innerOk} out=${h.outerOk} hit=${h.innerRole} c=${h.cx},${h.cy} box=${h.boxL}:${h.boxR}x${h.boxT}:${h.boxB}`).toBe(true)
      }
      expect(row.noteVisible, `${row.width}-${row.lang} note painted`).toBe(true)
      expect(row.switchVisible, `${row.width}-${row.lang} switch`).toBe(true)
      expect(row.actionPair, `${row.width}-${row.lang} actions`).toBe(0)
      expect(row.permVisible, `${row.width}-${row.lang} perm`).toBe(true)
      expect(row.previewVisible).toBe(true)
      expect(row.loopVisible).toBe(true)
      expect(row.saveVisible).toBe(true)
      expect(row.permClipped, `${row.width}-${row.lang} perm clip`).toBe(false)
      expect(row.previewText.length).toBeGreaterThan(0)
      expect(row.saveText.length).toBeGreaterThan(0)
      for (const kid of [...row.statusKids, ...row.actionKids]) {
        expect(kid.clipped, `${row.width}-${row.lang} ${kid.role}`).toBe(false)
        expect(kid.overflowRight, `${row.width}-${row.lang} ${kid.role}`).toBeLessThanOrEqual(0.5)
      }
    }

    expect(results.four390zhNoRec.innerWidth).toBe(390)
    expect(results.four390zhNoRec.capText).toBe("公开最高 480P")
    expect(results.four390zhNoRec.capText.endsWith("·")).toBe(false)
    expect(results.four390zhNoRec.switchHidden).toBe(true)
    expect(results.four390zhNoRec.switchVisible).toBe(false)
    expect(results.four390zhNoRec.toggleHidden).toBe(true)
    expect(results.four390zhNoRec.row4Audit.missing).toBe(0)
    expect(results.four390zhNoRec.row4Audit.missingLines).toBe(0)
    expect(results.four390zhNoRec.row5Audit.missing).toBe(0)
    expect(results.four390zhNoRec.row5Audit.missingLines).toBe(0)
    for (const h of results.four390zhNoRec.hits) {
      expect(h.ok, `noRec ${h.role}`).toBe(true)
    }

    for (const [lang, pack] of [
      ["en", results.busyEn],
      ["zh", results.busyZh]
    ] as const) {
      expect(pack.during.busy, lang).toBe(true)
      expect(pack.during.noteHidden, lang).toBe(true)
      expect(pack.during.labelHidden, lang).toBe(false)
      expect(pack.during.staticHidden, lang).toBe(true)
      expect(pack.during.labelAria, lang).not.toMatch(/Video max quality|当前视频最高清晰度/)
      expect(pack.during.labelAria, lang).toMatch(/Quick Save caps at 480P|公开快存最高仅支持 480P/)
      expect(pack.after.busy, lang).toBe(false)
      expect(pack.after.noteHidden, lang).toBe(false)
      expect(pack.after.noteVisible, lang).toBe(true)
      expect(pack.after.noteDisplay, lang).not.toBe("none")
      expect(pack.after.noteW, lang).toBeGreaterThan(0)
      expect(pack.after.noteH, lang).toBeGreaterThan(0)
      expect(pack.after.noteOpacity, lang).toBeGreaterThan(0)
      expect(pack.after.switchHidden, lang).toBe(false)
      expect(pack.after.switchVisible, lang).toBe(true)
      expect(pack.after.saveDisabled, lang).toBe(false)
      expect(pack.after.saveHidden, lang).toBe(false)
      expect(pack.after.saveVisible, lang).toBe(true)
      expect(pack.after.saveW, lang).toBeGreaterThan(0)
      expect(pack.after.saveH, lang).toBeGreaterThan(0)
      expect(pack.after.labelAria, lang).toMatch(/record while playing|边播边录/)
    }
    expect(results.rangeEn.inputA).toBe("00:50")
    expect(results.rangeEn.inputB).toBe("00:10")
    expect(results.rangeEn.statusText).toBe("End time must be after start time.")
    expect(results.rangeEn.saveDisabled).toBe(true)
    expect(results.rangeEn.noteHidden).toBe(true)
    expect(results.rangeEn.endErrHidden).toBe(true)
    expect(results.rangeEn.labelAria).toMatch(/Quick Save caps at 480P/)
    expect(results.rangeZh.inputA).toBe("00:50")
    expect(results.rangeZh.inputB).toBe("00:10")
    expect(results.rangeZh.statusText).toBe("结束要晚于开始")
    expect(results.rangeZh.saveDisabled).toBe(true)
    expect(results.rangeZh.endErrHidden).toBe(true)
    expect(results.rangeZh.labelAria).toMatch(/公开快存最高仅支持 480P/)
    expect(results.illegalEn.inputB).toBe("not-a-time")
    expect(results.illegalEn.endErr).toBe("Enter valid time, e.g. 01:25")
    expect(results.illegalEn.saveDisabled).toBe(true)
    expect(results.illegalEn.saveDisplay).not.toBe("none")
    expect(results.illegalEn.saveVisibility).not.toBe("hidden")
    expect(results.illegalEn.saveVisible).toBe(true)
    expect(results.illegalEn.saveW).toBeGreaterThan(0)
    expect(results.illegalEn.saveH).toBeGreaterThan(0)
    expect(results.illegalEn.saveHit.ok).toBe(true)
    expect(results.illegalEn.saveOpacity).toBeGreaterThanOrEqual(0.4)
    expect(results.illegalEn.saveOpacity).toBeLessThanOrEqual(0.5)
    expect(results.illegalEn.endErrHidden).toBe(false)
    expect(results.illegalEn.endErrVisible).toBe(true)
    expect(results.illegalEn.endErrW).toBeGreaterThan(0)
    expect(results.illegalEn.endErrH).toBeGreaterThan(0)
    expect(results.illegalEn.labelAria).toMatch(/record while playing/)
    expect(results.illegalZh.inputB).toBe("not-a-time")
    expect(results.illegalZh.endErr).toBe("请填写视频以内的时间，如 01:25")
    expect(results.illegalZh.saveDisabled).toBe(true)
    expect(results.illegalZh.saveDisplay).not.toBe("none")
    expect(results.illegalZh.saveVisibility).not.toBe("hidden")
    expect(results.illegalZh.saveVisible).toBe(true)
    expect(results.illegalZh.saveW).toBeGreaterThan(0)
    expect(results.illegalZh.saveH).toBeGreaterThan(0)
    expect(results.illegalZh.saveHit.ok).toBe(true)
    expect(results.illegalZh.saveOpacity).toBeGreaterThanOrEqual(0.4)
    expect(results.illegalZh.saveOpacity).toBeLessThanOrEqual(0.5)
    expect(results.illegalZh.endErrHidden).toBe(false)
    expect(results.illegalZh.endErrVisible).toBe(true)
    expect(results.illegalZh.endErrW).toBeGreaterThan(0)
    expect(results.illegalZh.labelAria).toMatch(/边播边录/)
    const wideCopy = (lang: string) =>
      lang === "en"
        ? "Guest Quick Save caps at 480P · For 1080P, switch player quality first"
        : "游客公开流最高 480P（不读 B 站登录态）· 需 1080P 原画请先切播放器画质"
    const expectAudit = (audit: { missing: number; missingLines: number; overflow: number; hit: number; lineCount: number }, label: string) => {
      expect(audit.missing, `${label} missing`).toBe(0)
      expect(audit.missingLines, `${label} missingLines`).toBe(0)
      expect(audit.overflow, `${label} overflow`).toBe(0)
      expect(audit.hit, `${label} hit`).toBe(0)
      expect(audit.lineCount, `${label} lines`).toBeGreaterThan(0)
    }
    const expectHits = (hits: { ok: boolean; role: string }[], label: string) => {
      expect(hits.length, `${label} hit count`).toBeGreaterThan(0)
      for (const h of hits) expect(h.ok, `${label} ${h.role}`).toBe(true)
    }
    const expectWide = (snap: any, lang: string, label: string) => {
      expect(snap.innerWidth, label).toBe(1365)
      expect(snap.compact, label).toBe(false)
      expect(snap.capText, label).toBe(wideCopy(lang))
      expect(snap.noteVisible, label).toBe(true)
      expect(snap.noteH, label).toBeGreaterThan(0)
      expect(snap.switchVisible, label).toBe(true)
      expect(snap.sameRow, label).toBe(true)
      expect(snap.ctaGap, label).toBeGreaterThanOrEqual(8)
      expectAudit(snap.row4Audit, `${label} row4`)
      expectAudit(snap.row5Audit, `${label} row5`)
      expectHits(snap.hits, label)
    }
    const expectNarrow = (snap: any, lang: string, width: number, label: string) => {
      expect(snap.innerWidth, label).toBe(width)
      expect(snap.compact, label).toBe(true)
      expect(snap.capText, label).toBe(lang === "en" ? "Max 480P" : "公开最高 480P")
      expect(snap.noteVisible, label).toBe(true)
      expect(snap.noteH, label).toBeGreaterThan(0)
      expect(snap.noteH, label).toBeLessThanOrEqual(28)
      expect(snap.switchVisible, label).toBe(true)
      expectAudit(snap.row4Audit, `${label} row4`)
      expectAudit(snap.row5Audit, `${label} row5`)
      expectHits(snap.hits, label)
    }
    for (const [lang, live] of [
      ["en", results.liveEn],
      ["zh", results.liveZh]
    ] as const) {
      expectWide(live.wideOpen, lang, `${lang} wideOpen`)
      expectNarrow(live.at520, lang, 520, `${lang} at520`)
      expectWide(live.from520, lang, `${lang} from520`)
      expectNarrow(live.at390, lang, 390, `${lang} at390`)
      expectWide(live.from390, lang, `${lang} from390`)
    }
  }, 180_000)



  it("enters .bs-clip-micro via real Fullscreen API", async () => {
    const micro = await withPage(async (evalInPage, sendCdp) => {
      const { mouseAt } = sessionTools(evalInPage, sendCdp)
      await evalInPage(INSTALL)
      await sendCdp("Page.bringToFront")
      await sendCdp("Emulation.clearDeviceMetricsOverride")
      await evalInPage(`(async () => {
        const C = window.__cap;
        C.setLanguageMode("en");
        const player = C.player;
        const m = C.mount("light");
        const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false);
        ctrl.show();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.__micro = { ctrl, ...m, player };
        window.__fsSettled = null;
        document.addEventListener("fullscreenchange", () => {
          window.__fsChange = document.fullscreenElement && document.fullscreenElement.id;
        }, { once: true });
      })()`)
      await mouseAt(12, 12, 1)
      const fs = await evalInPage<any>(`(async () => {
        const p = window.__micro.player;
        try {
          await p.requestFullscreen();
          return { ok: true, el: document.fullscreenElement && document.fullscreenElement.id, change: window.__fsChange || null };
        } catch (e) {
          return { ok: false, err: String(e), el: document.fullscreenElement && document.fullscreenElement.id, enabled: document.fullscreenEnabled };
        }
      })()`)
      if (!fs.ok || fs.el !== "bilibili-player") {
        throw new Error("Fullscreen API did not enter player container: " + JSON.stringify(fs))
      }
      const wroteScreen = await evalInPage<string | null>(
        `document.getElementById("bilibili-player").getAttribute("data-screen")`
      )
      if (wroteScreen) throw new Error("must not write data-screen during Fullscreen API path")
      await sendCdp("Emulation.setDeviceMetricsOverride", {
        width: 930,
        height: 235,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: 930,
        screenHeight: 235
      })
      await evalInPage(`(async () => {
        window.dispatchEvent(new Event("resize"));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`)
      const out = await evalInPage<any>(`(async () => {
        const C = window.__cap;
        const m = window.__micro;
        const bar = m.shadow.querySelector(".bs-clip-bar");
        const foot = m.shadow.querySelector(".bs-clip-foot");
        const perm = C.q(m.shadow, "clip-perm-pre-notice");
        const preview = C.q(m.shadow, "clip-preview-btn");
        const save = C.q(m.shadow, "clip-export-btn");
        const note = C.q(m.shadow, "clip-quality-cap-note");
        const pr = preview.getBoundingClientRect();
        const sr = save.getBoundingClientRect();
        const out = {
          fullscreenEl: document.fullscreenElement && document.fullscreenElement.id,
          screenAttr: m.player.getAttribute("data-screen"),
          classes: bar.className,
          height: Math.round(bar.getBoundingClientRect().height * 100) / 100,
          footDisplay: getComputedStyle(foot).display,
          permDisplay: getComputedStyle(perm).display,
          noteHidden: note.hidden,
          previewText: (preview.textContent || "").trim(),
          saveText: (save.textContent || "").trim(),
          previewClipped: preview.scrollWidth > preview.clientWidth + 0.5,
          saveClipped: save.scrollWidth > save.clientWidth + 0.5,
          overlap: Math.max(0, Math.min(pr.right, sr.right) - Math.max(pr.left, sr.left)) *
            Math.max(0, Math.min(pr.bottom, sr.bottom) - Math.max(pr.top, sr.top)),
          gap: Math.round((sr.left - pr.right) * 100) / 100,
          centerDelta: Math.abs((pr.top + pr.height / 2) - (sr.top + sr.height / 2)),
          rowAudit: C.rowTextAudit([preview, save]),
          hits: C.hitCenters([preview, save], m.shadow)
        };
        if (document.fullscreenElement) await document.exitFullscreen();
        m.ctrl.destroy(); m.host.remove();
        return out;
      })()`)
      return out
    })
    expect(micro.fullscreenEl).toBe("bilibili-player")
    expect(micro.screenAttr).toBe(null)
    expect(micro.classes).toContain("bs-clip-micro")
    expect(micro.height).toBeLessThanOrEqual(44)
    expect(micro.footDisplay).toBe("none")
    expect(micro.permDisplay).toBe("none")
    expect(micro.previewText).toMatch(/Preview|试看/)
    expect(micro.saveText).toMatch(/Save clip|保存片段/)
    expect(micro.previewClipped).toBe(false)
    expect(micro.saveClipped).toBe(false)
    expect(micro.overlap).toBe(0)
    expect(micro.gap).toBeGreaterThan(0)
    expect(micro.centerDelta).toBeLessThanOrEqual(2)
    expect(micro.rowAudit.missing).toBe(0)
    expect(micro.rowAudit.missingLines).toBe(0)
    expect(micro.hits.every((h: { ok: boolean }) => h.ok)).toBe(true)
  }, 45_000)

  it("enters .bs-clip-micro via Bilibili data-screen=full without fullscreenElement", async () => {
    const micro = await withPage(async (evalInPage, sendCdp) => {
      const { setViewport } = sessionTools(evalInPage, sendCdp)
      await evalInPage(INSTALL)
      await setViewport(930, 235)
      return evalInPage<any>(`(async () => {
        const C = window.__cap;
        C.setLanguageMode("en");
        const player = C.player;
        player.style.height = "235px";
        if (document.fullscreenElement) throw new Error("fullscreenElement must be null for fallback path");
        player.setAttribute("data-screen", "full");
        const m = C.mount("light");
        const ctrl = C.makeCtrl(m.shadow, C.grantGuest, false, false);
        ctrl.show();
        window.dispatchEvent(new Event("resize"));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const bar = m.shadow.querySelector(".bs-clip-bar");
        const foot = m.shadow.querySelector(".bs-clip-foot");
        const perm = C.q(m.shadow, "clip-perm-pre-notice");
        const preview = C.q(m.shadow, "clip-preview-btn");
        const save = C.q(m.shadow, "clip-export-btn");
        const out = {
          fullscreenEl: document.fullscreenElement && document.fullscreenElement.id,
          screenAttr: player.getAttribute("data-screen"),
          classes: bar.className,
          height: Math.round(bar.getBoundingClientRect().height * 100) / 100,
          footDisplay: getComputedStyle(foot).display,
          permDisplay: getComputedStyle(perm).display,
          previewText: (preview.textContent || "").trim(),
          saveText: (save.textContent || "").trim(),
          saveDisabled: save.disabled,
          rowAudit: C.rowTextAudit([preview, save]),
          hits: C.hitCenters([preview, save], m.shadow)
        };
        ctrl.destroy(); m.host.remove();
        return out;
      })()`)
    })
    expect(micro.fullscreenEl).toBe(null)
    expect(micro.screenAttr).toBe("full")
    expect(micro.classes).toContain("bs-clip-micro")
    expect(micro.height).toBeLessThanOrEqual(44)
    expect(micro.footDisplay).toBe("none")
    expect(micro.permDisplay).toBe("none")
    expect(micro.previewText).toMatch(/Preview|试看/)
    expect(micro.saveText).toMatch(/Save clip|保存片段/)
    expect(micro.saveDisabled).toBe(false)
    expect(micro.rowAudit.missing).toBe(0)
    expect(micro.rowAudit.missingLines).toBe(0)
    expect(micro.hits.every((h: { ok: boolean }) => h.ok)).toBe(true)
  }, 45_000)
})
