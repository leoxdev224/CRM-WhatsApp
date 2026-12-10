import type { CSSProperties } from 'react';
export type Brand = { slug: string; name: string; displayName: string | null; color: string | null; logo: string | null };
export const defaultBrand: Brand = { slug: '', name: 'CityWin', displayName: null, color: null, logo: null };
export const defaultColor = '#F2C14E';

function rgb(hex: string) { return [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16)); }
function luminance(hex: string) {
  const [r, g, b] = rgb(hex).map(c => c / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return .2126 * r! + .7152 * g! + .0722 * b!;
}
export function contrast(a: string, b: string) {
  const levels = [luminance(a), luminance(b)].sort((x,y) => y-x);
  return (levels[0]! + .05) / (levels[1]! + .05);
}
function hex(channels: number[]) { return '#' + channels.map(c => Math.round(c).toString(16).padStart(2, '0')).join(''); }

export function brandStyle(color: string | null): CSSProperties {
  const brand = color && /^#[0-9a-f]{6}$/i.test(color) ? color : defaultColor;
  const channels = rgb(brand);
  let lightScale = .55;
  let lightInk = hex(channels.map(c => c * lightScale));
  // Include tinted light surfaces, such as selected sidebar rows, in the contrast floor.
  while (contrast(lightInk, '#DADAD5') < 4.5) {
    lightScale *= .9;
    lightInk = hex(channels.map(c => c * lightScale));
  }
  const darkText = '#14161F';
  const darkInk = contrast(brand, '#24273A') >= 4.5 ? brand : '#ECEEF4';
  return {
    '--brand': brand,
    '--brand-on': contrast(brand, darkText) >= 4.5 ? darkText : contrast(brand, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#000000',
    '--brand-dark-ink': darkInk,
    '--brand-light-ink': lightInk,
  } as CSSProperties;
}

export async function getBrand(path: string, token?: string, signal?: AbortSignal) {
  const res = await fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal });
  if (!res.ok) throw new Error('No se pudo cargar la marca.');
  const data = await res.json() as { brand: Brand };
  return data.brand;
}
