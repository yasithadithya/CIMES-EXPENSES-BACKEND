import { describe, expect, it } from 'vitest';
import {
  renderReference,
  renderScopeKey,
  validateTemplate,
  type TemplateContext,
} from '../src/modules/expense/references/template';

// 31 Dec 2026 20:00 UTC is already 1 Jan 2027 in Asia/Colombo (UTC+05:30)
const ctx: TemplateContext = {
  date: new Date('2026-12-31T20:00:00Z'),
  requestType: 'TOP_UP',
  scope: 'PROJECT',
  categoryCode: 'PRJ-MAT',
  projectCode: 'MV-CB',
};

describe('reference templates', () => {
  it('renders the default format', () => {
    expect(renderReference('CIMES/{YY}/{SEQ:5}', ctx, 42)).toBe('CIMES/27/00042');
  });

  it('renders all tokens using the Colombo date', () => {
    expect(renderReference('{YYYY}-{MM}/{TYPE}/{SCOPE}/{CAT}/{PRJ}/{SEQ:3}', ctx, 7)).toBe(
      '2027-01/TOP/PRJ/PRJ-MAT/MV-CB/007',
    );
  });

  it('uses GEN for {PRJ} on general expenses and EXP for expenses', () => {
    expect(
      renderReference(
        '{TYPE}/{PRJ}/{SEQ:2}',
        { ...ctx, scope: 'GENERAL', projectCode: null, requestType: 'EXPENSE' },
        3,
      ),
    ).toBe('EXP/GEN/03');
  });

  it('does not truncate sequences longer than the width', () => {
    expect(renderReference('X{SEQ:2}', ctx, 123)).toBe('X123');
  });

  it('scope key excludes the sequence, so sequences reset per year', () => {
    expect(renderScopeKey('CIMES/{YY}/{SEQ:5}', ctx)).toBe('CIMES/27/{SEQ}');
    expect(renderScopeKey('CIMES/{YY}/{SEQ:5}', { ...ctx, date: new Date('2026-06-01T00:00:00Z') })).toBe(
      'CIMES/26/{SEQ}',
    );
  });

  it('validates templates', () => {
    expect(validateTemplate('CIMES/{YY}/{SEQ:5}').ok).toBe(true);
    expect(validateTemplate('CIMES/{YY}').ok).toBe(false); // no SEQ
    expect(validateTemplate('{SEQ:3}{SEQ:3}').ok).toBe(false); // SEQ twice
    expect(validateTemplate('A/{FOO}/{SEQ:3}').ok).toBe(false); // unknown token
    expect(validateTemplate('A/{SEQ}').ok).toBe(false); // missing width
    expect(validateTemplate('A/{SEQ:11}').ok).toBe(false); // width too large
    expect(validateTemplate('A/{YY/{SEQ:3}').ok).toBe(false); // broken brace
    expect(validateTemplate('A B/{SEQ:3}').ok).toBe(false); // space not allowed
  });
});
