import { align, type AlignmentGroup } from '../alignment/match.js';
import { DeskError } from '../episode/inputs.js';
import { type Cue, type Utterance } from '../episode/track.js';
import { overlapMillis } from '../episode/time.js';
import { Dictionary } from '../language/dictionary.js';
import { finding, rankFindings, type Finding } from '../language/findings.js';
import type { Input } from '../review/inspection.js';
import {
  intersectRange, mergeBlocks, resolveNotice, unionCoveredMillis,
  type Notice, type RestrictionBlock,
} from './notice.js';

export type Disposition = 'keep' | 'excluded' | 'rebreak' | 'retranslate' | 'blocked';

export const DISPOSITION_LABELS: Record<Disposition, string> = {
  keep: '可保留',
  excluded: '整段禁发',
  rebreak: '需要重新断句',
  retranslate: '有待重译',
  blocked: '文本归属或可播覆盖待证',
};

export interface PlanFragment {
  start: number;
  end: number;
  lines: string[];
  utterances: string[];
}

export interface CutBoundary {
  at: number;
  side: 'start' | 'end';
  restriction: string;
}

export interface PlanItem {
  cue: string;
  bounds: [number, number];
  lines: string[];
  disposition: Disposition;
  label: string;
  scene: string | null;
  utterances: string[];
  groupQuality: number | null;
  anchored: boolean;
  /** 字幕与禁发区间的重叠片段。 */
  ban: { start: number; end: number }[];
  /** 字幕落在可播范围内的片段。 */
  playable: { start: number; end: number }[];
  restrictionIds: string[];
  cuts: CutBoundary[];
  /** 归属无法证明时的具体时段与候选原句。 */
  evidence: {
    interval?: [number, number] | undefined;
    candidates: string[];
    reason?: string;
  };
  /** rebreak 时系统给出的重新断句建议（仅建议，编辑须落为新材料版本）。 */
  proposal?: PlanFragment[];
  reasons: string[];
}

export interface Hole {
  start: number;
  end: number;
  millis: number;
  restrictionIds: string[];
  reasons: string[];
  utterances: string[];
  cues: string[];
}

export interface UtteranceCoverage {
  utterance: string;
  scene: string;
  bounds: [number, number];
  status: 'fully_restricted' | 'partial' | 'playable';
  restricted: { start: number; end: number }[];
  playable: { start: number; end: number }[];
  coveredMillis: number;
  duration: number;
}

export interface CoverageGap {
  utterance: string;
  scene: string;
  bounds: [number, number];
  playable: { start: number; end: number }[];
  missingMillis: number;
}

export interface CutPlan {
  schema: 1;
  notice: { id: string; title?: string; source?: string };
  domain: [number, number];
  blocks: RestrictionBlock[];
  allowed: { start: number; end: number }[];
  holes: Hole[];
  utteranceCoverage: UtteranceCoverage[];
  items: PlanItem[];
  gaps: CoverageGap[];
  summary: Record<Disposition, number> & { ready: boolean };
  ready: boolean;
}

