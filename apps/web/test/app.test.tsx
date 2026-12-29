import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { App, Workspace } from '../src/App.js';
import { Channels, ChannelList } from '../src/Channels.js';
import { CreateOperatorForm } from '../src/Platform.js';
import { ConversationList } from '../src/Inbox.js';
import { DemoLeadsReport } from '../src/DailyLeads.js';
import { MessageList } from '../src/Chat.js';
import { ConversationDetails } from '../src/ConversationDetails.js';
import { QuickReplies } from '../src/QuickReplies.js';
import { insertQuickReply, matchQuickReplies, quickReplyRange } from '../src/quick-replies.js';

test('la pantalla inicial muestra el formulario de acceso', () => {
  const html = renderToStaticMarkup(<App />);
  assert.match(html, /Correo electrónico/);
  assert.match(html, /Contraseña/);
  assert.doesNotMatch(html, /one-time-code/);
  assert.match(html, /<h1>Bienvenido de nuevo<\/h1>/);
});

test('la navegación presenta Empresas a la máster y Canales al operador', () => {
  const props = { token: 'prueba', name: 'Usuario', onLogout() {} };
  const master = renderToStaticMarkup(<Workspace {...props} role="platform_admin" />);
  assert.match(master, /<h1[^>]*>Empresas<\/h1>/);
  assert.doesNotMatch(master, />Canales<\/button>/);
  const operator = renderToStaticMarkup(<Workspace {...props} role="operator" />);
  assert.match(operator, /Bandeja/);
  assert.match(operator, />Canales<\/button>/);
  assert.doesNotMatch(operator, /Crear empresa/);
});

test('el panel máster ofrece alta directa con generación y copia de contraseña', () => {
  const html = renderToStaticMarkup(<CreateOperatorForm busy={false} onSubmit={() => {}} />);
  assert.match(html, /Nombre del operador/);
  assert.match(html, /Correo del operador/);
  assert.match(html, /minLength="8"/i);
  assert.match(html, /Generar contraseña/);
  assert.match(html, /Copiar contraseña/);
  assert.match(html, /Crear operador/);
  assert.doesNotMatch(html, /invitación/i);
});

test('el historial distingue mensajes y deja claro un envío incierto', () => {
  const html = renderToStaticMarkup(<MessageList messages={[
    { id: '1', direction: 'incoming', message_type: 'text', body: 'Hola', occurred_at: '2026-01-01T12:00:00Z', sender_external_id: null, delivery_status: null, send_state: null },
    { id: '2', direction: 'outgoing', message_type: 'text', body: 'Buen día', occurred_at: '2026-01-01T12:01:00Z', sender_external_id: null, delivery_status: null, send_state: 'unknown' },
  ]} />);
  assert.match(html, /Hola/); assert.match(html, /Buen día/); assert.match(html, /Sin confirmar/);
});


test('Detalles muestra datos disponibles, junto con la etapa editable y el formulario de notas', () => {
  const props = {
    token: 'prueba', id: '1', detailsId: 'details', onStageChange() {},
    conversation: { lead_stage: 'converted' as const, contact_name: 'Lucía', contact_phone: '+5491100011111',
      kind: 'individual', channel_name: 'Ventas', channel_phone: null },
  };
  const html = renderToStaticMarkup(<ConversationDetails {...props} channelConnected={true} operatorName="Ana"
    messageCount={7} hasOlder={false} firstMessageAt="2026-01-01T12:00:00Z"
    lastIncoming={{ text: 'Hola', at: '2026-01-01T12:00:00Z' }} needsReply />);
  for (const label of ['Copiar número del cliente', 'Conectada', 'Responsable', 'Ana', 'Primer mensaje',
    'Último del cliente', 'Hola', 'Sin responder', 'Nueva nota interna', 'Historial de cambios']) {
    assert.ok(html.includes(label), label);
  }
  assert.match(html, /<select[^>]+data-stage="converted"/);
  assert.match(html, /<textarea/);
  const paginated = renderToStaticMarkup(<ConversationDetails {...props} channelConnected={false} messageCount={50} hasOlder
    conversation={{ ...props.conversation, contact_phone: null }} />);
  assert.match(paginated, /Sin número/);
  assert.match(paginated, /Desconectada/);
  assert.match(paginated, /Mensajes cargados/);
  assert.doesNotMatch(paginated, /Primer mensaje|Copiar número del cliente|Responsable|Sin responder/);
});

test('la bandeja muestra datos de una conversación y su último mensaje', () => {
  const html = renderToStaticMarkup(<ConversationList conversations={[{
    id: '1', kind: 'individual', contact_name: 'Lucía', contact_phone: '+5491100011111', channel_name: 'Ventas', channel_phone: '+5491100022222',
    lead_stage: 'incoming', channel_disconnected: true, needs_reply: true, last_message: 'Hola', last_message_type: 'text', last_message_direction: 'incoming', last_message_at: '2026-01-01T12:00:00Z',
  }]} />);
  for (const text of ['Lucía', 'Ventas', 'Hola', 'Lead entrante', 'Desconectado', 'Sin responder']) assert.match(html, new RegExp(text));
  assert.doesNotMatch(html, /Abierta|Sin asignar/);
  assert.match(renderToStaticMarkup(<ConversationList conversations={[]} />), /No hay conversaciones/);
});

