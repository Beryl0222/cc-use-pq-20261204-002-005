import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundle, materialize } from '../dist/delivery/bundle.js';
import { verifyBundle } from '../dist/delivery/verify.js';
import { parseSrt } from '../dist/episode/track.js';
import { current, readRequest } from '../dist/review/state.js';
import { parseInput } from '../dist/review/inspection.js';
import { Journal } from '../dist/storage/journal.js';
import { readNotice } from '../dist/restriction/notice.js';
import { buildPlan, reviewPlan } from '../dist/restriction/plan.js';
import { diffPlans } from '../dist/restriction/diff.js';
import { checkPlanArtifact, parsePlanArtifact } from '../dist/restriction/verify-plan.js';
import { sample, submit } from './support.mjs';

const N1 = {
  id: 'platform-20261204-001',
  source: 'market-platform',
  items: [
    { id: 'ban-u1', utterance: 'u1', reason: '暂时下架码头赠铃台词' },
    { id: 'ban-inn-mid', start: 6000, end: 6400, reason: '客栈中段镜头限制' },
  ],
};

const FRAGMENT_BODY = [
  '1', '00:00:02,650 --> 00:00:04,000', 'Wait here.', '',
  '2', '00:00:05,000 --> 00:00:06,000', 'The inn uses', '',
  '3', '00:00:06,400 --> 00:00:07,400', 'the waybell.', '',
  '4', '00:00:08,000 --> 00:00:09,200', 'Keep quiet.', '',
].join('\n');

function planOn(data = sample(), notice = N1) {
  const input = parseInput(data);
  const noticeObject = readNotice(notice);
  const plan = buildPlan(input, noticeObject);
  return { input, notice: noticeObject, plan, findings: reviewPlan(input, plan) };
}

function scratch(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'caption-' + name + '-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('notice accepts sentence units and mid-subtitle intervals and validates references', () => {
  const notice = readNotice([{ id: 'a', utterance: 'u1' }, { id: 'b', start: 1000, end: 2600 }]);
  assert.equal(notice.id, 'platform-notice');
  assert.equal(notice.items.length, 2);
  assert.throws(() => readNotice({ id: 'x', items: [{ id: 'r' }] }), { code: 'notice_item' });
  assert.throws(() => readNotice({ id: 'x', items: [{ id: 'r', start: 100 }] }), { code: 'notice_item' });
  // 通知本身不绑定剧本；引用不存在的原句在计算方案时才报错。
  const dangling = readNotice({ id: 'x', items: [{ id: 'r', utterance: 'u9' }] });
  assert.equal(dangling.items[0].utterance, 'u9');
  assert.throws(
    () => buildPlan(parseInput(sample()), dangling),
    { code: 'notice_utterance' },
  );
  const lifted = readNotice({ id: 'lift', items: [] });
  assert.equal(lifted.items.length, 0);
});

test('plan computes playable ranges, allowed holes and the three handling buckets', () => {
  const { plan, findings } = planOn();
  assert.deepEqual(plan.domain, [1000, 9200]);
  assert.deepEqual(plan.allowed, [{ start: 2600, end: 6000 }, { start: 6400, end: 9200 }]);
  assert.deepEqual(plan.holes.map(h => ({ start: h.start, end: h.end, u: h.utterances, c: h.cues })), [
    { start: 1000, end: 2600, u: ['u1'], c: ['1'] },
    { start: 6000, end: 6400, u: ['u3'], c: ['2', '3'] },
  ]);
  assert.deepEqual(plan.summary, { keep: 1, excluded: 0, rebreak: 1, retranslate: 2, blocked: 0, ready: false });
  const cue1 = plan.items.find(item => item.cue === '1');
  assert.equal(cue1.disposition, 'rebreak');
  assert.equal(cue1.label, '需要重新断句');
  assert.deepEqual(cue1.utterances, ['u1', 'u2']);
  assert.deepEqual(cue1.proposal, [{
    start: 2600, end: 4000, lines: ['Wait here.'], utterances: ['u2'],
  }]);
  assert.equal(plan.items.find(item => item.cue === '2').disposition, 'retranslate');
  assert.equal(plan.items.find(item => item.cue === '3').disposition, 'retranslate');
  assert.equal(plan.items.find(item => item.cue === '4').disposition, 'keep');
  assert.deepEqual(plan.gaps, []);
  assert.ok(findings.some(f => f.code === 'rebreak_required' && f.cues.includes('1')));
  assert.equal(findings.filter(f => f.code === 'retranslate_required').length, 2);
  // 重断句建议只携带可保留的 u2 文字，不产生被删 u1 的术语证据。
  assert.equal(findings.some(f => f.code === 'missing_term' && f.cues.includes('1')), false);
});

