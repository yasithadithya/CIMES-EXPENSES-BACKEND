/**
 * Reference number templates. Tokens:
 *   {YYYY} {YY} {MM}  approval date (Asia/Colombo)
 *   {TYPE}            EXP | TOP | ADJ | TRF | INC
 *   {SCOPE}           PRJ | GEN
 *   {CAT}             category code (of the first line when a request is split)
 *   {PRJ}             project code (GEN for general expenses; the first line's project when split)
 *   {SEQ:n}           zero-padded sequence, n = 1..10, required exactly once
 */

const TOKEN_RE = /\{([A-Z]+)(?::(\d+))?\}/g;
const SIMPLE_TOKENS = new Set(['YYYY', 'YY', 'MM', 'TYPE', 'SCOPE', 'CAT', 'PRJ']);
export const SEQ_PLACEHOLDER = '{SEQ}';

const TYPE_CODE = {
  EXPENSE: 'EXP',
  TOP_UP: 'TOP',
  ADJUSTMENT: 'ADJ',
  TRANSFER: 'TRF',
  INCOME: 'INC',
} as const;

export interface TemplateContext {
  date: Date;
  requestType: 'EXPENSE' | 'TOP_UP' | 'ADJUSTMENT' | 'TRANSFER' | 'INCOME';
  scope: 'PROJECT' | 'GENERAL';
  categoryCode: string;
  projectCode?: string | null;
}

export interface TemplateValidation {
  ok: boolean;
  errors: string[];
}

export function validateTemplate(template: string): TemplateValidation {
  const errors: string[] = [];
  if (template.length < 3 || template.length > 100) errors.push('Template must be 3–100 characters');
  let seqCount = 0;
  for (const m of template.matchAll(TOKEN_RE)) {
    const [, name, n] = m;
    if (name === 'SEQ') {
      seqCount++;
      const width = Number(n);
      if (!n || !Number.isInteger(width) || width < 1 || width > 10)
        errors.push('{SEQ:n} needs a width n between 1 and 10');
    } else if (!name || !SIMPLE_TOKENS.has(name) || n !== undefined) {
      errors.push(`Unknown token {${name ?? ''}${n ? `:${n}` : ''}}`);
    }
  }
  // Stray braces that are not valid tokens
  const stripped = template.replace(TOKEN_RE, '');
  if (/[{}]/.test(stripped)) errors.push('Template has unmatched or invalid braces');
  if (seqCount !== 1) errors.push('Template must contain {SEQ:n} exactly once');
  if (/[^A-Za-z0-9{}:/\-_.]/.test(template))
    errors.push('Only letters, numbers and / - _ . are allowed outside tokens');
  return { ok: errors.length === 0, errors };
}

function colomboParts(date: Date): { yyyy: string; mm: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const yyyy = parts.find((p) => p.type === 'year')?.value ?? String(date.getUTCFullYear());
  const mm = parts.find((p) => p.type === 'month')?.value ?? String(date.getUTCMonth() + 1).padStart(2, '0');
  return { yyyy, mm };
}

function tokenValue(name: string, ctx: TemplateContext): string {
  const { yyyy, mm } = colomboParts(ctx.date);
  switch (name) {
    case 'YYYY':
      return yyyy;
    case 'YY':
      return yyyy.slice(-2);
    case 'MM':
      return mm;
    case 'TYPE':
      return TYPE_CODE[ctx.requestType];
    case 'SCOPE':
      return ctx.scope === 'PROJECT' ? 'PRJ' : 'GEN';
    case 'CAT':
      return ctx.categoryCode;
    case 'PRJ':
      return ctx.projectCode || 'GEN';
    default:
      return '';
  }
}

/** Renders everything except the sequence, which becomes `{SEQ}`. This is the sequence scope key. */
export function renderScopeKey(template: string, ctx: TemplateContext): string {
  return template.replace(TOKEN_RE, (_m, name: string) =>
    name === 'SEQ' ? SEQ_PLACEHOLDER : tokenValue(name, ctx),
  );
}

export function seqWidth(template: string): number {
  for (const m of template.matchAll(TOKEN_RE)) if (m[1] === 'SEQ') return Number(m[2]);
  throw new Error('Template has no {SEQ:n}');
}

/** Final reference number for a given sequence value. */
export function renderReference(template: string, ctx: TemplateContext, seq: number): string {
  const width = seqWidth(template);
  return renderScopeKey(template, ctx).replace(SEQ_PLACEHOLDER, String(seq).padStart(width, '0'));
}
