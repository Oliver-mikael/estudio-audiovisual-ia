// Utilidades temporales deterministas basadas en frames y fracciones racionales (EDL v1.1).
//
// La fuente de verdad temporal en EDL son los frames enteros junto a un
// `timebase` racional exacto (`{ num, den }`: duración de 1 frame en segundos)
// y su frecuencia racional recíproca (`fpsRational = { num, den }` FPS).
// Soporta con precisión exacta 24000/1001 (23.976), 24/1, 25/1, 30000/1001 (29.97),
// 30/1, 50/1, 60000/1001 (59.94) y 60/1 sin convertir internamente a decimales aproximados.

import type { RationalRate, SupportedFps, Timebase } from '../../types/edl';

export interface RationalFpsSpec {
  readonly displayFps: SupportedFps;
  readonly rational: RationalRate;
  readonly timebase: Timebase;
  readonly nominalIntFps: number;
}

export const SUPPORTED_FPS_SPECS: readonly RationalFpsSpec[] = [
  {
    displayFps: 23.976,
    rational: { num: 24000, den: 1001 },
    timebase: { num: 1001, den: 24000 },
    nominalIntFps: 24,
  },
  {
    displayFps: 24,
    rational: { num: 24, den: 1 },
    timebase: { num: 1, den: 24 },
    nominalIntFps: 24,
  },
  {
    displayFps: 25,
    rational: { num: 25, den: 1 },
    timebase: { num: 1, den: 25 },
    nominalIntFps: 25,
  },
  {
    displayFps: 29.97,
    rational: { num: 30000, den: 1001 },
    timebase: { num: 1001, den: 30000 },
    nominalIntFps: 30,
  },
  {
    displayFps: 30,
    rational: { num: 30, den: 1 },
    timebase: { num: 1, den: 30 },
    nominalIntFps: 30,
  },
  {
    displayFps: 50,
    rational: { num: 50, den: 1 },
    timebase: { num: 1, den: 50 },
    nominalIntFps: 50,
  },
  {
    displayFps: 59.94,
    rational: { num: 60000, den: 1001 },
    timebase: { num: 1001, den: 60000 },
    nominalIntFps: 60,
  },
  {
    displayFps: 60,
    rational: { num: 60, den: 1 },
    timebase: { num: 1, den: 60 },
    nominalIntFps: 60,
  },
] as const;

export const SUPPORTED_FPS: readonly SupportedFps[] = SUPPORTED_FPS_SPECS.map(
  (s) => s.displayFps
);

export const SUPPORTED_RATIONAL_FPS: readonly RationalRate[] = SUPPORTED_FPS_SPECS.map(
  (s) => s.rational
);

export interface Fraction {
  readonly num: number;
  readonly den: number;
}

const NTSC_DECIMAL_TOLERANCE = 0.002;

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x === 0 ? 1 : x;
}

/** Reduce una fracción de enteros a su forma irreducible. */
export function simplifyFraction(num: number, den: number): Fraction {
  if (!Number.isInteger(num) || !Number.isInteger(den) || den === 0) {
    throw new RangeError(`Fracción inválida: ${String(num)}/${String(den)}`);
  }
  const sign = den < 0 ? -1 : 1;
  const divisor = gcd(num, den);
  return {
    num: (num * sign) / divisor,
    den: Math.abs(den) / divisor,
  };
}

/** Suma exacta de dos fracciones racionales usando MCM para evitar crecimiento del denominador. */
export function addFractions(a: Fraction, b: Fraction): Fraction {
  if (
    !Number.isInteger(a.num) ||
    !Number.isInteger(a.den) ||
    a.den === 0 ||
    !Number.isInteger(b.num) ||
    !Number.isInteger(b.den) ||
    b.den === 0
  ) {
    throw new RangeError('Fracción inválida en suma racional.');
  }
  const sa = simplifyFraction(a.num, a.den);
  const sb = simplifyFraction(b.num, b.den);
  const commonGcd = gcd(sa.den, sb.den);
  const mulA = sb.den / commonGcd;
  const mulB = sa.den / commonGcd;
  return simplifyFraction(sa.num * mulA + sb.num * mulB, sa.den * mulA);
}

