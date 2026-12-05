import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sample } from './support.mjs';

const folder = mkdtempSync(join(tmpdir(), 'caption-restriction-demo-'));
const root = join(folder, 'workspace');
const exportsDir = join(folder, 'exports');
const scope = [root, 'river-04', 'en'];
const input = sample();

const NOTICE_1 = {
  id: 'platform-20261204-001',
  source: 'market-platform',
  items: [
    { id: 'ban-u1', utterance: 'u1', reason: '平台要求暂时下架码头赠铃台词' },
    { id: 'ban-inn-mid', start: 6000, end: 6400, reason: '客栈段落镜头中段限制' },
  ],
};
const LIFT = { id: 'platform-lift-002', items: [] };

const FRAGMENT_BODY = [
  '1', '00:00:02,650 --> 00:00:04,000', 'Wait here.', '',
  '2', '00:00:05,000 --> 00:00:06,000', 'The inn uses', '',
  '3', '00:00:06,400 --> 00:00:07,400', 'the waybell.', '',
  '4', '00:00:08,000 --> 00:00:09,200', 'Keep quiet.', '',
].join('\n');

function cli(command, args, status = 0) {
  const result = spawnSync(process.execPath, ['dist/cli.js', command, ...args], { encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  return JSON.parse(status === 0 ? result.stdout : result.stderr);
}

function apply(request, expected, operation, status = 0) {
  const file = join(folder, request + '.json');
  writeFileSync(file, JSON.stringify({ request, expected, operation }));
  return cli('apply', [...scope, file], status);
}

try {
  // 随仓库提供的限制样例可直接 inspect，方案与三类处理项一次给出。
  const fixturePath = fileURLToPath(new URL('../fixtures/river-04-restriction.json', import.meta.url));
  const inspected = cli('inspect', [fixturePath]);
  assert.equal(inspected.plan.summary.rebreak, 1);
  assert.equal(inspected.plan.summary.retranslate, 2);
  assert.equal(inspected.plan.summary.blocked, 0);

  const first = apply('editor-import', null, { kind: 'replace', data: input });
  const noticed = apply('platform-notice-1', first.generation, { kind: 'notice', notice: NOTICE_1 });
  assert.equal(noticed.kind, 'notice');

  const planBefore = cli('plan', scope);
  assert.equal(planBefore.plan.notice.id, NOTICE_1.id);
  assert.equal(planBefore.plan.summary.ready, false);
  assert.deepEqual(planBefore.plan.allowed, [
    { start: 2600, end: 6000 }, { start: 6400, end: 9200 },
  ]);
  const buckets = planBefore.plan.items.reduce((acc, item) => {
    acc[item.disposition] = (acc[item.disposition] ?? 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(buckets, { keep: 1, rebreak: 1, retranslate: 2 });

  // 未处理的共享块不能按原轨签发。
  const stopped = apply('release-too-early', noticed.generation,
    { kind: 'deliver', format: 'vtt', notice: NOTICE_1.id }, 1);
  assert.equal(stopped.error, 'delivery_blocked');

  // 编辑按方案完成重新断句/裁切，形成只含可播文字的片段版本。
  const fragment = sample();
  fragment.track.body = FRAGMENT_BODY;
  const fixed = apply('fragment-edit', noticed.generation, { kind: 'replace', data: fragment });
  const planAfter = cli('plan', scope);
  assert.equal(planAfter.plan.ready, true);
  assert.deepEqual(planAfter.plan.summary,
    { keep: 4, excluded: 0, rebreak: 0, retranslate: 0, blocked: 0, ready: true });

  const release = apply('publish-fragments', fixed.generation,
    { kind: 'deliver', format: 'vtt', notice: NOTICE_1.id });
  assert.ok(release.delivery);
  const replay = apply('publish-fragments', fixed.generation,
    { kind: 'deliver', format: 'vtt', notice: NOTICE_1.id });
  assert.equal(replay.replay, true);
  assert.equal(replay.delivery, release.delivery);

  const delivered = cli('export', [...scope, release.delivery, exportsDir]);
  const received = cli('verify', [delivered.output]);
  assert.equal(received.cues, 4);
  assert.equal(received.plan.notice, NOTICE_1.id);
  assert.equal(received.plan.holes, 2);
  assert.deepEqual(received.plan.dispositions,
    { keep: 4, excluded: 0, rebreak: 0, retranslate: 0, blocked: 0 });
  const wrongHash = cli('verify', [delivered.output, '0'.repeat(64)], 1);
  assert.equal(wrongHash.error, 'release_manifest_hash');

  const notices = cli('notices', scope);
  assert.equal(notices.activeNotice, NOTICE_1.id);
  assert.equal(notices.notices.length, 1);

  // 平台放开限制：登记空通知并恢复完整原轨，对比两份方案看清新增文字与审核项。
  const lifted = apply('platform-lift-2', release.generation, { kind: 'notice', notice: LIFT });
  const restored = sample();
  apply('restore-full', lifted.generation, { kind: 'replace', data: restored });
  const diff = cli('cutdiff', [...scope, NOTICE_1.id, LIFT.id]);
  assert.equal(diff.summary.removedBlocks, 2);
  assert.ok(diff.summary.addedAllowedMillis > 0);
  assert.ok(diff.restored.some(row => row.addedLines.includes('Take the silver bell.')));
  assert.ok(diff.restored.some(row => row.cue === '2' && row.addedLines.includes('The inn uses')));

  console.log(JSON.stringify({
    episode: received.manifest.episode,
    fragmentDelivery: received.manifest.delivery,
    verifiedPlan: { notice: received.plan.notice, holes: received.plan.holes, cues: received.cues },
    liftDiff: diff.summary,
    restoredText: diff.restored.flatMap(row => row.addedLines),
  }));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
