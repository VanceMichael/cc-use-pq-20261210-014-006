import { createHash } from 'node:crypto';
import { review } from '../archive/kit-receipt.js';
import type { Board, Assembly } from './assembly.js';
import type { Envelope, Intake, Layer } from './intake.js';
import { LAYERS } from './intake.js';
import type { Outcome, Tryout } from './trials.js';

/**
 * 多相邻展示板的场地核对。
 *
 * 同一份转向贴纸层（相同字节、相同原件指纹）可能被两块板以不同朝向继续
 * 使用；相同部件编号、甚至规范坐标里完全相同的矩形，都不能凭外观认定为
 * 同一次办理。这里把“装箱收到的实物指纹”和“场地试贴动作”共同核对成
 * 一个结果，并把每件部件归入三类之一：
 *
 * - rechecked       能按新位置复核（朝向完整、支撑真实相交、原件归属一致、试贴闭环）
 * - wrong-original  找错原件（试贴引用的指纹不是本板装箱选中的原件）
 * - needs-retrial   确实需要重新试贴（朝向资料不完整、旋转后失去支撑、未完成试贴等）
 */

export type VerdictStatus = 'rechecked' | 'wrong-original' | 'needs-retrial';

export interface PieceVerdict {
  board: string;
  layer: Layer;
  piece: number;
  status: VerdictStatus;
  /** 机器可读的细分原因，例如 orientation-incomplete / support-disjoint / wrong-copy。 */
  code: string;
  message: string;
  pose?: number | undefined;
  rotation?: number | undefined;
  rect?: {x: number; y: number; width: number; height: number} | undefined;
  /** 本板拼装实际归属的装箱原件指纹。 */
  origin?: string | undefined;
  /** 试贴动作里登记的原件指纹。 */
  referenced?: string | undefined;
  /** 归属原件在整批装箱清单中的收件号。 */
  serial?: string | undefined;
  /** 试贴引用但不属于本板选中原件时，该指纹在整批实物中的收件号。 */
  referencedSerial?: string | undefined;
  edition?: number | undefined;
  trialIndex?: number | undefined;
}

export interface BoardVenueResult {
  id: string;
  edition: number;
  participant: string;
  approved: boolean;
  confirmed: boolean;
  intake: Intake;
  plan: Assembly;
  outcome: Outcome;
  verdicts: PieceVerdict[];
}

export interface SharedUnitBoard {
  board: string;
  layer: Layer;
  piece: number;
  pose?: number | undefined;
  rotation?: number | undefined;
  status: VerdictStatus;
}

export interface SharedUnit {
  /** 物理原件指纹；同一份贴纸层在多板出现即归为一个共享办理单元。 */
  origin: string;
  layer: Layer;
  serial: string | null;
  boards: SharedUnitBoard[];
}

export interface DuplicateIssuance {
  origin: string;
  serial: string | null;
  receipts: {board: string; receipt: string}[];
}

export interface VenueReconciliation {
  venue: string;
  session: string;
  fingerprint: string;
  boards: BoardVenueResult[];
  verdicts: PieceVerdict[];
  counts: Record<VerdictStatus, number>;
  sharedUnits: SharedUnit[];
  duplicateIssuances: DuplicateIssuance[];
  /** 所有板面的拼装与试贴都闭环（不含原件归属冲突）时为 true。 */
  jointConfirmed: boolean;
}

export interface VenueBoardInput {
  id: string;
  board: Board;
  inputs: Envelope[];
  actions: Tryout[];
  participant: string;
  /**
   * 场地核对时采用的朝向序号，键为 `层/部件号`。
   * 通常也能从 place 动作的 pose 字段推导；对于装配即被拒、没有成功
   * place 记录的部件，由场地描述显式给出工人试贴的朝向。
   */
  poses?: Record<string, number> | undefined;
}

export interface VenueInput {
  venue: string;
  boards: VenueBoardInput[];
  /** 跨板共享的一次转向办理的会话标识；缺省由场地名派生。 */
  session?: string | undefined;
  /** 同一批送达的全部实物（可包含其他板与旧版原件），用于归属反查。 */
  batch?: Envelope[] | undefined;
  /** 已有的各板独立 KRC1 凭据摘要，用于阻止同一次试贴被重复独立签发。 */
  receiptSummaries?: VenueReceiptSummary[] | undefined;
}

