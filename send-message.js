/* ============================================================
   消息发送测试脚本
   用法:
     node send-message.js                      发送默认测试消息
     node send-message.js 微信 "在吗" "晚上吃饭？"
     node send-message.js 电话 "张三" "来电" call
   ============================================================ */
const http = require('http');

const PORT = 17321;
const [app, title, body, type] = process.argv.slice(2);

const payload = {
  app: app || '微信',
  title: title || '新消息',
  body: body || '你好，这是一条测试消息 👋',
  type: type || 'normal',
  duration: 6000,
};

const data = JSON.stringify(payload);
const req = http.request({
  host: '127.0.0.1',
  port: PORT,
  path: '/notify',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  },
}, (res) => {
  let out = '';
  res.on('data', (c) => (out += c));
  res.on('end', () => {
    console.log('响应:', res.statusCode, out);
  });
});

req.on('error', (err) => {
  console.error('发送失败:', err.message);
  console.error('请确认灵动岛应用正在运行(消息服务端口 ' + PORT + ')');
});

req.write(data);
req.end();
