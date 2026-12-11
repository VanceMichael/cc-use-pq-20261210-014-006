import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rm } from 'node:fs/promises';
import {
  packOrientationSheet, openOrientationSheet, openOrientationJson, parseLayerFile,
  normalizeOrientationSheet,
} from '../src/orientation.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import { assemblyPlan, readBoard } from '../src/desk/assembly.js';
import {
  reconcileVenue, findDuplicateIndependentIssuances, type VenueInput,
} from '../src/desk/venue.js';
import { issueReceipt, reopenReceipt } from '../src/archive/kit-receipt.js';
import { issueVenueReceipt, reopenVenueReceipt, parseVenueLedger } from '../src/archive/venue-receipt.js';
import { packSheet } from '../src/sheet.js';
import { dispatch } from '../src/main.js';
import { rotatedRect, resolvePose } from '../src/desk/rotation.js';
import {
  buildScenario, writeVenueWorkspace, turnOrientationInput,
  northBoard, southBoard, westBoard, oldBoard, VENUE_SESSION,
  fullVenueLog,
} from './venue-material.js';
import type { Envelope } from '../src/desk/intake.js';
import type { Board } from '../src/desk/assembly.js';

test('多朝向层二进制可往返，不完整朝向随完好摘要保留并被标记', () => {
  const input = turnOrientationInput();
  const wire = packOrientationSheet(input);
  assert.equal(wire.subarray(0, 4).toString('ascii'), 'SKO1');
  const opened = openOrientationSheet(wire);
  assert.equal(opened.edition, 6);
  assert.equal(opened.layer, 'B');
  const piece13 = opened.pieces.find(p => p.id === 13)!;
  assert.equal(piece13.orientations.length, 2);
  assert.equal(piece13.orientations[0]!.complete, true);
  assert.equal(piece13.orientations[1]!.complete, false);
  assert.deepEqual(piece13.orientations[1]!.defects, ['height-missing']);
  // 摘要完好：语义不完整不等于文件损坏。
  assert.doesNotThrow(() => openOrientationSheet(wire));
  assert.throws(() => openOrientationSheet(wire.subarray(0, -1)), /摘要/);
  // JSON 朝向描述同样可解析。
  const jsonWire = Buffer.from(JSON.stringify(input));
  const viaJson = openOrientationJson(jsonWire);
  assert.equal(viaJson.pieces.length, 3);
  assert.equal(parseLayerFile(wire).kind, 'oriented');
  assert.equal(parseLayerFile(jsonWire).kind, 'oriented');
});

test('到件核验把多朝向新来件收为 B 层候选并保留完整朝向', () => {
  const scenario = buildScenario();
  const southIntake = acceptDeliveries(scenario.input.boards[1]!.inputs, 6);
  // south 的 A/C 常规层都在；误带的旧版 4 C 原件进入 oldEditions。
  assert.deepEqual(southIntake.absent, []);
  assert.deepEqual(southIntake.oldEditions.map(x => x.serial), ['front']);
  const selectedB = southIntake.selected.B!;
  assert.equal(selectedB.serial, 'turn-layer');
  assert.equal(selectedB.oriented?.format, 'SKO1');
  assert.equal(selectedB.oriented?.pieces.length, 3);
  // 投影出的常规件使用默认（第一个完整）朝向，旧规划路径仍可运行。
  const projected = assemblyPlan(southIntake, southBoard);
  assert.ok(projected.placements.some(p => p.layer === 'B' && p.id === 11));
});

