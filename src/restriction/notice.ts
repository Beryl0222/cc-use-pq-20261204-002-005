import {
  DeskError, exactKeys, fields, identifier, integer, list, text, unique,
} from '../episode/inputs.js';
import { MAX_TIME } from '../episode/time.js';
import type { Script, Utterance } from '../episode/track.js';

/**
 * 平台下架通知中的一条限制。
 *
 * 限制既可以以原句为单位（只给 `utterance`，时段取该台词的原片时钟），
 * 也可以直接给出毫秒区间（`start`/`end`），区间允许从一个字幕中间开始或结束。
 */
export interface NoticeItem {
  id: string;
  start?: number;
  end?: number;
  utterance?: string;
  reason?: string;
}

export interface Notice {
  id: string;
  title?: string;
  source?: string;
  items: NoticeItem[];
}

/** 绑定到剧本后，每条限制都有了确定的原片时钟区间。 */
export interface ResolvedItem {
  id: string;
  start: number;
  end: number;
  mode: 'utterance' | 'interval' | 'utterance-interval';
  utterance?: string;
  reason?: string;
}

export interface RestrictionBlock {
  start: number;
  end: number;
  ids: string[];
  items: ResolvedItem[];
}

function optionalText(value: unknown, path: string, max = 200): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return text(value, path, max);
}

/** 读取平台通知：接受通知对象，也接受裸的限制条目数组；空条目表示全部放开。 */
export function readNotice(value: unknown): Notice {
  if (Array.isArray(value)) {
    const items = readItems(value, '平台限制');
    return { id: 'platform-notice', items };
  }
  const data = fields(value, '平台限制通知');
  exactKeys(data, ['id', 'title', 'source', 'items', 'ranges', 'blocks', 'restrictions'], '平台限制通知');
  const rawItems = data.items ?? data.ranges ?? data.blocks ?? data.restrictions ?? [];
  const items = readItems(rawItems, '平台限制条目');
  const id = data.id === undefined ? 'platform-notice' : identifier(data.id, '通知标识');
  const title = optionalText(data.title, '通知标题', 300);
  const source = optionalText(data.source, '通知来源', 200);
  return {
    id,
    items,
    ...(title === undefined ? {} : { title }),
    ...(source === undefined ? {} : { source }),
  };
}

function readItems(value: unknown, path: string): NoticeItem[] {
  const rows = list(value, path, 500, 0).map((entry, index): NoticeItem => {
    const label = '限制条目 ' + (index + 1);
    const row = fields(entry, label);
    exactKeys(row, ['id', 'start', 'end', 'utterance', 'reason', 'label'], label);
    const hasTimes = row.start !== undefined || row.end !== undefined;
    const hasUtterance = row.utterance !== undefined;
    if (!hasTimes && !hasUtterance) {
      throw new DeskError('notice_item', label + ' 须给出原句标识或起止时间');
    }
    if (hasTimes !== (row.start !== undefined && row.end !== undefined)) {
      throw new DeskError('notice_item', label + ' 的起止时间须同时提供');
    }
    let start: number | undefined;
    let end: number | undefined;
    if (hasTimes) {
      start = integer(row.start, 0, MAX_TIME, label + ' 起点');
      end = integer(row.end, start + 1, MAX_TIME, label + ' 终点');
    }
    const utterance = hasUtterance ? identifier(row.utterance, label + ' 原句') : undefined;
    const reason = optionalText(row.reason ?? row.label, label + ' 原因');
    const id = row.id === undefined ? 'item-' + (index + 1) : identifier(row.id, label + ' 标识');
    return {
      id,
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      ...(utterance === undefined ? {} : { utterance }),
      ...(reason === undefined ? {} : { reason }),
    };
  });
  unique(rows, item => item.id, '限制条目');
  return rows;
}

/** 把通知条目绑定到剧本台词，得到每条限制的有效区间。 */
export function resolveNotice(notice: Notice, script: Script): ResolvedItem[] {
  const lines = new Map<string, Utterance>(script.utterances.map(line => [line.id, line]));
  return notice.items.map((item): ResolvedItem => {
    const line = item.utterance === undefined ? undefined : lines.get(item.utterance);
    if (item.utterance !== undefined && !line) {
      throw new DeskError('notice_utterance', '限制条目 ' + item.id + ' 引用的原句不存在 ' + item.utterance);
    }
    if (item.start !== undefined && item.end !== undefined) {
      return {
        id: item.id,
        start: item.start,
        end: item.end,
        mode: line ? 'utterance-interval' : 'interval',
        ...(item.utterance === undefined ? {} : { utterance: item.utterance }),
        ...(item.reason === undefined ? {} : { reason: item.reason }),
      };
    }
    if (!line) {
      throw new DeskError('notice_item', '限制条目 ' + item.id + ' 缺少可用的时间区间');
    }
    return {
      id: item.id,
      start: line.start,
      end: line.end,
      mode: 'utterance',
      utterance: line.id,
      ...(item.reason === undefined ? {} : { reason: item.reason }),
    };
  });
}

/** 合并相交或首尾相接的限制区间，保留全部条目出处。 */
export function mergeBlocks(items: readonly ResolvedItem[]): RestrictionBlock[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id, 'en'));
  const blocks: RestrictionBlock[] = [];
  for (const item of sorted) {
    const last = blocks.at(-1);
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
      last.ids.push(item.id);
      last.items.push(item);
    } else {
      blocks.push({ start: item.start, end: item.end, ids: [item.id], items: [item] });
    }
  }
  return blocks;
}

/** 求两个半开区间的正长度交集；端点相接不算重叠。 */
export function intersectRange(
  a: { start: number; end: number },
  b: { start: number; end: number },
): { start: number; end: number } | null {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return end > start ? { start, end } : null;
}

export function unionCoveredMillis(interval: { start: number; end: number }, ranges: readonly { start: number; end: number }[]): number {
  let total = 0;
  for (const range of ranges) {
    const hit = intersectRange(interval, range);
    if (hit) {
      total += hit.end - hit.start;
    }
  }
  return total;
}
