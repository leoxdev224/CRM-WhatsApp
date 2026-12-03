import pg from 'pg';
import { hashPassword } from './password.js';

const email = process.env.CRM_USER_EMAIL?.trim().toLowerCase() ?? '';
const password = process.env.CRM_USER_PASSWORD;
if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !password || password.length < 12 || password.length > 1024) {
  throw new Error('Configurá CRM_USER_EMAIL y CRM_USER_PASSWORD (mínimo 12 caracteres).');
}

const pool = new pg.Pool({ connectionTimeoutMillis: 3000 });
const masterExists = "SELECT 1 FROM users WHERE role='platform_admin'";
try {
  if ((await pool.query(masterExists)).rowCount) throw new Error('Ya existe una cuenta máster.');
  if ((await pool.query('SELECT 1 FROM users WHERE lower(email)=$1', [email])).rowCount) {
    throw new Error('Usá un correo distinto de las cuentas existentes.');
  }
  const hash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(842024011)');
    if ((await client.query(masterExists)).rowCount) throw new Error('Ya existe una cuenta máster.');
    const { rows: [master] } = await client.query<{ id: string }>(
      `INSERT INTO users (email,display_name,role,password_hash)
       VALUES ($1,'Máster','platform_admin',$2) ON CONFLICT DO NOTHING RETURNING id`,
      [email, hash],
    );
    if (!master) throw new Error('Usá un correo distinto de las cuentas existentes.');
    await client.query("INSERT INTO security_audit (actor_id,action,target_id,http_status) VALUES ($1,'platform.master.bootstrap',$1,201)", [master.id]);
    await client.query('COMMIT');
    console.log(`Cuenta máster creada. Identificador: ${master.id}`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
} catch (error) {
  const safe = error instanceof Error && !('code' in error) ? error.message : 'No se pudo crear la máster. Verificá la base y los permisos.';
  console.error(safe);
  process.exitCode = 1;
} finally {
  await pool.end();
}
