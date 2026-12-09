import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { brandStyle, defaultBrand, defaultColor, getBrand } from './brand.js';
import type { Brand } from './brand.js';
import { Icon } from './Icon.js';

const swatches = [
  { name: 'Dorado', hex: defaultColor }, { name: 'Violeta', hex: '#7856C5' },
  { name: 'Azul', hex: '#2864B4' }, { name: 'Verde', hex: '#247A65' },
  { name: 'Terracota', hex: '#B14D39' }, { name: 'Pizarra', hex: '#435164' },
];
const validHex = /^#[0-9A-F]{6}$/i;

export function BrandMark({ brand = defaultBrand }: { brand?: Brand }) {
  const name = brand.displayName || brand.name;
  return <div className="brand-lockup">
    <span className="brand-mark">{brand.logo ? <img src={brand.logo} alt="" /> : <span aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>}</span>
    <div><strong>{name}</strong><small>CRM WhatsApp</small></div>
  </div>;
}

export function BrandEditor({ path, token, onSave }: { path: string; token: string; onSave?: (brand: Brand) => void }) {
  const [brand, setBrand] = useState<Brand>();
  const [displayName, setName] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [hexValue, setHexValue] = useState(defaultColor);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [logo, setLogo] = useState<string | null | undefined>();
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void getBrand(path, token, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setBrand(value);
      setName(value.displayName ?? '');
      setColor(value.color);
      setHexValue(value.color ?? defaultColor);
    }).catch(() => { if (!controller.signal.aborted) setError('No se pudo cargar la marca.'); });
    return () => controller.abort();
  }, [path, token]);

  function readLogo(file?: File) {
    setError('');
    if (!file || busy || reading) return;
    if (file.size > 1_048_576 || !['image/png', 'image/svg+xml'].includes(file.type)) {
      setError('Elegí un PNG o SVG de hasta 1 MB.');
      return;
    }
    setReading(true);
    const reader = new FileReader();
    reader.onload = () => { setLogo(String(reader.result)); setReading(false); };
    reader.onerror = () => { setError('No se pudo leer el archivo.'); setReading(false); };
    reader.readAsDataURL(file);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (reading || busy) return;
    if (!validHex.test(hexValue)) {
      setError('Ingresá un color HEX válido, por ejemplo #E3B54A.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await fetch(path, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName, color, logo }),
      });
      const data = await result.json().catch(() => ({}));
      if (!result.ok) throw new Error(data.error || 'No se pudo guardar la marca.');
      setBrand(data.brand);
      setLogo(undefined);
      onSave?.(data.brand);
      setNotice('Marca guardada.');
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'No se pudo guardar la marca.'); }
    finally { setBusy(false); }
  }

  const preview = brand && { ...brand, displayName: displayName.trim() || null, color, logo: logo === undefined ? brand.logo : logo };
  return <section className="platform-section brand-section">
    <h2>Marca de la empresa</h2>
    {preview ? <div className="brand-editor">
      <form className="quick-form" onSubmit={event => void save(event)}>
        <label>Nombre visible<input maxLength={100} placeholder={brand?.name} value={displayName} onChange={event => setName(event.target.value)} /></label>
        <fieldset className="brand-controls">
          <legend>Color de marca</legend>
          <div className="brand-swatches" aria-label="Colores sugeridos">
            {swatches.map(swatch => <button type="button" key={swatch.hex} aria-label={swatch.name} title={swatch.name}
              aria-pressed={hexValue.toUpperCase() === swatch.hex} style={{ backgroundColor: swatch.hex }}
              onClick={() => { setHexValue(swatch.hex); setColor(swatch.hex); }} />)}
          </div>
          <div className="brand-color-row">
            <label>Código HEX<input type="text" spellCheck={false} maxLength={7} value={hexValue}
              aria-invalid={!validHex.test(hexValue)} onChange={event => {
                const value = event.target.value.toUpperCase();
                setHexValue(value);
                if (validHex.test(value)) setColor(value);
              }} /></label>
            <label>Selector de color<input type="color" value={color ?? defaultColor} onChange={event => {
              setColor(event.target.value);
              setHexValue(event.target.value.toUpperCase());
            }} /></label>
          </div>
          {color && <button type="button" className="brand-link" onClick={() => { setColor(null); setHexValue(defaultColor); }}>Usar color predeterminado</button>}
        </fieldset>
        <div className="brand-upload">
          <strong>Logo</strong>
          <input ref={fileInput} type="file" hidden accept="image/png,image/svg+xml" onChange={event => {
            readLogo(event.currentTarget.files?.[0]);
            event.currentTarget.value = '';
          }} />
          <button type="button" className="logo-drop" data-dragging={dragging} disabled={reading || busy} onClick={() => fileInput.current?.click()}
            onDragOver={event => { event.preventDefault(); if (!busy && !reading) setDragging(true); }}
            onDragLeave={() => setDragging(false)} onDrop={event => {
              event.preventDefault();
              setDragging(false);
              readLogo(event.dataTransfer.files[0]);
            }}>
            <Icon name="plus" /><span><strong>Arrastrá el logo o hacé clic para elegirlo</strong><small>PNG o SVG · Hasta 1 MB</small></span>
          </button>
          {preview.logo && <div className="logo-file-preview"><img src={preview.logo} alt="Logo cargado" />
            <button type="button" className="brand-link" onClick={() => setLogo(null)} disabled={busy || reading}>Quitar logo</button></div>}
        </div>
        <button className="button-primary" disabled={busy || reading}>{busy ? 'Guardando…' : 'Guardar marca'}</button>
      </form>
      <div className="brand-preview" style={brandStyle(color)}>
        <strong>Vista previa</strong>
        <div className="brand-simulation">
          <div className="brand-demo-sidebar">
            <BrandMark brand={preview} />
            <div className="brand-demo-item" data-selected="true"><Icon name="inbox" /> Bandeja</div>
            <div className="brand-demo-item"><Icon name="channels" /> Canales</div>
          </div>
          <div className="brand-demo-content">
            <span className="brand-demo-button"><Icon name="send" /> Enviar</span>
            <div className="quick-bubble">¡Hola! Gracias por escribirnos.</div>
          </div>
        </div>
        {brand?.slug && <a href={`/?empresa=${encodeURIComponent(brand.slug)}`} target="_blank" rel="noreferrer">Abrir acceso de la empresa</a>}
      </div>
    </div> : !error && <p role="status">Cargando marca…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="global-error">{error}</p>}
  </section>;
}
