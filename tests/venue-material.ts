import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { packSheet, type Sheet } from '../src/sheet.js';
import { packOrientationSheet, type OrientationSheetInput } from '../src/orientation.js';
import { acceptDeliveries, LAYERS, type Envelope } from '../src/desk/intake.js';
import { assemblyPlan, readBoard, type Board } from '../src/desk/assembly.js';
import type { Tryout } from '../src/desk/trials.js';
import type { VenueInput } from '../src/desk/venue.js';
import { board as oldBoard4, materials as classicMaterials, logFor } from './material.js';

/**
 * pq-20261210-014-006 场景夹具：
 *
 * - old：版号 4 的旧板，早已完成 KRC1 凭据（沿用 tests/material.ts 的经典套件）。
 * - north/south：场地扩建后相邻的两块版号 6 展示板，共享同一份多朝向新来件
 *   `turn-layer.sko1`（原件指纹相同）。north 使用各部件的初始朝向；south 使用
 *   转向后的朝向，于是同编号部件在不同板面得到不同的实际支撑结论。
 * - west：同批送达但只用常规层、完全不受坏朝向件影响的板面，可继续签发自己的 KRC1。
 *
 * south 上的三类核对结果：
 *   B/11 转向 90° 后仍被 A/1 真实支撑            -> rechecked
 *   B/12 小角度(15°)旋转后离开 A/2 支撑         -> needs-retrial(support-disjoint)
 *   B/13 选用的朝向缺少 height，资料不完整        -> needs-retrial(orientation-incomplete)
 *   C/21 坐标与旧版 4 的 C/21 完全相同，但试贴
 *        误用旧版原件指纹 F4                    -> wrong-original
 *   C/22 因 B/12 未就位而缺少上层支撑            -> needs-retrial(support-missing)
 */

export const VENUE_EDITION = 6;
export const VENUE_SESSION = 'turn-20261210-014-006';

export const northBoard: Board = {
  edition: VENUE_EDITION, width: 90, height: 70,
  required: {A: [1, 2], B: [11, 12, 13], C: [21]},
};

export const southBoard: Board = {
  edition: VENUE_EDITION, width: 90, height: 70,
  required: {A: [1, 2], B: [11, 12, 13], C: [21, 22]},
};

export const westBoard: Board = {
  edition: VENUE_EDITION, width: 70, height: 50,
  required: {A: [1, 2], B: [11], C: [21]},
};

export const oldBoard: Board = oldBoard4;

/** 多朝向新来件的 JSON 描述（其中 B/13 的一个朝向资料不完整）。 */
export function turnOrientationInput(): OrientationSheetInput {
  return {
    edition: VENUE_EDITION,
    layer: 'B',
    pieces: [
      {
        id: 11, under: 1,
        orientations: [
          {rotation: 0, x: 4, y: 10, width: 16, height: 14},
          {rotation: 90, x: 6, y: 12, width: 14, height: 16},
        ],
      },
      {
        id: 12, under: 2,
        orientations: [
          {rotation: 0, x: 30, y: 10, width: 12, height: 8},
          {rotation: 15, x: 58, y: 30, width: 12, height: 8},
        ],
      },
      {
        id: 13, under: 1,
        orientations: [
          {rotation: 0, x: 4, y: 24, width: 14, height: 8},
          // 缺少 height：朝向资料不完整，但文件摘要仍然完好。
          {rotation: 0, x: 4, y: 36, width: 14},
        ],
      },
    ],
  };
}

export function northBaseSheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'A', pieces: [
    {id: 1, x: 0, y: 6, width: 20, height: 26, under: 0},
    {id: 2, x: 28, y: 6, width: 20, height: 24, under: 0},
  ]};
}

export function northFrontSheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'C', pieces: [
    {id: 21, x: 8, y: 12, width: 7, height: 8, under: 11},
  ]};
}

export function southBaseSheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'A', pieces: [
    {id: 1, x: 0, y: 10, width: 40, height: 30, under: 0},
    {id: 2, x: 46, y: 8, width: 16, height: 20, under: 0},
  ]};
}

export function southFrontSheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'C', pieces: [
    // 与旧版 edition=4 的 C/21 在规范坐标上矩形完全相同。
    {id: 21, x: 18, y: 9, width: 6, height: 8, under: 11},
    {id: 22, x: 60, y: 32, width: 6, height: 6, under: 12},
  ]};
}

export function westBaseSheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'A', pieces: [
    {id: 1, x: 0, y: 2, width: 12, height: 18, under: 0},
    {id: 2, x: 16, y: 2, width: 14, height: 16, under: 0},
  ]};
}

export function westScenerySheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'B', pieces: [
    {id: 11, x: 6, y: 6, width: 12, height: 10, under: 1},
  ]};
}

