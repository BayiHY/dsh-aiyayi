/**
 * 免提语音服务状态/拉起端点（voice-endpoint，1.35.4 新增）。
 * GET /api/aiyayi/voice-ensure —— 幂等保证 8737 语音服务可用：已活直接 ready；
 * 没活则依赖自检→spawn 包内 asr_server.py→等 /health；缺模型时触发服务自带
 * 下载链并回 downloading 态。逻辑全在 lib/voice-ensure.js，本文件只做 HTTP 面
 * （鉴权/路径/响应头照 auth-url.js 同款范式：路由挂 Connection exact fetch
 * 注册表，/api 前缀=认证栅栏后，未登录请求到不了 handler）。
 *
 * 响应（no-store）：
 *   200 {ok:true,  phase:'ready',       message}
 *   200 {ok:false, phase:'downloading', message, modelsMissing, downloadTriggered}
 *   200 {ok:false, phase:'unsupported', message}   // 无 python 环境，如实报
 *   200 {ok:false, phase:'failed',      message}   // 依赖缺/脚本缺/等不就绪
 *   500 {error}                                     // 本模块内部意外（不泄细节）
 * 全部业务态都用 200：拉起没成功不是 HTTP 错，是状态机的中间态/终态。
 */
import { ensureVoiceService } from './voice-ensure.js'

export const VOICE_ENSURE_PATH = '/api/aiyayi/voice-ensure'

/**
 * 注册语音服务保障路由。须在能解析宿主 connection 的上下文调用（同 auth-url）。
 * @param ctx - 插件上下文。
 */
export function registerVoiceEnsureRoute(ctx) {
  ctx.inject(['connection'], (scope) => {
    return scope.connection.fetch.register({
      path: VOICE_ENSURE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const r = await ensureVoiceService()
          return Response.json(r, { headers: { 'cache-control': 'no-store' } })
        } catch {
          return Response.json(
            { error: 'aiyayi: voice ensure failed unexpectedly' },
            { status: 500, headers: { 'cache-control': 'no-store' } },
          )
        }
      },
    })
  })
}
