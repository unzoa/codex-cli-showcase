/**
 * Vite 插件：在 dev server 上挂一个带令牌校验的 WebSocket，
 * 把浏览器消息桥接到 codex app-server。
 */
import { randomBytes } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { CodexBridge, codexProfileHash } from './codex-bridge.js'

export function codexAppServer() {
  const token = randomBytes(24).toString('hex')
  let bridge = null
  let wss = null

  const getBridge = () => {
    if (!bridge) {
      bridge = new CodexBridge()
      // profile 切换导致 app-server 重启后，通知所有页面刷新模型与配置
      bridge.onProfileChange((hash) => {
        for (const client of wss?.clients ?? []) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({ t: 'profile-changed', hash }))
          }
        }
      })
      bridge.start().catch((error) => console.error('[codex]', error))
    }
    return bridge
  }

  return {
    name: 'codex-app-server',
    // 令牌注入与 WebSocket 桥接只在 dev server 下有意义
    apply: 'serve',

    configureServer(server) {
      // 不使用 ws 的 server 模式：它会监听 httpServer 上的所有 upgrade，
      // 对非 /codex-ws 路径（如 Vite HMR 的 ws://host/）直接 400 中断握手，
      // 导致 HMR 客户端不断重连、页面反复刷新。
      // 改用 noServer 模式，只接管 /codex-ws，其余 upgrade 原样放行。
      wss = new WebSocketServer({ noServer: true })

      server.httpServer?.on('upgrade', (req, socket, head) => {
        const { pathname } = new URL(req.url, 'http://localhost')
        if (pathname !== '/codex-ws') return
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req)
        })
      })

      wss.on('connection', (ws, req) => {
        const url = new URL(req.url, 'http://localhost')
        // 令牌不匹配直接断开，避免本机其他程序接管 codex
        if (url.searchParams.get('token') !== token) {
          ws.close(4001, 'unauthorized')
          return
        }

        const codex = getBridge()
        const send = (payload) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload))
        }

        const offNotify = codex.onNotification(({ method, params }) =>
          send({ t: 'notify', method, params }),
        )
        const offRequest = codex.onServerRequest(({ id, method, params }) =>
          send({ t: 'ask', id, method, params }),
        )

        ws.on('message', async (raw) => {
          let message
          try {
            message = JSON.parse(String(raw))
          } catch {
            return
          }

          if (message.t === 'req') {
            try {
              const result = await codex.call(message.method, message.params)
              send({ t: 'res', id: message.id, result })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error.message, code: error.code ?? null },
              })
            }
          }

          if (message.t === 'answer') {
            codex.respond(message.id, message.result)
          }
        })

        ws.on('close', () => {
          offNotify()
          offRequest()
        })
      })

      server.httpServer?.on('close', () => {
        wss.close()
        bridge?.stop()
      })
    },

    // 把一次性令牌注入页面，前端用它建立 WebSocket
    transformIndexHtml() {
      return [
        { tag: 'meta', attrs: { name: 'codex-token', content: token }, inject: 'head' },
        // 默认工作目录取 dev server 的启动目录，侧边栏可再切换
        { tag: 'meta', attrs: { name: 'codex-cwd', content: process.cwd() }, inject: 'head' },
        // 当前 profile 指纹，页面加载时用来判断本地会话偏好是否已过期
        { tag: 'meta', attrs: { name: 'codex-profile', content: codexProfileHash() }, inject: 'head' },
      ]
    },
  }
}