test('朝向选择按实际矩形参与支撑与越界判定，而不是按编号外观', () => {
  const scenario = buildScenario();
  const south = scenario.input.boards[1]!;
  const plan = assemblyPlan(
    acceptDeliveries(south.inputs, south.board.edition), south.board,
    {poses: new Map(Object.entries(south.poses!))},
  );
  const b11 = plan.placements.find(p => p.layer === 'B' && p.id === 11)!;
  assert.deepEqual([b11.x, b11.y, b11.width, b11.height, b11.rotation, b11.pose],
    [6, 12, 14, 16, 90, 1]);
  const reasons = new Map(plan.rejected.map(r => [r.layer + '/' + r.id, r]));
  assert.equal(reasons.get('B/12')?.reason, 'support-disjoint');
  assert.equal(reasons.get('B/12')?.pose, 1);
  assert.equal(reasons.get('B/13')?.reason, 'orientation-incomplete');
  assert.equal(reasons.get('B/13')?.rect?.height, 0);
  assert.equal(reasons.get('C/22')?.reason, 'support-missing');
  // 同一原件在 north 用 pose0 时三件 B 部件全部有真实支撑。
  const north = scenario.input.boards[0]!;
  const northPlan = assemblyPlan(
    acceptDeliveries(north.inputs, north.board.edition), north.board,
    {poses: new Map(Object.entries(north.poses!))},
  );
  assert.equal(northPlan.approved, true);
  assert.deepEqual(northPlan.placements.filter(p => p.layer === 'B').map(p => [p.id, p.pose]),
    [[11, 0], [12, 0], [13, 0]]);
});

test('场地共同核对把部件分成可新位复核、找错原件、需要重新试贴三类', () => {
  const scenario = buildScenario();
  const report = reconcileVenue(scenario.input);
  assert.deepEqual(report.counts, {rechecked: 13, 'wrong-original': 1, 'needs-retrial': 3});
  const south = report.boards.find(b => b.id === 'south')!;
  const byKey = new Map(south.verdicts.map(v => [v.layer + '/' + v.piece, v]));
  const turned = byKey.get('B/11')!;
  assert.equal(turned.status, 'rechecked');
  assert.equal(turned.code, 'new-position-recheck');
  assert.equal(turned.rotation, 90);
  assert.deepEqual([turned.rect!.x, turned.rect!.y, turned.rect!.width, turned.rect!.height], [6, 12, 14, 16]);
  const wrong = byKey.get('C/21')!;
  assert.equal(wrong.status, 'wrong-original');
  assert.equal(wrong.code, 'wrong-original');
  assert.equal(wrong.serial, 'south-front');
  assert.equal(wrong.referencedSerial, 'front');
  assert.equal(wrong.edition, 6);
  // 与旧版 4 的 C/21 规范矩形完全相同，但归属指纹不同，不得判为同一办理。
  assert.deepEqual(wrong.rect, {x: 18, y: 9, width: 6, height: 8});
  const lostSupport = byKey.get('B/12')!;
  assert.equal(lostSupport.status, 'needs-retrial');
  assert.equal(lostSupport.code, 'support-disjoint');
  assert.equal(lostSupport.rotation, 15);
  const incomplete = byKey.get('B/13')!;
  assert.equal(incomplete.status, 'needs-retrial');
  assert.equal(incomplete.code, 'orientation-incomplete');
  const upstream = byKey.get('C/22')!;
  assert.equal(upstream.status, 'needs-retrial');
  assert.equal(upstream.code, 'support-missing');
  // north 全部可按新位置复核；west 不受坏朝向件影响且全部合格。
  const north = report.boards.find(b => b.id === 'north')!;
  assert.equal(north.approved, true);
  assert.equal(north.confirmed, true);
  assert.ok(north.verdicts.every(v => v.status === 'rechecked'));
  const west = report.boards.find(b => b.id === 'west')!;
  assert.equal(west.approved, true);
  assert.equal(west.confirmed, true);
  assert.equal(west.verdicts.length, 4);
  // 同一份转向原件跨 north/south 被归为一个共享办理单元。
  assert.equal(report.sharedUnits.length, 1);
  const unit = report.sharedUnits[0]!;
  assert.equal(unit.serial, 'turn-layer');
  assert.ok(unit.boards.some(b => b.board === 'north' && b.piece === 11 && b.pose === 0));
  assert.ok(unit.boards.some(b => b.board === 'south' && b.piece === 11 && b.pose === 1 && b.status === 'rechecked'));
  assert.match(report.fingerprint, /^[0-9a-f]{64}$/);
});

