import { createHash } from 'node:crypto';
import { compareInputs, reopenReceipt } from './kit-receipt.js';
import { reconcileVenue, type VenueInput, type VenueReconciliation } from '../desk/venue.js';
import { LAYERS, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from '../desk/intake.js';
import type { Board } from '../desk/assembly.js';
import type { Tryout } from '../desk/trials.js';

/**
 * 场地联合核对凭据 KVR1。
 *
 * 一次跨相邻板面、含转向件的共同核对只形成一份联合凭据：它内嵌每块板的
 * 全部装箱原件与试贴记录，接收点不需要其他板面的实物即可整包复算。
 * 各板此前已签发的 KRC1 原凭据可以作为附件保留，旧版读者仍可按 KRC1
 * 原版格式用 verify/reopenReceipt 读出。
 */

const MAGIC = Buffer.from('KVR1');
const HASH = 32;
const MAX_METADATA = 2 * 1024 * 1024;
const MAX_VENUE_BYTES = 16 * 1024 * 1024;
const MAX_GROUPS = 16;
const MAX_RECEIPTS = 32;

class Reader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}

  take(length: number) {
    if (!Number.isInteger(length) || length < 0 || length > this.data.length - this.offset) {
      throw new RangeError('场地凭据在字节 ' + this.offset + ' 处截断');
    }
    const range = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return range;
  }
  small() { return this.take(1)[0]!; }
  short() { return this.take(2).readUInt16LE(); }
  word() { return this.take(4).readUInt32LE(); }
  end() {
    if (this.offset !== this.data.length) {
      throw new RangeError('场地凭据包含未登记的材料');
    }
  }
}

function digest(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest();
}

function numberBuffer(number: number, width: 2 | 4) {
  const raw = Buffer.alloc(width);
  raw.writeUIntLE(number, 0, width);
  return raw;
}

function bookedEnvelope(row: Envelope) {
  const label = Buffer.from(row.serial, 'ascii');
  const layer = LAYERS.indexOf(row.claimedLayer);
  return Buffer.concat([Buffer.from([label.length, layer]), numberBuffer(row.claimedEdition, 2),
    numberBuffer(row.raw.length, 4), digest(row.raw), label, row.raw]);
}

interface VenueMetaBoard {
  id: string;
  board: Board;
  participant: string;
  actions: Tryout[];
  poses?: Record<string, number>;
}

interface VenueMetaDocument {
  kind: 'KVR1';
  version: 1;
  venue: string;
  session: string;
  determination: string;
  boards: VenueMetaBoard[];
}

export interface IssuedVenueReceipt {
  raw: Buffer;
  report: VenueReconciliation;
}

export interface IssueVenueOptions {
  /** 随联合凭据一起归档的各板独立 KRC1 原凭据。 */
  receipts?: {board: string; receipt: Buffer}[] | undefined;
  /** 为 true 时要求所有板面拼装与试贴全部闭环才允许封存。 */
  requireQualified?: boolean | undefined;
}

