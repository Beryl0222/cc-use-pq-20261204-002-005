import { DeskError, fields } from '../episode/inputs.js';
import type { Cue } from '../episode/track.js';
import type { Manifest } from '../delivery/bundle.js';
import { intersectRange, unionCoveredMillis } from './notice.js';
import type { CutPlan, Disposition } from './plan.js';

export interface VerifiedPlan {
  notice: string;
  allowedRanges: number;
  holes: number;
  items: number;
  dispositions: Record<Disposition, number>;
}

export interface PlanWrapper {
  schema: number;
  episode: string;
  locale: string;
  revision: string;
  delivery: string;
  notice: string;
  plan: CutPlan;
}

export function parsePlanArtifact(content: string): PlanWrapper {
  let value: unknown;
  try {
    value = JSON.parse(content) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('release_plan_json', '可播范围清单不是合法 JSON');
    }
    throw error;
  }
  const row = fields(value, '可播范围清单');
  const plan = fields(row.plan, '可播方案') as unknown as CutPlan;
  if (plan.schema !== 1 || !Array.isArray(plan.allowed) || !Array.isArray(plan.blocks)
      || !Array.isArray(plan.items) || !Array.isArray(plan.holes)) {
    throw new DeskError('release_plan_schema', '可播范围清单结构不受支持');
  }
  return {
    schema: row.schema as number,
    episode: String(row.episode ?? ''),
    locale: String(row.locale ?? ''),
    revision: String(row.revision ?? ''),
    delivery: String(row.delivery ?? ''),
    notice: String(row.notice ?? ''),
    plan,
  };
}

/**
 * 接收端复核：交付字幕的每一条都必须落在原先确定的可播时段内，
 * 且与禁发区间零重叠；方案本身必须是处理完成的 ready 状态。
 */
export function checkPlanArtifact(wrapper: PlanWrapper, cues: readonly Cue[], manifest: Manifest): VerifiedPlan {
  if (wrapper.schema !== 1) {
    throw new DeskError('release_plan_schema', '不支持此可播范围清单版本');
  }
  if (wrapper.delivery !== manifest.delivery || wrapper.revision !== manifest.revision
      || wrapper.episode !== manifest.episode || wrapper.locale !== manifest.locale) {
    throw new DeskError('release_plan_identity', '可播范围清单与发行清单的集号、版本或交付标识不符');
  }
  const plan = wrapper.plan;
  if (!plan.ready) {
    throw new DeskError('release_plan_ready', '交付的可播方案仍有未处理段，不能按已审核片段接收');
  }
  const itemById = new Map(plan.items.map(item => [item.cue, item]));
  for (const cue of cues) {
    const item = itemById.get(cue.id);
    if (!item) {
      throw new DeskError('release_plan_cue', '交付字幕 ' + cue.id + ' 不在原可播方案的字幕清单中');
    }
    const duration = cue.end - cue.start;
    const covered = unionCoveredMillis({ start: cue.start, end: cue.end }, plan.allowed);
    if (covered !== duration) {
      throw new DeskError('release_plan_coverage', '字幕 ' + cue.id + ' 超出已核定的可播时间段');
    }
    for (const block of plan.blocks) {
      if (intersectRange(cue, block) !== null) {
        throw new DeskError('release_plan_restricted', '字幕 ' + cue.id + ' 仍覆盖平台禁发时段 ' + block.start + '-' + block.end);
      }
    }
    if (item.bounds[0] !== cue.start || item.bounds[1] !== cue.end) {
      throw new DeskError('release_plan_timing', '字幕 ' + cue.id + ' 的时间与原确定范围不一致');
    }
  }
  const dispositions = { keep: 0, excluded: 0, rebreak: 0, retranslate: 0, blocked: 0 } as Record<Disposition, number>;
  for (const item of plan.items) {
    dispositions[item.disposition]++;
  }
  return {
    notice: wrapper.notice,
    allowedRanges: plan.allowed.length,
    holes: plan.holes.length,
    items: plan.items.length,
    dispositions,
  };
}
