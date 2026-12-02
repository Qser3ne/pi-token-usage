import { SnapshotCache } from './cache.ts';
import { aggregate, modelKey } from './query.ts';
import { scanUsage } from './scanner.ts';
import { reconcileSubagents } from './subagents.ts';
import type { ModelIdentity, TimeRange, UsageReport } from './types.ts';

export async function collectUsage(options: { roots: string[]; cacheDir: string; range: TimeRange; memoryCache?: SnapshotCache; allowedModels?: readonly ModelIdentity[] }): Promise<UsageReport> {
  const scan = await scanUsage(options);
  const reconciled = reconcileSubagents(scan.records.filter(r => r.timestamp <= options.range.end), scan.available);
  const allowed = options.allowedModels === undefined ? undefined : new Set(options.allowedModels.map(model => modelKey(model.provider, model.id)));
  const selected = allowed === undefined ? reconciled.records : reconciled.records.filter(record =>
    record.provider !== undefined && record.model !== undefined && allowed.has(modelKey(record.provider, record.model)));
  const report = aggregate(selected, options.range, [...scan.warnings, ...reconciled.warnings]);
  if (allowed !== undefined) report.scope = 'current-models';
  return report;
}
