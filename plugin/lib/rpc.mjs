// 线8-RPC · 插件本地 HTTP 端点：让 dsh-go Android 通过 127.0.0.1 调 proactive.tick。
// 参照 WeChatAgent 的 localhost RPC（native-context.mjs 的 http.createServer + Bearer token 鉴权）。
import http from 'node:http';
import crypto from 'node:crypto';

const MAX_BODY = 16 * 1024;

export function createRpc(state, deps) {
  const { ctx, proactive } = deps;
  const log = (typeof ctx?.logger === 'function' ? ctx.logger('dsh-companion:rpc') : ctx?.logger) ?? console;
  const host = '127.0.0.1';
  const port = Number(state.config?.rpcPort ?? 11230);
  const token = resolveToken(state);

  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (!authorized(req, token)) return reply(401, { error: 'unauthorized' });

    if (req.method === 'GET' && req.url === '/health') {
      return reply(200, { ok: true, proactive: proactive.list() });
    }

    if (req.method === 'POST' && req.url === '/proactive/tick') {
      try {
        const body = await readJson(req);
        const sessionKey = String(body.sessionKey ?? '');
        if (!sessionKey) return reply(400, { error: 'invalid_request' });
        const out = await proactive.tick(sessionKey);
        return reply(200, out);
      } catch (err) {
        return reply(400, { error: 'invalid_request', detail: String(err?.message ?? err).slice(0, 200) });
      }
    }

    if (req.method === 'POST' && req.url === '/proactive/configure') {
      try {
        const body = await readJson(req);
        return reply(200, proactive.configure(body ?? {}));
      } catch (err) {
        return reply(400, { error: 'invalid_request', detail: String(err?.message ?? err).slice(0, 200) });
      }
    }

    return reply(404, { error: 'not_found' });
  });

  return {
    start() {
      // 端口占用不能让整个插件崩掉（真机上别的进程可能占了 11230）。
      server.on('error', (err) => log.warn?.('[dsh-companion] RPC listen failed:', err?.message ?? err));
      server.listen(port, host, () => {
        // 不阻止进程退出：真实引擎有其它句柄维持进程；测试宿主结束时能干净退出。
        server.unref?.();
        log.info?.(`[dsh-companion] RPC listening on ${host}:${port}`);
      });
    },
    async stop() {
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise((resolve) => server.close(() => resolve()));
      }
    },
  };
}

function authorized(req, token) {
  const supplied = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /i, ''));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

/** rpcToken 缺省时自动生成（Android 端从同一份 config.json 读取）。 */
function resolveToken(state) {
  const existing = state.config?.rpcToken;
  if (typeof existing === 'string' && existing.length >= 16) return existing;
  const generated = crypto.randomBytes(24).toString('hex');
  state.config.rpcToken = generated;
  // 仅在显式配置了 projectRoot 时落盘：官方 check --load / 测试宿主不带 projectRoot，
  // 此时 cwd 是插件源码目录，不该往仓库里写密钥文件。
  if (state.config?.projectRoot) state.save?.();
  return generated;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('request_too_large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