export interface VenueReceiptSummary {
  board: string;
  receipt: string;
  /** reopenReceipt 得到的拼装方案中出现过的全部原件指纹。 */
  origins: string[];
}

function sha256(buffer: Buffer | string) {
  return createHash('sha256').update(buffer).digest('hex');
}

function fingerprintOf(raw: Buffer) {
  return sha256(raw);
}

function buildSerialIndex(envelopes: readonly Envelope[]) {
  const index = new Map<string, {serial: string; edition: number}>();
  for (const envelope of envelopes) {
    const fp = fingerprintOf(envelope.raw);
    if (!index.has(fp)) {
      index.set(fp, {serial: envelope.serial, edition: envelope.claimedEdition});
    }
  }
  return index;
}

const RETRIAL_MESSAGES: Record<string, string> = {
  'orientation-incomplete': '朝向资料不完整，无法按该朝向复核，需要补齐后重新试贴',
  'orientation-unavailable': '试贴选择的朝向不在新来件的朝向资料中，需要重新试贴',
  'outside-board': '旋转后的矩形超出板面范围，需要重新定位或试贴',
  'unknown-piece': '部件编号不在本板指定清单中（可能旋转后露出的是实物编号），需要核对原件并重新试贴',
  'missing-piece': '本板缺少该部件的有效原件，需要补齐并重新试贴',
  'same-layer-overlap': '同层部件在新位置重叠，需要重新试贴',
  'wrong-support': '声明的下层编号不属于相邻下层的指定部件，需要重新试贴',
  'support-missing': '新位置缺少已安装的下层支撑，需要重新试贴',
  'support-disjoint': '少量旋转后矩形与下层支撑不再相交，已没有支撑，需要重新试贴',
  'base-has-support': '第一层部件不应声明下层支撑，需要重新试贴',
  'trial-unplaced': '试贴动作中尚未完成放置，需要重新试贴',
  'trial-not-reviewed': '放置后缺少最终复检动作，需要重新复检',
  'different-participant': '试贴动作来自其他试贴员，不能计入本轮办理',
  'already-placed': '部件重复放置，需要按撤下后重装流程重新试贴',
  'not-placed': '部件尚未放置就执行了后续动作，需要重新试贴',
  'not-reviewed': '部件尚未完成复检',
};

function messageFor(code: string, fallback: string) {
  return RETRIAL_MESSAGES[code] ?? fallback;
}

interface KeyActions {
  all: Tryout[];
  lastPlace?: Tryout;
  lastReview?: Tryout;
}

