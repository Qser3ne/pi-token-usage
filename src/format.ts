import { cacheHitRate } from './query.ts';
import type { TokenUsage, UsageReport } from './types.ts';
export const usageHelp = '用法：/token xh 或 /token xd（x 为正整数，例如 /token 24h、/token 7d）';
export const shortcutHelp = '用法：/token-usage（固定最近 24 小时，不接受参数）；自定义范围请用 /token xh 或 /token xd';
export function formatReport(report: UsageReport): string {
  const number = (n: number) => n.toLocaleString('en-US');
  const date = (n: number) => new Date(n).toLocaleString('zh-CN', { hour12: false, ...(report.remote ? { timeZone: 'Asia/Shanghai' } : {}) });
  const details = (usage: TokenUsage): string[] => {
    const rate = cacheHitRate(usage);
    return [
      `总计：${number(usage.totalTokens)} tokens`,
      `输入：${number(usage.input)}    输出：${number(usage.output)}`,
      `缓存读取：${number(usage.cacheRead)}    缓存写入：${number(usage.cacheWrite)}`,
      `缓存命中率：${rate === undefined ? '—' : (rate * 100).toFixed(2) + '%'}`,
    ];
  };
  const { range, usage } = report;
  const lines = [
    `Token 用量${report.remote ? ' · 全局已上报用量' : ''} · 最近 ${range.amount} ${range.unit === 'h' ? '小时' : '天'} · ${report.scope === 'current-models' ? '当前模型列表' : '所有渠道'}`,
    `范围：${date(range.start)} → ${date(range.end)}（${report.remote ? '北京时间 UTC+8' : '本地时间'}）`,
    ...details(usage),
  ];
  // Old durable reports lack model grouping; never treat providers as models.
  if (report.models?.length) {
    lines.push('', '按模型统计');
    for (const group of report.models) {
      lines.push('', `模型：${group.provider ?? '未知渠道'}/${group.model ?? '未知模型'}`, ...details(group.usage));
    }
  }
  if (report.remote) {
    const labels: Record<string,string> = { 'source-incomplete':'来源缺失或协调不完整', 'boundary-uncertain':'接入边界无法证明，已排除不确定汇总',
      'clock-skew':'设备时钟偏差超过 5 分钟', 'upload-pending':'仍有待确认上报' };
    const safe = (s:string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu,'�');
    lines.push('', '全局覆盖 · 生成于 ' + date(report.remote.generatedAt));
    for (const device of report.remote.devices) lines.push('设备 ' + safe(device.name ?? device.deviceId.slice(0,8)) +
      ' · 最近上报：' + (device.lastUploaded === undefined ? '尚无' : date(device.lastUploaded)));
    if (report.remote.diagnostics.length || report.warnings.length) {
      lines.push('覆盖诊断：' + [...new Set(report.remote.diagnostics.map(code => labels[code] ?? '统计覆盖不完整'))].join('；'));
      if (report.warnings.length) lines.push('部分子代理证据缺失或存在累计回退，统计可能是下界');
    }
  }
  return lines.join('\n');
}
