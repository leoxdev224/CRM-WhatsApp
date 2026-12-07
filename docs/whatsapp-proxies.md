# Proxy por canal de WhatsApp

Las conexiones de WhatsApp Web requieren un proxy SOCKS5 de DataImpulse con un puerto sticky propio y una prueba guardada.

## Vincular una línea

1. En **Canales → Vincular WhatsApp**, ingresá el nombre de la línea.
2. Pegá la URL SOCKS5 de DataImpulse y elegí un puerto sticky entre 10000 y 20000. Elegí **Probar proxy**. La prueba registra la IP y el país consultando [Cloudflare Trace](https://developers.cloudflare.com/fundamentals/reference/cdn-cgi-endpoint/) a través del mismo proxy. Si no responde o no identifica la IP y el país, el asistente permanece en este paso.
3. Revisá la IP y el país y elegí **Generar QR**. El servidor vuelve a comprobar el proxy antes de abrir el WebSocket. El intento de vinculación vence a los tres minutos.

Un puerto sticky ya ocupado se rechaza. Si coincide la IP con la salida registrada de otra línea, el asistente muestra un aviso sin exponer los datos de esa línea. La API configura el TTL de DataImpulse en 120 minutos. Para cambiar el proxy de un número vinculado, primero desvinculalo y usá el asistente. **Configuración avanzada** muestra los datos guardados en modo lectura.

## Enrutamiento y reconexión

- El WebSocket, la subida de medios y las lecturas de Baileys reciben agentes del proxy de la línea. También se consulta la versión de WhatsApp Web por ese proxy. Si el proxy no responde, se rechaza la conexión y no se intenta por la IP del servidor.
- La IP se comprueba al conectar y cada cinco minutos con el canal conectado. Si cambia, Canales muestra la IP anterior, la nueva y la hora. El aviso no interrumpe el WebSocket.
- Los cortes de red de un número vinculado se reintentan con espera progresiva. Ante revocación de la sesión, Canales pide un QR nuevo. La base registra el cierre por línea y los logs de Baileys conservan el nivel y la línea sin el contenido crudo del proveedor.
- La URL completa se guarda cifrada con `WHATSAPP_SESSION_KEY`. El panel muestra solo el protocolo, el host, el puerto y los datos de salida.

## Publicación

Aplicar la migración 022 y publicar juntos API y frontend con Node 26. Las líneas con un SOCKS5 sticky ya probado pueden reutilizarlo. La siguiente verificación agrega el país. Antes de publicar, identificá las líneas sin proxy probado o con otros tipos de proxy y prepará un puerto sticky para cada una. Después de publicar, configurá esas líneas desde el asistente antes de volver a vincularlas.
