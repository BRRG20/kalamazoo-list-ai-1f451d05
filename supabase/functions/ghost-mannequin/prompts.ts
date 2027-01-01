// Ghost mannequin = remove the hanger only. The app blanks the hanger out with
// flat magenta blocks before the AI sees the photo, so the AI only has to fill
// those gaps and has no reason to move or redraw the garment. The app then keeps
// every original pixel outside the blocks.
export const HANGER_FILL_PROMPT = `This is part of a real product photo for resale and it must stay truthful. The flat bright magenta blocks are holes cut out of the photo (a clothes hanger was there).

THE ONLY ALLOWED CHANGE:
- Fill ONLY the magenta blocks with what really belongs behind them: continue the background and the garment's fabric and edges from the pixels right next to each block, with the same colour, weave, texture, wear, lighting and focus.
- Do not draw a hanger, hook, body, mannequin or anything that is not in the photo.

EVERYTHING ELSE MUST STAY IDENTICAL:
- Everything that is not magenta stays exactly where it is, pixel for pixel. Do not move, lift, lower, crop, zoom, rotate, shift, straighten or reframe.
- Do not redraw, restyle, smooth, sharpen, relight, recolour, clean or "improve" the garment or the background.
- Do not change the garment's shape, drape, creases, stains, fading or flaws.
- Do not touch any text, label, tag, logo, print, graphic or embroidery. Never rewrite lettering.

Return the photo at the same framing with only the magenta blocks filled and no magenta left.`;

export const HANGER_LOCATE_PROMPT = `You are measuring a clothing product photo. Coordinates are integers on a 0-1000 grid: left/right run across the full image width, top/bottom down the full image height.

"hanger": one tight box around each VISIBLE part of the clothes hanger (for example the hook above the collar, the part showing inside the neck opening, an arm sticking out of a sleeve or shoulder). Do not include parts hidden under fabric. Use several small boxes rather than one big box that would cover a lot of garment. If no hanger is visible, return an empty list.

"protect": one tight box around every label, neck tag, care tag, printed or embroidered text, logo and graphic on the garment. If there are none, return an empty list.`;

const boxList = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      left: { type: 'integer' }, top: { type: 'integer' },
      right: { type: 'integer' }, bottom: { type: 'integer' },
    },
    required: ['left', 'top', 'right', 'bottom'],
    additionalProperties: false,
  },
} as const;

export const HANGER_LOCATE_SCHEMA = {
  type: 'object',
  properties: { hanger: boxList, protect: boxList },
  required: ['hanger', 'protect'],
  additionalProperties: false,
} as const;

export interface GridBox { left: number; top: number; right: number; bottom: number }

/** Keep only well-formed boxes, clamped to the 0-1000 grid. */
export function cleanBoxes(value: unknown): GridBox[] {
  if (!Array.isArray(value)) return [];
  const clamp = (n: unknown) => Math.min(1000, Math.max(0, Math.round(Number(n))));
  return value
    .map(b => ({ left: clamp(b?.left), top: clamp(b?.top), right: clamp(b?.right), bottom: clamp(b?.bottom) }))
    .filter(b => [b.left, b.top, b.right, b.bottom].every(Number.isFinite) && b.right > b.left && b.bottom > b.top);
}
