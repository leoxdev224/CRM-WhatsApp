# Contactos: base de datos, embudos y etiquetas

La sección **Contactos** del operador tiene tres pestañas. Todo pertenece a la empresa de la sesión: la API filtra por `organization_id` y las claves foráneas compuestas impiden mezclar etiquetas, etapas o contactos de otra empresa.

## Base de datos

- Alta y edición de contactos: nombre, teléfono con código de país, correo, notas, etapa, etiquetas y consentimiento para campañas.
- El teléfono se normaliza a `+E.164` (acepta espacios, guiones, `00` o `+`). Es único por empresa.
- Filtros por texto, etiqueta, etapa y consentimiento. Paginación de 50.
- Un contacto con conversaciones guardadas no se puede eliminar.

### Importar CSV

Desde Excel o Google Sheets: **Guardar como → CSV**. El lector detecta coma, punto y coma o tabulación, y adivina las columnas por encabezado (Nombre, Teléfono/Celular, Correo, Etiquetas). Se pueden reasignar antes de importar.

- Máximo 5000 filas por archivo.
- Los números repetidos se unen. Si el contacto ya existía, conserva su nombre y su consentimiento, y suma las etiquetas nuevas.
- Las etiquetas escritas en el archivo se crean si no existen.
- Las filas sin número válido se descartan y se informan.

## Embudos

El tablero arranca con cinco etapas: Nuevo, Contactado, Interesado, Cliente y Perdido. La migración las crea para las empresas ya registradas y se generan también al dar de alta una empresa. Se pueden renombrar, cambiar de color, reordenar y eliminar (máximo 20). Los contactos se mueven arrastrando la tarjeta o con el selector de cada tarjeta. Al eliminar una etapa, sus contactos quedan "Sin etapa".

## Etiquetas

Nombre único por empresa (sin distinguir mayúsculas) y un color. Se usan para filtrar contactos, el embudo y la **bandeja**. En la ficha de cada chat se pueden editar las etiquetas y la etapa del contacto.

## Vinculación con WhatsApp

Cuando llega un chat nuevo desde un número visible (`549...@s.whatsapp.net`), la ingesta lo une al contacto de la empresa con ese número, por ejemplo uno importado. Conserva los datos de los contactos manuales e importados. Si un contacto generado por WhatsApp tiene como nombre provisional su propio número o identificador, se completa con el nombre de perfil cuando llega. Los identificadores `@lid` no exponen el número y siguen creando un contacto propio.

La migración 016 completa el número de los contactos creados antes desde chats, salvo que otro contacto de la empresa ya lo tenga.

## Publicación

1. Aplicar migraciones: `npm run db:migrate` (agrega la 016).
2. Si la API usa un rol de base limitado, aplicar `deploy/platform-grants.sql` primero y después:
   `psql -X -v ON_ERROR_STOP=1 -v runtime_role=ROL_REAL_DE_LA_API -f deploy/contacts-grants.sql`
3. Compilar y publicar API y frontend juntos.

## Rutas

| Método y ruta | Uso |
| --- | --- |
| `GET /api/contacts` | Lista con filtros `search`, `tag`, `stage` (`none` = sin etapa), `optIn` (`yes`/`no`), `limit`, `offset`. |
| `GET/PATCH/DELETE /api/contacts/:id` | Ver, editar o eliminar. |
| `POST /api/contacts` | Crear. |
| `PUT /api/contacts/:id/tags` | Reemplazar etiquetas. |
| `POST /api/contacts/import` | Importar filas `{ name, phone, email, tags[] }`. |
| `GET/POST /api/tags`, `PATCH/DELETE /api/tags/:id` | Etiquetas. |
| `GET /api/pipeline` | Tablero: etapas, totales y hasta 100 contactos por etapa. |
| `GET/POST /api/pipeline/stages`, `PATCH/DELETE /api/pipeline/stages/:id`, `PUT /api/pipeline/stages/order` | Etapas. |
| `GET /api/conversations?tag=` | Filtro de la bandeja por etiqueta. |

Las mutaciones quedan en `security_audit` como `contact.*`, `tag.*` y `stage.*`.

## Pruebas

`apps/api/test/contacts.integration.test.ts` comprueba con dos empresas que ninguna puede ver, editar ni asignar etiquetas, etapas o contactos de la otra, y la unión de chats con contactos importados. `apps/web/test/csv.test.ts` cubre el lector de CSV.