function classifyBoard(spec: VenueBoardInput, batchIndex: Map<string, {serial: string; edition: number}>) {
  const explicitPoses = new Map<string, number>();
  for (const [key, pose] of Object.entries(spec.poses ?? {})) {
    if (Number.isInteger(pose) && pose >= 0 && pose <= 63) {
      explicitPoses.set(key, pose);
    }
  }
  const checked = review(spec.board, spec.inputs, spec.participant, spec.actions, {poses: explicitPoses});
  const {plan, outcome, intake} = checked;
  const boardIndex = buildSerialIndex(spec.inputs);

  const byKey = new Map<string, KeyActions>();
  for (const action of spec.actions) {
    const key = action.layer + '/' + action.piece;
    const group = byKey.get(key) ?? {all: []};
    group.all.push(action);
    if (action.kind === 'place') group.lastPlace = action;
    if (action.kind === 'review') group.lastReview = action;
    byKey.set(key, group);
  }
  const waitingByKey = new Map(outcome.waiting.map(row => [row.layer + '/' + row.piece, row]));

  const verdicts = new Map<string, PieceVerdict>();

  const describeOrigin = (fp: string | undefined): {serial: string; edition: number} | undefined => {
    if (!fp) return undefined;
    return batchIndex.get(fp) ?? boardIndex.get(fp);
  };

  // 1) 已进入有效拼装方案的部件：按归属与试贴闭环分类。
  for (const placement of plan.placements) {
    const key = placement.layer + '/' + placement.id;
    const group = byKey.get(key);
    const anchor = group?.lastPlace ?? group?.lastReview;
    const referenced = anchor?.fingerprint;
    const keyIndices = new Set((group?.all ?? []).map(a => a.index));
    const keyRefusals = outcome.refused.filter(row => keyIndices.has(row.index));
    const wrongCopy = keyRefusals.some(row => row.reason === 'wrong-copy')
      || (referenced !== undefined && referenced !== placement.origin);
    const waiting = waitingByKey.get(key);
    const originInfo = describeOrigin(placement.origin);
    const refInfo = describeOrigin(referenced);
    const base: PieceVerdict = {
      board: spec.id, layer: placement.layer, piece: placement.id,
      status: 'rechecked', code: 'new-position-recheck', message: '',
      pose: placement.pose, rotation: placement.rotation,
      rect: {x: placement.x, y: placement.y, width: placement.width, height: placement.height},
      origin: placement.origin,
      serial: originInfo?.serial, edition: originInfo?.edition,
      referenced, referencedSerial: refInfo?.serial,
      trialIndex: anchor?.index,
    };
    if (wrongCopy) {
      verdicts.set(key, {
        ...base, status: 'wrong-original', code: 'wrong-original',
        message: '试贴采用的原件指纹与装箱到本板的选中原件不一致：'
          + (refInfo?.serial ? '实际引用收件号 ' + refInfo.serial : '引用的原件不在本批装箱实物中')
          + '，不能凭相同坐标或外观认定为同一办理',
      });
    } else if (keyRefusals.length || waiting) {
      const code = keyRefusals[0]?.reason ?? ('trial-' + (waiting?.wanted ?? 'place'));
      verdicts.set(key, {
        ...base, status: 'needs-retrial', code,
        message: messageFor(code, '试贴未在新位置闭环，需要重新试贴'),
      });
    } else {
      verdicts.set(key, {
        ...base, status: 'rechecked', code: 'new-position-recheck',
        message: placement.oriented
          ? '允许的朝向资料完整，旋转后矩形与实际下层支撑相交，原件归属一致，可按新位置复核'
          : '位置、支撑与原件归属一致，可按新位置复核',
      });
    }
  }

  // 2) 未进入方案的部件：全部归入需要重新试贴，并保留装配拒绝原因。
  for (const rejection of plan.rejected) {
    const key = rejection.layer + '/' + rejection.id;
    if (verdicts.has(key)) continue;
    const group = byKey.get(key);
    const anchor = group?.lastPlace ?? group?.lastReview;
    const originFp = intake.selected[rejection.layer]?.fingerprint;
    const originInfo = describeOrigin(originFp);
    const referenced = anchor?.fingerprint;
    const refInfo = describeOrigin(referenced);
    verdicts.set(key, {
      board: spec.id, layer: rejection.layer, piece: rejection.id,
      status: 'needs-retrial', code: rejection.reason,
      message: messageFor(rejection.reason, '装配核验未通过，需要重新试贴'),
      pose: rejection.pose,
      rotation: rejection.rotation,
      rect: rejection.rect,
      origin: originFp,
      serial: originInfo?.serial, edition: originInfo?.edition,
      referenced, referencedSerial: refInfo?.serial,
      trialIndex: anchor?.index,
    });
  }

  const ordered = [...verdicts.values()].sort((a, b) =>
    LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer) || a.piece - b.piece);
  return {
    id: spec.id, edition: checked.board.edition, participant: spec.participant,
    approved: plan.approved, confirmed: outcome.confirmed,
    intake, plan, outcome, verdicts: ordered,
  };
}

function buildSharedUnits(reports: BoardVenueResult[], batchIndex: Map<string, {serial: string; edition: number}>) {
  const units = new Map<string, SharedUnit>();
  for (const report of reports) {
    for (const placement of report.plan.placements) {
      const fp = placement.origin;
      let unit = units.get(fp);
      if (!unit) {
        unit = {origin: fp, layer: placement.layer, serial: batchIndex.get(fp)?.serial ?? null, boards: []};
        units.set(fp, unit);
      }
      unit.boards.push({
        board: report.id, layer: placement.layer, piece: placement.id,
        pose: placement.pose, rotation: placement.rotation,
        status: report.verdicts.find(v => v.layer === placement.layer && v.piece === placement.id)?.status
          ?? 'needs-retrial',
      });
    }
  }
  return [...units.values()].filter(unit => new Set(unit.boards.map(b => b.board)).size > 1)
    .sort((a, b) => a.origin.localeCompare(b.origin));
}

