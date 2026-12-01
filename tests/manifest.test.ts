import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const ROOT = resolve(import.meta.dirname, "..")

describe("Manifest V3 permissions & store compliance guard", () => {
  it("keeps required permissions strictly minimal for smooth v0.0.1 -> v1.0.0 upgrade", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(ROOT, "src/manifest.json"), "utf8")
    ) as {
      manifest_version: number
      version: string
      default_locale: string
      permissions: string[]
      host_permissions: string[]
      optional_permissions: string[]
      optional_host_permissions: string[]
      content_scripts: Array<{
        matches: string[]
        js: string[]
        run_at?: string
        world?: string
      }>
    }

    expect(manifest.manifest_version).toBe(3)
    expect(manifest.version).toBe("1.0.0")
    expect(manifest.default_locale).toBe("zh_CN")

    // Required permissions must stay strictly minimal (no <all_urls>, tabs, scripting, etc.)
    expect(manifest.permissions).toEqual(["storage"])
    expect(manifest.host_permissions).toEqual(["https://*.bilibili.com/*"])

    // CDN and Referer rules must remain optional and requested on-demand
    expect(manifest.optional_permissions).toEqual(["declarativeNetRequestWithHostAccess"])
    expect(manifest.optional_host_permissions).toEqual([
      "https://*.bilivideo.com/*",
      "https://*.bilivideo.cn/*",
      "https://*.hdslb.com/*"
    ])

    // No MAIN-world bridge script: public UGC verification runs strictly in Background SW
    expect(manifest.content_scripts.length).toBe(1)
    expect(manifest.content_scripts[0].world).toBeUndefined()
    expect(manifest.content_scripts[0].js).toEqual(["content.js"])
    expect(manifest.content_scripts[0].run_at).toBe("document_idle")
  })

  it("provides compliant zh_CN and en locales without sensitive wording", () => {
    const zh = JSON.parse(
      readFileSync(resolve(ROOT, "_locales/zh_CN/messages.json"), "utf8")
    ) as Record<string, { message: string }>
    const en = JSON.parse(
      readFileSync(resolve(ROOT, "_locales/en/messages.json"), "utf8")
    ) as Record<string, { message: string }>

    expect(zh.extensionName.message).toBe(
      "BiliShot - B站高清截图、字幕台词拼图与片段截取"
    )
    expect(en.extensionName.message).toBe(
      "BiliShot - Screenshot, Subtitle Stitch & Clip for Bilibili"
    )
    expect(en.extensionDescription.message.length).toBeLessThanOrEqual(132)
    expect(zh.extensionDescription.message.length).toBeLessThanOrEqual(132)

    const combined = JSON.stringify({ zh, en }).toLowerCase()
    expect(combined).not.toContain("downloader")
    expect(combined).not.toContain("绕过会员")
  })
})
