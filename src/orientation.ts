import { createHash } from 'node:crypto';
import { openSheet, type Piece, type Sheet } from './sheet.js';

/**
 * 多朝向贴纸层（SKO1）。
 *
 * 常规层文件 SKT1 的每件部件只有一个规范矩形；新来的转向件允许同一件
 * 原件携带多个摆放朝向（pose）。每个朝向是一组已经落到板面规范坐标上的
 * 矩形（90/270 度时宽高互换），并记录相对原件的旋转角。
 *
 * 与 SKT1 不同，SKO1 允许“朝向资料不完整”的记录随摘要完好的文件到达：
 * 线格式仍有完整摘要，语义上缺字段的朝向会被标记为 complete=false，
 * 由场地核对把对应部件归入“确实需要重新试贴”，而不是把整批材料判坏。
 */

export const ORIENT_MAGIC = Buffer.from('SKO1');
export const ORIENT_LAYERS = ['A', 'B', 'C'] as const;
export type OrientLayer = typeof ORIENT_LAYERS[number];

const HEADER = 12;
const PIECE_HEAD = 6;
const POSE_ROW = 12;
const DIGEST = 32;
const MAX_PIECES = 128;
const MAX_POSES = 16;
const MAX_ROTATION = 360;

export interface OrientationPose {
  /** 相对原件的旋转角（度），仅作记录；几何以 x/y/width/height 的落脚矩形为准。 */
  rotation: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 该朝向资料是否完整可用；打包时缺几何字段会自动置为 false。 */
  complete: boolean;
  /** 不完整原因（可读代码），完整时为空数组。 */
  defects: string[];
}

export interface OrientedPiece {
  id: number;
  /** 声明的下层部件编号；0 表示第一层无支撑。 */
  under: number;
  orientations: OrientationPose[];
}

export interface OrientationSheet {
  format: 'SKO1';
  edition: number;
  layer: OrientLayer;
  pieces: OrientedPiece[];
}

/** 描述文件（JSON）里的朝向，可以省略字段；打包器负责保留“不完整”状态。 */
export interface OrientationPoseInput {
  rotation?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  complete?: boolean;
}

export interface OrientedPieceInput {
  id: number;
  under?: number;
  orientations?: OrientationPoseInput[];
}

export interface OrientationSheetInput {
  edition: number;
  layer: OrientLayer | string;
  pieces: OrientedPieceInput[];
}

function integer(value: unknown, label: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(label + ' 超出允许范围');
  }
  return value;
}

function sha256(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest();
}

function readLayer(value: unknown): OrientLayer {
  if (typeof value !== 'string' || !(ORIENT_LAYERS as readonly string[]).includes(value)) {
    throw new RangeError('贴纸层次仅支持 A、B、C');
  }
  return value as OrientLayer;
}

function normalizePose(input: OrientationPoseInput | undefined, position: string): OrientationPose {
  const raw = input ?? {};
  const defects: string[] = [];
  const rotation = typeof raw.rotation === 'number' && Number.isInteger(raw.rotation)
    && Math.abs(raw.rotation) <= MAX_ROTATION ? raw.rotation : 0;
  if (raw.rotation !== undefined && (typeof raw.rotation !== 'number' || !Number.isInteger(raw.rotation)
      || Math.abs(raw.rotation) > MAX_ROTATION)) {
    defects.push('rotation-invalid');
  }
  const coord = (key: 'x' | 'y'): number => {
    const value = raw[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= -2048 && value <= 2048) {
      return value;
    }
    defects.push(key + '-missing');
    return 0;
  };
  const dim = (key: 'width' | 'height'): number => {
    const value = raw[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2048) {
      return value;
    }
    defects.push(key + '-missing');
    return 0;
  };
  const x = coord('x');
  const y = coord('y');
  const width = dim('width');
  const height = dim('height');
  if (typeof raw.complete === 'boolean') {
    if (!raw.complete && defects.length === 0) {
      defects.push('marked-incomplete');
    }
    return {rotation, x, y, width, height, complete: raw.complete && defects.length === 0, defects};
  }
  return {rotation, x, y, width, height, complete: defects.length === 0, defects};
}