export function issueVenueReceipt(input: VenueInput, options: IssueVenueOptions = {}): IssuedVenueReceipt {
  const embedded = options.receipts ?? [];
  if (embedded.length > MAX_RECEIPTS) {
    throw new RangeError('场地凭据附带的原凭据过多');
  }
  const receiptSummaries = embedded.map(item => {
    const opened = reopenReceipt(item.receipt);
    return {
      board: item.board,
      receipt: createHash('sha256').update(item.receipt).digest('hex'),
      origins: [...new Set(opened.plan.placements.map(p => p.origin))],
    };
  });
  const report = reconcileVenue({...input, receiptSummaries});
  if (report.duplicateIssuances.length) {
    const conflict = report.duplicateIssuances[0]!;
    throw new RangeError('同一次跨板试贴被写成多份独立签发：'
      + conflict.receipts.map(r => r.board + '(' + r.receipt.slice(0, 12) + ')').join('、')
      + (conflict.serial ? '，原件 ' + conflict.serial : ''));
  }
  if (options.requireQualified && !report.jointConfirmed) {
    throw new RangeError('场地核对仍有未闭环或归属冲突的部件，不能签发合格场地凭据');
  }

  const meta: VenueMetaDocument = {
    kind: 'KVR1', version: 1, venue: report.venue, session: report.session,
    determination: report.fingerprint,
    boards: input.boards.map(b => ({
      id: b.id, board: b.board, participant: b.participant, actions: b.actions,
      ...(b.poses ? {poses: b.poses} : {}),
    })),
  };
  const metaRaw = Buffer.from(JSON.stringify(meta));
  if (metaRaw.length > MAX_METADATA) {
    throw new RangeError('场地核对说明超出归档范围');
  }

  const groupBuffers: Buffer[] = [];
  let totalEnvelopes = 0;
  let totalBytes = 0;
  for (const spec of input.boards) {
    const list = [...spec.inputs].sort(compareInputs);
    totalEnvelopes += list.length;
    totalBytes += list.reduce((n, row) => n + row.raw.length, 0);
    if (list.length < 1 || list.length > MAX_DELIVERIES) {
      throw new RangeError('板面 ' + spec.id + ' 的来件数量无效');
    }
    const id = Buffer.from(spec.id, 'ascii');
    groupBuffers.push(Buffer.concat([Buffer.from([id.length]), id, numberBuffer(list.length, 2),
      ...list.map(bookedEnvelope)]));
  }
  if (totalEnvelopes > MAX_DELIVERIES * MAX_GROUPS || totalBytes > MAX_SOURCE_BYTES * MAX_GROUPS) {
    throw new RangeError('场地凭据内原件总量超出范围');
  }

  const receiptBuffers = embedded.map(item => {
    const id = Buffer.from(item.board, 'ascii');
    return Buffer.concat([Buffer.from([id.length]), id, numberBuffer(item.receipt.length, 4), item.receipt]);
  });

  const body = Buffer.concat([
    MAGIC, numberBuffer(metaRaw.length, 4), metaRaw,
    numberBuffer(input.boards.length, 2), ...groupBuffers,
    numberBuffer(embedded.length, 2), ...receiptBuffers,
  ]);
  if (body.length + HASH > MAX_VENUE_BYTES) {
    throw new RangeError('场地凭据过大');
  }
  return {raw: Buffer.concat([body, digest(body)]), report};
}

/** 别名：按“打包场地凭据”的叫法。 */
export const packVenueReceipt = issueVenueReceipt;
export const createVenueReceipt = issueVenueReceipt;

