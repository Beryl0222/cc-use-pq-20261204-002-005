// 平台限制与可播时段方案的公共入口。
export {
  readNotice,
  resolveNotice,
  mergeBlocks,
  intersectRange,
  unionCoveredMillis,
} from './notice.js';
export type {
  Notice,
  NoticeItem,
  ResolvedItem,
  RestrictionBlock,
} from './notice.js';

export {
  buildPlan,
  reviewPlan,
  assertPlanReady,
  findingExplainedByHole,
  DISPOSITION_LABELS,
} from './plan.js';
export type {
  CutPlan,
  PlanItem,
  PlanFragment,
  CutBoundary,
  Disposition,
  Hole,
  UtteranceCoverage,
  CoverageGap,
} from './plan.js';

export { diffPlans } from './diff.js';
export type { PlanDiff, RestoredText } from './diff.js';

export { planView, resolveNoticeForState } from './service.js';

export { parsePlanArtifact, checkPlanArtifact } from './verify-plan.js';
export type { PlanWrapper, VerifiedPlan } from './verify-plan.js';

// 语义别名，便于按领域词汇引用。
export { buildPlan as buildCutPlan } from './plan.js';
export { readNotice as readRestrictionNotice } from './notice.js';
export { diffPlans as diffCutPlans } from './diff.js';
export { reviewPlan as reviewCutPlan } from './plan.js';