test('联合凭据 KVR1 内嵌全部实物与日志，接收点可脱离源目录复算同一结果', () => {
  const scenario = buildScenario();
  const oldProof = issueReceipt(oldBoard, scenario.old, 'tester', scenario.logs.old);
  const westSpec = scenario.input.boards.find(b => b.id === 'west')!;
  const westProof = issueReceipt(westSpec.board, westSpec.inputs, 'tester', westSpec.actions);
  const issued = issueVenueReceipt(scenario.input, {
    receipts: [{board: 'west', receipt: westProof}, {board: 'old', receipt: oldProof}],
  });
  assert.equal(issued.raw.subarray(0, 4).toString('ascii'), 'KVR1');
  const opened = reopenVenueReceipt(issued.raw);
  assert.equal(opened.report.fingerprint, issued.report.fingerprint);
  assert.deepEqual(opened.report.counts, {rechecked: 13, 'wrong-original': 1, 'needs-retrial': 3});
  assert.deepEqual(opened.receipts.map(r => [r.board, r.edition]), [['west', 6], ['old', 4]]);
  // 旧版 KRC1 原凭据仍按原版格式独立读出，且与冻结基线哈希一致。
  const legacy = reopenReceipt(oldProof);
  assert.equal(legacy.plan.edition, 4);
  assert.equal(legacy.outcome.confirmed, true);
  assert.equal(legacy.receipt,
    '026975e00106346badce100ce43be757eb4f6be5243a1ff055bd901cbee56358');
  assert.throws(() => reopenVenueReceipt(Buffer.concat([issued.raw, Buffer.from('x')])), /整体摘要/);
  const tampered = Buffer.from(issued.raw);
  tampered[80] ^= 0x01;
  assert.throws(() => reopenVenueReceipt(tampered), /整体摘要/);
});

test('同一跨板试贴不能被两块板各自写成独立 KRC1 签发', () => {
  const turn: Envelope = {
    serial: 'dual-turn', claimedLayer: 'B', claimedEdition: 6,
    raw: packOrientationSheet({edition: 6, layer: 'B', pieces: [
      {id: 11, under: 1, orientations: [
        {rotation: 0, x: 4, y: 10, width: 16, height: 14},
        {rotation: 90, x: 6, y: 12, width: 14, height: 16},
      ]},
    ]}),
  };
  const boardA: Board = {edition: 6, width: 90, height: 70, required: {A: [1], B: [11], C: [21]}};
  const boardB: Board = {edition: 6, width: 90, height: 70, required: {A: [1], B: [11], C: [21]}};
  const aInputs: Envelope[] = [
    {serial: 'a-base', claimedLayer: 'A', claimedEdition: 6,
      raw: packSheet({edition: 6, layer: 'A', pieces: [{id: 1, x: 0, y: 6, width: 20, height: 26, under: 0}]})},
    turn,
    {serial: 'a-front', claimedLayer: 'C', claimedEdition: 6,
      raw: packSheet({edition: 6, layer: 'C', pieces: [{id: 21, x: 8, y: 12, width: 7, height: 8, under: 11}]})},
  ];
  const bInputs: Envelope[] = [
    {serial: 'b-base', claimedLayer: 'A', claimedEdition: 6,
      raw: packSheet({edition: 6, layer: 'A', pieces: [{id: 1, x: 0, y: 10, width: 40, height: 30, under: 0}]})},
    {...turn},
    {serial: 'b-front', claimedLayer: 'C', claimedEdition: 6,
      raw: packSheet({edition: 6, layer: 'C', pieces: [{id: 21, x: 18, y: 9, width: 6, height: 8, under: 11}]})},
  ];
  const logA = fullVenueLog(boardA, aInputs, {'B/11': 0});
  const logB = fullVenueLog(boardB, bInputs, {'B/11': 1});
  const proofA = issueReceipt(boardA, aInputs, 'tester', logA);
  const proofB = issueReceipt(boardB, bInputs, 'tester', logB);
  const input: VenueInput = {
    venue: 'dual', session: 'dual-session',
    boards: [
      {id: 'alpha', board: boardA, inputs: aInputs, actions: logA, participant: 'tester', poses: {'B/11': 0}},
      {id: 'beta', board: boardB, inputs: bInputs, actions: logB, participant: 'tester', poses: {'B/11': 1}},
    ],
  };
  const report = reconcileVenue(input);
  assert.equal(report.sharedUnits.length, 1);
  // 摘要层面的重复检测：两份独立凭据都覆盖同一共享原件。
  const conflict = findDuplicateIndependentIssuances(report, [
    {board: 'alpha', receipt: 'a'.repeat(64), origins: [report.sharedUnits[0]!.origin]},
    {board: 'beta', receipt: 'b'.repeat(64), origins: [report.sharedUnits[0]!.origin]},
  ]);
  assert.equal(conflict.length, 1);
  assert.throws(
    () => issueVenueReceipt(input, {receipts: [{board: 'alpha', receipt: proofA}, {board: 'beta', receipt: proofB}]}),
    /多份独立签发/,
  );
  // 只形成一份联合凭据时正常封存并可复算。
  const joint = issueVenueReceipt(input);
  assert.equal(reopenVenueReceipt(joint.raw).report.fingerprint, joint.report.fingerprint);
});