/** Resta exacta de dos fracciones racionales (`a - b`). */
export function subtractFractions(a: Fraction, b: Fraction): Fraction {
  return addFractions(a, { num: -b.num, den: b.den });
}

/** Producto exacto de dos fracciones racionales. */
export function multiplyFractions(a: Fraction, b: Fraction): Fraction {
  const sa = simplifyFraction(a.num, a.den);
  const sb = simplifyFraction(b.num, b.den);
  const g1 = gcd(sa.num, sb.den);
  const g2 = gcd(sb.num, sa.den);
  return simplifyFraction((sa.num / g1) * (sb.num / g2), (sa.den / g2) * (sb.den / g1));
}

export function isValidRationalRate(rate: RationalRate | undefined | null): rate is RationalRate {
  if (!rate) return false;
  return (
    Number.isInteger(rate.num) &&
    Number.isInteger(rate.den) &&
    rate.num > 0 &&
    rate.den > 0
  );
}

export function matchFpsSpecByNumber(fps: number): RationalFpsSpec | null {
  if (!Number.isFinite(fps) || fps <= 0) return null;
  for (const spec of SUPPORTED_FPS_SPECS) {
    if (spec.rational.den === 1) {
      if (fps === spec.rational.num) return spec;
    } else {
      const exactRatio = spec.rational.num / spec.rational.den;
      if (Math.abs(fps - spec.displayFps) < NTSC_DECIMAL_TOLERANCE || Math.abs(fps - exactRatio) < NTSC_DECIMAL_TOLERANCE) {
        return spec;
      }
    }
  }
  return null;
}

export function matchFpsSpecByRational(rate: RationalRate): RationalFpsSpec | null {
  if (!isValidRationalRate(rate)) return null;
  const simplified = simplifyFraction(rate.num, rate.den);
  return (
    SUPPORTED_FPS_SPECS.find(
      (spec) => spec.rational.num === simplified.num && spec.rational.den === simplified.den
    ) ?? null
  );
}

export function matchFpsSpecByTimebase(timebase: Timebase): RationalFpsSpec | null {
  if (!isValidTimebase(timebase)) return null;
  const simplified = simplifyFraction(timebase.num, timebase.den);
  return (
    SUPPORTED_FPS_SPECS.find(
      (spec) => spec.timebase.num === simplified.num && spec.timebase.den === simplified.den
    ) ?? null
  );
}

export function isSupportedFps(fps: number | RationalRate): boolean {
  if (typeof fps === 'number') {
    return matchFpsSpecByNumber(fps) !== null;
  }
  return matchFpsSpecByRational(fps) !== null;
}

export function isSupportedTimebase(timebase: Timebase | undefined | null): boolean {
  if (!isValidTimebase(timebase)) return false;
  return matchFpsSpecByTimebase(timebase) !== null;
}

/**
 * Valida y resuelve una frecuencia soportada (número nominal o fracción `{ num, den }`)
 * a su representación racional exacta. Lanza `RangeError` si no es válida o no está soportada.
 */
export function resolveSupportedFpsSpec(fpsOrRate: number | RationalRate): RationalFpsSpec {
  const spec =
    typeof fpsOrRate === 'number'
      ? matchFpsSpecByNumber(fpsOrRate)
      : matchFpsSpecByRational(fpsOrRate);
  if (!spec) {
    throw new RangeError(
      `FPS no soportado en EDL v1.1: ${typeof fpsOrRate === 'number' ? String(fpsOrRate) : JSON.stringify(fpsOrRate)}. ` +
        `Valores válidos: 24000/1001 (23.976), 24/1, 25/1, 30000/1001 (29.97), 30/1, 50/1, 60000/1001 (59.94), 60/1.`
    );
  }
  return spec;
}

