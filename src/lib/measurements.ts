/**
 * Measurements (pit to pit, shoulder to waist, shoulder to cuff) live in the
 * product notes (raw_input_text) as labelled lines, plus the pit_to_pit field.
 * These helpers put them into the description's details block, replacing any
 * older measurement lines. Same rules as the listing generator.
 */

export interface DescriptionMeasurements {
  pit: string;
  length: string;
  sleeve: string;
}

function withUnit(v: string): string {
  const t = v.trim();
  return /^\d+(\.\d+)?$/.test(t) ? `${t} inches` : t;
}

/** Read measurements from the notes, with the pit to pit field as a fallback. */
export function readMeasurements(rawInputText?: string | null, pitToPit?: string | null): DescriptionMeasurements {
  const raw = rawInputText || '';
  const grab = (re: RegExp): string => {
    const m = raw.match(re);
    const v = m?.[1]?.trim();
    return v ? withUnit(v) : '';
  };
  return {
    pit: grab(/^\s*pit\s*to\s*pit\s*:\s*(.+)$/im) || (pitToPit ? withUnit(pitToPit) : ''),
    length: grab(/^\s*shoulder\s*to\s*waist\s*:\s*(.+)$/im),
    sleeve: grab(/^\s*shoulder\s*to\s*(?:cuff|arm|sleeve)\s*:\s*(.+)$/im),
  };
}

export function hasAnyMeasurement(m: DescriptionMeasurements): boolean {
  return !!(m.pit || m.length || m.sleeve);
}

/**
 * Insert/replace the measurement lines in a description. Blank measurements
 * are left out. An empty description gets just the measurement lines.
 */
export function applyMeasurementsToDescription(desc: string | null | undefined, m: DescriptionMeasurements): string {
  const text = desc || '';
  if (!hasAnyMeasurement(m)) return text;

  const newLines: string[] = [];
  if (m.pit) newLines.push(`Pit to Pit: ${m.pit}`);
  if (m.length) newLines.push(`Length (Shoulder to Waist): ${m.length}`);
  if (m.sleeve) newLines.push(`Sleeve (Shoulder to Cuff): ${m.sleeve}`);

  if (!text.trim()) return newLines.join('\n');

  let lines = text.split('\n').filter(l => {
    if (m.pit && /^\s*Pit to Pit\s*:/i.test(l)) return false;
    if (m.length && /^\s*(Length|Shoulder to Waist)[^:]*:/i.test(l)) return false;
    if (m.sleeve && /^\s*(Sleeve|Shoulder to (Cuff|Arm))[^:]*:/i.test(l)) return false;
    return true;
  });

  let idx = lines.findIndex(l => /^\s*Label Size\s*:/i.test(l));
  if (idx === -1) idx = lines.findIndex(l => /^\s*Brand\s*:/i.test(l));
  if (idx !== -1) {
    lines.splice(idx + 1, 0, ...newLines);
  } else {
    const before = lines.findIndex(l => /^\s*(Material|Era|Graphic|Made In|Condition|Colour)\s*:/i.test(l));
    if (before !== -1) {
      lines.splice(before, 0, ...newLines);
    } else {
      // No details block: put them before the store footer, else at the end
      const footer = lines.findIndex(l => l.includes('We specialize in sourcing original vintage'));
      if (footer !== -1) lines.splice(footer, 0, ...newLines, '');
      else lines = [...lines.join('\n').trimEnd().split('\n'), '', ...newLines];
    }
  }
  return lines.join('\n');
}

/**
 * Description field updates for a product, or null if nothing to change.
 * Only changes descriptions that already have text (an empty one is left for
 * the generator to write).
 */
export function measurementDescriptionUpdates(p: {
  raw_input_text?: string | null;
  pit_to_pit?: string | null;
  description?: string | null;
  description_style_a?: string | null;
  description_style_b?: string | null;
}): { description?: string; description_style_a?: string; description_style_b?: string } | null {
  const m = readMeasurements(p.raw_input_text, p.pit_to_pit);
  if (!hasAnyMeasurement(m)) return null;
  const out: { description?: string; description_style_a?: string; description_style_b?: string } = {};
  const fields = ['description', 'description_style_a', 'description_style_b'] as const;
  for (const f of fields) {
    const current = p[f] || '';
    if (!current.trim()) continue;
    const next = applyMeasurementsToDescription(current, m);
    if (next !== current) out[f] = next;
  }
  return Object.keys(out).length ? out : null;
}