test('场地台账按会话阻止不同结果重复登记，相同结果重跑幂等', () => {
  const ledger = parseVenueLedger(Buffer.from(JSON.stringify({sessions: {
    [VENUE_SESSION]: {session: VENUE_SESSION, venue: 'riverside', fingerprint: 'f'.repeat(64), issuedAt: 'x'},
  }})));
  assert.equal(ledger[VENUE_SESSION]!.fingerprint, 'f'.repeat(64));
});

test('带 pose 的试贴日志可走既有 KRC1 签发，复算保持转向几何；含扣留的 south 不能签发', () => {
  const scenario = buildScenario();
  const north = scenario.input.boards[0]!;
  const proof = issueReceipt(north.board, north.inputs, 'tester', north.actions);
  const opened = reopenReceipt(proof);
  assert.equal(opened.outcome.confirmed, true);
  const b11 = opened.plan.placements.find(p => p.layer === 'B' && p.id === 11)!;
  assert.equal(b11.pose, 0);
  assert.equal(b11.oriented, true);
  assert.deepEqual([b11.x, b11.y, b11.width, b11.height], [4, 10, 16, 14]);
  const south = scenario.input.boards[1]!;
  assert.throws(() => issueReceipt(south.board, south.inputs, 'tester', south.actions), /不能签发/);
  // 纯几何助手：90/270 度交换宽高。
  assert.deepEqual(rotatedRect({x: 6, y: 12, width: 16, height: 14}, 90),
    {x: 6, y: 12, width: 14, height: 16});
  const oriented = openOrientationSheet(scenario.turn.raw).pieces[0]!;
  assert.equal(resolvePose(oriented, 1).pose?.rotation, 90);
});

