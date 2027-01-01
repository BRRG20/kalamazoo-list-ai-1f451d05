// Ghost mannequin = remove the hanger only. The app keeps every original pixel
// outside the hanger area, so the edit must stay perfectly aligned with the photo.
export const HANGER_EDIT_PROMPT = `Remove ONLY the clothes hanger from this photo. This is a real product photo for resale and must stay truthful.

THE ONLY ALLOWED CHANGE:
- Erase the visible hanger (hook, neck and arms).
- Where the hanger was in front of the garment, continue the real fabric that is already next to it: same colour, weave, texture, wear and fading.
- Where the hanger was in front of the background, continue the real background that is already next to it.

EVERYTHING ELSE MUST STAY IDENTICAL:
- Do not crop, zoom, rotate, shift, straighten or reframe. Every part of the garment and background stays at exactly the same position and size, with the same image proportions.
- Do not redraw, restyle, smooth, sharpen, relight, recolour, clean or "improve" the garment or the background.
- Do not change the garment's shape, drape, creases, stains, fading or flaws.
- Do not touch any text, label, tag, logo, print, graphic or embroidery. Never rewrite lettering.
- Do not add a body, mannequin, collar shape or anything that is not in the photo.

Return the same photo with only the hanger removed.`;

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
