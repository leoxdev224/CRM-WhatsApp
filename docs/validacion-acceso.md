# Validación de acceso y permisos

CRM-013 añade pruebas de integración repetibles en `apps/api/test/auth-validation.integration.test.ts`. Ejecutarlas con `npm run db:check` únicamente contra una base de pruebas aislada, nunca sobre la base con datos reales: el comando `db:seed` carga datos ficticios y las pruebas modifican sus propios registros. La ejecución de integración también forma parte de CI. Se recomienda validar las nuevas rutas cada vez que cambien permisos o se incorporen operaciones.

## Alcance comprobado

- Alta de la primera cuenta máster mediante el comando administrativo y activación de operadores desde un enlace de invitación de un solo uso.
- Inicio de sesión con correo y contraseña para las cuentas actuales y las nuevas. El restablecimiento desde la consola requiere el identificador de una máster activa, revoca sesiones y queda registrado en la auditoría.
- Contraseña incorrecta, bloqueo tras cinco fallos, rechazo de credenciales correctas durante el bloqueo y acceso posterior al vencimiento simulado; inicio, cierre y revocación, vencimiento simulado en la base, y rechazo de sesiones de usuarios u organizaciones deshabilitados.
- Operador y administrador pueden consultar conversaciones de su organización; el operador puede registrar notas y cambiar asignación/estado de su organización. Se rechazan consultas y cambios de conversaciones de otra organización, la asignación a un usuario externo y operaciones administrativas de canales y auditoría para operadores. El administrador tampoco puede operar un canal de otra organización. Las pruebas de CRM-009 cubren el envío restringido al responsable y los casos de envío a conversaciones de otra organización.

La prueba de bloqueo mueve el reloj almacenado en PostgreSQL para evitar esperar quince minutos; no simula el paso real de ese tiempo. Las pruebas se ejecutan sin WhatsApp real y no certifican funciones que aún no existen.

## Columnas históricas de autenticación

Desde la migración `014_password_only.sql`, tanto Máster como operador ingresan con correo y contraseña. Las columnas `users.mfa_required`, `users.mfa_secret_encrypted`, `users.mfa_last_counter` y `auth_sessions.mfa_verified` quedaron sin uso en la aplicación. Se conservan para mantener el historial de migraciones. El rol de ejecución de la API no puede escribir en esas columnas.

## Revisión previa a producción

- **HTTPS:** la plantilla `deploy/nginx.conf.example` aún no equivale a un entorno publicado. Antes de usar datos reales, instalar certificados válidos, verificar redirección HTTP→HTTPS, renovación y acceso a frontend y API por el mismo origen; impedir el acceso público directo a la API y PostgreSQL. Consultar `docs/security-operations.md`.
- **Secretos:** cargar la clave persistente de WhatsApp desde un gestor autorizado, restringir los permisos del proceso y los respaldos, verificar restauración y rotación. El token en `sessionStorage` es accesible al JavaScript de la página: revisar XSS y la política de contenido antes de publicar.
- **Recuperación de contraseña.** El restablecimiento requiere acceso autorizado a la consola. Verificar la identidad por un canal independiente, registrar al responsable y comprobar la revocación de sesiones.
- **Intentos fallidos:** la aplicación bloquea la identidad durante 15 minutos después de cinco fallos en una ventana de 15 minutos; puede bloquear a un usuario legítimo si un tercero conoce su correo. Aplicar límites y monitoreo adicionales por origen en la infraestructura, con protección contra intentos distribuidos y sin exponer credenciales ni datos personales en logs. Definir procedimiento de atención ante bloqueo y probarlo con el proxy real. El límite por origen todavía no está implementado ni verificado.
- **Permisos:** no crear rutas nuevas sin autenticación y filtros de organización en el servidor. Repetir las pruebas para cada recurso y acción nueva. La separación actual no restringe qué conversaciones de la misma organización puede leer un operador.

Estas medidas de despliegue son pendientes operativos, no se activan ni se verifican por las pruebas locales. No habilitar el uso con datos reales hasta completar la revisión correspondiente.
