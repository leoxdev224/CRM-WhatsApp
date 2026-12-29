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
function normalizedPhone(value: string) {
  const phone = value.replace(/[ ()-]/g, '');
  // Los CSV de Central exportan números argentinos internacionales sin el signo +.
  const international = /^54(?:9)?[0-9]{10}$/.test(phone) ? '+' + phone : phone;
  return /^\+[1-9][0-9]{6,14}$/.test(international) ? international : null;
}

export function parseCampaignCsv(input: unknown) {
  if (typeof input !== 'string' || input.length > 200_000) return null;
  const parsed = parseCsv(input);
  const header = parsed[0];
  if (!header) return null;
  const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
  const headings = header.map(normalize);
  const phoneIndex = headings.findIndex(value => ['telefono', 'celular', 'whatsapp', 'phone'].includes(value));
  const nameIndex = headings.findIndex(value => ['nombre', 'name', 'usuario'].includes(value));
  const consentIndex = headings.findIndex(value => ['consentimiento', 'opt_in', 'marketing_opt_in'].includes(value));
  const isList = phoneIndex < 0 && parsed.every(row => row.length === 1);
  if (phoneIndex < 0 && !isList) return null;
  const rows = isList ? parsed : parsed.slice(1);
  if (!rows.length || rows.length > 2000) return null;
  const contacts = new Map<string, CsvContact>();
  const excluded = new Set<string>();
  for (const row of rows) {
    const phone = normalizedPhone(row[isList ? 0 : phoneIndex] ?? '');
    if (!phone) continue;
    if (consentIndex >= 0 && !['si', 'true', '1'].includes(normalize(row[consentIndex] ?? ''))) {
      excluded.add(phone);
      continue;
    }
    contacts.set(phone, { phone, name: row[nameIndex]?.trim().slice(0, 100) || 'cliente' });
  }
  const audience = [...contacts.values()].filter(({ phone }) => !excluded.has(phone));
  return { audience, excluded: rows.length - audience.length };
}
