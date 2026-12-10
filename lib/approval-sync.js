// approval-sync：QQ 会话审批双端同步的核心 hook（方案 2）。
//
// 问题：approval/request 瀑布只有一个赢家。QQ 插件先返回结果时，
// api-gateway 的 pending 仍留在内存里，桌面客户端卡片收不到 cancel 帧。
//
// 方案：包装 typertGateway.startRemoteEvent 记录「pending ↔ request」，
// 再包装 approval.request：结算后若还有 pending 指向同一 request，
// 主动 cancelRemoteEvent → gateway 给客户端发 cancel 帧 → 桌面卡片关闭。
//
// fail-safe：任何异常只写日志，绝不影响审批本身；两个服务缺失时静默跳过。
export function installApprovalSync(ctx, log) {
  let gw, approval
  try {
    gw = ctx.get('typertGateway')
    approval = ctx.get('approval')
  } catch {
    return false
  }
  if (!gw || !approval) return false
  if (typeof gw.startRemoteEvent !== 'function' || typeof gw.cancelRemoteEvent !== 'function') return false
  if (typeof approval.request !== 'function') return false
  if (gw.__dshGuardApprovalSync) return true
  gw.__dshGuardApprovalSync = true

  const origStart = gw.startRemoteEvent.bind(gw)
  gw.startRemoteEvent = function (source) {
    const ret = origStart(source)
    try {
      for (const p of gw.pendingRemoteEvents.values()) {
        if (p.source === source) {
          p.__guardRequest = source.request
          break
        }
      }
    } catch { /* 不影响 */ }
    return ret
  }

  const origRequest = approval.request.bind(approval)
  approval.request = async function (req) {
    const outcome = await origRequest(req)
    try {
      for (const p of gw.pendingRemoteEvents.values()) {
        if (p.__guardRequest === req) {
          gw.cancelRemoteEvent(p, new Error('dsh-agent-guard: approval settled by another answerer'))
          break
        }
      }
    } catch (e) {
      try { log('approval-sync cancel failed: ' + (e && e.message ? e.message : e)) } catch { /* 忽略 */ }
    }
    return outcome
  }
  return true
}