export function normalizeOrientationSheet(input: OrientationSheetInput): OrientationSheet {
  if (!input || typeof input !== 'object') {
    throw new RangeError('朝向层描述无效');
  }
  const edition = integer(input.edition, '版号', 1, 65535);
  const layer = readLayer(input.layer);
  if (!Array.isArray(input.pieces) || input.pieces.length < 1 || input.pieces.length > MAX_PIECES) {
    throw new RangeError('朝向部件数量必须在 1 到 ' + MAX_PIECES + ' 之间');
  }
  const ids = new Set<number>();
  const pieces: OrientedPiece[] = input.pieces.map((row, pos) => {
    const id = integer(row?.id, '朝向部件编号', 1, 65535);
    if (ids.has(id)) {
      throw new RangeError('朝向部件编号重复');
    }
    ids.add(id);
    const under = row.under === undefined ? 0 : integer(row.under, '底层部件编号', 0, 65535);
    const posesRaw = row.orientations ?? [];
    if (!Array.isArray(posesRaw) || posesRaw.length > MAX_POSES) {
      throw new RangeError('部件 ' + id + ' 的朝向数量无效');
    }
    const orientations = posesRaw.map((pose, i) =>
      normalizePose(pose, '部件 ' + id + ' 朝向 ' + i));
    return {id, under, orientations};
  });
  return {format: 'SKO1', edition, layer, pieces};
}

/**
 * 打包 SKO1 二进制。与 packSheet 不同，语义不完整的朝向不会抛错：
 * 它们以 complete 标志落盘，等待场地核对环节识别。
 */
export function packOrientationSheet(input: OrientationSheetInput | OrientationSheet): Buffer {
  const sheet = 'format' in input && input.format === 'SKO1'
    ? input as OrientationSheet
    : normalizeOrientationSheet(input as OrientationSheetInput);
  const layerIndex = ORIENT_LAYERS.indexOf(sheet.layer);
  if (layerIndex < 0) {
    throw new RangeError('贴纸层次仅支持 A、B、C');
  }
  const blocks = sheet.pieces.map(piece => {
    if (piece.orientations.length > MAX_POSES) {
      throw new RangeError('部件 ' + piece.id + ' 朝向过多');
    }
    const block = Buffer.alloc(PIECE_HEAD + POSE_ROW * piece.orientations.length);
    block.writeUInt16LE(piece.id, 0);
    block.writeUInt16LE(piece.under, 2);
    block.writeUInt8(piece.orientations.length, 4);
    block.writeUInt8(0, 5);
    piece.orientations.forEach((pose, i) => {
      const at = PIECE_HEAD + i * POSE_ROW;
      block.writeInt16LE(pose.rotation, at + 0);
      block.writeInt16LE(pose.x, at + 2);
      block.writeInt16LE(pose.y, at + 4);
      block.writeUInt16LE(pose.width, at + 6);
      block.writeUInt16LE(pose.height, at + 8);
      block.writeUInt8(pose.complete ? 1 : 0, at + 10);
      block.writeUInt8(0, at + 11);
    });
    return block;
  });
  const body = Buffer.concat([
    (() => {
      const head = Buffer.alloc(HEADER);
      ORIENT_MAGIC.copy(head, 0);
      head.writeUInt16LE(sheet.edition, 4);
      head.writeUInt8(layerIndex, 6);
      head.writeUInt16LE(sheet.pieces.length, 7);
      head.writeUInt16LE(PIECE_HEAD + POSE_ROW, 9);
      head.writeUInt8(1, 11); // 朝向格式版本
      return head;
    })(),
    ...blocks,
  ]);
  return Buffer.concat([body, sha256(body)]);
}

function parseOrientationBody(body: Buffer): OrientationSheet {
  if (body.length < HEADER || !body.subarray(0, 4).equals(ORIENT_MAGIC)) {
    throw new RangeError('缺少完整的多朝向层文件头');
  }
  const edition = integer(body.readUInt16LE(4), '版号', 1, 65535);
  const layerIndex = integer(body[6]!, '贴纸层次', 0, 2);
  const layer = ORIENT_LAYERS[layerIndex];
  if (!layer) {
    throw new RangeError('多朝向层的层次不受支持');
  }
  const count = integer(body.readUInt16LE(7), '朝向部件数量', 1, MAX_PIECES);
  if (body.readUInt16LE(9) !== PIECE_HEAD + POSE_ROW) {
    throw new RangeError('多朝向层记录长度不符');
  }
  if (body[11] !== 1) {
    throw new RangeError('发现不支持的多朝向格式版本');
  }
  const pieces: OrientedPiece[] = [];
  let offset = HEADER;
  for (let p = 0; p < count; p++) {
    if (offset + PIECE_HEAD > body.length) {
      throw new RangeError('多朝向部件记录截断');
    }
    const id = body.readUInt16LE(offset);
    const under = body.readUInt16LE(offset + 2);
    const poseCount = body[offset + 4]!;
    if (body[offset + 5] !== 0 || poseCount > MAX_POSES) {
      throw new RangeError('多朝向部件记录标记无效');
    }
    if (id < 1 || id > 65535 || under > 65535) {
      throw new RangeError('多朝向部件编号越界');
    }
    const orientations: OrientationPose[] = [];
    let cursor = offset + PIECE_HEAD;
    for (let i = 0; i < poseCount; i++) {
      if (cursor + POSE_ROW > body.length) {
        throw new RangeError('朝向记录截断');
      }
      const rotation = body.readInt16LE(cursor);
      const x = body.readInt16LE(cursor + 2);
      const y = body.readInt16LE(cursor + 4);
      const width = body.readUInt16LE(cursor + 6);
      const height = body.readUInt16LE(cursor + 8);
      const flags = body[cursor + 10]!;
      if (body[cursor + 11] !== 0) {
        throw new RangeError('朝向记录保留标记无效');
      }
      const defects: string[] = [];
      if (rotation < -MAX_ROTATION || rotation > MAX_ROTATION) defects.push('rotation-invalid');
      if (x < -2048 || x > 2048 || y < -2048 || y > 2048) defects.push('coordinate-out-of-range');
      if (width < 1 || width > 2048) defects.push('width-missing');
      if (height < 1 || height > 2048) defects.push('height-missing');
      const complete = flags === 1 && defects.length === 0;
      if (flags !== 1 && flags !== 0) defects.push('flags-invalid');
      if (flags === 0 && defects.length === 0) defects.push('marked-incomplete');
      orientations.push({rotation, x, y, width, height, complete, defects});
      cursor += POSE_ROW;
    }
    pieces.push({id, under, orientations});
    offset = cursor;
  }
  if (offset !== body.length) {
    throw new RangeError('多朝向层尾部有未登记材料');
  }
  return {format: 'SKO1', edition, layer, pieces};
}

