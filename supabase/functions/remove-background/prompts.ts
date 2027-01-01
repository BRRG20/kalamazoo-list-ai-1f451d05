export const WHITE_BACKGROUND_RULES = `CRITICAL CONSTRAINTS - DO NOT VIOLATE:
- DO NOT rotate, flip, mirror, crop, resize, or change aspect ratio or dimensions
- Preserve the EXACT original orientation and subject position
- Preserve the garment and hanger exactly: shape, colour, texture, stitching, labels, and visible wear
- Preserve full sharpness and detail: no blur, pixelation, smoothing, or invented detail
- Replace ONLY the actual background with solid pure white (#FFFFFF, RGB 255,255,255, alpha 255)
- A wall, floor, door or backdrop that is already off-white, cream, grey or textured is still background: it must become flat pure white too, with none of its texture, shading, marks or shadows left
- Follow the exact garment silhouette, including irregular and concave edges
- Replace background visible inside the hanger opening and real open gaps between sleeves, straps, legs, and the garment with the same pure white
- Do not erase light-coloured fabric, lace, labels, garment interiors, or intentional garment details
- No transparent background, checkerboard, grey patches, halos, or background remnants
- Output a full-resolution PNG with an opaque white background`;

export function backgroundRemovalPrompt(shadow: 'none' | 'light' | 'medium' | 'harsh' = 'none') {
  const shadowInstruction = shadow === 'none'
    ? 'Do not add any shadow. All background areas must be pure white.'
    : `Add only a ${shadow === 'light' ? 'subtle, soft' : shadow === 'medium' ? 'moderate, natural' : 'strong, dramatic'} drop shadow beneath the garment, as if light is coming from above. Keep the rest of the background pure white.`;
  return `${WHITE_BACKGROUND_RULES}\n\nRemove the original background and replace it with pure white in every actual background area, regardless of the item's shape. ${shadowInstruction}`;
}

export const CLEANUP_PROMPT = `${WHITE_BACKGROUND_RULES}

Clean up the background of this already edited product image. Replace any remaining background artifacts or non-white patches with pure white, including inside the hanger opening and real open gaps around the garment. Remove background halos without softening or changing the garment edges. Keep the existing requested drop shadow if present. Do not alter the clothing or hanger itself. Return an opaque PNG, not a transparent image.`;