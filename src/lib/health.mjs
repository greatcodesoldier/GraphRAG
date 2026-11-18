/**
 * 图谱体检（方案 §8.4，建议每月跑一次）
 * 只输出"该做什么"，不做自动修复——自动修复图谱比不修复更危险。
 */
import { healthCheck } from './graph.mjs';
import { color, log, table } from './util.mjs';

export function healthReport(v) {
  return healthCheck(v);
}

export function printHealth(r, { json = false } = {}) {
  if (json) return log(JSON.stringify(r, null, 2));
  const s = r.stats;
  log(color.bold('图谱体检'));
  log(`  实体 ${s.activeEntities}（已合并 ${s.merged}）· 边 ${s.edges} · 证据 ${s.evidence}`);
  log(`  孤儿率 ${(s.orphanRate * 100).toFixed(1)}%（目标 ≤20%）· RELATED_TO 占比 ${(s.relatedRatio * 100).toFixed(1)}%（目标 ≤15%）`);
  log(`  单证据边 ${s.singleEvidence} · 无边证据 ${s.edgesWithoutEvidence}（目标 0）· 跨域边 ${s.crossDomain}`);
  if (s.byType.length) {
    log('');
    log(
      table(
        s.byType.map((t) => ({ 实体类型: t.type, 数量: t.c })),
      ),
    );
  }
  log('');
  if (!r.findings.length) {
    log(color.green('✓ 没有发现问题'));
    return;
  }
  for (const f of r.findings) {
    const mark = f.level === 'error' ? color.red('✗') : f.level === 'warn' ? color.yellow('⚠') : color.cyan('·');
    log(`${mark} ${color.bold(f.title)}  ${f.detail}`);
    if (f.advice) log(color.dim(`    → ${f.advice}`));
  }
}