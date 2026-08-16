/**
 * dsh-sxs-anti-bot-http — 反爬 HTTP 工具插件（SXS 采集底座）
 *
 * 提供模型可调用的工具：
 *   sxs_fetch      —— GET 抓取（UA 池轮换 + 重试退避 + 反爬墙检测）
 *   sxs_fetch_json —— GET 抓取 JSON（自动解析 + 反爬检测）
 *   sxs_rate_status—— 查看当前限流自适应状态
 *
 * 设计：纯 Node 实现（fetch），零运行时依赖（@deepseek-ai/dsh-tools 由宿主注入）。
 * 反爬策略来自 SXS 采集体系实战（sxs_http.py 提炼）：
 *   1. UA 池轮换（打破固定指纹）
 *   2. 指数退避重试（网络/5xx）
 *   3. 反爬墙检测（captcha/验证码/安全验证/滑动验证/cf-chl/人机验证/punish）
 *   4. 站点级自适应限流（连续失败 → 退避等待；恢复回落）
 */
import { defineTool } from "@deepseek-ai/dsh-tools";

const UA_POOL = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
];

// 反爬墙特征（SXS 实战收紧版：避免宽泛误报）
const ANTI_BOT_PATTERNS = /captcha|验证码|安全验证|滑动验证|cf-chl|cf-challenge|人机验证|punish|aliyun_waf|renderData/i;

/** 站点级限流状态：host -> { failStreak, nextAllowedAt } */
const rateState = new Map();

/** BUG-3 FIX: LRU 清理，防止 Map 无限膨胀 */
const MAX_RATESTATE_SIZE = 200;
let lastCleanup = Date.now();
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 每 5 分钟清理一次

function cleanupRateState() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;
  const expireMs = 60 * 60 * 1000; // 1 小时未活动的条目清理
  for (const [host, st] of rateState) {
    if (st.failStreak === 0 && now - st.nextAllowedAt > expireMs) {
      rateState.delete(host);
    }
  }
  // 超 size 清理最旧条目
  if (rateState.size > MAX_RATESTATE_SIZE) {
    const excess = rateState.size - MAX_RATESTATE_SIZE;
    const keys = [...rateState.keys()].slice(0, excess);
    keys.forEach((k) => rateState.delete(k));
  }
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return "unknown"; }
}

function detectAntiBot(status, body) {
  if (status === 403 || status === 429) return `http ${status}`;
  if (typeof body === "string" && body.length > 0 && ANTI_BOT_PATTERNS.test(body.slice(0, 4000))) {
    return "anti-bot wall";
  }
  return null;
}

function adaptiveWaitMs(host) {
  cleanupRateState();
  const st = rateState.get(host);
  if (!st) return 0;
  const remain = st.nextAllowedAt - Date.now();
  return remain > 0 ? remain : 0;
}

function noteFailure(host) {
  const st = rateState.get(host) || { failStreak: 0, nextAllowedAt: 0 };
  st.failStreak += 1;
  // 指数退避：30s → 60s → 120s → 240s → 480s（封顶）
  const wait = Math.min(30 * (2 ** Math.min(st.failStreak, 4)), 480) * 1000;
  st.nextAllowedAt = Date.now() + wait;
  rateState.set(host, st);
  return wait / 1000;
}

function noteSuccess(host) {
  const st = rateState.get(host);
  if (st && st.failStreak > 0) {
    st.failStreak = 0;
    st.nextAllowedAt = 0;
  }
}

function randomUA() {
  return UA_POOL[Math.floor(Math.random() * UA_POOL.length)];
}

function buildHeaders(extra) {
  const headers = {
    "User-Agent": randomUA(),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "Connection": "keep-alive",
  };
  if (extra) Object.assign(headers, extra);
  return headers;
}

