import { sha } from '../episode/inputs.js';

export type Severity = 'block' | 'review';
export type FindingCode =
  | 'missing_cue'
  | 'unmatched_cue'
  | 'weak_alignment'
  | 'too_many_lines'
  | 'line_too_wide'
  | 'fast_reading'
  | 'short_visibility'
  | 'long_visibility'
  | 'missing_term'
  | 'forbidden_term'
  | 'coverage_unproven'
  | 'rebreak_required'
  | 'retranslate_required'
  | 'playable_gap';

/** 审核证据允许嵌套的结构化数据（时间对、断句建议、切口等）。 */
export type EvidenceValue =
  | string
  | number
  | boolean
  | null
  | EvidenceValue[]
  | { [key: string]: EvidenceValue };

export interface FindingInput {
  code: FindingCode;
  severity: Severity;
  scene: string | null;
  cues: string[];
  utterances: string[];
  evidence: Record<string, EvidenceValue>;
  message: string;
}

export interface Finding extends FindingInput {
  id: string;
}

export function finding(input: FindingInput): Finding {
  const { message: _message, ...evidence } = input;
  return {
    ...input,
    id: sha(evidence),
  };
}

export function rankFindings(rows: Finding[], cues: ReadonlyMap<string, number>): Finding[] {
  const order = (value: Finding): number => cues.get(value.cues[0] ?? '') ?? Number.MAX_SAFE_INTEGER;
  return rows.sort((a, b) => order(a) - order(b) || a.code.localeCompare(b.code, 'en') || a.id.localeCompare(b.id, 'en'));
}