test('unprovable attribution names the exact interval and original sentence and blocks delivery', t => {
  const root = scratch(t, 'restrict-weak');
  const store = new Journal(join(root, 'workspace'), 'river-04', 'en', true);
  const weak = sample();
  weak.anchors = [];
  weak.track.body = weak.track.body.replace(
    '00:00:08,000 --> 00:00:09,200\nKeep quiet.',
    '00:00:09,000 --> 00:00:10,000\nKeep quiet.',
  );
  submit(store, 'import-weak', { kind: 'replace', data: weak });
  const notice = readNotice({ id: 'n-weak', items: [{ id: 'cut', start: 9050, end: 9150 }] });
  submit(store, 'notice-weak', { kind: 'notice', notice });
  const state = store.load();
  const plan = buildPlan(current(state).input, notice);
  const cue4 = plan.items.find(item => item.cue === '4');
  assert.equal(cue4.disposition, 'blocked');
  assert.deepEqual(cue4.evidence.interval, [9050, 9150]);
  assert.ok(cue4.evidence.candidates.includes('u4'));
  assert.equal(plan.ready, false);
  const reviewed = reviewPlan(current(state).input, plan);
  const blocker = reviewed.find(f => f.code === 'coverage_unproven');
  assert.equal(blocker.severity, 'block');
  assert.deepEqual(blocker.evidence.interval, [9050, 9150]);
  assert.throws(
    () => submit(store, 'deliver-weak', { kind: 'deliver', format: 'srt', notice: 'n-weak' }),
    { code: 'delivery_blocked' },
  );
  assert.equal(store.load().deliveries.length, 0);
});

test('sentence-unit takedown of a shared block drives a fragment revision and a verifiable scoped delivery', t => {
  const root = scratch(t, 'fragment');
  const store = new Journal(join(root, 'workspace'), 'river-04', 'en', true);
  submit(store, 'import', { kind: 'replace', data: sample() });
  const notice = readNotice(N1);
  submit(store, 'notice-1', { kind: 'notice', notice });

  assert.throws(
    () => submit(store, 'deliver-early', { kind: 'deliver', format: 'vtt', notice: N1.id }),
    { code: 'delivery_blocked' },
  );

  const fragment = sample();
  fragment.track.body = FRAGMENT_BODY;
  const edited = submit(store, 'fragment-edit', { kind: 'replace', data: fragment });
  const afterEdit = store.load();
  const readyPlan = buildPlan(current(afterEdit).input, notice);
  assert.equal(readyPlan.ready, true);
  assert.deepEqual(readyPlan.summary, { keep: 4, excluded: 0, rebreak: 0, retranslate: 0, blocked: 0, ready: true });
  assert.ok(current(afterEdit).inspection.findings.some(f => f.code === 'missing_cue' && f.utterances.includes('u1')));

  const deliverRequest = {
    request: 'publish-fragments',
    expected: edited.receipt.generation,
    operation: { kind: 'deliver', format: 'vtt', notice: N1.id },
  };
  const first = store.commit(readRequest(deliverRequest));
  assert.ok(first.receipt.delivery);
  const replay = store.commit(readRequest(deliverRequest));
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.receipt, first.receipt);

  const state = store.load();
  const artifact = bundle(state, first.receipt.delivery);
  assert.ok(artifact.files.has('plan.json'));
  assert.deepEqual(
    Object.keys(artifact.manifest.files).sort(),
    ['inspection.json', 'plan.json', 'subtitles.vtt'],
  );
  const subtitles = artifact.files.get('subtitles.vtt');
  assert.ok(!subtitles.includes('silver bell'), '被限文字不得出现在发给平台的字幕中');
  assert.ok(subtitles.includes('Wait here.'));
  const path = materialize(join(root, 'exports'), artifact);
  const received = verifyBundle(path);
  assert.equal(received.cues, 4);
  assert.equal(received.plan?.notice, N1.id);
  assert.equal(received.plan?.holes, 2);
  assert.deepEqual(received.plan?.dispositions, { keep: 4, excluded: 0, rebreak: 0, retranslate: 0, blocked: 0 });
  assert.throws(() => verifyBundle(path, '0'.repeat(64)), { code: 'release_manifest_hash' });
});