/** BUG-2 FIX: exec.signal AbortController 桥接 */
async function fetchWithRetry(url, { headers, timeoutMs, maxRetries, referer }, execSignal) {
  const host = hostOf(url);
  const wait = adaptiveWaitMs(host);
  if (wait > 0) {
    await new Promise((r) => setTimeout(r, wait));
  }
  const hdrs = buildHeaders(headers);
  if (referer) hdrs["Referer"] = referer;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // BUG-2 FIX: 桥接 execSignal → 内部 AbortController
    // 确保 exec.signal (外部取消信号) 能真正终止 fetch
    const ctrl = new AbortController();
    let signalUsed = ctrl.signal;
    if (execSignal) {
      const externalAbortHandler = () => {
        if (!ctrl.aborted) ctrl.abort();
      };
      execSignal.addEventListener("abort", externalAbortHandler);
      // 控制器的 abort 也通知外部（不泄漏内部实现）
      ctrl.signal.addEventListener("abort", () => {
        execSignal.removeEventListener("abort", externalAbortHandler);
      }, { once: true });
    }
    let timer;
    const timerPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (!ctrl.aborted) ctrl.abort();
        reject(new Error("timeout"));
      }, timeoutMs);
    });
    try {
      const resp = await Promise.race([
        fetch(url, { headers: hdrs, signal: ctrl.signal, redirect: "follow" }),
        timerPromise,
      ]);
      clearTimeout(timer);
      const body = await resp.text();
      const wall = detectAntiBot(resp.status, body);
      if (wall) {
        const waitSec = noteFailure(host);
        throw new Error(`anti-bot detected (${wall}), adaptive wait ${waitSec}s`);
      }
      noteSuccess(host);
      return { status: resp.status, body, url: resp.url, host };
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (attempt < maxRetries) {
        const backoff = (1 + attempt) * 1000 + Math.random() * 500;
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  throw new Error(`request failed after ${maxRetries + 1} attempts: ${lastErr?.message ?? "unknown"}`);
}

function presentCall(args) {
  return { card: "generic", title: args.url, kind: "http", rawInput: args.url };
}

function apply(ctx) {
  apply.inject = ["tools"];
  ctx.tools.register(defineTool({
    name: "sxs_fetch",
    description: "反爬 HTTP GET：抓取网页文本。UA 池轮换 + 重试退避 + 反爬墙检测（验证码/安全验证/cf-challenge 等）+ 站点级自适应限流。适合需要稳定抓取的页面。",
    parameters: {
      url: { type: "string", required: true, description: "目标 URL" },
      referer: { type: "string", description: "Referer 头（部分站点需要）" },
      maxRetries: { type: "integer", description: "最大重试次数（默认 2）" },
      timeoutMs: { type: "integer", description: "单次超时毫秒（默认 15000）" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { type: "integer", required: true },
          body: { type: "string", required: true },
          url: { type: "string", required: true },
        },
      },
      render: (_args, value) => [{
        type: "text",
        text: `HTTP ${value.status} (${value.url})\n\n${value.body.slice(0, 12000)}${value.body.length > 12000 ? "\n…(truncated)" : ""}`,
      }],
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await fetchWithRetry(args.url, {
        referer: args.referer,
        maxRetries: args.maxRetries ?? 2,
        timeoutMs: args.timeoutMs ?? 15000,
      }, exec.signal);
      return { status: result.status, body: result.body, url: result.url };
    },
    presentCall,
    presentResult: (args, result) => ({
      card: "generic",
      title: args.url,
      kind: "http",
      text: `HTTP ${result.status} (${(result.body ?? "").length} chars)`,
    }),
  }));

  ctx.tools.register(defineTool({
    name: "sxs_fetch_json",
    description: "反爬 HTTP GET 并解析 JSON（自动检测反爬墙与限流）。适合 JSON API 采集。",
    parameters: {
      url: { type: "string", required: true, description: "目标 JSON API URL" },
      referer: { type: "string", description: "Referer 头" },
      timeoutMs: { type: "integer", description: "单次超时毫秒（默认 15000）" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: true,
        properties: {},
      },
      render: (_args, value) => [{
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2).slice(0, 12000),
      }],
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await fetchWithRetry(args.url, {
        referer: args.referer,
        maxRetries: 2,
        timeoutMs: args.timeoutMs ?? 15000,
      }, exec.signal);
      try {
        return JSON.parse(result.body);
      } catch {
        return { error: "非 JSON 响应", status: result.status, body: result.body.slice(0, 500) };
      }
    },
    presentCall,
  }));

  ctx.tools.register(defineTool({
    name: "sxs_rate_status",
    description: "查看反爬自适应限流状态（各站点失败计数与退避时间）。",
    parameters: {},
    output: {
      schema: {
        type: "object",
        additionalProperties: true,
        properties: {},
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => true,
    async execute() {
      cleanupRateState();
      const out = {};
      for (const [host, st] of rateState) {
        out[host] = {
          failStreak: st.failStreak,
          nextAllowedInSec: Math.max(0, Math.round((st.nextAllowedAt - Date.now()) / 1000)),
        };
      }
      return out;
    },
  }));
}

// cordis framework required exports
export const inject = ["tools"];
export { apply };