function complement(domain: [number, number], blocks: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  const [ds, de] = domain;
  const result: { start: number; end: number }[] = [];
  let cursor = ds;
  for (const block of blocks) {
    const start = Math.max(ds, block.start);
    const end = Math.min(de, block.end);
    if (end <= start) {
      continue;
    }
    if (start > cursor) {
      result.push({ start: cursor, end: start });
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < de) {
    result.push({ start: cursor, end: de });
  }
  return result;
}

function dispositionCounts(items: readonly PlanItem[]): CutPlan['summary'] {
  const summary: Record<Disposition, number> = {
    keep: 0, excluded: 0, rebreak: 0, retranslate: 0, blocked: 0,
  };
  for (const item of items) {
    summary[item.disposition]++;
  }
  return { ...summary, ready: items.every(item => item.disposition === 'keep') };
}

interface GroupIndex {
  byCue: Map<string, AlignmentGroup>;
  byUtterance: Map<string, AlignmentGroup>;
}

function indexGroups(groups: readonly AlignmentGroup[]): GroupIndex {
  const byCue = new Map<string, AlignmentGroup>();
  const byUtterance = new Map<string, AlignmentGroup>();
  for (const group of groups) {
    for (const cue of group.cues) {
      byCue.set(cue.id, group);
    }
    for (const line of group.utterances) {
      byUtterance.set(line.id, group);
    }
  }
  return { byCue, byUtterance };
}

/**
 * 根据当前审核版本与平台通知计算可播方案。
 * 纯函数：不触碰工作区，不做任何交付。
 */
export function buildPlan(input: Input, notice: Notice): CutPlan {
  const { script, track, profile, anchors } = input;
  if (!script.utterances.length || !track.cues.length) {
    throw new DeskError('empty_material', '剧本与字幕轨均须至少包含一条记录');
  }
  const resolved = resolveNotice(notice, script);
  const blocks = mergeBlocks(resolved);
  const domain: [number, number] = [
    Math.min(script.utterances[0]!.start, track.cues[0]!.start),
    Math.max(script.utterances.at(-1)!.end, track.cues.at(-1)!.end),
  ];
  const clippedBlocks = blocks
    .map(block => ({ block, range: intersectRange(block, { start: domain[0], end: domain[1] }) }))
    .filter((entry): entry is { block: RestrictionBlock; range: { start: number; end: number } } => entry.range !== null)
    .sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end)
    .map(entry => entry.range);
  const allowed = complement(domain, clippedBlocks);

  const groups = align(script.utterances, track.cues, anchors, profile.maxAnchorDrift);
  const groupIndex = indexGroups(groups);
  const utterancesById = new Map(script.utterances.map(line => [line.id, line]));

  // 空洞：每个限制区间与台词/字幕的归属关系。
  const holes: Hole[] = blocks
    .map(block => ({ block, range: intersectRange(block, { start: domain[0], end: domain[1] }) }))
    .filter((entry): entry is { block: RestrictionBlock; range: { start: number; end: number } } => entry.range !== null)
    .map(({ block, range }) => {
      const utteranceIds = script.utterances
        .filter(line => overlapMillis(line, range) > 0)
        .map(line => line.id);
      const cueIds = track.cues
        .filter(cue => overlapMillis(cue, range) > 0)
        .map(cue => cue.id);
      const reasons = block.items.map(item => item.reason).filter((reason): reason is string => !!reason);
      return {
        start: range.start,
        end: range.end,
        millis: range.end - range.start,
        restrictionIds: block.ids,
        reasons: [...new Set(reasons)],
        utterances: utteranceIds,
        cues: cueIds,
      };
    });

  // 原句覆盖：区分“按要求整句无字幕”的空洞与“可播却遗漏”的缺口。
  const utteranceCoverage: UtteranceCoverage[] = script.utterances.map((line): UtteranceCoverage => {
    const restricted = blocks
      .map(block => intersectRange(line, block))
      .filter((range): range is { start: number; end: number } => range !== null);
    const playable = complement([line.start, line.end], restricted);
    const restrictedMillis = restricted.reduce((total, range) => total + range.end - range.start, 0);
    const duration = line.end - line.start;
    const status: UtteranceCoverage['status'] = restrictedMillis >= duration
      ? 'fully_restricted'
      : restrictedMillis === 0
        ? 'playable'
        : 'partial';
    const group = groupIndex.byUtterance.get(line.id);
    const coveredMillis = group
      ? group.cues.reduce((total, cue) => total + overlapMillis(line, cue), 0)
      : 0;
    return {
      utterance: line.id,
      scene: line.scene,
      bounds: [line.start, line.end],
      status,
      restricted,
      playable,
      coveredMillis,
      duration,
    };
  });

  const gaps: CoverageGap[] = [];
  for (const coverage of utteranceCoverage) {
    if (coverage.status === 'fully_restricted') {
      continue;
    }
    const line = utterancesById.get(coverage.utterance)!;
    const group = groupIndex.byUtterance.get(line.id);
    const cueRanges = group?.cues ?? [];
    let missingMillis = 0;
    const missingRanges: { start: number; end: number }[] = [];
    for (const part of coverage.playable) {
      const covered = unionCoveredMillis(part, cueRanges);
      if (covered < part.end - part.start) {
        missingMillis += part.end - part.start - covered;
        missingRanges.push(part);
      }
    }
    if (missingMillis > 0) {
      gaps.push({
        utterance: line.id,
        scene: line.scene,
        bounds: [line.start, line.end],
        playable: missingRanges,
        missingMillis,
      });
    }
  }

  const items: PlanItem[] = track.cues.map(cue => classifyCue(cue, input, blocks, allowed, groupIndex));

  const counts = dispositionCounts(items);
  const ready = counts.blocked === 0 && counts.rebreak === 0 && counts.retranslate === 0 && counts.excluded === 0 && gaps.length === 0;
  return {
    schema: 1,
    notice: {
      id: notice.id,
      ...(notice.title === undefined ? {} : { title: notice.title }),
      ...(notice.source === undefined ? {} : { source: notice.source }),
    },
    domain,
    blocks,
    allowed,
    holes,
    utteranceCoverage,
    items,
    gaps,
    summary: counts,
    ready,
  };
}

