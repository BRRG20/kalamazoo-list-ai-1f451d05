// Ghost mannequin = remove the hanger only. The app blanks the hanger out with
// flat magenta blocks before the AI sees the photo, so the AI only has to fill
// those gaps and has no reason to move or redraw the garment. The app then keeps
// every original pixel outside the blocks.
export const HANGER_FILL_PROMPT = `This is part of a real product photo for resale and it must stay truthful. The flat bright magenta blocks are holes cut out of the photo (a clothes hanger was there).

THE ONLY ALLOWED CHANGE:
- Fill ONLY the magenta blocks with what really belongs behind them: continue the background and the garment's fabric and edges from the pixels right next to each block, with the same colour, weave, texture, wear, lighting and focus.
- Never invent anything: no new seam, neckline, trim, stripe, line, label, button, fold, shadow or colour that is not already visible right next to the block. A pattern or stripe only continues across a block when it visibly runs into it.
- Do not draw a hanger, hook, body, mannequin or anything that is not in the photo.

EVERYTHING ELSE MUST STAY IDENTICAL:
- Everything that is not magenta stays exactly where it is, pixel for pixel. Do not move, lift, lower, crop, zoom, rotate, shift, straighten or reframe.
- Do not redraw, restyle, smooth, sharpen, relight, recolour, clean or "improve" the garment or the background.
- Do not change the garment's shape, drape, creases, stains, fading or flaws.
- Do not touch any text, label, tag, logo, print, graphic or embroidery. Never rewrite lettering.

Return the photo at the same framing with only the magenta blocks filled and no magenta left.`;

// Used only to trace the hanger's exact outline: the painted picture is never shown or saved.
export const HANGER_MARK_PROMPT = `This is part of a real product photo. Paint every visible part of the clothes hanger (the thin metal hook at the top, bar, arms, clips) in flat solid pure magenta (#FF00FF), exactly covering the hanger's own shape and nothing more. Do not paint the garment, its label or the background. If no hanger is visible, paint nothing. Do not add, draw or complete any hanger part that is not visible in the photo. Change nothing else: every other pixel stays identical, same framing, no move, zoom or crop.`;

/** Letters, digits and plain punctuation only, so a description can never carry instructions of its own. */
export function cleanGarment(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[^\p{L}\p{N} ,.'&/-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

/**
 * The fill prompt, told what the garment is. Without this the AI guesses, and
 * it filled a skirt's hidden waistband with a jumper's neckline.
 */
export function hangerFillPrompt(garment?: string): string {
  const described = cleanGarment(garment);
  if (!described) return HANGER_FILL_PROMPT;
  return `${HANGER_FILL_PROMPT}

WHAT THE GARMENT IS: ${described}.
- The filled part must be the hidden part of THIS garment and nothing else. Keep its outline the size it is: the fill must not make the garment wider or taller than the fabric next to the blocks.
- A skirt, trousers or shorts end at the top in a straight waistband across the full width: never give them a neckline, collar, neck opening, shoulders, sleeves or straps.
- Never turn the garment into a different kind of garment.`;
}

export const HANGER_LOCATE_PROMPT = `You are measuring a clothing product photo. Coordinates are integers on a 0-1000 grid: left/right run across the full image width, top/bottom down the full image height.

"hanger": one tight box around each VISIBLE part of the clothes hanger (for example the hook above the collar, the part showing inside the neck opening, an arm sticking out of a sleeve or shoulder). Do not include parts hidden under fabric. Use several small boxes rather than one big box that would cover a lot of garment. If no hanger is visible, return an empty list.

"protect": one tight box around every label, neck tag, care tag, printed or embroidered text, logo and graphic on the garment. If there are none, return an empty list.

"garment": a short plain description of the item, under 25 words: its kind (for example skirt, trousers, jumper, T-shirt, dress), colour, fabric or pattern, and which part of it the hanger covers (for example "the waistband" or "the inside of the neck opening").`;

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
  properties: { hanger: boxList, protect: boxList, garment: { type: 'string' } },
  required: ['hanger', 'protect', 'garment'],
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
