// ============================================================
//  本地消息接收服务
//  监听 127.0.0.1:17321, 其他程序可 POST JSON 消息到 /notify
//  例: POST { "title":"微信", "body":"在吗?", "app":"微信", "duration":5000 }
// ============================================================
const http = require('http');

const PORT = 17321;

function startMessageServer(onMessage) {
  const server = http.createServer((req, res) => {
    // 允许跨域, 方便网页/脚本调用
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 健康检查 / API 说明
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>灵动岛消息服务</title>
<style>body{font-family:system-ui;background:#111;color:#eee;padding:40px;max-width:720px;margin:auto}
code{background:#222;padding:2px 6px;border-radius:4px;color:#7dd3fc}pre{background:#1a1a1a;padding:16px;border-radius:10px;overflow:auto}</style></head>
<body><h1>🫧 灵动岛消息服务运行中</h1>
<p>端口 <code>${PORT}</code> · 向下方地址 POST JSON 即可弹出通知：</p>
<pre>POST http://127.0.0.1:${PORT}/notify
Content-Type: application/json

{
  "title": "微信消息",
  "body": "在吗？晚上一起吃饭 🍜",
  "app": "微信",
  "icon": "https://... 或 data:image/... (可选)",
  "duration": 5000,
  "type": "normal"
}</pre>
<p>也可用 <code>type: "call"</code> 模拟来电，<code>type: "music"</code> 更新音乐信息。</p>
</body></html>`);
      return;
    }

    // 接收通知
    if (req.method === 'POST' && (req.url === '/notify' || req.url === '/message')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1e6) req.destroy(); // 限制大小
      });
      req.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          const msg = {
            id: data.id || Date.now() + Math.random(),
            app: String(data.app || data.source || '通知'),
            title: String(data.title || '新消息'),
            body: String(data.body || data.message || data.text || ''),
            icon: data.icon || '',
            duration: Number(data.duration) || 5000,
            type: String(data.type || 'normal'),
            meta: data.meta || null,
          };
          if (onMessage) onMessage(msg);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: '已推送到灵动岛' }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[灵动岛] 消息服务已启动: http://127.0.0.1:${PORT}`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log('[灵动岛] 端口已被占用, 消息服务可能已在运行');
    } else {
      console.error('[灵动岛] 消息服务错误:', err.message);
    }
  });

  return server;
}

module.exports = { startMessageServer, PORT };