export function westFrontSheet(): Sheet {
  return {edition: VENUE_EDITION, layer: 'C', pieces: [
    {id: 21, x: 8, y: 8, width: 6, height: 7, under: 11},
  ]};
}

/**
 * 为板面 required 清单中的每件部件生成 place+review 动作（按层、按编号顺序）。
 * 与 poseLogFor 不同，装配即被拒的部件也会留下带 pose 的试贴尝试，
 * 这样场地核对既能看到工人实际选择的朝向，也能在分类时引用这些动作。
 */
export function fullVenueLog(
  board: Board,
  inputs: Envelope[],
  poseMap: Record<string, number>,
  options: {participant?: string; fingerprintOverride?: Record<string, string>} = {},
): Tryout[] {
  const participant = options.participant ?? 'tester';
  const canonical = readBoard(board);
  const intake = acceptDeliveries(inputs, canonical.edition);
  const log: Tryout[] = [];
  let index = 1;
  for (const layer of LAYERS) {
    for (const pieceId of canonical.required[layer]) {
      const key = layer + '/' + pieceId;
      const fingerprint = options.fingerprintOverride?.[key]
        ?? intake.selected[layer]?.fingerprint;
      if (!fingerprint) {
        throw new Error('夹具缺少 ' + key + ' 的选中原件指纹');
      }
      const pose = poseMap[key];
      const common = {participant, layer, piece: pieceId, fingerprint};
      log.push({
        ...common, kind: 'place', index: index++,
        ...(Number.isInteger(pose) ? {pose: pose as number} : {}),
      });
      log.push({...common, kind: 'review', index: index++});
    }
  }
  return log;
}

export interface VenueScenario {
  old: Envelope[];
  north: Envelope[];
  south: Envelope[];
  west: Envelope[];
  turn: Envelope;
  logs: {old: Tryout[]; north: Tryout[]; south: Tryout[]; west: Tryout[]};
  input: VenueInput;
  /** 整批装箱（去重收件号）的全部实物。 */
  batch: Envelope[];
}

function env(serial: string, claimedLayer: Envelope['claimedLayer'], claimedEdition: number, raw: Buffer): Envelope {
  return {serial, claimedLayer, claimedEdition, raw};
}

/** 按有效方案生成 place+review 日志；多朝向部件在 place 上带 pose。 */
export function poseLogFor(
  board: Board,
  inputs: Envelope[],
  poseMap: Record<string, number>,
  options: {participant?: string; fingerprintOverride?: Record<string, string>} = {},
): Tryout[] {
  const participant = options.participant ?? 'tester';
  const plan = assemblyPlan(acceptDeliveries(inputs, board.edition), board,
    {poses: new Map(Object.entries(poseMap))});
  const log: Tryout[] = [];
  let index = 1;
  for (const piece of plan.placements) {
    const key = piece.layer + '/' + piece.id;
    const fingerprint = options.fingerprintOverride?.[key] ?? piece.origin;
    const common = {participant, layer: piece.layer, piece: piece.id, fingerprint};
    const place: Tryout = {
      ...common, kind: 'place', index: index++,
      ...(piece.pose !== undefined ? {pose: piece.pose} : {}),
    };
    const review: Tryout = {...common, kind: 'review', index: index++};
    log.push(place, review);
  }
  return log;
}

export function buildScenario(): VenueScenario {
  const old = classicMaterials(4);
  const oldFront = old[2]!;

  const turnRaw = packOrientationSheet(turnOrientationInput());
  const turn = env('turn-layer', 'B', VENUE_EDITION, turnRaw);

  const north: Envelope[] = [
    env('north-base', 'A', VENUE_EDITION, packSheet(northBaseSheet())),
    turn,
    env('north-front', 'C', VENUE_EDITION, packSheet(northFrontSheet())),
  ];
  const south: Envelope[] = [
    env('south-base', 'A', VENUE_EDITION, packSheet(southBaseSheet())),
    // 同一份转向层原件被第二块板再次使用（相同字节、相同指纹）。
    {...turn},
    env('south-front', 'C', VENUE_EDITION, packSheet(southFrontSheet())),
    // 工人误拿的旧版 C/21 原件：坐标矩形与新版 C/21 完全相同。
    {...oldFront},
  ];
  const west: Envelope[] = [
    env('west-base', 'A', VENUE_EDITION, packSheet(westBaseSheet())),
    env('west-scenery', 'B', VENUE_EDITION, packSheet(westScenerySheet())),
    env('west-front', 'C', VENUE_EDITION, packSheet(westFrontSheet())),
  ];

  const oldLog = logFor(old, oldBoard);
  const oldFrontFingerprint = createHash('sha256').update(oldFront.raw).digest('hex');
  const northPoses = {'B/11': 0, 'B/12': 0, 'B/13': 0};
  const southPoses = {'B/11': 1, 'B/12': 1, 'B/13': 1};
  const northLog = fullVenueLog(northBoard, north, northPoses);
  const southLog = fullVenueLog(southBoard, south, southPoses, {
    // 关键陷阱：south 的 C/21 试贴登记成旧版 4 原件的指纹。
    fingerprintOverride: {'C/21': oldFrontFingerprint},
  });
  const westLog = fullVenueLog(westBoard, west, {});

  const batch: Envelope[] = [
    ...old,
    north[0]!, turn, north[2]!,
    south[0]!, south[2]!,
    ...west,
  ];
  const input: VenueInput = {
    venue: 'riverside',
    session: VENUE_SESSION,
    boards: [
      {id: 'north', board: northBoard, inputs: north, actions: northLog, participant: 'tester', poses: northPoses},
      {id: 'south', board: southBoard, inputs: south, actions: southLog, participant: 'tester', poses: southPoses},
      {id: 'west', board: westBoard, inputs: west, actions: westLog, participant: 'tester'},
    ],
    batch,
  };
  return {old, north, south, west, turn, logs: {old: oldLog, north: northLog, south: southLog, west: westLog}, input, batch};
}

