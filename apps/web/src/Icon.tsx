const paths = {
  inbox: 'M3 13l4-8h10l4 8v6H3zm0 0h5l2 3h4l2-3h5',
  contacts: 'M16 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m19 0v-2a4 4 0 0 0-3-4m-6-7a3 3 0 1 1-6 0 3 3 0 0 1 6 0m4-3a3 3 0 0 1 0 6',
  channels: 'M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8zm6 9v4',
  quick: 'M4 5h16v11H9l-5 4zm4 4h8m-8 3h5',
  campaigns: 'M3 9v6h5l9 4V5L8 9zm5 6 2 5m10-12 2-2m-2 10 2 2',
  companies: 'M4 20h16M6 20V8l6-4v16m0-10h6v10M8 12h1m-1 4h1m6-2h1m-1 3h1',
  settings: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19m0-14-1.5 1.5m-11 11L5 19m12-7a5 5 0 1 1-10 0 5 5 0 0 1 10 0',
  moon: 'M20 15A8 8 0 0 1 9 4a8 8 0 1 0 11 11Z',
  plus: 'M12 5v14M5 12h14',
  send: 'm22 2-7 20-4-9-9-4zm0 0L11 13',
  trash: 'M4 7h16m-10 4v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3',
  copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
  check: 'm5 12 4 4L19 6',
  close: 'm6 6 12 12M18 6 6 18',
  back: 'M20 12H4m7-7-7 7 7 7',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg viewBox="0 0 24 24" className="ui-icon" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