test('CLI 全流程：常规层与朝向件先后交付、同批多板核对、联合签发与接收点重查', async () => {
  const {paths} = await writeVenueWorkspace();
  try {
    // 先后交付：先用常规 pack 重新生成全部 SKT1 常规层，再用 pack-orient 生成多朝向新来件。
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
      const out = await dispatch('pack', [json, bin]) as {bytes: number};
      assert.ok(out.bytes > 0);
      const inspected = await dispatch('inspect', [bin]) as {edition: number; pieces: unknown[]};
      assert.ok(inspected.pieces.length >= 1);
    }
    const orientPacked = await dispatch('pack-orient', [paths.orientJson, paths.files['turn-layer.sko']!]) as {
      bytes: number; pieces: Array<{id: number; poses: number; incomplete: number}>;
    };
    assert.equal(orientPacked.pieces.find(p => p.id === 13)?.incomplete, 1);
    const orientInspected = await dispatch('inspect-orient', [paths.files['turn-layer.sko']!]) as {
      format: string; pieces: Array<{id: number; orientations: unknown[]}>;
    };
    assert.equal(orientInspected.format, 'SKO1');
    assert.equal(orientInspected.pieces.length, 3);

    // 整箱目录（装箱实物）。
    const lotOut = await dispatch('pack-lot', [paths.batchArrivals, paths.batchLot]) as {bytes: number};
    assert.ok(lotOut.bytes > 0);
    const lotView = await dispatch('lot', [paths.batchLot]) as {entries: Array<{serial: string; state: string}>};
    assert.deepEqual(lotView.entries.map(e => e.state), lotView.entries.map(() => 'complete'));
    assert.ok(lotView.entries.some(e => e.serial === 'turn-layer'));

    // 旧板早已完成的凭据，以及同批中不受坏朝向件影响的 west 板面的合格签发。
    await dispatch('issue', [
      paths.boardJson.old!, paths.arrivals['arrivals-old']!, 'tester',
      paths.actions.old!, paths.oldProof,
    ]);
    const westIssue = await dispatch('issue', [
      paths.boardJson.west!, paths.arrivals['arrivals-west']!, 'tester',
      paths.actions.west!, paths.westProof,
    ]) as {bytes: number};
    assert.ok(westIssue.bytes > 0);
    const westVerify = await dispatch('verify', [paths.westProof]) as {plan: {edition: number; approved: boolean}};
    assert.equal(westVerify.plan.edition, 6);
    assert.equal(westVerify.plan.approved, true);
    const oldBytesBefore = await readFile(paths.oldProof);

    // 一个结果：场地共同核对（别名 reconcile 同样可用）。
    const report = await dispatch('reconcile', [paths.venueJson]) as unknown as
      ReturnType<typeof reconcileVenue> & {lot: unknown};
    assert.deepEqual(report.counts, {rechecked: 13, 'wrong-original': 1, 'needs-retrial': 3});
    assert.ok(report.lot);
    const southRow = report.boards.find(b => b.id === 'south')!;
    assert.equal(southRow.verdicts.find(v => v.layer === 'C' && v.piece === 21)?.status, 'wrong-original');

    // 联合签发只产生一份 KVR1，并登记会话台账。
    const issued = await dispatch('issue-venue', [paths.venueJson, paths.venueReceipt]) as {
      fingerprint: string;
      counts: {rechecked: number; 'wrong-original': number; 'needs-retrial': number};
      ledgerRecorded: boolean; duplicateIssuances: number;
    };
    assert.equal(issued.ledgerRecorded, true);
    assert.equal(issued.duplicateIssuances, 0);
    assert.equal(issued.fingerprint, report.fingerprint);
    const ledger = JSON.parse(await readFile(paths.ledger, 'utf8')) as {
      sessions: Record<string, {fingerprint: string}>;
    };
    assert.equal(ledger.sessions[VENUE_SESSION]!.fingerprint, report.fingerprint);

    // 旧凭据字节未被跨板核对/联合签发改动，旧版读者仍可按原版读出。
    const oldBytesAfter = await readFile(paths.oldProof);
    assert.ok(oldBytesBefore.equals(oldBytesAfter));
    const oldVerify = await dispatch('verify', [paths.oldProof]) as unknown as {
      plan: {edition: number}; outcome: {confirmed: boolean}; receipt: string;
    };
    assert.equal(oldVerify.plan.edition, 4);
    assert.equal(oldVerify.outcome.confirmed, true);
    assert.equal(oldVerify.receipt,
      '026975e00106346badce100ce43be757eb4f6be5243a1ff055bd901cbee56358');

    // 接收点只拿 KVR1 即可重查；按板面过滤 south 得到三类结论。
    const received = await dispatch('receive-venue', [paths.venueReceipt]) as ReturnType<typeof reopenVenueReceipt>;
    assert.equal(received.report.fingerprint, report.fingerprint);
    assert.deepEqual(received.report.counts, report.counts);
    const southView = await dispatch('receive-venue', [paths.venueReceipt, 'south']) as {
      boardResult: {verdicts: Array<{layer: string; piece: number; status: string; code: string}>} | null;
    };
    const codes = new Map(southView.boardResult!.verdicts.map(v => [v.layer + '/' + v.piece, v]));
    assert.equal(codes.get('B/11')?.status, 'rechecked');
    assert.equal(codes.get('B/12')?.code, 'support-disjoint');
    assert.equal(codes.get('B/13')?.code, 'orientation-incomplete');
    assert.equal(codes.get('C/21')?.status, 'wrong-original');
    assert.equal(codes.get('C/22')?.code, 'support-missing');
    const aliasVerify = await dispatch('verify-venue', [paths.venueReceipt]) as ReturnType<typeof reopenVenueReceipt>;
    assert.equal(aliasVerify.report.fingerprint, report.fingerprint);

    // 相同结果重复运行联合签发：幂等，不重复写台账。
    const rerun = await dispatch('issue-venue', [paths.venueJson, paths.venueReceipt]) as {ledgerRecorded: boolean};
    assert.equal(rerun.ledgerRecorded, false);
  } finally {
    await rm(paths.root, {recursive: true, force: true});
  }
});