export interface WorkspacePaths {
  root: string;
  work: string;
  out: string;
  files: Record<string, string>;
  boardJson: Record<string, string>;
  arrivals: Record<string, string>;
  actions: Record<string, string>;
  layerJson: Record<string, string>;
  orientJson: string;
  batchArrivals: string;
  batchLot: string;
  venueJson: string;
  oldProof: string;
  westProof: string;
  venueReceipt: string;
  ledger: string;
}

/** 把场景落成 CLI 可驱动的工作区：层描述 JSON、到件清单、动作、场地描述。 */
export async function writeVenueWorkspace(root?: string): Promise<{paths: WorkspacePaths; scenario: VenueScenario}> {
  const scenario = buildScenario();
  const dir = root ?? await mkdtemp(join(tmpdir(), 'venue-pq-'));
  const work = join(dir, 'work');
  const out = join(dir, 'out');
  await mkdir(work, {recursive: true});
  await mkdir(out, {recursive: true});

  const files: Record<string, string> = {};
  const put = async (name: string, data: Buffer | string) => {
    const path = join(work, name);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, data);
    files[name] = path;
    return path;
  };

  // 常规层的描述 JSON（由 `pack` 生成可读 SKT1 原件）。
  const layerJson: Record<string, string> = {};
  const jsonWrites: Array<[string, unknown]> = [
    ['old-base.json', {edition: 4, layer: 'A', pieces: [
      {id: 1, x: 0, y: 2, width: 14, height: 20, under: 0},
      {id: 2, x: 18, y: 2, width: 15, height: 19, under: 0},
    ]}],
    ['old-scenery.json', {edition: 4, layer: 'B', pieces: [
      {id: 11, x: 8, y: 6, width: 15, height: 12, under: 1},
    ]}],
    ['old-front.json', {edition: 4, layer: 'C', pieces: [
      {id: 21, x: 18, y: 9, width: 6, height: 8, under: 11},
    ]}],
    ['north-base.json', northBaseSheet()],
    ['north-front.json', northFrontSheet()],
    ['south-base.json', southBaseSheet()],
    ['south-front.json', southFrontSheet()],
    ['west-base.json', westBaseSheet()],
    ['west-scenery.json', westScenerySheet()],
    ['west-front.json', westFrontSheet()],
  ];
  for (const [name, doc] of jsonWrites) {
    layerJson[name] = await put('layers/' + name, JSON.stringify(doc, null, 2));
  }
  const orientJson = await put('turn-orient.json', JSON.stringify(turnOrientationInput(), null, 2));

  // 实际二进制原件（库函数直接产出，供清单与后续命令使用）。
  await put('old-base.skt', scenario.old[0]!.raw);
  await put('old-scenery.skt', scenario.old[1]!.raw);
  await put('old-front.skt', scenario.old[2]!.raw);
  await put('north-base.skt', scenario.north[0]!.raw);
  await put('turn-layer.sko', scenario.turn.raw);
  await put('north-front.skt', scenario.north[2]!.raw);
  await put('south-base.skt', scenario.south[0]!.raw);
  await put('south-front.skt', scenario.south[2]!.raw);
  await put('west-base.skt', scenario.west[0]!.raw);
  await put('west-scenery.skt', scenario.west[1]!.raw);
  await put('west-front.skt', scenario.west[2]!.raw);

  const boardJson: Record<string, string> = {};
  for (const [name, board] of [['old', oldBoard], ['north', northBoard], ['south', southBoard], ['west', westBoard]] as const) {
    boardJson[name] = await put('board-' + name + '.json', JSON.stringify(board, null, 2));
  }

  const arrivals = (rows: Array<{serial: string; layer: Envelope['claimedLayer']; edition: number; file: string}>) =>
    rows.map(r => ({serial: r.serial, claimedLayer: r.layer, claimedEdition: r.edition, file: r.file}));
  const arrivalsPaths: Record<string, string> = {};
  const writeArrivals = async (name: string, rows: Parameters<typeof arrivals>[0]) => {
    arrivalsPaths[name] = await put(name + '.json', JSON.stringify(arrivals(rows), null, 2));
  };
  await writeArrivals('arrivals-old', [
    {serial: 'base', layer: 'A', edition: 4, file: files['old-base.skt']!},
    {serial: 'scenery', layer: 'B', edition: 4, file: files['old-scenery.skt']!},
    {serial: 'front', layer: 'C', edition: 4, file: files['old-front.skt']!},
  ]);
  await writeArrivals('arrivals-north', [
    {serial: 'north-base', layer: 'A', edition: 6, file: files['north-base.skt']!},
    {serial: 'turn-layer', layer: 'B', edition: 6, file: files['turn-layer.sko']!},
    {serial: 'north-front', layer: 'C', edition: 6, file: files['north-front.skt']!},
  ]);
  await writeArrivals('arrivals-south', [
    {serial: 'south-base', layer: 'A', edition: 6, file: files['south-base.skt']!},
    {serial: 'turn-layer', layer: 'B', edition: 6, file: files['turn-layer.sko']!},
    {serial: 'south-front', layer: 'C', edition: 6, file: files['south-front.skt']!},
    {serial: 'front', layer: 'C', edition: 4, file: files['old-front.skt']!},
  ]);
  await writeArrivals('arrivals-west', [
    {serial: 'west-base', layer: 'A', edition: 6, file: files['west-base.skt']!},
    {serial: 'west-scenery', layer: 'B', edition: 6, file: files['west-scenery.skt']!},
    {serial: 'west-front', layer: 'C', edition: 6, file: files['west-front.skt']!},
  ]);
  const batchRows = [
    ['base', 'A', 4, 'old-base.skt'], ['scenery', 'B', 4, 'old-scenery.skt'], ['front', 'C', 4, 'old-front.skt'],
    ['north-base', 'A', 6, 'north-base.skt'], ['turn-layer', 'B', 6, 'turn-layer.sko'], ['north-front', 'C', 6, 'north-front.skt'],
    ['south-base', 'A', 6, 'south-base.skt'], ['south-front', 'C', 6, 'south-front.skt'],
    ['west-base', 'A', 6, 'west-base.skt'], ['west-scenery', 'B', 6, 'west-scenery.skt'],
    ['west-front', 'C', 6, 'west-front.skt'],
  ] as const;
  const batchArrivals = await put('arrivals-batch.json', JSON.stringify(arrivals(batchRows.map(([serial, layer, edition, name]) => ({
    serial, layer, edition, file: files[name]!,
  }))), null, 2));

  const actions: Record<string, string> = {};
  for (const [name, log] of [['old', scenario.logs.old], ['north', scenario.logs.north],
      ['south', scenario.logs.south], ['west', scenario.logs.west]] as const) {
    actions[name] = await put('actions-' + name + '.json', JSON.stringify(log, null, 2));
  }

  const oldProof = join(out, 'old-proof.krc');
  const westProof = join(out, 'west-proof.krc');
  const venueReceipt = join(out, 'venue.kvr');
  const ledger = join(out, 'venue-ledger.json');
  const batchLot = join(work, 'batch.skl');
  const venueJson = await put('venue.json', JSON.stringify({
    venue: 'riverside',
    session: VENUE_SESSION,
    ledger,
    lot: batchLot,
    boards: [
      {id: 'north', board: boardJson.north, arrivals: arrivalsPaths['arrivals-north'],
        actions: actions.north, participant: 'tester',
        poses: scenario.input.boards[0]!.poses},
      {id: 'south', board: boardJson.south, arrivals: arrivalsPaths['arrivals-south'],
        actions: actions.south, participant: 'tester',
        poses: scenario.input.boards[1]!.poses},
      {id: 'west', board: boardJson.west, arrivals: arrivalsPaths['arrivals-west'],
        actions: actions.west, participant: 'tester'},
    ],
    receipts: {west: westProof, old: oldProof},
  }, null, 2));

  return {
    scenario,
    paths: {root: dir, work, out, files, boardJson, arrivals: arrivalsPaths, actions, layerJson,
      orientJson, batchArrivals, batchLot, venueJson, oldProof, westProof, venueReceipt, ledger},
  };
}
