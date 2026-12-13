import ExcelJS from 'exceljs';
import type { Response } from 'express';

/**
 * Small, declarative Excel (.xlsx) builder for reports.
 *
 * A sheet is a list of columns and rows. Rows carry a role that sets their look: plain detail rows,
 * group headings (e.g. a category), subtotals under a group and a grand total. Money columns are written
 * as real numbers (so Excel can sum and filter them), dates as real dates.
 */

export type CellValue = string | number | Date | null | undefined;
export type ColumnType = 'text' | 'money' | 'int' | 'number' | 'date' | 'datetime';
export type RowRole = 'detail' | 'group' | 'subtotal' | 'total';

export interface SheetColumn {
  header: string;
  type?: ColumnType;
  /** Width in characters; a sensible default per type otherwise. */
  width?: number;
}

export interface SheetRow {
  cells: CellValue[];
  role?: RowRole;
}

export interface SheetSpec {
  name: string;
  columns: SheetColumn[];
  rows: SheetRow[];
  /** Lines shown above the table (e.g. the period). */
  notes?: string[];
}

export interface WorkbookSpec {
  title: string;
  /** Lines under the title on every sheet. */
  notes?: string[];
  sheets: SheetSpec[];
}

const BRAND = 'FF1F3A5F';
const GROUP_FILL = 'FFE8EEF5';
const SUBTOTAL_FILL = 'FFF4F6F9';
const TOTAL_FILL = 'FFDCE4EE';
const MONEY_FMT = '#,##0.00;[Red]-#,##0.00';
const DEFAULT_WIDTH: Record<ColumnType, number> = {
  text: 18,
  money: 16,
  int: 9,
  number: 12,
  date: 13,
  datetime: 18,
};

/** Colombo is UTC+05:30 all year; Excel dates have no zone, so timestamps are shifted to Colombo wall time. */
const COLOMBO_OFFSET_MS = 5.5 * 3_600_000;

function toCell(v: CellValue, type: ColumnType): ExcelJS.CellValue {
  if (v === null || v === undefined || v === '') return null;
  switch (type) {
    case 'money':
    case 'number':
    case 'int': {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : String(v);
    }
    case 'date': {
      // Date-only values ("2026-11-30") are calendar days: keep them at UTC midnight.
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(`${v}T00:00:00Z`);
      const d = v instanceof Date ? v : new Date(String(v));
      if (Number.isNaN(d.getTime())) return String(v);
      // A timestamp shown as a date: its Colombo calendar day.
      const local = new Date(d.getTime() + COLOMBO_OFFSET_MS);
      return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
    }
    case 'datetime': {
      const d = v instanceof Date ? v : new Date(String(v));
      return Number.isNaN(d.getTime()) ? String(v) : new Date(d.getTime() + COLOMBO_OFFSET_MS);
    }
    default:
      return v instanceof Date ? v.toISOString() : v;
  }
}

function numFmt(type: ColumnType): string | undefined {
  if (type === 'money') return MONEY_FMT;
  if (type === 'int') return '0';
  if (type === 'date') return 'dd mmm yyyy';
  if (type === 'datetime') return 'dd mmm yyyy hh:mm';
  return undefined;
}

function fill(argb: string): ExcelJS.Fill {
  return { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

/** Excel sheet names: at most 31 characters, none of : \ / ? * [ ], unique within the workbook. */
function sheetName(name: string, used: Set<string>): string {
  const base =
    name
      .replace(/[:\\/?*[\]]/g, ' ')
      .slice(0, 31)
      .trim() || 'Sheet';
  let n = base;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base.slice(0, 27)} (${i})`;
  used.add(n.toLowerCase());
  return n;
}

export async function buildWorkbook(spec: WorkbookSpec): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CIMES';
  wb.created = new Date();
  wb.title = spec.title;
  const used = new Set<string>();

  for (const s of spec.sheets) {
    const ws = wb.addWorksheet(sheetName(s.name, used), {
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 },
    });
    const types = s.columns.map((c) => c.type ?? 'text');
    const lastCol = Math.max(1, s.columns.length);

    // Title block
    ws.addRow([spec.title]).font = { bold: true, size: 14, color: { argb: BRAND } };
    for (const note of [...(spec.notes ?? []), ...(s.notes ?? [])])
      ws.addRow([note]).font = { size: 10, color: { argb: 'FF5F6B7A' } };
    ws.addRow([]);

    // Header
    const header = ws.addRow(s.columns.map((c) => c.header));
    header.height = 20;
    header.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = fill(BRAND);
      cell.alignment = { vertical: 'middle', wrapText: true };
      cell.border = { bottom: { style: 'thin', color: { argb: BRAND } } };
    });
    types.forEach((t, i) => {
      if (t === 'money' || t === 'int' || t === 'number')
        header.getCell(i + 1).alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
    });
    const headerRowNo = header.number;

    // Body
    for (const r of s.rows) {
      const row = ws.addRow(r.cells.map((v, i) => toCell(v, types[i] ?? 'text')));
      types.forEach((t, i) => {
        const f = numFmt(t);
        if (f) row.getCell(i + 1).numFmt = f;
      });
      const role = r.role ?? 'detail';
      if (role === 'detail') continue;
      for (let i = 1; i <= lastCol; i++) {
        const cell = row.getCell(i);
        cell.font = { bold: true, color: role === 'group' ? { argb: BRAND } : undefined };
        cell.fill = fill(role === 'group' ? GROUP_FILL : role === 'subtotal' ? SUBTOTAL_FILL : TOTAL_FILL);
        if (role === 'subtotal' || role === 'total')
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFB8C4D2' } },
            ...(role === 'total' ? { bottom: { style: 'double', color: { argb: BRAND } } } : {}),
          };
      }
    }

    // Columns, frozen header, filter
    s.columns.forEach((c, i) => {
      ws.getColumn(i + 1).width = c.width ?? DEFAULT_WIDTH[types[i] ?? 'text'];
    });
    ws.views = [{ state: 'frozen', ySplit: headerRowNo }];
    if (s.rows.length)
      ws.autoFilter = {
        from: { row: headerRowNo, column: 1 },
        to: { row: headerRowNo + s.rows.length, column: lastCol },
      };
    ws.pageSetup.printTitlesRow = `${headerRowNo}:${headerRowNo}`;
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

export function sendXlsx(res: Response, filename: string, body: Buffer): void {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.status(200).send(body);
}

/** First sheet as CSV rows (for the CSV export, which has no room for several sheets or styling). */
export function sheetToCsv(s: SheetSpec): {
  headers: string[];
  rows: (string | number | null | undefined)[][];
} {
  return {
    headers: s.columns.map((c) => c.header),
    rows: s.rows.map((r) =>
      r.cells.map((v) => (v instanceof Date ? v.toISOString() : (v as string | number | null | undefined))),
    ),
  };
}