/**
 * Valida que `fps` pertenezca al conjunto soportado (23.976, 24, 25, 29.97, 30, 50, 59.94, 60).
 */
export function assertValidFps(fps: number): SupportedFps {
  return resolveSupportedFpsSpec(fps).displayFps;
}

/** Valida y devuelve la fracción racional irreducible `{ num, den }` para un FPS soportado. */
export function assertValidRationalFps(fpsOrRate: number | RationalRate): RationalRate {
  return resolveSupportedFpsSpec(fpsOrRate).rational;
}

/** Construye un `timebase` racional exacto (`{ num: den, den: num }`, p. ej. `{ num: 1001, den: 30000 }`). */
export function createTimebase(fpsOrRate: number | RationalRate): Timebase {
  const spec = resolveSupportedFpsSpec(fpsOrRate);
  return { num: spec.timebase.num, den: spec.timebase.den };
}

export function isValidTimebase(timebase: Timebase | undefined | null): timebase is Timebase {
  if (!timebase) return false;
  return (
    Number.isInteger(timebase.num) &&
    Number.isInteger(timebase.den) &&
    timebase.num > 0 &&
    timebase.den > 0
  );
}

export function timebaseMatchesFps(timebase: Timebase, fpsOrRate: number | RationalRate): boolean {
  if (!isValidTimebase(timebase)) return false;
  const spec =
    typeof fpsOrRate === 'number'
      ? matchFpsSpecByNumber(fpsOrRate)
      : matchFpsSpecByRational(fpsOrRate);
  if (!spec) return false;
  return timebase.num * spec.rational.num === timebase.den * spec.rational.den;
}

export function timebaseToRationalFps(timebase: Timebase): RationalRate {
  if (!isValidTimebase(timebase)) {
    throw new RangeError(`Timebase inválido: ${JSON.stringify(timebase)}`);
  }
  const simplified = simplifyFraction(timebase.den, timebase.num);
  return { num: simplified.num, den: simplified.den };
}

export function rationalFpsToTimebase(rate: RationalRate): Timebase {
  if (!isValidRationalRate(rate)) {
    throw new RangeError(`Frecuencia racional inválida: ${JSON.stringify(rate)}`);
  }
  const simplified = simplifyFraction(rate.den, rate.num);
  return { num: simplified.num, den: simplified.den };
}

export function rationalFpsToDisplayNumber(rate: RationalRate): SupportedFps {
  const spec = matchFpsSpecByRational(rate);
  if (spec) return spec.displayFps;
  return normalizeFpsToSupported(rate.num / rate.den);
}

/**
 * Resuelve el `Timebase` exacto de una `Sequence`, priorizando `timebase` racional válido,
 * luego `fpsRational` y finalmente `fps`.
 */
export function resolveSequenceTimebase(seq: {
  fps: number;
  timebase?: Timebase;
  fpsRational?: RationalRate;
}): Timebase {
  if (isValidTimebase(seq.timebase)) {
    const simplified = simplifyFraction(seq.timebase.num, seq.timebase.den);
    return { num: simplified.num, den: simplified.den };
  }
  if (isValidRationalRate(seq.fpsRational)) {
    return rationalFpsToTimebase(seq.fpsRational);
  }
  return createTimebase(normalizeRationalFps(seq.fps));
}

function resolveDenominator(fpsOrTimebase: number | Timebase | RationalRate): Timebase {
  if (typeof fpsOrTimebase === 'number') {
    return createTimebase(fpsOrTimebase);
  }
  if (!isValidTimebase(fpsOrTimebase)) {
    throw new RangeError(`Timebase inválido: ${JSON.stringify(fpsOrTimebase)}`);
  }
  // Nota: si se pasa explícitamente un `Timebase` (p. ej. { num: 1, den: 24 } o { num: 1001, den: 30000 }),
  // `num` representa la duración de 1 frame en segundos y `den` la escala por segundo.
  return simplifyFraction(fpsOrTimebase.num, fpsOrTimebase.den);
}