export function openOrientationSheet(file: Buffer): OrientationSheet {
  if (file.length < HEADER + DIGEST || !file.subarray(0, 4).equals(ORIENT_MAGIC)) {
    throw new RangeError('缺少完整的多朝向层文件头');
  }
  const size = file.length - DIGEST;
  if (!sha256(file.subarray(0, size)).equals(file.subarray(size))) {
    throw new RangeError('多朝向层文件摘要不符');
  }
  return parseOrientationBody(file.subarray(0, size));
}

/** 解析 JSON 形式的朝向描述（新来件也可以是可读 JSON 原件）。 */
export function openOrientationJson(file: Buffer): OrientationSheet {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(file));
  } catch (error) {
    throw new RangeError('多朝向 JSON 原件无法解析：' + (error instanceof Error ? error.message : String(error)));
  }
  const doc = value as Partial<OrientationSheetInput> & {format?: string; kind?: string};
  if (doc && (doc.format === 'SKO1' || doc.kind === 'oriented-sheet'
      || (Array.isArray(doc.pieces) && doc.pieces.some(p => Array.isArray((p as OrientedPieceInput)?.orientations))))) {
    return normalizeOrientationSheet(doc as OrientationSheetInput);
  }
  throw new RangeError('不是多朝向层描述');
}

/**
 * 统一识别层原件：常规 SKT1、二进制 SKO1、JSON 朝向描述。
 * 识别不出时按常规层报错，由到件核验记为 damaged。
 */
export type ParsedLayer =
  | {kind: 'regular'; sheet: Sheet}
  | {kind: 'oriented'; sheet: OrientationSheet};

export function parseLayerFile(raw: Buffer): ParsedLayer {
  if (raw.length >= 4 && raw.subarray(0, 4).equals(ORIENT_MAGIC)) {
    return {kind: 'oriented', sheet: openOrientationSheet(raw)};
  }
  const trimmed = raw.subarray(0, Math.min(raw.length, 64)).toString('utf-8').trimStart();
  if (trimmed.startsWith('{')) {
    try {
      return {kind: 'oriented', sheet: openOrientationJson(raw)};
    } catch (error) {
      if (error instanceof RangeError && /不是多朝向层描述/.test(error.message)) {
        // 落到常规层解析，给出 SKT1 的标准报错
      } else {
        throw error;
      }
    }
  }
  return {kind: 'regular', sheet: openSheet(raw)};
}

/** 取部件的默认朝向：第一个完整朝向，否则第一个记录。 */
export function defaultPoseIndex(piece: OrientedPiece): number {
  const complete = piece.orientations.findIndex(pose => pose.complete);
  return complete >= 0 ? complete : 0;
}

/**
 * 把多朝向件投影成一件常规 Piece（使用默认朝向），
 * 供只认识单一矩形的既有清点/表面/凭据路径安全使用。
 */
export function projectOrientedPiece(piece: OrientedPiece): Piece {
  const pose = piece.orientations[defaultPoseIndex(piece)];
  return {
    id: piece.id,
    x: pose?.x ?? 0,
    y: pose?.y ?? 0,
    width: pose?.width ?? 0,
    height: pose?.height ?? 0,
    under: piece.under,
  };
}

export function poseLabel(pose: OrientationPose, index: number): string {
  return pose.complete ? 'pose-' + index + '-' + pose.rotation + 'deg'
    : 'pose-' + index + '-incomplete';
}
