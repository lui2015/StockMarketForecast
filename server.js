'use strict';

const path = require('path');
const express = require('express');
const config = require('./src/config');
const { runVerify } = require('./src/verify');

const app = express();
app.use(express.json());

// 静态前端（版本化资源带 ?v 查询串，可安全长期缓存；index.html 不缓存以便即时更新）
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

// 路由
app.use('/api/predictions', require('./src/routes/predictions'));
app.use('/api/stats', require('./src/routes/stats'));
app.use('/api/admin', require('./src/routes/admin'));
app.use('/api/open', require('./src/routes/open'));
app.use('/api/market-history', require('./src/routes/marketHistory'));
app.use('/api/search', require('./src/routes/search'));

// 健康检查
app.get('/api/health', (req, res) => res.json({ code: 0, msg: 'ok', mode: config.quoteMode }));

// 兜底错误处理
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ code: 500, msg: '服务器内部错误' });
});

// 每日自动校验调度：
//   - 主校验：config.verifyHour:verifyMinute（默认 17:00），覆盖 A 股/港股当天
//   - 追加校验：次日 05:05，覆盖美股前一交易日（美股收盘 ≈ 北京时间次日凌晨 4-5 点）
//   - 启动补跑：服务启动时若已过主校验时间且当日未执行过，立即补跑一次
function scheduleDailyVerify() {
  let lastRunDate = ''; // 记录最近一次执行日期，防止重启后重复执行
  const shouldRun = (h, m) => {
    const now = new Date();
    return now.getHours() === h && now.getMinutes() === m;
  };
  const doRun = (label) => {
    const today = new Date().toISOString().slice(0, 10);
    if (lastRunDate === today) return; // 当天已执行过主校验，跳过
    lastRunDate = today;
    runVerify()
      .then((r) => console.log(`[verify] ${label}完成:`, r))
      .catch((e) => console.error(`[verify] ${label}失败`, e));
  };
  // 启动补跑：若当前时间已过主校验点且今天还没跑过，立即补跑
  const now = new Date();
  const nowStr = now.toISOString().slice(0, 10);
  const pastMain = (now.getHours() > config.verifyHour || (now.getHours() === config.verifyHour && now.getMinutes() >= config.verifyMinute));
  if (pastMain) { lastRunDate = nowStr; doRun('启动补跑'); }
  // 每分钟检查是否到达校验时刻
  setInterval(() => {
    if (shouldRun(config.verifyHour, config.verifyMinute)) doRun('定时校验');
    // 次日 05:05 追加：专门处理美股（前一交易日目标日 < 今天）
    if (shouldRun(5, 5)) doRun('美股追加校验');
  }, 60 * 1000);
  console.log(`[verify] 已注册自动校验: 主${config.verifyHour}:${String(config.verifyMinute).padStart(2, '0')} + 追加 05:05(美股)`);
}

if (require.main === module) {
  app.listen(config.port, () => {
    console.log(`故事预测系统已启动: http://localhost:${config.port}  (行情模式: ${config.quoteMode})`);
    scheduleDailyVerify();
  });
}

module.exports = app;