test('receiving side rejects subtitles or ranges that violate the recorded plan', t => {
  const root = scratch(t, 'plan-verify');
  const store = new Journal(join(root, 'workspace'), 'river-04', 'en', true);
  submit(store, 'import', { kind: 'replace', data: sample() });
  submit(store, 'notice-1', { kind: 'notice', notice: readNotice(N1) });
  const fragment = sample();
  fragment.track.body = FRAGMENT_BODY;
  submit(store, 'fragment-edit', { kind: 'replace', data: fragment });
  const released = submit(store, 'publish', { kind: 'deliver', format: 'srt', notice: N1.id });
  const artifact = bundle(store.load(), released.receipt.delivery);
  materialize(join(root, 'exports'), artifact);
  verifyBundle(join(root, 'exports', released.receipt.delivery));

  const wrapper = parsePlanArtifact(artifact.files.get('plan.json'));
  const cues = parseSrt(artifact.files.get('subtitles.srt'), 0);
  assert.doesNotThrow(() => checkPlanArtifact(wrapper, cues, artifact.manifest));
  // 把可播范围缩到只剩 cue1，cue2 超出核定范围。
  const shrunk = structuredClone(wrapper);
  shrunk.plan.allowed = [{ start: 2650, end: 4000 }];
  assert.throws(() => checkPlanArtifact(shrunk, cues, artifact.manifest), { code: 'release_plan_coverage' });
  // 放宽范围并把 cue1 改回覆盖禁发区间，应被禁发重叠检查拦下。
  const widened = structuredClone(wrapper);
  widened.plan.allowed = [{ start: 0, end: 86400000 }];
  const leakedCue = cues.map(cue => cue.id === '1' ? { ...cue, start: 1000, end: 4000 } : cue);
  assert.throws(() => checkPlanArtifact(widened, leakedCue, artifact.manifest), { code: 'release_plan_restricted' });
});

test('lifting a notice reveals restored text and newly triggered review findings', () => {
  const restored = sample();
  restored.track.body = restored.track.body.replace('the waybell.', 'the silver bell.');
  const input = parseInput(restored);
  const beforeNotice = readNotice(N1);
  const afterNotice = readNotice({ id: 'platform-lift-002', items: [] });
  const before = buildPlan(input, beforeNotice);
  const after = buildPlan(input, afterNotice);
  const diff = diffPlans(before, after, reviewPlan(input, before), reviewPlan(input, after));
  assert.equal(diff.from, N1.id);
  assert.equal(diff.to, 'platform-lift-002');
  assert.equal(diff.summary.removedBlocks, 2);
  // 新增可播时段正是被放开的两段限制区间。
  assert.deepEqual(diff.addedAllowed, [
    { start: 1000, end: 2600 },
    { start: 6000, end: 6400 },
  ]);
  assert.equal(diff.summary.addedAllowedMillis, 2000);
  const cue1 = diff.restored.find(row => row.cue === '1');
  assert.ok(cue1.addedLines.includes('Take the silver bell.'));
  assert.ok(diff.findingsAdded.some(f => f.code === 'forbidden_term' && f.cues.includes('3')));
  assert.ok(diff.summary.findingsAdded >= 1);
});
