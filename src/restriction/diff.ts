import type { Finding } from '../language/findings.js';
import type { CutPlan, PlanItem } from './plan.js';

export interface RestoredText {
  cue: string;
  scene: string | null;
  beforeLines: string[];
  afterLines: string[];
  addedLines: string[];
  afterBounds: [number, number];
  utterances: string[];
  afterDisposition: PlanItem['disposition'];
}

export interface PlanDiff {
  from: string;
  to: string;
  /** 放开后不再存在的禁发合并区间。 */
  removedBlocks: { start: number; end: number; ids: string[] }[];
  /** 新增的可播时间段。 */
  addedAllowed: { start: number; end: number }[];
  /** 重新回到可播范围的字幕文字。 */
  restored: RestoredText[];
  /** 这次新增/消失的审核项（按问题指纹）。 */
  findingsAdded: Finding[];
  findingsRemoved: Finding[];
  summary: {
    removedBlocks: number;
    addedAllowedMillis: number;
    restoredCues: number;
    addedTextLines: number;
    findingsAdded: number;
    findingsRemoved: number;
    beforeReady: boolean;
    afterReady: boolean;
  };
}

const rangeKey = (range: { start: number; end: number }): string => range.start + ':' + range.end;

/** 求 after 中未被 before 覆盖的时段（精确到几何片段）。 */
function subtractRanges(
  after: readonly { start: number; end: number }[],
  before: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  const result: { start: number; end: number }[] = [];
  for (const range of after) {
    let pieces: { start: number; end: number }[] = [range];
    for (const blocker of before) {
      const next: { start: number; end: number }[] = [];
      for (const piece of pieces) {
        if (blocker.end <= piece.start || blocker.start >= piece.end) {
          next.push(piece);
          continue;
        }
        if (blocker.start > piece.start) {
          next.push({ start: piece.start, end: Math.min(piece.end, blocker.start) });
        }
        if (blocker.end < piece.end) {
          next.push({ start: Math.max(piece.start, blocker.end), end: piece.end });
        }
      }
      pieces = next;
    }
    result.push(...pieces.filter(piece => piece.end > piece.start));
  }
  return result.sort((a, b) => a.start - b.start || a.end - b.end);
}

function deliverableLines(item: PlanItem | undefined): string[] {
  if (!item) {
    return [];
  }
  if (item.disposition === 'keep') {
    return item.lines;
  }
  if (item.disposition === 'rebreak' && item.proposal) {
    return item.proposal.flatMap(fragment => fragment.lines);
  }
  return [];
}

/**
 * 对比两份可播方案：平台放开限制后，看清新增了哪些可播时段、
 * 哪些字幕文字重新可用，以及由此新增的审核项。
 */
export function diffPlans(
  before: CutPlan,
  after: CutPlan,
  beforeFindings: readonly Finding[] = [],
  afterFindings: readonly Finding[] = [],
): PlanDiff {
  const beforeBlocks = new Map(before.blocks.map(block => [rangeKey(block), block]));
  const afterBlocks = new Map(after.blocks.map(block => [rangeKey(block), block]));
  const removedBlocks = [...before.blocks]
    .filter(block => !afterBlocks.has(rangeKey(block)))
    .map(block => ({ start: block.start, end: block.end, ids: block.ids }));

  const addedAllowed = subtractRanges(after.allowed, before.allowed);

  const beforeItems = new Map(before.items.map(item => [item.cue, item]));
  const restored: RestoredText[] = [];
  for (const afterItem of after.items) {
    const beforeItem = beforeItems.get(afterItem.cue);
    const beforeLines = deliverableLines(beforeItem);
    const afterLines = deliverableLines(afterItem);
    const addedLines = afterLines.filter(line => !beforeLines.includes(line));
    const becamePlayable = !beforeItem
      || beforeItem.disposition !== 'keep'
      || addedLines.length > 0
      || (beforeItem && beforeItem.bounds[0] !== afterItem.bounds[0]);
    if (becamePlayable && (addedLines.length || !beforeItem || afterItem.disposition === 'keep')) {
      restored.push({
        cue: afterItem.cue,
        scene: afterItem.scene,
        beforeLines,
        afterLines,
        addedLines: addedLines.length ? addedLines : afterLines,
        afterBounds: afterItem.bounds,
        utterances: afterItem.utterances,
        afterDisposition: afterItem.disposition,
      });
    }
  }

  const beforeFindingsById = new Map(beforeFindings.map(issue => [issue.id, issue]));
  const afterFindingsById = new Map(afterFindings.map(issue => [issue.id, issue]));
  const findingsAdded = afterFindings.filter(issue => !beforeFindingsById.has(issue.id));
  const findingsRemoved = beforeFindings.filter(issue => !afterFindingsById.has(issue.id));

  return {
    from: before.notice.id,
    to: after.notice.id,
    removedBlocks,
    addedAllowed,
    restored,
    findingsAdded,
    findingsRemoved,
    summary: {
      removedBlocks: removedBlocks.length,
      addedAllowedMillis: addedAllowed.reduce((total, range) => total + range.end - range.start, 0),
      restoredCues: restored.length,
      addedTextLines: restored.reduce((total, row) => total + row.addedLines.length, 0),
      findingsAdded: findingsAdded.length,
      findingsRemoved: findingsRemoved.length,
      beforeReady: before.ready,
      afterReady: after.ready,
    },
  };
}
