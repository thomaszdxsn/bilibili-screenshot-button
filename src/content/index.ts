import { BiliShotPlayerController } from "./player/player-controller"

declare global {
  interface Window {
    __bilishotContentInitialized?: boolean
  }
}

function start(): void {
  if (window.__bilishotContentInitialized) return
  window.__bilishotContentInitialized = true

  const controller = new BiliShotPlayerController()
  void controller.init()
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true })
} else {
  start()
}