export function findDuplicateIndependentIssuances(
  report: VenueReconciliation,
  receipts: readonly VenueReceiptSummary[],
): DuplicateIssuance[] {
  const conflicts: DuplicateIssuance[] = [];
  for (const unit of report.sharedUnits) {
    const covering = receipts.filter(r => r.origins.includes(unit.origin));
    const distinctReceipts = new Map<string, {board: string; receipt: string}>();
    for (const receipt of covering) {
      distinctReceipts.set(receipt.receipt, {board: receipt.board, receipt: receipt.receipt});
    }
    if (distinctReceipts.size > 1) {
      conflicts.push({origin: unit.origin, serial: unit.serial, receipts: [...distinctReceipts.values()]});
    }
  }
  return conflicts;
}

export function reconcileVenue(input: VenueInput): VenueReconciliation {
  if (!input || typeof input.venue !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(input.venue)
      || !Array.isArray(input.boards) || input.boards.length < 1 || input.boards.length > 16) {
    throw new RangeError('场地核对需要有效的场地标识和 1 到 16 块板面');
  }
  const ids = new Set<string>();
  for (const board of input.boards) {
    if (!board || !/^[a-z][a-z0-9-]{0,31}$/.test(board.id) || ids.has(board.id)) {
      throw new RangeError('板面标识无效或重复');
    }
    ids.add(board.id);
    if (!Array.isArray(board.inputs) || !board.inputs.length) {
      throw new RangeError('板面 ' + board.id + ' 缺少装箱实物');
    }
    if (!Array.isArray(board.actions)) {
      throw new RangeError('板面 ' + board.id + ' 缺少试贴记录');
    }
  }
  const batch: Envelope[] = input.batch ?? input.boards.flatMap(b => b.inputs);
  const batchIndex = buildSerialIndex(batch);
  const session = input.session?.trim() || ('venue-' + input.venue);

  const boards = input.boards.map(spec => classifyBoard(spec, batchIndex));
  const verdicts = boards.flatMap(b => b.verdicts);
  const counts: Record<VerdictStatus, number> = {rechecked: 0, 'wrong-original': 0, 'needs-retrial': 0};
  for (const verdict of verdicts) {
    counts[verdict.status]++;
  }
  const sharedUnits = buildSharedUnits(boards, batchIndex);
  const provisional: VenueReconciliation = {
    venue: input.venue, session, fingerprint: '', boards, verdicts, counts, sharedUnits,
    duplicateIssuances: [], jointConfirmed: boards.every(b => b.approved && b.confirmed),
  };
  provisional.duplicateIssuances = findDuplicateIndependentIssuances(provisional, input.receiptSummaries ?? []);
  const body = {
    venue: provisional.venue,
    session: provisional.session,
    boards: boards.map(b => ({
      id: b.id, edition: b.edition, approved: b.approved, confirmed: b.confirmed,
      outcomeFingerprint: b.outcome.fingerprint,
      verdicts: b.verdicts.map(v => ({
        board: v.board, layer: v.layer, piece: v.piece, status: v.status, code: v.code,
        pose: v.pose ?? null, rotation: v.rotation ?? null,
        rect: v.rect ?? null, origin: v.origin ?? null, referenced: v.referenced ?? null,
        serial: v.serial ?? null, referencedSerial: v.referencedSerial ?? null,
        trialIndex: v.trialIndex ?? null,
      })),
    })),
    sharedUnits: sharedUnits.map(u => ({
      origin: u.origin, layer: u.layer, serial: u.serial,
      boards: u.boards.map(b => ({board: b.board, layer: b.layer, piece: b.piece,
        pose: b.pose ?? null, rotation: b.rotation ?? null, status: b.status})),
    })),
  };
  provisional.fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return provisional;
}

/** 语义别名：与“场地试贴共同核对”的叫法对齐。 */
export const reviewVenue = reconcileVenue;
export const crossCheckVenue = reconcileVenue;
export const venueCheck = reconcileVenue;
export const checkVenue = reconcileVenue;
export const reconcileBoards = reconcileVenue;
