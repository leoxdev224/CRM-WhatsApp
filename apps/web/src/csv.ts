/** Lector de CSV sin dependencias: detecta el separador (, ; o tabulación), respeta comillas y quita el BOM de Excel. */
export function parseCsv(input: string): string[][] {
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
  row.push(cell.trim());
  if (row.some((value) => value !== '')) rows.push(row);
  return rows;
}

export type ColumnMap = { name: number; phone: number; email: number; tags: number };

const strip = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const guesses: Record<keyof ColumnMap, string[]> = {
  name: ['nombre', 'name', 'nombre completo', 'contacto', 'cliente'],
  phone: ['telefono', 'phone', 'celular', 'numero', 'whatsapp', 'movil', 'tel', 'cel'],
  email: ['email', 'correo', 'mail', 'e-mail', 'correo electronico'],
  tags: ['etiquetas', 'tags', 'etiqueta', 'tag', 'grupo', 'lista'],
};

/** Adivina qué columna es cada dato a partir de los encabezados. -1 significa "no usar". */
export function guessColumns(header: string[]): ColumnMap {
  const normalized = header.map(strip);
  const find = (key: keyof ColumnMap) => normalized.findIndex((value) => guesses[key].some((guess) => value === guess || value.startsWith(guess)));
  return { name: find('name'), phone: find('phone'), email: find('email'), tags: find('tags') };
}

export function toImportRows(rows: string[][], map: ColumnMap) {
  const at = (row: string[], index: number) => (index >= 0 ? row[index] ?? '' : '');
  return rows.map((row) => ({
    name: at(row, map.name),
    phone: at(row, map.phone),
    email: at(row, map.email),
    tags: at(row, map.tags).split(/[|,;]/).map((tag) => tag.trim()).filter(Boolean),
  }));
}
