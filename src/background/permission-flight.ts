// Isolated per-waiter permission consent flight settlement logic (T3).
// Shares browser host-permission grant/deny across concurrent tabs, while strictly binding
// `preferRecorder` recording intent ONLY to the originating waiter (never broadcast to other tabs!).

export interface PermissionFlightResult {
  granted: boolean
  reason?: string
  preferRecorder?: boolean
}

export interface WaiterFlightState {
  originatorWaiterId: string | null
  waiters: Map<string, (result: PermissionFlightResult) => void>
}

export function resolvePerWaiterFlightResult(
  waiterId: string,
  originatorWaiterId: string | null,
  result: PermissionFlightResult
): PermissionFlightResult {
  if (result.preferRecorder && waiterId !== originatorWaiterId) {
    return {
      granted: result.granted,
      reason: result.reason,
      preferRecorder: false
    }
  }
  return result
}

export function settleWaiterFlight(
  flight: WaiterFlightState,
  result: PermissionFlightResult
): void {
  for (const [wid, resolve] of flight.waiters.entries()) {
    resolve(resolvePerWaiterFlightResult(wid, flight.originatorWaiterId, result))
  }
  flight.waiters.clear()
}

export function cancelWaiterInFlight(
  flight: WaiterFlightState,
  waiterId: string
): boolean {
  const resolver = flight.waiters.get(waiterId)
  if (!resolver) return false
  flight.waiters.delete(waiterId)
  if (flight.originatorWaiterId === waiterId) {
    // Originator cancelled -> revoke originator binding so remaining waiters cannot inherit recording intent
    flight.originatorWaiterId = null
  }
  resolver({ granted: false, reason: "已取消授权请求", preferRecorder: false })
  return true
}
