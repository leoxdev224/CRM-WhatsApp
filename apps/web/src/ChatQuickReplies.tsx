import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, SyntheticEvent } from 'react';
import { insertQuickReply, matchQuickReplies, quickReplyRange, quickReplyRequest } from './quick-replies.js';
import type { QuickReply } from './quick-replies.js';

export function useChatQuickReplies(token: string, text: string, setText: (text: string) => void) {
  const listId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [index, setIndex] = useState(0);
  const [loaded, setLoaded] = useState<{ replies: QuickReply[]; error?: string } | null>(null);
  const [insertError, setInsertError] = useState('');
  const range = selection && !dismissed ? quickReplyRange(text, selection.start, selection.end) : null;
  const open = range !== null;
  const choices = range && loaded ? matchQuickReplies(loaded.replies, range.query) : [];
  const selected = Math.min(index, choices.length - 1);
  const activeId = selected >= 0 ? `${listId}-${selected}` : undefined;

  useEffect(() => {
    if (!open) {
      setLoaded(null);
      return;
    }
    const controller = new AbortController();
    void quickReplyRequest<{ replies: QuickReply[] }>(token, '/api/quick-replies?active=true', { signal: controller.signal })
      .then(({ replies }) => { if (!controller.signal.aborted) setLoaded({ replies }); })
      .catch(() => { if (!controller.signal.aborted) setLoaded({ replies: [], error: 'No se pudieron cargar los comandos.' }); });
    return () => controller.abort();
  }, [open, token]);

  useEffect(() => {
    const textarea = input.current;
    if (!textarea) return;
    if (open) {
      textarea.setAttribute('aria-autocomplete', 'list');
      textarea.setAttribute('aria-controls', listId);
      if (activeId) {
        textarea.setAttribute('aria-activedescendant', activeId);
        document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
      }
    }
    return () => {
      textarea.removeAttribute('aria-autocomplete');
      textarea.removeAttribute('aria-controls');
      textarea.removeAttribute('aria-activedescendant');
    };
  }, [activeId, listId, open]);

  function readCaret(event: SyntheticEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    input.current = event.target;
    setSelection({ start: event.target.selectionStart, end: event.target.selectionEnd });
  }

  function change(event: FormEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    readCaret(event);
    setDismissed(false);
    setIndex(0);
    setInsertError('');
  }

  function choose(reply: QuickReply) {
    if (!range || !input.current) return;
    const next = insertQuickReply(text, range, reply.message);
    if (next.length > 4096) {
      setInsertError('El mensaje superaría los 4096 caracteres.');
      return;
    }
    const caret = range.start + reply.message.length;
    const textarea = input.current;
    setText(next);
    setDismissed(true);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    });
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!open || !(event.target instanceof HTMLTextAreaElement) || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(true);
    } else if (choices.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      setIndex((selected + (event.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length);
    } else if (choices.length && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      const reply = choices[selected];
      if (reply) choose(reply);
    }
  }

  return {
    handlers: {
      onChangeCapture: change,
      onSelect: readCaret,
      onFocus: readCaret,
      onBlur: () => setSelection(null),
      onKeyDown: handleKey,
    },
    suggestions: open && <section className="chat-quick-replies" aria-label="Mensajes rápidos disponibles">
      <header className="chat-quick-heading"><strong>Mensajes rápidos</strong><span>↑↓ para elegir · Enter para insertar</span></header>
      {!loaded && <p role="status">Cargando comandos…</p>}
      {loaded?.error && <p role="status">{loaded.error}</p>}
      {loaded && !loaded.error && choices.length === 0 && <p role="status">No hay comandos activos que coincidan.</p>}
      {insertError && <p role="alert">{insertError}</p>}
      <ul id={listId} role="listbox" aria-label="Comandos activos">
        {choices.map((reply, position) => <li key={reply.id} id={`${listId}-${position}`} role="option" aria-selected={position === selected}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(reply)}>
          <strong>{reply.command}</strong><span>{reply.message}</span>
        </li>)}
      </ul>
    </section>,
  };
}