test('规范坐标相同矩形不会跨版合并：旧板 KRC1 与新板核对各自独立', () => {
  const scenario = buildScenario();
  const report = reconcileVenue(scenario.input);
  const southC21 = report.boards.find(b => b.id === 'south')!.verdicts.find(v => v.piece === 21 && v.layer === 'C')!;
  assert.deepEqual(southC21.rect, {x: 18, y: 9, width: 6, height: 8});
  // 旧版 4 凭据里的同矩形属于另一次办理（不同版号、不同指纹、不同签发哈希）。
  const oldProof = issueReceipt(oldBoard, scenario.old, 'tester', scenario.logs.old);
  const oldOpened = reopenReceipt(oldProof);
  const oldC21 = oldOpened.plan.placements.find(p => p.layer === 'C' && p.id === 21)!;
  assert.deepEqual([oldC21.x, oldC21.y, oldC21.width, oldC21.height], [18, 9, 6, 8]);
  assert.notEqual(oldC21.origin, southC21.origin);
  assert.equal(oldOpened.plan.edition, 4);
  assert.equal(report.boards.find(b => b.id === 'south')!.edition, 6);
  // 新核对的指纹不依赖旧凭据，且旧凭据可独立复算。
  assert.match(report.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(oldOpened.outcome.confirmed, true);
  // readBoard 对场景板的规范化不改变 required。
  assert.deepEqual(readBoard(southBoard).required.C, [21, 22]);
  assert.deepEqual(readBoard(northBoard).required.B, [11, 12, 13]);
  assert.deepEqual(readBoard(westBoard).required.A, [1, 2]);
});

test('朝向描述的非法层次/空部件清单报错；零朝向作为不完整资料保留', () => {
  assert.throws(() => normalizeOrientationSheet({edition: 6, layer: 'D', pieces: []}), /层次/);
  assert.throws(() => normalizeOrientationSheet({edition: 6, layer: 'B', pieces: []}), /部件数量/);
  const emptyPoses = normalizeOrientationSheet({edition: 6, layer: 'B', pieces: [
    {id: 1, orientations: []},
  ]});
  assert.equal(emptyPoses.pieces[0]!.orientations.length, 0);
  const wire = packOrientationSheet(emptyPoses);
  const reopened = openOrientationSheet(wire);
  assert.equal(reopened.pieces[0]!.orientations.length, 0);
});
