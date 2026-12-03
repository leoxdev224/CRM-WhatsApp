import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { App, ChannelList, Workspace } from '../src/App.js';
import { InvitationForm } from '../src/AcceptInvitation.js';
import { ConversationList } from '../src/Inbox.js';
import { MessageList } from '../src/Chat.js';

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
  assert.doesNotMatch(master, /Administrar canales/);
  const operator = renderToStaticMarkup(<Workspace {...props} role="operator" />);
  assert.match(operator, /Bandeja/);
  assert.match(operator, /Administrar canales/);
  assert.doesNotMatch(operator, /Crear empresa/);
});

test('la invitación permite activar la cuenta con nombre y contraseña', () => {
  const html = renderToStaticMarkup(<InvitationForm details={{
    organization: 'CityWin', email: 'operador@example.test',
  }} busy={false} onSubmit={() => {}} />);
  assert.match(html, /CityWin/);
  assert.match(html, /operador@example.test/);
  assert.doesNotMatch(html, /one-time-code/);
  assert.match(html, /Contraseña/);
});

test('el historial distingue mensajes y deja claro un envío incierto', () => {
  const html = renderToStaticMarkup(<MessageList messages={[
    { id: '1', direction: 'incoming', message_type: 'text', body: 'Hola', occurred_at: '2026-01-01T12:00:00Z', sender_external_id: null, delivery_status: null, send_state: null },
    { id: '2', direction: 'outgoing', message_type: 'text', body: 'Buen día', occurred_at: '2026-01-01T12:01:00Z', sender_external_id: null, delivery_status: null, send_state: 'unknown' },
  ]} />);
  assert.match(html, /Hola/); assert.match(html, /Buen día/); assert.match(html, /Sin confirmar/);
});

test('la bandeja muestra datos de una conversación y su último mensaje', () => {
  const html = renderToStaticMarkup(<ConversationList conversations={[{
    id: '1', kind: 'individual', contact_name: 'Lucía', contact_phone: '+5491100011111', channel_name: 'Ventas', channel_phone: '+5491100022222',
    status: 'open', operator_name: 'María', last_message: 'Hola', last_message_type: 'text', last_message_direction: 'incoming', last_message_at: '2026-01-01T12:00:00Z',
  }]} />);
  for (const text of ['Lucía', 'Ventas', 'Hola', 'Abierta', 'María']) assert.match(html, new RegExp(text));
  assert.match(renderToStaticMarkup(<ConversationList conversations={[]} />), /No hay conversaciones/);
});

test('canales muestran identidad, estado registrado y origen del estado', () => {
  const html = renderToStaticMarkup(<ChannelList channels={[{ id: '1', phone_number: '+5491100000001', display_name: 'Ventas', connection_status: 'connected' }]} />);
  assert.match(html, /Ventas/);
  assert.match(html, /\+5491100000001/);
  assert.match(html, /Conectado/);
  assert.match(html, /las conexiones de WhatsApp Web muestran el estado del servidor/);
  assert.match(renderToStaticMarkup(<ChannelList channels={[]} />), /No hay canales registrados/);
});