test('la demostración identifica sus 17 registros y 7 conversiones como simulados', () => {
  const html = renderToStaticMarkup(<DemoLeadsReport />);
  assert.match(html, /Demostración · Datos de ejemplo/);
  assert.match(html, /Total de cargas/);
  assert.equal(html.match(/<tbody><tr>|<\/tr><tr>/g)?.length, 17);
  assert.equal(html.match(/>Convertido<\/span>/g)?.length, 7);
});

test('canales muestra cada línea una vez con su estado y opciones avanzadas', () => {
  const html = renderToStaticMarkup(<ChannelList settings={{ token: 'prueba', refresh() {} }} onPair={() => {}} channels={[
    { id: '1', phone_number: '+5491100000001', display_name: 'Ventas', connection_status: 'connected', connection_type: 'whatsapp_web' },
    { id: '2', phone_number: '+5491100000002', display_name: 'Soporte', connection_status: 'disconnected', connection_type: 'whatsapp_web',
      can_resume: true, proxy_ready: true, proxy_exit_ip: '203.0.113.21', proxy_country_code: 'AR' },
    { id: '3', phone_number: '+5491100000003', display_name: 'Legado', connection_status: 'disconnected', connection_type: 'whatsapp_web' },
  ]} />);
  assert.equal(html.match(/Ventas/g)?.length, 1);
  assert.equal(html.match(/\+5491100000001/g)?.length, 1);
  assert.match(html, /Conectada/);
  assert.match(html, /Reconectar sesión/);
  assert.match(html, /Desvinculá la línea para configurar un proxy probado/);
  assert.match(html, /<summary>Configuración avanzada<\/summary>/);
  assert.match(renderToStaticMarkup(<Channels token="prueba" />), /Cada línea se conecta por su propio proxy/);
});

test('Canales muestra la alerta de IP, QR vencido y nueva vinculación', () => {
  const html = renderToStaticMarkup(<ChannelList settings={{ token: 'prueba', refresh() {} }} onPair={() => {}} channels={[
    { id: '1', phone_number: null, display_name: 'Primera', connection_type: 'whatsapp_web', connection_status: 'qr_expired',
      proxy_label: 'socks5://gw.dataimpulse.com:10001', proxy_sticky_port: 10001,
      proxy_previous_ip: '203.0.113.10', proxy_changed_ip: '203.0.113.20', proxy_ip_changed_at: '2026-12-06T20:30:00Z' },
    { id: '2', phone_number: null, display_name: 'Segunda', connection_type: 'whatsapp_web', connection_status: 'needs_new_qr' },
  ]} />);
  assert.match(html, /QR vencido/);
  assert.match(html, /Necesita nuevo QR/);
  assert.match(html, /Vincular por QR/);
  assert.doesNotMatch(html, /Reconectar sesión/);
  assert.match(html, /203[.]0[.]113[.]10.*203[.]0[.]113[.]20/);
  assert.match(html, /2026-12-06T20:30:00Z/);
  assert.match(html, /Puerto sticky: 10001/);
  assert.doesNotMatch(html, /<input|Quitar proxy|Probar y guardar/);
});

test('Mensajes rápidos está disponible para el operador y la máster', () => {
  const props = { token: 'prueba', name: 'Usuario', onLogout() {} };
  for (const role of ['operator', 'platform_admin']) {
    const html = renderToStaticMarkup(<Workspace {...props} role={role} />);
    assert.match(html, /Mensajes rápidos/);
  }
  assert.match(renderToStaticMarkup(<QuickReplies token="prueba" master={false} />), /Nuevo comando/);
});

test('el buscador usa texto sin acentos ni mayúsculas y excluye comandos inactivos', () => {
  const draft = 'Antes /Équipo después';
  const range = quickReplyRange(draft, 9, 9)!;
  assert.equal(range.query, 'Éq');
  assert.equal(quickReplyRange('https://example.test', 7, 7), null);
  const message = 'Hola 👋\nSegunda línea';
  assert.equal(insertQuickReply(draft, range, message), 'Antes ' + message + ' después');
  const commands = [
    { id: 'uno', name: 'Equipo', command: '/equipo', message, active: true },
    { id: 'dos', name: 'Escuela', command: '/escuela', message, active: false },
    { id: 'tres', name: 'Colegio', command: '/colégio', message, active: true },
  ];
  assert.deepEqual(matchQuickReplies(commands, 'É').map(item => item.id), ['uno','tres']);
});

test('los colores de marca usan texto legible sobre fondos claros y oscuros', async () => {
  const { brandStyle, contrast } = await import('../src/brand.js');
  for (const color of ['#E3B54A', '#161A2D', '#F2EAFA', '#777777', '#FF0000', '#00AA82', '#BF8A5B']) {
    const vars = brandStyle(color) as Record<string, string>;
    assert.ok(contrast(color, vars['--brand-on']!) >= 4.5);
    assert.ok(contrast('#F0F0EB', vars['--brand-light-ink']!) >= 4.5);
    assert.ok(contrast('#24273A', vars['--brand-dark-ink']!) >= 4.5);
  }
});