/** Duración exacta en segundos como fracción irreducible para `frames` y `timebase`. */
export function framesToSecondsFraction(frames: number, timebase: Timebase): Fraction {
  if (!Number.isInteger(frames) || frames < 0) {
    throw new RangeError(`Número de frames inválido: ${String(frames)}`);
  }
  if (!isValidTimebase(timebase)) {
    throw new RangeError(`Timebase inválido: ${JSON.stringify(timebase)}`);
  }
  return simplifyFraction(frames * timebase.num, timebase.den);
}

/** Duración exacta en milisegundos como fracción irreducible (`frames * num * 1000 / den`). */
export function framesToMsFraction(frames: number, timebase: Timebase): Fraction {
  if (!Number.isInteger(frames) || frames < 0) {
    throw new RangeError(`Número de frames inválido: ${String(frames)}`);
  }
  if (!isValidTimebase(timebase)) {
    throw new RangeError(`Timebase inválido: ${JSON.stringify(timebase)}`);
  }
  return simplifyFraction(frames * timebase.num * 1000, timebase.den);
}

/** Convierte una duración racional exacta en segundos al entero de frames más cercano sin deriva decimal. */
export function secondsFractionToFrames(secondsFraction: Fraction, timebase: Timebase): number {
  if (!isValidTimebase(timebase)) {
    throw new RangeError(`Timebase inválido: ${JSON.stringify(timebase)}`);
  }
  const s = simplifyFraction(secondsFraction.num, secondsFraction.den);
  if (s.num < 0) {
    throw new RangeError(`Duración negativa en segundos racionales: ${s.num}/${s.den}`);
  }
  const tb = simplifyFraction(timebase.num, timebase.den);
  const numerator = s.num * tb.den;
  const denominator = s.den * tb.num;
  return Math.round(numerator / denominator);
}

export function assertValidFrame(frame: number, label = 'frame'): number {
  if (!Number.isInteger(frame) || frame < 0) {
    throw new RangeError(`${label} debe ser un entero >= 0 (recibido: ${String(frame)}).`);
  }
  return frame;
}

export function assertValidDurationFrames(durationFrames: number, label = 'durationFrames'): number {
  if (!Number.isInteger(durationFrames) || durationFrames < 1) {
    throw new RangeError(`${label} debe ser un entero >= 1 (recibido: ${String(durationFrames)}).`);
  }
  return durationFrames;
}

export function clampFrame(frame: number, minFrame: number, maxFrame: number): number {
  if (!Number.isFinite(frame)) return minFrame;
  const rounded = Math.round(frame);
  return Math.max(minFrame, Math.min(maxFrame, rounded));
}

/**
 * Convierte frames enteros a milisegundos redondeados al entero más cercano.
 * Útil para proyectar al puente de clips en ms (`TimelineClip`) sin alterar la fuente de verdad en frames.
 */
export function framesToMs(frames: number, fpsOrTimebase: number | Timebase): number {
  const safeFrames = assertValidFrame(frames, 'frames');
  const tb = resolveDenominator(fpsOrTimebase);
  return Math.round((safeFrames * tb.num * 1000) / tb.den);
}

/**
 * Convierte milisegundos a frames enteros deterministas usando la relación racional exacta del `timebase`.
 */
