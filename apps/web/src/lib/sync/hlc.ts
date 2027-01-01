import {
  advanceHlcCounter,
  formatHlc,
  HLC_MAX_COUNTER,
  tickHlc,
  type HlcState,
} from "./hlc-core";

export { formatHlc, HLC_MAX_COUNTER, tickHlc, type HlcState };

export const DEFAULT_MAX_DRIFT_MS = 60_000;

export class HlcClockDriftError extends Error {
  readonly remoteWallMs: number;
  readonly localNowMs: number;
  readonly maxDriftMs: number;

  constructor(remoteWallMs: number, localNowMs: number, maxDriftMs: number) {
    super(
      `Remote HLC wall time (${remoteWallMs}) exceeds local clock (${localNowMs}) by more than ${maxDriftMs}ms`,
    );
    this.name = "HlcClockDriftError";
    this.remoteWallMs = remoteWallMs;
    this.localNowMs = localNowMs;
    this.maxDriftMs = maxDriftMs;
  }
}

export function parseHlc(hlc: string): HlcState {
  const firstColon = hlc.indexOf(":");
  const secondColon =
    firstColon === -1 ? -1 : hlc.indexOf(":", firstColon + 1);
  if (firstColon === -1 || secondColon === -1) {
    throw new Error(`Invalid HLC string: "${hlc}"`);
  }
  const wallMs = Number(hlc.slice(0, firstColon));
  const counter = Number.parseInt(hlc.slice(firstColon + 1, secondColon), 16);
  const deviceId = hlc.slice(secondColon + 1);
  if (
    !Number.isFinite(wallMs) ||
    !Number.isInteger(wallMs) ||
    wallMs < 0 ||
    !Number.isInteger(counter) ||
    counter < 0 ||
    counter > HLC_MAX_COUNTER ||
    deviceId.length === 0
  ) {
    throw new Error(`Invalid HLC string: "${hlc}"`);
  }
  return { wallMs, counter, deviceId };
}

export function compareHlc(a: string, b: string): number {
  if (a === b) return 0;
  const pa = parseHlc(a);
  const pb = parseHlc(b);
  if (pa.wallMs !== pb.wallMs) return pa.wallMs < pb.wallMs ? -1 : 1;
  if (pa.counter !== pb.counter) return pa.counter < pb.counter ? -1 : 1;
  if (pa.deviceId !== pb.deviceId) return pa.deviceId < pb.deviceId ? -1 : 1;
  return 0;
}

export function receiveHlc(
  local: HlcState | null,
  remote: string | HlcState,
  deviceId: string,
  nowMs: number = Date.now(),
  maxDriftMs: number = DEFAULT_MAX_DRIFT_MS,
): HlcState {
  const safeNow = Math.max(0, Math.trunc(nowMs));
  const parsedRemote = typeof remote === "string" ? parseHlc(remote) : remote;

  if (parsedRemote.wallMs > safeNow + maxDriftMs) {
    throw new HlcClockDriftError(parsedRemote.wallMs, safeNow, maxDriftMs);
  }

  const localWall = local?.wallMs ?? 0;
  const localCounter = local?.counter ?? 0;
  const remoteWall = parsedRemote.wallMs;
  const remoteCounter = parsedRemote.counter;

  const nextWall = Math.max(safeNow, localWall, remoteWall);

  if (nextWall === localWall && nextWall === remoteWall) {
    return advanceHlcCounter(
      nextWall,
      Math.max(localCounter, remoteCounter),
      deviceId,
    );
  }
  if (nextWall === localWall) {
    return advanceHlcCounter(nextWall, localCounter, deviceId);
  }
  if (nextWall === remoteWall) {
    return advanceHlcCounter(nextWall, remoteCounter, deviceId);
  }
  return { wallMs: nextWall, counter: 0, deviceId };
}
