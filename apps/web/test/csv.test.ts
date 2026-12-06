import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guessColumns, parseCsv, toImportRows } from '../src/csv.js';

test('lee CSV de Excel con punto y coma, comillas y BOM', () => {
  const rows = parseCsv('﻿Nombre;Teléfono;Etiquetas\r\n"Pérez; Ana";+54 9 11 5555-0001;"VIP, Mayorista"\r\n\r\nBeto;5491155550002;\n');
  assert.deepEqual(rows, [['Nombre', 'Teléfono', 'Etiquetas'], ['Pérez; Ana', '+54 9 11 5555-0001', 'VIP, Mayorista'], ['Beto', '5491155550002', '']]);
});

test('adivina las columnas por encabezado y separa etiquetas', () => {
  const map = guessColumns(['Celular', 'Nombre completo', 'Correo electrónico', 'Tags']);
  assert.deepEqual(map, { phone: 0, name: 1, email: 2, tags: 3 });
  assert.deepEqual(toImportRows([['5491155550001', 'Ana', 'ana@example.test', 'VIP| Mayorista']], map),
    [{ phone: '5491155550001', name: 'Ana', email: 'ana@example.test', tags: ['VIP', 'Mayorista'] }]);
});