export function msToFrames(ms: number, fpsOrTimebase: number | Timebase, minFrames = 0): number {
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Milisegundos inválidos: ${String(ms)}`);
  }
  const tb = resolveDenominator(fpsOrTimebase);
  const clampedMs = Math.max(0, ms);
  const frames = Math.round((clampedMs * tb.den) / (tb.num * 1000));
  return Math.max(minFrames, frames);
}

/**
 * Convierte frames enteros a segundos únicamente para presentación o APIs
 * externas que exijan segundos decimales.
 */
export function framesToSeconds(frames: number, fpsOrTimebase: number | Timebase): number {
  const safeFrames = assertValidFrame(frames, 'frames');
  const tb = resolveDenominator(fpsOrTimebase);
  return (safeFrames * tb.num) / tb.den;
}

/**
 * Convierte segundos de entrada heredada (por ejemplo `Scene.durationSeconds`) a
 * frames enteros en el `timebase` racional exacto.
 */
export function secondsToFrames(
  seconds: number,
  fpsOrTimebase: number | Timebase,
  minFrames = 0
): number {
  if (!Number.isFinite(seconds)) {
    throw new RangeError(`Segundos inválidos: ${String(seconds)}`);
  }
  const tb = resolveDenominator(fpsOrTimebase);
  const clampedSeconds = Math.max(0, seconds);
  const frames = Math.round((clampedSeconds * tb.den) / tb.num);
  return Math.max(minFrames, frames);
}

/** Convierte un frame de secuencia a código de tiempo `HH:MM:SS:FF` (NDF sobre tasa nominal). */
export function framesToTimecode(frames: number, fpsOrTimebase: number | Timebase): string {
  const safeFrames = assertValidFrame(frames, 'frames');
  const spec =
    typeof fpsOrTimebase === 'number'
      ? resolveSupportedFpsSpec(fpsOrTimebase)
      : matchFpsSpecByTimebase(fpsOrTimebase);

  const nominalFps = spec
    ? spec.nominalIntFps
    : Math.max(1, Math.round(resolveDenominator(fpsOrTimebase).den / resolveDenominator(fpsOrTimebase).num));

  const ff = safeFrames % nominalFps;
  const totalSeconds = Math.floor(safeFrames / nominalFps);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}

/**
 * Normaliza un FPS de entrada a la representación racional soportada más cercana,
 * conservando sin pérdida 23.976 (24000/1001), 24, 25, 29.97 (30000/1001), 30, 50, 59.94 (60000/1001) y 60.
 */
export function normalizeRationalFps(rawFps: number | RationalRate | undefined): RationalRate {
  if (rawFps === undefined) return { num: 30, den: 1 };
  if (typeof rawFps !== 'number') {
    const matched = matchFpsSpecByRational(rawFps);
    if (matched) return matched.rational;
    if (isValidRationalRate(rawFps)) {
      return normalizeRationalFps(rawFps.num / rawFps.den);
    }
    return { num: 30, den: 1 };
  }

  const exact = matchFpsSpecByNumber(rawFps);
  if (exact) return exact.rational;

  if (!Number.isFinite(rawFps) || rawFps <= 0) return { num: 30, den: 1 };

  let closest = SUPPORTED_FPS_SPECS[4]; // 30/1
  let bestDiff = Infinity;
  for (const candidate of SUPPORTED_FPS_SPECS) {
    const candidateVal = candidate.rational.num / candidate.rational.den;
    const diff = Math.abs(rawFps - candidateVal);
    if (diff < bestDiff) {
      bestDiff = diff;
      closest = candidate;
    }
  }
  return closest.rational;
}

/**
 * Normaliza un FPS al conjunto nominal soportado (23.976, 24, 25, 29.97, 30, 50, 59.94, 60)
 * sin colapsar NTSC ni PAL hacia enteros distintos.
 */
export function normalizeFpsToSupported(rawFps: number | undefined): SupportedFps {
  const rational = normalizeRationalFps(rawFps);
  return rationalFpsToDisplayNumber(rational);
}

/** Hash FNV-1a de 32 bits en hexadecimal de 8 dígitos, 100 % determinista y síncrono. */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Genera un identificador determinista a partir de un prefijo y una semilla estable. */
export function deterministicId(prefix: string, seed: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'edl';
  return `${cleanPrefix}-${fnv1aHex(`${cleanPrefix}:${seed}`)}`;
}

/** Serialización canónica (claves ordenadas) para hash determinista de estructuras EDL. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computeDeterministicHash(value: unknown): string {
  const serialized = canonicalJson(value);
  const h1 = fnv1aHex(serialized);
  const h2 = fnv1aHex(`v1:${serialized.length}:${serialized}`);
  return `${h1}${h2}`;
}
