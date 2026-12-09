import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { brandStyle, defaultBrand, defaultColor, getBrand } from './brand.js';
import type { Brand } from './brand.js';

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
    }).catch(() => { if (!controller.signal.aborted) setError('No se pudo cargar la marca.'); });
    return () => controller.abort();
  }, [path, token]);

  function readLogo(file?: File) {
    setError('');
    if (!file) return;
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
        <label>Color de marca <input type="color" value={color ?? defaultColor} onChange={event => setColor(event.target.value)} /></label>
        {color && <button type="button" className="platform-action" onClick={() => setColor(null)}>Usar color predeterminado</button>}
        <label>Logo (PNG o SVG, hasta 1 MB)<input type="file" accept="image/png,image/svg+xml" disabled={reading} onChange={event => readLogo(event.target.files?.[0])} /></label>
        {preview.logo && <button type="button" className="platform-action" onClick={() => setLogo(null)}>Quitar logo</button>}
        <button className="button-primary" disabled={busy || reading}>{busy ? 'Guardando…' : 'Guardar marca'}</button>
      </form>
      <div className="brand-preview" style={brandStyle(color)}>
        <BrandMark brand={preview} />
        {brand?.slug && <a href={`/?empresa=${encodeURIComponent(brand.slug)}`} target="_blank" rel="noreferrer">Abrir acceso de la empresa</a>}
      </div>
    </div> : !error && <p role="status">Cargando marca…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="global-error">{error}</p>}
  </section>;
}
