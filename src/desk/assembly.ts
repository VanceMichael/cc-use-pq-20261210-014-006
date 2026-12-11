import { LAYERS, type Intake, type Layer } from './intake.js';
import type { Piece } from '../sheet.js';
import { defaultPoseIndex } from '../orientation.js';

export interface Board {
  edition: number;
  width: number;
  height: number;
  required: Record<Layer, number[]>;
}

export interface AssemblyPlacement extends Piece {
  layer: Layer;
  origin: string;
  /** 多朝向原件实际采用的朝向序号与旋转角。 */
  pose?: number;
  rotation?: number;
  oriented?: boolean;
}

interface Placement extends AssemblyPlacement {}

interface Rejection {
  layer: Layer;
  id: number;
  reason: 'outside-board' | 'unknown-piece' | 'missing-piece' | 'same-layer-overlap' |
          'wrong-support' | 'support-missing' | 'support-disjoint' | 'base-has-support' |
          'orientation-incomplete' | 'orientation-unavailable';
  other?: number;
  /** 被拒部件实际采用（或试图采用）的落脚矩形，便于场地核对分类。 */
  rect?: {x: number; y: number; width: number; height: number} | undefined;
  pose?: number | undefined;
  rotation?: number | undefined;
}

export interface AssemblyOptions {
  /** 键为 `层/部件号`，值为朝向序号；来自试贴的 place 动作。 */
  poses?: ReadonlyMap<string, number>;
}

export interface Assembly {
  edition: number;
  approved: boolean;
  placements: Placement[];
  rejected: Rejection[];
}

function readIdList(raw: unknown, layer: Layer) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 128
      || raw.some(n => !Number.isInteger(n) || n < 1 || n > 65535) || new Set(raw).size !== raw.length) {
    throw new RangeError('展台指定部件无效：' + layer);
  }
  return [...raw].sort((a,b) => a-b) as number[];
}

export function readBoard(raw: Board): Board {
  const {edition, width, height, required} = raw;
  if (!Number.isInteger(edition) || edition < 1 || edition > 65535
      || [width,height].some(n => !Number.isInteger(n) || n < 1 || n > 2048) || !required) {
    throw new RangeError('展台版号或范围无效');
  }
  const layers = Object.fromEntries(LAYERS.map(layer => [layer, readIdList(required[layer], layer)])) as Board['required'];
  return {edition,width,height,required:layers};
}

export function overlaps(a: Piece, b: Piece) {
  return a.x < b.x+b.width && b.x < a.x+a.width && a.y < b.y+b.height && b.y < a.y+a.height;
}

export function assemblyPlan(intake: Intake, rawBoard: Board, options: AssemblyOptions = {}): Assembly {
  const board = readBoard(rawBoard);
  if (intake.edition !== board.edition) {
    throw new RangeError('到件核验与展台版号不一致');
  }
  const rejected: Rejection[] = [];
  const placements: Placement[] = [];
  let previous = new Map<number, Placement>();
  for (const [level, layer] of LAYERS.entries()) {
    const catalog = new Set(board.required[layer]);
    const incoming = intake.selected[layer];
    const candidates: Piece[] = [];
    const candidatePoses = new Map<number, {pose: number; rotation: number | undefined}>();
    const present = new Set<number>();
    for (const piece of incoming?.sheet.pieces ?? []) {
      if (!catalog.has(piece.id)) {
        rejected.push({layer,id:piece.id,reason:'unknown-piece'});
        continue;
      }
      present.add(piece.id);
      let effective: Piece = piece;
      let chosenPose: number | undefined;
      let rotation: number | undefined;
      const orientedPiece = incoming?.oriented?.pieces.find(op => op.id === piece.id);
      if (incoming?.oriented && orientedPiece) {
        const wanted = options.poses?.get(layer + '/' + piece.id);
        chosenPose = wanted ?? defaultPoseIndex(orientedPiece);
        const pose = orientedPiece.orientations[chosenPose];
        if (!pose) {
          rejected.push({layer,id:piece.id,reason:'orientation-unavailable',pose:chosenPose,
            ...(rotation !== undefined ? {rotation} : {})});
          continue;
        }
        if (!pose.complete) {
          rejected.push({layer,id:piece.id,reason:'orientation-incomplete',pose:chosenPose,
            rotation: pose.rotation,
            rect:{x:pose.x,y:pose.y,width:pose.width,height:pose.height}});
          continue;
        }
        rotation = pose.rotation;
        effective = {...piece, x:pose.x, y:pose.y, width:pose.width, height:pose.height};
      }
      if (effective.x < 0 || effective.y < 0
          || effective.x+effective.width > board.width || effective.y+effective.height > board.height) {
        rejected.push({layer,id:piece.id,reason:'outside-board',
          rect:{x:effective.x,y:effective.y,width:effective.width,height:effective.height},
          ...(chosenPose !== undefined ? {pose: chosenPose} : {}),
          ...(rotation !== undefined ? {rotation} : {})});
        continue;
      }
      const anchor = previous.get(effective.under);
      if (level === 0 && effective.under) {
        rejected.push({layer,id:piece.id,reason:'base-has-support'});
      } else if (level > 0 && !board.required[LAYERS[level-1]!].includes(effective.under)) {
        rejected.push({layer,id:piece.id,reason:'wrong-support',other:effective.under});
      } else if (level > 0 && !anchor) {
        rejected.push({layer,id:piece.id,reason:'support-missing',other:effective.under});
      } else if (anchor && !overlaps(anchor,effective)) {
        rejected.push({layer,id:piece.id,reason:'support-disjoint',other:anchor.id,
          rect:{x:effective.x,y:effective.y,width:effective.width,height:effective.height},
          ...(chosenPose !== undefined ? {pose: chosenPose} : {}),
          ...(rotation !== undefined ? {rotation} : {})});
      } else {
        candidates.push(effective);
        if (chosenPose !== undefined) {
          candidatePoses.set(piece.id, {pose:chosenPose, rotation});
        }
      }
    }
    for (const id of catalog) {
      if (!present.has(id)) {
        rejected.push({layer,id,reason:'missing-piece'});
      }
    }
    const valid = new Map<number, Placement>();
    for (const piece of candidates) {
      const collision = candidates.filter(x => x.id !== piece.id && overlaps(x,piece)).sort((a,b) => a.id-b.id)[0];
      if (collision) {
        const collisionPose = candidatePoses.get(piece.id)?.pose;
        const collisionRotation = candidatePoses.get(piece.id)?.rotation;
        rejected.push({layer,id:piece.id,reason:'same-layer-overlap',other:collision.id,
          rect:{x:piece.x,y:piece.y,width:piece.width,height:piece.height},
          ...(collisionPose !== undefined ? {pose: collisionPose} : {}),
          ...(collisionRotation !== undefined ? {rotation: collisionRotation} : {})});
      } else {
        const poseInfo = candidatePoses.get(piece.id);
        valid.set(piece.id, {
          ...piece, layer, origin:incoming!.fingerprint,
          ...(poseInfo ? {
            pose: poseInfo.pose,
            ...(poseInfo.rotation !== undefined ? {rotation: poseInfo.rotation} : {}),
            oriented: true as const,
          } : {}),
        });
      }
    }
    placements.push(...[...valid.values()].sort((a,b) => a.id-b.id));
    previous = valid;
  }
  rejected.sort((a,b) => a.layer.localeCompare(b.layer, 'en') || a.id-b.id);
  return {edition:board.edition, approved:rejected.length===0, placements, rejected};
}
