import { defaultPoseIndex, type OrientationPose, type OrientedPiece } from '../orientation.js';
import { overlaps, type AssemblyPlacement } from './assembly.js';

/**
 * 朝向几何工具：把多朝向件的某个候选朝向解析成板面规范坐标上的实际矩形，
 * 并按真实下层支撑判断该朝向是否成立。所有结论都基于实际矩形与原件归属，
 * 不依据外观或与旧板坐标是否相同。
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 旋转 90/270 度时落脚矩形宽高互换；任意角度只记录角度，几何以给定落脚矩形为准。 */
export function rotatedRect(base: Rect, rotation: number): Rect {
  const turn = ((Math.round(rotation) % 360) + 360) % 360;
  if (turn === 90 || turn === 270) {
    return {x: base.x, y: base.y, width: base.height, height: base.width};
  }
  return {...base};
}

export function isCompletePose(pose: OrientationPose | undefined): pose is OrientationPose {
  return !!pose && pose.complete
    && Number.isInteger(pose.x) && Number.isInteger(pose.y)
    && pose.width >= 1 && pose.height >= 1;
}

/** 解析部件最终采用的朝向；显式序号优先，否则取第一个完整朝向。 */
export function resolvePose(piece: OrientedPiece, wanted?: number): {index: number; pose?: OrientationPose} {
  const index = wanted !== undefined && Number.isInteger(wanted) && wanted >= 0
    ? wanted
    : defaultPoseIndex(piece);
  return {index, pose: piece.orientations[index]};
}

export function rectWithin(rect: Rect, board: {width: number; height: number}) {
  return rect.x >= 0 && rect.y >= 0
    && rect.x + rect.width <= board.width
    && rect.y + rect.height <= board.height;
}

/** 判断候选矩形是否与指定支撑件的实际放置矩形相交。 */
export function supportedBy(rect: Rect, support: AssemblyPlacement | undefined): boolean {
  return !!support && overlaps({id: 0, under: 0, ...rect}, support);
}

/** 场地核对分类的统一代码表（与 desk/venue.ts 的消息表对应）。 */
export const VENUE_VERDICT_CODES = {
  rechecked: 'new-position-recheck',
  wrongOriginal: 'wrong-original',
  orientationIncomplete: 'orientation-incomplete',
  orientationUnavailable: 'orientation-unavailable',
  supportDisjoint: 'support-disjoint',
  supportMissing: 'support-missing',
  outsideBoard: 'outside-board',
} as const;
