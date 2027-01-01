export interface HlcState {
  wallMs: number;
  counter: number;
  deviceId: string;
}

export const HLC_MAX_COUNTER = 0xffff;

export function formatHlc(state: HlcState): string {
  const wall = String(Math.max(0, Math.trunc(state.wallMs))).padStart(13, "0");
  const counter = (state.counter & HLC_MAX_COUNTER)
    .toString(16)
    .padStart(4, "0");
  return `${wall}:${counter}:${state.deviceId}`;
}

export function advanceHlcCounter(
  wallMs: number,
  counter: number,
  deviceId: string,
): HlcState {
  if (counter < HLC_MAX_COUNTER) {
    return { wallMs, counter: counter + 1, deviceId };
  }
  return { wallMs: wallMs + 1, counter: 0, deviceId };
}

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
  return advanceHlcCounter(prev.wallMs, prev.counter, deviceId);
}