function classifyCue(
  cue: Cue,
  input: Input,
  blocks: readonly RestrictionBlock[],
  allowed: readonly { start: number; end: number }[],
  groupIndex: GroupIndex,
): PlanItem {
  const ban = blocks
    .map(block => intersectRange(cue, block))
    .filter((range): range is { start: number; end: number } => range !== null);
  const playable = allowed
    .map(range => intersectRange(cue, range))
    .filter((range): range is { start: number; end: number } => range !== null);
  const group = groupIndex.byCue.get(cue.id);
  const utteranceIds = group?.utterances.map(line => line.id) ?? [];
  const scene = group?.utterances[0]?.scene ?? null;
  const overlappedBlocks = blocks.filter(block => intersectRange(cue, block) !== null);
  const ids = [...new Set(overlappedBlocks.flatMap(block => block.ids))];
  const cuts: CutBoundary[] = [];
  for (const block of overlappedBlocks) {
    if (cue.start < block.start && block.start < cue.end) {
      cuts.push({ at: block.start, side: 'start', restriction: block.ids[0]! });
    }
    if (cue.start < block.end && block.end < cue.end) {
      cuts.push({ at: block.end, side: 'end', restriction: block.ids[0]! });
    }
  }
  const candidates = scriptUtterancesOverlapping(cue, input.script.utterances);
  const base: Omit<PlanItem, 'disposition' | 'label' | 'evidence' | 'reasons'> = {
    cue: cue.id,
    bounds: [cue.start, cue.end],
    lines: cue.lines,
    scene,
    utterances: utteranceIds,
    groupQuality: group ? group.quality : null,
    anchored: group?.anchored ?? false,
    ban,
    playable,
    restrictionIds: ids,
    cuts,
  };

  if (ban.length === 0) {
    return {
      ...base,
      disposition: 'keep',
      label: DISPOSITION_LABELS.keep,
      evidence: { candidates },
      reasons: ['字幕时间与全部平台限制区间无重叠，可按原片时钟保留'],
    };
  }

  if (playable.length === 0) {
    return {
      ...base,
      disposition: 'excluded',
      label: DISPOSITION_LABELS.excluded,
      evidence: { interval: [cue.start, cue.end], candidates },
      reasons: ['整条字幕都落在禁发区间内，应随允许的空洞移除，不得交付'],
    };
  }

  // 存在可播残段：先判断文本归属与覆盖能否证明。
  const unprovenReason = attributionProblem(group, input.profile.minAlignment, cuts.length > 0);
  if (!group || group.utterances.length === 0 || unprovenReason) {
    const interval: [number, number] = ban[0]
      ? [ban[0].start, ban[0].end]
      : [cue.start, cue.end];
    const reason = !group || group.utterances.length === 0
      ? '该字幕没有对齐到任何剧本原句，无法证明禁发部分对应的文字归属'
      : unprovenReason!;
    return {
      ...base,
      disposition: 'blocked',
      label: DISPOSITION_LABELS.blocked,
      evidence: { interval, candidates: [...new Set([...utteranceIds, ...candidates])], reason },
      reasons: [reason, '处理前该时段不得交付'],
    };
  }

  // 归属可证：判断现有译文能否沿原句/行边界干净拆开。
  const split = proposeRebreak(cue, group, blocks, playable);
  if (split) {
    return {
      ...base,
      disposition: 'rebreak',
      label: DISPOSITION_LABELS.rebreak,
      evidence: {
        interval: ban[0] ? [ban[0].start, ban[0].end] : undefined,
        candidates: utteranceIds,
        reason: '限制边界穿过字幕，可按已对齐原句把可播行拆成新字幕块',
      },
      proposal: split.fragments,
      reasons: split.reasons,
    };
  }

  return {
    ...base,
    disposition: 'retranslate',
    label: DISPOSITION_LABELS.retranslate,
    evidence: {
      interval: ban[0] ? [ban[0].start, ban[0].end] : undefined,
      candidates: utteranceIds,
      reason: '可播残段的现有译文与禁发内容共用整句或跨字幕短语，不能直接拆分使用',
    },
    reasons: ['需要按最终可播文字重新断句并重译，完成后以新材料版本重新校审'],
  };
}

function scriptUtterancesOverlapping(cue: Cue, utterances: readonly Utterance[]): string[] {
  return utterances.filter(line => overlapMillis(cue, line) > 0).map(line => line.id);
}

