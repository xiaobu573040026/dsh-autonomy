// 发布脚本的可测零件（第 28 轮从 release.mjs 里抽出来）。
//
// 为什么要抽：第 9 步（快照分支）的 push 失败时，报出来的原因是
//   warning: Ignoring unavailable SSL backend 'openssl'; using 'schannel' instead
// —— 那是噪声不是原因，真错误被盖住了（2026-12-01 v0.3.39 实测）。
// 修法是「只取真实错误行」，但这段逻辑如果还埋在 release.mjs 里就只能靠字符串匹配去测，
// 抽成模块后才能真的喂一个带 warning 的错误对象进去，看它吐出来的到底是不是真原因。
import { execFileSync } from "node:child_process";

// push 的全部 git 配置参数只有这一份。
// 为什么固定 sslBackend=schannel：Windows 自带 git 没有 openssl 后端，写 openssl 会被忽略并打印 warning。
export const PUSH_CFGS = ["-c", "http.version=HTTP/1.1", "-c", "http.postBuffer=524288000", "-c", "http.sslBackend=schannel"];

/**
 * 从一个错误对象里取出「真正的原因」。
 * 规则：带 error/fatal/failed/cannot/refused/timeout/denied 字样的行才算；
 * SSL 后端那条 warning 不算（它是每次都出现的噪声，不是失败原因）。
 */
export function realError(e) {
  const text = String(e?.stderr ?? e?.stdout ?? e?.message ?? "");
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const errs = lines.filter(
    (l) => /error|fatal|failed|cannot|refused|timeout|denied/i.test(l) && !/Ignoring unavailable SSL backend/i.test(l),
  );
  return errs[0] ?? lines[lines.length - 1] ?? String(e?.message ?? e);
}

/**
 * 推若干 refspec，失败自动重试（网络抖动见 A-077）。
 * 返回 { ok, attempts } 或 { ok:false, reason, attempts } —— reason 一定是真原因。
 */
export function pushRef(authUrl, refspecs, { attempts = 5, cwd = process.cwd(), sleep, exec } = {}) {
  const base = [...PUSH_CFGS, "push"];
  const nap = sleep ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  // exec 可注入：测试里换成假执行器，就能验证重试与错误提取，而不会真往 GitHub 推。
  const runner = exec ?? ((cmd, args, opts) => execFileSync(cmd, args, opts));
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      runner("git", [...base, authUrl, ...refspecs], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, attempts: attempt };
    } catch (e) {
      last = e;
      console.log(`  push 第 ${attempt} 次失败：${realError(e)}`);
      if (attempt < attempts) nap(attempt * 3000);
    }
  }
  return { ok: false, reason: realError(last), attempts };
}
