// Only the socket hosting the process may supply display data.
export function validDebugCommand(action:unknown, arg:unknown) {
  if (action === 'point') return Number.isSafeInteger(arg) && Number(arg)>0;
  if (action === 'expand') return typeof arg === 'string' && /^(\/\d{1,2}){1,5}$/.test(arg);
  if (action === 'input') return typeof arg === 'string' && !/[\r\n\0]/.test(arg) && Buffer.byteLength(arg)<=4000;
  return typeof action === 'string' && ['start','continue','next','step','out','stop','restart','close'].includes(action) && arg === undefined;
}

export function validDebugFrame(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Buffer.byteLength(JSON.stringify(value)) > 65536) return false;
  const frame = value as Record<string, unknown>;
  const text = (x: unknown, max: number) => typeof x === 'string' && x.length <= max;
  const line = (x: unknown) => Number.isSafeInteger(x) && Number(x) > 0;
  if (typeof frame.id !== 'string' || frame.id.length !== 36 ||
      typeof frame.running !== 'boolean' || typeof frame.ready !== 'boolean' ||
      !(frame.prompt === null || text(frame.prompt, 1024))) return false;
  if (!text(frame.status, 100) || !text(frame.source, 64) || !text(frame.output, 8192) ||
      !text(frame.error, 2048) || !Array.isArray(frame.points) ||
      frame.points.length > 256 || !frame.points.every(line)) return false;
  if (!Array.isArray(frame.expanded) || frame.expanded.length > 256 ||
      !frame.expanded.every(key => text(key, 32))) return false;
  const valid = (pair: unknown, depth = 0): boolean =>
    depth <= 4 && Array.isArray(pair) && text(pair[0], 120) && text(pair[1], 320) &&
    (pair.length === 2 || (pair.length === 3 && Array.isArray(pair[2]) &&
      pair[2].length <= 12 && pair[2].every(child => valid(child, depth + 1))));
  if (frame.pause === null) return true;
  const pause = frame.pause as Record<string, unknown>;
  return !!pause && line(pause.line) && Array.isArray(pause.stack) && pause.stack.length <= 12 &&
    pause.stack.every(name => text(name, 160)) && Array.isArray(pause.variables) &&
    pause.variables.length <= 32 && pause.variables.every(pair => valid(pair));
}