function attributionProblem(group: AlignmentGroup | undefined, minimum: number, midCut: boolean): string | null {
  if (!group) {
    return '字幕缺少对齐记录';
  }
  if (group.utterances.length === 0) {
    return '字幕没有对应原句';
  }
  if (midCut && !group.anchored && group.quality < minimum) {
    return '字幕与原句的时间重合度不足且没有人工锚点，无法确认切口两侧的文字归属';
  }
  return null;
}

interface RebreakProposal {
  fragments: PlanFragment[];
  reasons: string[];
}

/**
 * 当字幕行与对齐原句按顺序一一对应，且受限原句是整句命中时，
 * 可以把可播行拆成建议片段；否则交给重译流程。
 */
function proposeRebreak(
  cue: Cue,
  group: AlignmentGroup,
  blocks: readonly RestrictionBlock[],
  playable: readonly { start: number; end: number }[],
): RebreakProposal | null {
  const lines = cue.lines.map(line => line.replace(/<\/?(?:b|i|u)>/gu, ''));
  const utterances = group.utterances;
  if (lines.length !== utterances.length) {
    return null;
  }
  const perLine = utterances.map((line, index) => {
    const restricted = blocks.some(block => overlapMillis(line, block) >= line.end - line.start);
    const touched = blocks.some(block => overlapMillis(line, block) > 0);
    return { line, index, restricted, touched, text: lines[index]! };
  });
  // 任一对位原句只是部分受限，行级拆分就不可靠。
  if (perLine.some(row => row.touched && !row.restricted)) {
    return null;
  }
  const kept = perLine.filter(row => !row.restricted);
  const removed = perLine.filter(row => row.restricted);
  if (!kept.length || !removed.length) {
    return null;
  }
  // 可播几何片段与保留行按顺序配对；数量不一致时把全部保留行放入首个片段。
  const fragments: PlanFragment[] = [];
  if (playable.length === kept.length) {
    kept.forEach((row, index) => {
      const range = playable[index]!;
      fragments.push({
        start: range.start,
        end: range.end,
        lines: [row.text],
        utterances: [row.line.id],
      });
    });
  } else {
    const first = playable[0]!;
    const last = playable.at(-1)!;
    fragments.push({
      start: first.start,
      end: last.end,
      lines: kept.map(row => row.text),
      utterances: kept.map(row => row.line.id),
    });
  }
  return {
    fragments,
    reasons: [
      '移除整句受限的 ' + removed.map(row => row.line.id).join('、') + ' 对应行',
      '保留 ' + kept.map(row => row.line.id).join('、') + ' 的既有译文，按可播时段重新断句',
    ],
  };
}

/**
 * 方案级审核：三类处理项与覆盖缺口形成问题；
 * 跨字幕术语/可读性证据一律以“最终可播文字”（保留字幕或重断句建议片段）为准。
 */
export function reviewPlan(input: Input, plan: CutPlan): Finding[] {
  const findings: Finding[] = [];
  for (const item of plan.items) {
    const interval = item.evidence.interval;
    if (item.disposition === 'blocked') {
      findings.push(finding({
        code: 'coverage_unproven',
        severity: 'block',
        scene: item.scene,
        cues: [item.cue],
        utterances: item.utterances,
        evidence: {
          ...(interval ? { interval: [interval[0], interval[1]] as [number, number] } : {}),
          candidates: item.evidence.candidates,
          restrictionIds: item.restrictionIds,
          reason: item.evidence.reason ?? item.reasons.join('；'),
        },
        message: '无法证明该时段字幕的文本归属与可播覆盖，处理前该段不能交付',
      }));
    } else if (item.disposition === 'rebreak') {
      findings.push(finding({
        code: 'rebreak_required',
        severity: 'review',
        scene: item.scene,
        cues: [item.cue],
        utterances: item.utterances,
        evidence: {
          cuts: item.cuts.map(cut => ({ at: cut.at, side: cut.side, restriction: cut.restriction })),
          fragments: (item.proposal ?? []).map(fragment => ({
            start: fragment.start, end: fragment.end, lines: fragment.lines, utterances: fragment.utterances,
          })),
        },
        message: '字幕跨越平台限制边界，需要按建议重新断句后导入新材料版本',
      }));
    } else if (item.disposition === 'retranslate') {
      findings.push(finding({
        code: 'retranslate_required',
        severity: 'review',
        scene: item.scene,
        cues: [item.cue],
        utterances: item.utterances,
        evidence: {
          playable: item.playable.map(range => [range.start, range.end] as [number, number]),
          ban: item.ban.map(range => [range.start, range.end] as [number, number]),
        },
        message: '可播残段与禁发内容共用译文，需要按最终可播文字重新断句并翻译',
      }));
    }
  }
  for (const gap of plan.gaps) {
    findings.push(finding({
      code: 'playable_gap',
      severity: 'block',
      scene: gap.scene,
      cues: [],
      utterances: [gap.utterance],
      evidence: {
        bounds: [gap.bounds[0], gap.bounds[1]] as [number, number],
        playable: gap.playable.map(range => [range.start, range.end] as [number, number]),
        missingMillis: gap.missingMillis,
      },
      message: '可播时间段内的原句缺少字幕覆盖，不能按“允许空洞”处理',
    }));
  }

  findings.push(...planTermFindings(input, plan));
  const cueOrder = new Map(input.track.cues.map((cue, index) => [cue.id, index]));
  return rankFindings(findings, cueOrder);
}

