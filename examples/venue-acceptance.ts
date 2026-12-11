/**
 * pq-20261210-014-006 端到端复核：
 * 常规层文件与多朝向新来件先后交付 -> 同一批装箱实物与场地试贴共同核对
 * -> 三类区分 -> 单次联合签发 -> 接收点脱离源目录重查 -> 旧版 KRC1 仍可按原版读出
 * -> 不受坏朝向件影响的 west 板面在同批材料下继续签发合格结果。
 *
 * 运行：npm run acceptance:venue
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dispatch } from '../src/main.js';
import { writeVenueWorkspace, VENUE_SESSION } from '../tests/venue-material.js';
import { reopenReceipt } from '../src/archive/kit-receipt.js';

const {paths} = await writeVenueWorkspace();
const log: Record<string, unknown> = {workspace: paths.root};

// 1) 先后交付：10 份常规 SKT1 层文件（pack/inspect 仍按原版读写）。
const packPairs: Array<[string, string]> = [
  [paths.layerJson['old-base.json']!, paths.files['old-base.skt']!],
  [paths.layerJson['old-scenery.json']!, paths.files['old-scenery.skt']!],
  [paths.layerJson['old-front.json']!, paths.files['old-front.skt']!],
  [paths.layerJson['north-base.json']!, paths.files['north-base.skt']!],
  [paths.layerJson['north-front.json']!, paths.files['north-front.skt']!],
  [paths.layerJson['south-base.json']!, paths.files['south-base.skt']!],
  [paths.layerJson['south-front.json']!, paths.files['south-front.skt']!],
  [paths.layerJson['west-base.json']!, paths.files['west-base.skt']!],
  [paths.layerJson['west-scenery.json']!, paths.files['west-scenery.skt']!],
  [paths.layerJson['west-front.json']!, paths.files['west-front.skt']!],
];
for (const [json, bin] of packPairs) {
  await dispatch('pack', [json, bin]);
  const inspected = await dispatch('inspect', [bin]) as {edition: number};
  assert.ok(inspected.edition > 0);
}
const orientPacked = await dispatch('pack-orient', [paths.orientJson, paths.files['turn-layer.sko']!]) as {
  pieces: Array<{id: number; poses: number; incomplete: number}>;
};
assert.equal(orientPacked.pieces.find(p => p.id === 13)?.incomplete, 1);
log.delivered = {regularLayers: packPairs.length, orientationArrival: 'turn-layer.sko1',
  incompletePiece: 13};

// 2) 整箱装箱实物目录。
await dispatch('pack-lot', [paths.batchArrivals, paths.batchLot]);
const lot = await dispatch('lot', [paths.batchLot]) as {entries: Array<{serial: string; state: string}>};
assert.ok(lot.entries.every(e => e.state === 'complete'));
log.packedLot = lot.entries.map(e => e.serial);

// 3) 旧板早已完成的 KRC1 凭据；同批中不受坏朝向件影响的 west 继续签发。
await dispatch('issue', [paths.boardJson.old!, paths.arrivals['arrivals-old']!, 'tester',
  paths.actions.old!, paths.oldProof]);
const westIssue = await dispatch('issue', [paths.boardJson.west!, paths.arrivals['arrivals-west']!,
  'tester', paths.actions.west!, paths.westProof]) as {bytes: number};
assert.ok(westIssue.bytes > 0);
const westVerify = await dispatch('verify', [paths.westProof]) as {outcome: {confirmed: boolean}};
assert.equal(westVerify.outcome.confirmed, true);
const oldProofBytes = await readFile(paths.oldProof);

// 4) 一个结果：场地共同核对，三类区分。
const report = await dispatch('venue', [paths.venueJson]) as any;
assert.deepEqual(report.counts, {rechecked: 13, 'wrong-original': 1, 'needs-retrial': 3});
const south = report.boards.find((b: any) => b.id === 'south');
const verdict = (key: string) => south.verdicts.find((v: any) => v.layer + '/' + v.piece === key);
assert.equal(verdict('B/11').status, 'rechecked');      // 转向 90° 仍有真实支撑
assert.equal(verdict('B/12').code, 'support-disjoint'); // 小旋转后失去下层支撑
assert.equal(verdict('B/13').code, 'orientation-incomplete'); // 朝向资料不完整
assert.equal(verdict('C/21').status, 'wrong-original'); // 相同矩形、误用旧版原件
assert.equal(verdict('C/21').referencedSerial, 'front');
assert.equal(verdict('C/22').code, 'support-missing');
const north = report.boards.find((b: any) => b.id === 'north');
assert.equal(north.confirmed, true);
const west = report.boards.find((b: any) => b.id === 'west');
assert.equal(west.confirmed, true);
log.reconciliation = {
  fingerprint: report.fingerprint,
  counts: report.counts,
  sharedUnit: report.sharedUnits.map((u: any) => ({serial: u.serial, boards: u.boards.length})),
  south: south.verdicts.map((v: any) => ({part: v.layer + '/' + v.piece, status: v.status, code: v.code})),
};

// 5) 两块板的共享转向试贴只形成一份联合签发（KVR1 + 会话台账）。
const issued = await dispatch('issue-venue', [paths.venueJson, paths.venueReceipt]) as any;
assert.equal(issued.duplicateIssuances, 0);
assert.equal(issued.fingerprint, report.fingerprint);
const ledger = JSON.parse(await readFile(paths.ledger, 'utf8'));
assert.equal(ledger.sessions[VENUE_SESSION].fingerprint, report.fingerprint);
log.jointIssuance = {file: paths.venueReceipt, bytes: issued.bytes, session: VENUE_SESSION};

// 6) 接收点只拿 KVR1 重查；按 south 板面过滤得到同一三类结果。
const received = await dispatch('receive-venue', [paths.venueReceipt]) as any;
assert.equal(received.report.fingerprint, report.fingerprint);
const southView = await dispatch('receive-venue', [paths.venueReceipt, 'south']) as any;
assert.equal(southView.boardResult.verdicts.length, 7);
log.receiverRecheck = {fingerprint: received.fingerprint, boards: received.report.boards.length,
  embeddedReceipts: received.receipts.map((r: any) => r.board + '@' + r.edition)};

// 7) 旧版读者路径：旧 KRC1 字节未受影响，仍按原版格式独立读出，哈希冻结一致。
const oldReopened = reopenReceipt(oldProofBytes);
assert.equal(oldReopened.plan.edition, 4);
assert.equal(oldReopened.outcome.confirmed, true);
assert.equal(oldReopened.receipt,
  '026975e00106346badce100ce43be757eb4f6be5243a1ff055bd901cbee56358');
const oldProofAfter = await readFile(paths.oldProof);
assert.ok(oldProofAfter.equals(oldProofBytes));
log.legacyReadable = {edition: 4, receipt: oldReopened.receipt, unchanged: true};

console.log(JSON.stringify(log, null, 2));
console.log('VENUE ACCEPTANCE OK: 三类核对完成，联合签发唯一，接收点可重查，旧凭据原版可读，west 继续合格签发。');
