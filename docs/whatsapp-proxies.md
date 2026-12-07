# Proxy por canal de WhatsApp

Cada canal de WhatsApp Web puede salir a internet por su propio proxy, para que cada número use una IP distinta a la del servidor.

## Uso

1. Desconectá el canal (no se puede cambiar el proxy con la sesión activa).
2. En **Canales → Configuración avanzada**, pegá la URL del proxy y tocá **Probar y guardar**:
   - `socks5://usuario:clave@host:puerto` (recomendado; el DNS también se resuelve en el proxy)
   - `http://usuario:clave@host:puerto`
3. Si usás DataImpulse, podés elegir un puerto sticky entre 10000 y 20000. Reservá un puerto distinto por línea. La API configura 120 minutos para esa sesión.
4. El servidor prueba el proxy y muestra la IP de salida. Si no responde, no se guarda.
5. Conectá el canal. El intento de vinculación vence a los tres minutos.

## Cómo funciona

- Baileys recibe tres agentes por canal: `agent` (WebSocket), `fetchAgent` (subida de media) y `options.dispatcher` (fetch: media, app-state, historial). Así ningún camino sale por la IP del servidor.
- Antes de cada conexión se verifica la IP de salida. **Si el proxy no responde, el canal no se conecta** (no se usa la IP del servidor como respaldo) y se reintenta más tarde.
- La IP se verifica al conectar y cada cinco minutos con el canal conectado. Si cambia, Canales muestra la IP anterior, la nueva y la hora. El aviso no interrumpe el WebSocket.
- Cortes de red con el número ya vinculado se reintentan solos: 5 s, 30 s, 2 min y luego cada 10 min. No se reintenta ante cierre de sesión (401), sesión reemplazada (440) ni bloqueo (403). Si WhatsApp revoca la sesión, Canales indica **Necesita nuevo QR**. La base guarda el código de cierre y la línea. Los logs de Baileys conservan el nivel y la línea sin incluir los datos crudos del proveedor.
- La URL completa se guarda cifrada (AES-256-GCM con `WHATSAPP_SESSION_KEY`, ligada al canal). La API y el panel solo muestran `protocolo://host:puerto`.
- Los cambios quedan en la auditoría como `channel.proxy.update`.

## Requisitos

- Node 26 (`.nvmrc`). El chequeo usa el `fetch` global de Node, el mismo que usa Baileys; con versiones anteriores el chequeo falla y el canal no conecta.
- Una IP de salida fija puede sostener sesiones más largas. Con un proxy sticky, el proveedor puede cambiar la IP al vencer el plazo o si la salida deja de estar disponible.
- Aplicar la migración 018 y [whatsapp-channel-grants.sql](../deploy/whatsapp-channel-grants.sql) con el rol de ejecución de la API para habilitar el registro de cierres.

## Prueba controlada sugerida

Usar 2 números de prueba durante 2 semanas: vincular, enviar y recibir texto y media, cortar el proxy 10 minutos, cambiar su contraseña y reiniciar la API. Confirmar con el proveedor que todo el tráfico salió por la IP del proxy.