/** 以最终可播文字运行场景术语检查；未解决的重译/待证片段不产生术语证据。 */
function planTermFindings(input: Input, plan: CutPlan): Finding[] {
  const dictionary = new Dictionary(
    input.script.locale,
    input.profile,
    new Set(input.script.utterances.map(line => line.scene)),
  );
  const byGroup = new Map<string, PlanItem[]>();
  for (const item of plan.items) {
    const key = item.utterances.join('|') || 'cue:' + item.cue;
    const rows = byGroup.get(key) ?? [];
    rows.push(item);
    byGroup.set(key, rows);
  }
  const result: Finding[] = [];
  for (const rows of byGroup.values()) {
    const syntheticCues: Cue[] = [];
    const originalOf = new Map<string, string>();
    const sourceIds = new Set<string>();
    for (const item of rows) {
      if (item.disposition === 'keep') {
        const id = 'plan-' + item.cue;
        syntheticCues.push({ id, start: item.bounds[0], end: item.bounds[1], lines: item.lines });
        originalOf.set(id, item.cue);
        item.utterances.forEach(id => sourceIds.add(id));
      } else if (item.disposition === 'rebreak' && item.proposal) {
        item.proposal.forEach((fragment, index) => {
          const id = 'plan-' + item.cue + '-' + index;
          syntheticCues.push({ id, start: fragment.start, end: fragment.end, lines: fragment.lines });
          originalOf.set(id, item.cue);
          fragment.utterances.forEach(id => sourceIds.add(id));
        });
      }
    }
    if (!syntheticCues.length) {
      continue;
    }
    const utterances = input.script.utterances.filter(line => sourceIds.has(line.id));
    if (!utterances.length) {
      continue;
    }
    const group: AlignmentGroup = {
      utterances,
      cues: syntheticCues,
      quality: rows[0]?.groupQuality ?? 0,
      anchored: rows[0]?.anchored ?? false,
    };
    for (const issue of dictionary.inspect(group)) {
      const originalCues = [...new Set(issue.cues.map(id => originalOf.get(id) ?? id))];
      const { id: _id, ...rest } = issue;
      void _id;
      result.push(finding({ ...rest, cues: originalCues }));
    }
  }
  return result;
}

/** 交付前的方案闸门：所有当前字幕都必须已是可保留状态，且没有覆盖缺口或待证段。 */
export function assertPlanReady(plan: CutPlan): void {
  if (plan.ready) {
    return;
  }
  const parts: string[] = [];
  if (plan.summary.blocked) {
    parts.push('归属待证 ' + plan.summary.blocked);
  }
  if (plan.summary.rebreak) {
    parts.push('待重新断句 ' + plan.summary.rebreak);
  }
  if (plan.summary.retranslate) {
    parts.push('待重译 ' + plan.summary.retranslate);
  }
  if (plan.summary.excluded) {
    parts.push('仍含整段禁发字幕 ' + plan.summary.excluded);
  }
  if (plan.gaps.length) {
    parts.push('可播覆盖缺口 ' + plan.gaps.length);
  }
  throw new DeskError('delivery_blocked', '可播方案尚未处理完成：' + parts.join('、'));
}

/** 供状态层使用：判断一条修订版问题是否完全落在允许空洞内。 */
export function findingExplainedByHole(
  issue: Finding,
  plan: CutPlan,
): boolean {
  if (issue.code === 'missing_cue') {
    return issue.utterances.length > 0
      && issue.utterances.every(id => plan.utteranceCoverage.find(row => row.utterance === id)?.status === 'fully_restricted');
  }
  if (issue.code === 'unmatched_cue') {
    return issue.cues.length > 0
      && issue.cues.every(id => plan.items.find(item => item.cue === id)?.disposition === 'excluded');
  }
  return false;
}