function readEnvelopes(r: Reader): Envelope[] {
  const count = r.short();
  if (count < 1 || count > MAX_DELIVERIES) {
    throw new RangeError('场地凭据内板面来件数量无效');
  }
  const result: Envelope[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (let i = 0; i < count; i++) {
    const labelSize = r.small();
    const layer = LAYERS[r.small()];
    const edition = r.short();
    const size = r.word();
    if (!layer || !labelSize || labelSize > 32 || size > remaining) {
      throw new RangeError('场地凭据内原件标签或字节范围无效');
    }
    remaining -= size;
    const signature = r.take(HASH);
    const label = new TextDecoder('utf-8', {fatal: true}).decode(r.take(labelSize));
    const raw = Buffer.from(r.take(size));
    if (!digest(raw).equals(signature)) {
      throw new RangeError('场地凭据内原件摘要不符');
    }
    const envelope: Envelope = {serial: label, claimedLayer: layer, claimedEdition: edition, raw};
    if (result.length && compareInputs(result.at(-1)!, envelope) > 0) {
      throw new RangeError('场地凭据内原件顺序无效');
    }
    result.push(envelope);
  }
  return result;
}

export interface OpenedVenueReceipt {
  fingerprint: string;
  venue: string;
  session: string;
  report: VenueReconciliation;
  receipts: {board: string; receipt: string; edition: number}[];
}

export function reopenVenueReceipt(file: Buffer): OpenedVenueReceipt {
  if (file.length < MAGIC.length + HASH || file.length > MAX_VENUE_BYTES) {
    throw new RangeError('场地凭据字节数超出允许范围');
  }
  const content = file.subarray(0, -HASH);
  if (!digest(content).equals(file.subarray(-HASH))) {
    throw new RangeError('场地凭据整体摘要不匹配');
  }
  const r = new Reader(content);
  if (!r.take(MAGIC.length).equals(MAGIC)) {
    throw new RangeError('场地凭据类型不受支持');
  }
  const metaSize = r.word();
  if (metaSize > MAX_METADATA) {
    throw new RangeError('场地核对说明超出限制');
  }
  const meta = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(r.take(metaSize))) as VenueMetaDocument;
  if (meta.kind !== 'KVR1' || meta.version !== 1 || !Array.isArray(meta.boards)) {
    throw new RangeError('场地凭据说明版本不受支持');
  }

  const groupCount = r.short();
  if (groupCount < 1 || groupCount > MAX_GROUPS) {
    throw new RangeError('场地凭据板面数量无效');
  }
  const groups = new Map<string, Envelope[]>();
  for (let i = 0; i < groupCount; i++) {
    const idSize = r.small();
    if (!idSize || idSize > 32) {
      throw new RangeError('场地凭据板面标记无效');
    }
    const id = new TextDecoder('utf-8', {fatal: true}).decode(r.take(idSize));
    groups.set(id, readEnvelopes(r));
  }

  const receiptCount = r.short();
  if (receiptCount > MAX_RECEIPTS) {
    throw new RangeError('场地凭据附带原凭据数量无效');
  }
  const embeddedReceipts: {board: string; bytes: Buffer}[] = [];
  for (let i = 0; i < receiptCount; i++) {
    const idSize = r.small();
    if (!idSize || idSize > 32) {
      throw new RangeError('场地凭据原凭据板面标记无效');
    }
    const board = new TextDecoder('utf-8', {fatal: true}).decode(r.take(idSize));
    const size = r.word();
    if (size < 8 + HASH || size > 1_200_000) {
      throw new RangeError('场地凭据内原凭据长度无效');
    }
    embeddedReceipts.push({board, bytes: Buffer.from(r.take(size))});
  }
  r.end();

  const openedReceipts = embeddedReceipts.map(item => {
    const opened = reopenReceipt(item.bytes);
    return {board: item.board, receipt: opened.receipt, edition: opened.plan.edition, opened};
  });
  const receiptSummaries = openedReceipts.map(item => ({
    board: item.board, receipt: item.receipt,
    origins: [...new Set(item.opened.plan.placements.map(p => p.origin))],
  }));

  const rebuilt: VenueInput = {
    venue: meta.venue,
    session: meta.session,
    receiptSummaries,
    boards: meta.boards.map(spec => {
      const inputs = groups.get(spec.id);
      if (!inputs) {
        throw new RangeError('场地凭据缺少板面 ' + spec.id + ' 的装箱原件');
      }
      return {
        id: spec.id, board: spec.board, participant: spec.participant, actions: spec.actions, inputs,
        ...(spec.poses ? {poses: spec.poses} : {}),
      };
    }),
  };
  const report = reconcileVenue(rebuilt);
  if (report.fingerprint !== meta.determination) {
    throw new RangeError('复算的场地核对结论与签发记录不一致');
  }
  return {
    fingerprint: createHash('sha256').update(file).digest('hex'),
    venue: report.venue, session: report.session, report,
    receipts: openedReceipts.map(({board, receipt, edition}) => ({board, receipt, edition})),
  };
}

/** 别名：按“打开/核验场地凭据”的叫法。 */
export const openVenueReceipt = reopenVenueReceipt;
export const verifyVenueReceipt = reopenVenueReceipt;

/** 跨进程的同会话签发登记（可选台账），防止同一次转向试贴被重复封存。 */
export interface VenueLedgerEntry {
  session: string;
  venue: string;
  fingerprint: string;
  issuedAt: string;
}

export function parseVenueLedger(raw: Buffer | string | null | undefined): Record<string, VenueLedgerEntry> {
  if (raw === null || raw === undefined || raw.length === 0) return {};
  const doc = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf-8')) as {
    sessions?: Record<string, VenueLedgerEntry>;
  };
  if (!doc || typeof doc !== 'object' || !doc.sessions || typeof doc.sessions !== 'object') {
    throw new RangeError('场地签发台账无效');
  }
  return doc.sessions;
}

export function assertVenueSessionFree(
  ledger: Record<string, VenueLedgerEntry>,
  entry: VenueLedgerEntry,
) {
  const previous = ledger[entry.session];
  if (previous && previous.fingerprint !== entry.fingerprint) {
    throw new RangeError('场地会话 ' + entry.session + ' 已登记另一次签发，不能重复签发同一次试贴');
  }
  if (previous && previous.fingerprint === entry.fingerprint) {
    throw new RangeError('场地会话 ' + entry.session + ' 的核对结果已经签发过');
  }
}
