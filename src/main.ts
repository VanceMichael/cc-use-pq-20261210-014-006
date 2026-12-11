import { pathToFileURL } from 'node:url';
import { issueReceipt, reopenReceipt, review } from './archive/kit-receipt.js';
import { exportShow,openShow } from './archive/show-copy.js';
import { openLot,packLot,MAX_LOT } from './archive/delivery-lot.js';
import {
  issueVenueReceipt, reopenVenueReceipt, parseVenueLedger,
  type VenueLedgerEntry,
} from './archive/venue-receipt.js';
import { collectVisible,inspectEditionChange } from './desk/edition-review.js';
import { reworkList } from './desk/diagnostics.js';
import { resolveInspections } from './desk/reinspection.js';
import { pickSurface,surveySurface } from './desk/surface.js';
import { assemblyPlan } from './desk/assembly.js';
import { attendance, compareEditions, sceneOf } from './desk/inspection.js';
import { acceptDeliveries, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from './desk/intake.js';
import { reconcileVenue, type VenueBoardInput, type VenueInput } from './desk/venue.js';
import { installResult, readJSON, readLocal } from './io.js';
import { packSheet } from './sheet.js';
import { openOrientationSheet, packOrientationSheet, parseLayerFile } from './orientation.js';

const VENUE_RECEIPT_MAX = 16 * 1024 * 1024;

const COMMAND_ALIASES: Record<string, string> = {
  'pack-orientation': 'pack-orient',
  'pack-oriented': 'pack-orient',
  'orient-pack': 'pack-orient',
  'orient-sheet': 'pack-orient',
  'pack-rotated': 'pack-orient',
  'pack-rotation': 'pack-orient',
  'orient-inspect': 'inspect-orient',
  'inspect-rotation': 'inspect-orient',
  'rotation-inspect': 'inspect-orient',
  orient: 'inspect-orient',
  reconcile: 'venue',
  'reconcile-venue': 'venue',
  'cross-check': 'venue',
  crosscheck: 'venue',
  'cross-check-venue': 'venue',
  'venue-check': 'venue',
  'check-venue': 'venue',
  boards: 'venue',
  'multi-board': 'venue',
  'joint-check': 'venue',
  'joint-issue': 'issue-venue',
  'venue-issue': 'issue-venue',
  'issue-joint': 'issue-venue',
  'joint-receipt': 'issue-venue',
  'verify-venue': 'verify-venue',
  'venue-verify': 'verify-venue',
  'open-venue': 'verify-venue',
  'verify-joint': 'verify-venue',
  'receive-venue': 'receive-venue',
  'venue-receive': 'receive-venue',
  'receive-joint': 'receive-venue',
};

const USAGE = [
  'pack SHEET_JSON DESTINATION',
  'inspect SHEET',
  'pack-orient ORIENT_JSON DESTINATION',
  'inspect-orient ORIENT_SHEET',
  'inventory BOARD ARRIVALS',
  'trial BOARD ARRIVALS PARTICIPANT ACTIONS',
  'rework BOARD ARRIVALS PARTICIPANT ACTIONS',
  'issue BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION',
  'venue VENUE_JSON',
  'issue-venue VENUE_JSON DESTINATION',
  'verify-venue RECEIPT',
  'receive-venue RECEIPT [BOARD]',
  'verify RECEIPT',
  'area RECEIPT X Y WIDTH HEIGHT',
  'compare BEFORE_RECEIPT AFTER_RECEIPT',
  'pack-lot ARRIVALS OUTPUT',
  'lot LOT',
  'surface RECEIPT X Y WIDTH HEIGHT',
  'pick RECEIPT X Y',
  'reinspect RECEIPT NOTES',
  'send-show INPUT_LIST OUTPUT',
  'receive-show FILE [STATION]',
  'review-change BEFORE_RECEIPT AFTER_RECEIPT CHECKPOINTS',
  'coverage RECEIPT REGIONS',
];

async function arrivalEnvelopes(list: unknown): Promise<Envelope[]> {
  if (!Array.isArray(list) || !list.length || list.length>MAX_DELIVERIES) {
    throw new RangeError('到件清单无效');
  }
  const result: Envelope[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (const item of list) {
    const {serial, claimedLayer, claimedEdition, file} = item as {
      serial: string; claimedLayer: Envelope['claimedLayer']; claimedEdition: number; file: string;
    };
    if (typeof file!=='string' || !file) {
      throw new RangeError('到件清单缺少原始层文件路径');
    }
    const raw = await readLocal(file,remaining);
    remaining -= raw.length;
    result.push({serial,claimedLayer,claimedEdition,raw});
  }
  return result;
}

async function access(path: string) {
  return arrivalEnvelopes(await readJSON(path));
}

interface VenueBoardFile {
  id?: string;
  name?: string;
  station?: string;
  board?: unknown;
  boardFile?: string;
  boardPath?: string;
  arrivals?: unknown;
  arrivalsFile?: string;
  arrivalsPath?: string;
  list?: unknown;
  actions?: unknown;
  actionsFile?: string;
  actionsPath?: string;
  log?: unknown;
  participant?: string;
  tester?: string;
  poses?: Record<string, number>;
}

interface VenueDescriptorFile {
  venue: string;
  session?: string;
  ledger?: string;
  lot?: string;
  requireQualified?: boolean;
  boards: VenueBoardFile[];
  receipts?: Record<string, string>;
}

async function resolveVenueDescriptor(path: string, withReceipts: boolean) {
  const descriptor = await readJSON(path) as VenueDescriptorFile;
  if (!descriptor || typeof descriptor.venue !== 'string' || !Array.isArray(descriptor.boards)
      || descriptor.boards.length < 1 || descriptor.boards.length > 16) {
    throw new RangeError('场地核对描述无效');
  }
  const boards: VenueBoardInput[] = [];
  const allInputs: Envelope[] = [];
  for (const row of descriptor.boards) {
    const boardId = row?.id ?? row?.name ?? row?.station;
    const boardSource = row?.board ?? row?.boardFile ?? row?.boardPath;
    if (!row || typeof boardId !== 'string'
        || (typeof boardSource !== 'string'
          && (typeof boardSource !== 'object' || boardSource === null))) {
      throw new RangeError('场地板面描述无效');
    }
    const board = typeof boardSource === 'string' ? await readJSON(boardSource) : boardSource;
    const arrivalsSource = row.arrivals ?? row.arrivalsFile ?? row.arrivalsPath ?? row.list;
    if (arrivalsSource === undefined) {
      throw new RangeError('板面 ' + boardId + ' 缺少到件清单');
    }
    const inputs = await arrivalEnvelopes(
      typeof arrivalsSource === 'string' ? await readJSON(arrivalsSource) : arrivalsSource);
    const actionsSource = row.actions ?? row.actionsFile ?? row.actionsPath ?? row.log;
    const actions = typeof actionsSource === 'string' ? await readJSON(actionsSource) : actionsSource;
    if (!Array.isArray(actions)) {
      throw new RangeError('板面 ' + boardId + ' 缺少试贴动作记录');
    }
    const participant = typeof (row.participant ?? row.tester) === 'string'
      && (row.participant ?? row.tester) ? (row.participant ?? row.tester) as string : 'tester';
    const poses = row.poses && typeof row.poses === 'object' ? row.poses : undefined;
    boards.push({id: boardId, board: board as VenueBoardInput['board'], inputs,
      actions: actions as VenueBoardInput['actions'], participant,
      ...(poses ? {poses} : {})});
    allInputs.push(...inputs);
  }
  let lotSummary: unknown = null;
  const batch = [...allInputs];
  if (descriptor.lot) {
    const scanned = openLot(await readLocal(descriptor.lot, MAX_LOT));
    lotSummary = {
      directory: scanned.directory, expectedBytes: scanned.expectedBytes,
      entries: scanned.entries.map(entry => ({
        serial: entry.serial, claimedLayer: entry.claimedLayer, claimedEdition: entry.claimedEdition,
        bytes: entry.bytes, received: entry.received, state: entry.state, fingerprint: entry.fingerprint,
      })),
    };
    batch.push(...scanned.available);
  }
  const input: VenueInput = {venue: descriptor.venue, session: descriptor.session, boards, batch};
  let receipts: {board: string; receipt: Buffer}[] | undefined;
  if (withReceipts && descriptor.receipts) {
    receipts = [];
    for (const [board, receiptPath] of Object.entries(descriptor.receipts)) {
      receipts.push({board, receipt: await readLocal(receiptPath, 1_200_000)});
    }
  }
  return {descriptor, input, lotSummary, receipts};
}

async function readOptionalJson(path: string): Promise<unknown | null> {
  try {
    return await readJSON(path);
  } catch (error) {
    if (error instanceof Error && /no such file|ENOENT/i.test(error.message)) {
      return null;
    }
    // readLocal 在文件不存在时抛的是 fs 错误（含 ENOENT code），这里再按 code 兜底。
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function count(args: string[], expected: number) {
  if (args.length!==expected) {
    throw new RangeError('命令参数数量无效');
  }
}

export async function dispatch(name: string | undefined, args: string[]) {
  if (name===undefined || name==='help' || name==='--help') {
    return {usage:USAGE};
  }
  name = COMMAND_ALIASES[name] ?? name;
  if (name==='pack') {
    count(args,2);
    const raw = packSheet(await readJSON(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='pack-orient') {
    count(args,2);
    const raw = packOrientationSheet(await readJSON(args[0]!));
    await installResult(args[1]!,raw);
    const opened = openOrientationSheet(raw);
    return {bytes:raw.length, edition:opened.edition, layer:opened.layer,
      pieces:opened.pieces.map(p=>({id:p.id,under:p.under,poses:p.orientations.length,
        incomplete:p.orientations.filter(pose=>!pose.complete).length}))};
  }
  if (name==='inspect') {
    count(args,1);
    const parsed = parseLayerFile(await readLocal(args[0]!,MAX_SOURCE_BYTES));
    return parsed.sheet;
  }
  if (name==='inspect-orient') {
    count(args,1);
    return parseLayerFile(await readLocal(args[0]!,MAX_SOURCE_BYTES)).sheet;
  }
  if (name==='inventory') {
    count(args,2);
    const board = await readJSON(args[0]!);
    const inbox = acceptDeliveries(await access(args[1]!),board.edition);
    return attendance(inbox,assemblyPlan(inbox,board));
  }
  if (name==='issue' || name==='trial' || name==='rework') {
    count(args,name==='issue'?5:4);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    if (name!=='issue') {
      const result=review(board,input,args[2]!,actions);
      return name==='trial'?result:reworkList(result.intake,result.plan,result.outcome);
    }
    const raw = issueReceipt(board,input,args[2]!,actions);
    await installResult(args[4]!,raw);
    return {bytes:raw.length};
  }
  if (name==='venue') {
    count(args,1);
    const {input, lotSummary} = await resolveVenueDescriptor(args[0]!, false);
    const report = reconcileVenue(input);
    return lotSummary ? {...report, lot:lotSummary} : report;
  }
  if (name==='issue-venue') {
    count(args,2);
    const {descriptor, input, receipts} = await resolveVenueDescriptor(args[0]!, true);
    const issued = issueVenueReceipt(input, {
      receipts,
      requireQualified: descriptor.requireQualified === true,
    });
    let ledgerRecorded = false;
    if (descriptor.ledger) {
      const existing = await readOptionalJson(descriptor.ledger);
      const sessions = existing ? parseVenueLedger(Buffer.from(JSON.stringify(existing))) : {};
      const prior = sessions[issued.report.session];
      if (prior && prior.fingerprint !== issued.report.fingerprint) {
        throw new RangeError('场地会话 ' + issued.report.session + ' 已登记另一次签发，拒绝重复签发');
      }
      await installResult(args[1]!, issued.raw);
      if (!prior || prior.fingerprint !== issued.report.fingerprint) {
        const entry: VenueLedgerEntry = {
          session: issued.report.session, venue: issued.report.venue,
          fingerprint: issued.report.fingerprint, issuedAt: new Date().toISOString(),
        };
        sessions[entry.session] = entry;
        await installResult(descriptor.ledger, Buffer.from(JSON.stringify({sessions},null,2)));
        ledgerRecorded = true;
      }
    } else {
      await installResult(args[1]!, issued.raw);
    }
    return {bytes:issued.raw.length, fingerprint:issued.report.fingerprint,
      session:issued.report.session, counts:issued.report.counts,
      sharedUnits:issued.report.sharedUnits.length, duplicateIssuances:issued.report.duplicateIssuances.length,
      ledgerRecorded};
  }
  if (name==='verify-venue') {
    count(args,1);
    return reopenVenueReceipt(await readLocal(args[0]!,VENUE_RECEIPT_MAX));
  }
  if (name==='receive-venue') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('场地交接读取需提供文件和可选板面标识');
    }
    const opened = reopenVenueReceipt(await readLocal(args[0]!,VENUE_RECEIPT_MAX));
    if (args.length===1) {
      return opened;
    }
    const boardId = args[1]!;
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(boardId)) {
      throw new RangeError('板面接收点标识无效');
    }
    return {
      fingerprint: opened.fingerprint, venue: opened.venue, session: opened.session, board: boardId,
      boardResult: opened.report.boards.find(row => row.id === boardId) ?? null,
      receipts: opened.receipts,
    };
  }
  if (name==='pack-lot') {
    count(args,2);
    const raw=packLot(await access(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='lot') {
    count(args,1);
    const scanned=openLot(await readLocal(args[0]!,MAX_LOT));
    return {directory:scanned.directory,expectedBytes:scanned.expectedBytes,entries:scanned.entries};
  }
  if (name==='reinspect') {
    count(args,2);
    const opened=reopenReceipt(await readLocal(args[0]!,1_200_000));
    return resolveInspections(opened.intake,opened.plan,opened.outcome,await readJSON(args[1]!));
  }
  if (name==='send-show') {
    count(args,2);
    const list=await readJSON(args[0]!);
    if (!Array.isArray(list) || list.length<1 || list.length>16) {
      throw new RangeError('展台交接清单无效');
    }
    let remaining=3*1024*1024;
    const items=[];
    for (const row of list) {
      const receipt=await readLocal(row.receipt,Math.min(1_200_000,remaining));
      const notes=await readJSON(row.notes);
      remaining-=receipt.length;
      items.push({station:row.station,receipt,notes});
    }
    const raw=exportShow(items);
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='receive-show') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('展台交接读取需提供文件和可选接收点');
    }
    return openShow(await readLocal(args[0]!,3*1024*1024),args[1]);
  }
  if (name==='review-change') {
    count(args,3);
    const before=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const after=reopenReceipt(await readLocal(args[1]!,1_200_000));
    return inspectEditionChange(before,after,await readJSON(args[2]!));
  }
  if (name==='coverage') {
    count(args,2);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const areas=await readJSON(args[1]!);
    if (!Array.isArray(areas) || areas.length<1 || areas.length>80) {
      throw new RangeError('抽查区域必须在 1 到 80 项之间');
    }
    return collectVisible(areas.map(region=>surveySurface(receipt.plan,region)));
  }
  if (name==='surface' || name==='pick') {
    count(args,name==='surface'?5:3);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const [x,y,width,height]=args.slice(1).map(Number);
    return name==='pick'?pickSurface(receipt.plan,x!,y!):surveySurface(receipt.plan,{x:x!,y:y!,width:width!,height:height!});
  }
  if (name==='area' || name==='verify' || name==='compare') {
    count(args,name==='compare'?2:name==='verify'?1:5);
    const first = reopenReceipt(await readLocal(args[0]!,1_200_000));
    if (name==='verify') {
      return first;
    }
    if (name==='area') {
      if (!args.slice(1).every(value=>/^-?\d{1,5}$/.test(value))) {
        throw new RangeError('查验区域需要四个有效整数');
      }
      const [x,y,width,height] = args.slice(1).map(Number);
      return sceneOf(first.plan,{x:x!,y:y!,width:width!,height:height!});
    }
    const next = reopenReceipt(await readLocal(args[1]!,1_200_000));
    return compareEditions(first.plan,next.plan);
  }
  throw new RangeError('不识别的办理命令：'+name);
}

export async function main(argv: string[]) {
  try {
    process.stdout.write(JSON.stringify(await dispatch(argv[0],argv.slice(1)),null,2)+'\n');
    return 0;
  } catch (error) {
    process.stderr.write(JSON.stringify({error:error instanceof Error?error.message:String(error)})+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
