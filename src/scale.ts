/**
 * The beam scale. One SVG, driven by three numbers: what wallets show, what
 * selling would pay, and the share lost between them.
 *
 * The beam rotates by clamp(lost %, 0, 50) / 50 * 16 degrees, so 50% lost or
 * more is a 16 degree tilt. The needle sweeps a dial above the pivot. Both are updated by
 * attribute, never by CSS width/height.
 */
const PIVOT_X = 210;
const PIVOT_Y = 158;
const HALF_BEAM = 154;
/** Tilt at 50% lost or more. Kept small so the pans stay inside the frame. */
const MAX_TILT_DEG = 16;
const NEEDLE_LEN = 56;

export interface ScaleReading {
  markedUsd: number;
  cashableUsd: number;
  haircutPct: number;
}

function el<T extends Element>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`scale: missing ${selector}`);
  return node;
}

function tickCoords(
  angleDeg: number,
  inner: number,
  outer: number,
): { x1: number; y1: number; x2: number; y2: number } {
  const rad = (angleDeg * Math.PI) / 180;
  return {
    x1: PIVOT_X + inner * Math.sin(rad),
    y1: PIVOT_Y - inner * Math.cos(rad),
    x2: PIVOT_X + outer * Math.sin(rad),
    y2: PIVOT_Y - outer * Math.cos(rad),
  };
}

export function initScale(svg: SVGSVGElement): { update: (r: ScaleReading) => void } {
  const ticks = el<SVGGElement>(svg, '#dial-ticks');
  const beamGroup = el<SVGGElement>(svg, '#beam-group');
  const needle = el<SVGLineElement>(svg, '#needle');
  const left = el<SVGGElement>(svg, '#pan-left');
  const right = el<SVGGElement>(svg, '#pan-right');
  const claim = el<SVGTextElement>(svg, '#pan-claim');
  const cash = el<SVGTextElement>(svg, '#pan-cash');
  const dialValue = el<SVGTextElement>(svg, '#dial-value');

  const svgNs = 'http://www.w3.org/2000/svg';
  for (let i = 0; i <= 10; i++) {
    const angle = -50 + i * 10;
    const line = document.createElementNS(svgNs, 'line');
    const { x1, y1, x2, y2 } = tickCoords(angle, i % 5 === 0 ? 54 : 57, 62);
    line.setAttribute('x1', x1.toFixed(2));
    line.setAttribute('y1', y1.toFixed(2));
    line.setAttribute('x2', x2.toFixed(2));
    line.setAttribute('y2', y2.toFixed(2));
    line.setAttribute('class', i % 5 === 0 ? 'dial-tick major' : 'dial-tick');
    ticks.append(line);
  }

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  let current = 0;
  let target = 0;
  let frame = 0;
  let lastTime = 0;

  const apply = (angle: number): void => {
    beamGroup.setAttribute('transform', `rotate(${angle.toFixed(3)} ${PIVOT_X} ${PIVOT_Y})`);
    // The pans live inside the rotated beam group, so place them at the
    // unrotated beam ends and counter-rotate them to hang straight down.
    left.setAttribute('transform', `translate(${PIVOT_X - HALF_BEAM} ${PIVOT_Y}) rotate(${(-angle).toFixed(3)})`);
    right.setAttribute('transform', `translate(${PIVOT_X + HALF_BEAM} ${PIVOT_Y}) rotate(${(-angle).toFixed(3)})`);
    needle.setAttribute('transform', `rotate(${(-angle).toFixed(3)} ${PIVOT_X} ${PIVOT_Y})`);
  };

  const step = (time: number): void => {
    const delta = lastTime ? Math.min(48, time - lastTime) : 16;
    lastTime = time;
    current += (target - current) * Math.min(1, delta / 140);
    if (Math.abs(target - current) < 0.05) {
      current = target;
      apply(current);
      frame = 0;
      lastTime = 0;
      return;
    }
    apply(current);
    frame = requestAnimationFrame(step);
  };

  const update = (reading: ScaleReading): void => {
    const cut = Number.isFinite(reading.haircutPct) ? reading.haircutPct : 0;
    const clamped = Math.max(0, Math.min(50, cut));
    target = -(clamped * MAX_TILT_DEG) / 50;
    if (reduce.matches) {
      current = target;
      apply(current);
    } else if (!frame) {
      lastTime = 0;
      frame = requestAnimationFrame(step);
    }

    claim.textContent = compact(reading.markedUsd);
    cash.textContent = compact(reading.cashableUsd);
    dialValue.textContent = reading.markedUsd > 0 ? `${cut.toFixed(1)}%` : '—';
  };

  apply(0);
  return { update };
}

function compact(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '$0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `$${(value / 1_000).toFixed(1)}K`;
  if (abs >= 1_000) return `$${(value / 1_000).toFixed(2)}K`;
  return `$${value.toFixed(0)}`;
}

/** Bars from a string hash: the ticket's barcode, made of the real weigh. */
export function drawBarcode(svg: SVGSVGElement, seed: string): void {
  while (svg.firstChild) svg.firstChild.remove();
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const svgNs = 'http://www.w3.org/2000/svg';
  let x = 0;
  let n = h >>> 0;
  while (x < 218) {
    n = Math.imul(n ^ (n >>> 13), 1664525) >>> 0;
    const width = 1 + (n % 3);
    const gap = 1 + ((n >>> 5) % 2);
    if ((n >>> 7) % 3 !== 0) {
      const rect = document.createElementNS(svgNs, 'rect');
      rect.setAttribute('x', String(x));
      rect.setAttribute('y', String((n >>> 9) % 2 === 0 ? 0 : 4));
      rect.setAttribute('width', String(width));
      rect.setAttribute('height', String(40 - Number(rect.getAttribute('y'))));
      svg.append(rect);
    }
    x += width + gap;
  }
}
