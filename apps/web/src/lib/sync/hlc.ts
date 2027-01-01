/**
 * Hybrid Logical Clock (HLC) for deterministic cross-device event ordering.
 *
 * Canonical string form: `<wallMs>:<counterHex>:<deviceId>`, e.g.
 * `1798804800000:0001:dev_a9k2`.
 *
 * `wallMs` is zero-padded to 13 digits (valid through year 2286) and
 * `counterHex` is zero-padded to 4 lowercase hex digits (0000..ffff, 65,536
 * logical ticks per millisecond), so lexicographical comparison matches
 * chronological HLC order.
 */

export interface HlcState {
  wallMs: number;
  counter: number;
  deviceId: string;
}

export const HLC_MAX_COUNTER = 0xffff;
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

export function formatHlc(state: HlcState): string {
  const wall = String(Math.max(0, Math.trunc(state.wallMs))).padStart(13, "0");
  const counter = (state.counter & HLC_MAX_COUNTER)
    .toString(16)
    .padStart(4, "0");
  return `${wall}:${counter}:${state.deviceId}`;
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

function advanceCounter(wallMs: number, counter: number, deviceId: string): HlcState {
  if (counter < HLC_MAX_COUNTER) {
    return { wallMs, counter: counter + 1, deviceId };
  }
  return { wallMs: wallMs + 1, counter: 0, deviceId };
}

/**
 * Generates the next local HLC state. Guaranteed strictly monotonic even when
 * the system clock stands still or jumps backwards.
 */
export function tickHlc(
  prev: HlcState | null,
  deviceId: string,
  nowMs: number = Date.now(),
): HlcState {
  const safeNow = Math.max(0, Math.trunc(nowMs));
  if (!prev) {
    return { wallMs: safeNow, counter: 0, deviceId };
  }
  if (safeNow > prev.wallMs) {
    return { wallMs: safeNow, counter: 0, deviceId };
  }
  return advanceCounter(prev.wallMs, prev.counter, deviceId);
}

/**
 * Merges a remote HLC timestamp into the local clock so the returned state is
 * strictly greater than both `local` and `remote`. Rejects remote timestamps
 * that exceed `nowMs + maxDriftMs`.
 */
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
    return advanceCounter(
      nextWall,
      Math.max(localCounter, remoteCounter),
      deviceId,
    );
  }
  if (nextWall === localWall) {
    return advanceCounter(nextWall, localCounter, deviceId);
  }
  if (nextWall === remoteWall) {
    return advanceCounter(nextWall, remoteCounter, deviceId);
  }
  return { wallMs: nextWall, counter: 0, deviceId };
}
