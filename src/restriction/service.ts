import { DeskError } from '../episode/inputs.js';
import type { Finding } from '../language/findings.js';
import { current, type DeskState } from '../review/state.js';
import { buildPlan, reviewPlan, type CutPlan } from './plan.js';
import type { Notice } from './notice.js';

/** 按标识选择通知；缺省取当前激活通知，其次最新一条，最后回退到材料内嵌通知。 */
export function resolveNoticeForState(state: DeskState, noticeId?: string): Notice {
  if (noticeId !== undefined) {
    const explicit = state.notices.find(notice => notice.id === noticeId);
    if (explicit) {
      return explicit;
    }
    const embedded = current(state).input.notice;
    if (embedded && embedded.id === noticeId) {
      return embedded;
    }
    throw new DeskError('notice_missing', '工作区中找不到平台限制通知 ' + noticeId);
  }
  const active = state.notices.find(notice => notice.id === state.activeNotice)
    ?? state.notices.at(-1);
  if (active) {
    return active;
  }
  const embedded = current(state).input.notice;
  if (embedded) {
    return embedded;
  }
  throw new DeskError('notice_missing', '工作区还没有平台限制通知，请先提交 notice 操作或在材料中提供 restrictions');
}

export interface PlanView {
  generation: string | null;
  revision: string;
  notice: Notice;
  plan: CutPlan;
  findings: Finding[];
}

export function planView(state: DeskState, noticeId?: string): PlanView {
  const version = current(state);
  const notice = resolveNoticeForState(state, noticeId);
  const plan = buildPlan(version.input, notice);
  return {
    generation: state.generation,
    revision: version.id,
    notice,
    plan,
    findings: reviewPlan(version.input, plan),
  };
}
