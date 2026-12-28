/** Lector de CSV sin dependencias: detecta el separador (, ; o tabulación), respeta comillas y quita el BOM de Excel. */
function parseCsv(input: string): string[][] {
  const text = input.replace(/^﻿/, '');
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const counts = [',', ';', '\t'].map((separator) => [separator, firstLine.split(separator).length] as const);
  const separator = counts.sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === separator) { row.push(cell.trim()); cell = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else cell += char;
  }
  if (quoted) return [];
  row.push(cell.trim());
  if (row.some((value) => value !== '')) rows.push(row);
  return rows;
}


export type CsvContact = { name: string; phone: string };
export function parseCampaignCsv(input: unknown) {
  if (typeof input !== 'string' || input.length > 200_000) return null;
  const [header, ...rows] = parseCsv(input);
  if (!header || !rows.length || rows.length > 2000) return null;
  const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  const headings = header.map(normalize);
  const phoneIndex = headings.findIndex(value => ['telefono', 'celular', 'whatsapp', 'phone'].includes(value));
  const nameIndex = headings.findIndex(value => value === 'nombre' || value === 'name');
  const consentIndex = headings.findIndex(value => ['consentimiento', 'opt_in', 'marketing_opt_in'].includes(value));
  if (phoneIndex < 0 || consentIndex < 0) return null;
  const contacts = new Map<string, CsvContact>();
  const excluded = new Set<string>();
  for (const row of rows) {
    const phone = (row[phoneIndex] ?? '').replace(/[ ()-]/g, '');
    if (!/^\+[1-9][0-9]{6,14}$/.test(phone)) continue;
    if (!['si', 'true', '1'].includes(normalize(row[consentIndex] ?? ''))) {
      excluded.add(phone);
      continue;
    }
    contacts.set(phone, { phone, name: row[nameIndex]?.trim().slice(0, 100) || 'cliente' });
  }
  const audience = [...contacts.values()].filter(({ phone }) => !excluded.has(phone));
  return { audience, excluded: rows.length - audience.length };
}
