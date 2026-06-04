import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

const DB_PATH = process.env.DB_PATH || path.resolve('./data.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    jid TEXT PRIMARY KEY,
    name TEXT,
    role TEXT,
    display_name TEXT,
    phone_jid TEXT,
    lid_jid TEXT,
    timezone TEXT DEFAULT 'Asia/Jakarta',
    morning_brief_hour INTEGER DEFAULT 8,
    morning_brief_enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    last_seen_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jid TEXT NOT NULL,
    title TEXT NOT NULL,
    notes TEXT,
    due_at INTEGER,
    priority TEXT DEFAULT 'normal',
    status TEXT DEFAULT 'open',
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    completed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_jid_status ON tasks(jid, status);
  CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(due_at) WHERE status = 'open';

  CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jid TEXT NOT NULL,
    text TEXT NOT NULL,
    fire_at INTEGER NOT NULL,
    fired INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_rem_pending ON reminders(fire_at) WHERE fired = 0;

  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jid TEXT NOT NULL,
    title TEXT,
    body TEXT NOT NULL,
    tags TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_notes_jid ON notes(jid);

  CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jid TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE INDEX IF NOT EXISTS idx_hist_jid ON chat_history(jid, id);
`);

for (const [column, type] of [
  ['display_name', 'TEXT'],
  ['phone_jid', 'TEXT'],
  ['lid_jid', 'TEXT'],
  ['last_seen_at', 'INTEGER'],
]) {
  try {
    db.exec(`ALTER TABLE users ADD COLUMN ${column} ${type}`);
  } catch {}
}

export interface UserRow {
  jid: string;
  name: string | null;
  role: string | null;
  display_name: string | null;
  phone_jid: string | null;
  lid_jid: string | null;
  timezone: string;
  morning_brief_hour: number;
  morning_brief_enabled: number;
  created_at: number;
  last_seen_at: number | null;
}

export function ensureUser(jid: string): UserRow {
  db.prepare('INSERT OR IGNORE INTO users (jid, last_seen_at) VALUES (?, strftime(\'%s\',\'now\'))').run(jid);
  return db.prepare('SELECT * FROM users WHERE jid = ?').get(jid) as UserRow;
}

export function touchUser(
  jid: string,
  identity: { displayName?: string | null; phoneJid?: string | null; lidJid?: string | null } = {},
): UserRow {
  ensureUser(jid);
  db.prepare(
    `UPDATE users
     SET display_name = COALESCE(?, display_name),
         phone_jid = COALESCE(?, phone_jid),
         lid_jid = COALESCE(?, lid_jid),
         last_seen_at = strftime('%s','now')
     WHERE jid = ?`,
  ).run(identity.displayName || null, identity.phoneJid || null, identity.lidJid || null, jid);
  return db.prepare('SELECT * FROM users WHERE jid = ?').get(jid) as UserRow;
}

export function setProfile(
  jid: string,
  patch: Partial<Pick<UserRow, 'name' | 'role' | 'display_name' | 'phone_jid' | 'lid_jid' | 'timezone' | 'morning_brief_hour' | 'morning_brief_enabled'>>,
) {
  ensureUser(jid);
  const fields = Object.keys(patch);
  if (fields.length === 0) return;
  const set = fields.map((f) => `${f} = ?`).join(', ');
  const values = fields.map((f) => (patch as any)[f]);
  db.prepare(`UPDATE users SET ${set} WHERE jid = ?`).run(...values, jid);
}

export function getProfile(jid: string): UserRow {
  return ensureUser(jid);
}

export function addTask(
  jid: string,
  title: string,
  notes: string | null,
  dueAt: number | null,
  priority: string,
): number {
  const r = db
    .prepare(
      'INSERT INTO tasks (jid, title, notes, due_at, priority) VALUES (?, ?, ?, ?, ?)',
    )
    .run(jid, title, notes, dueAt, priority);
  return Number(r.lastInsertRowid);
}

export function listTasks(jid: string, status: string = 'open'): any[] {
  return db
    .prepare(
      `SELECT id, title, notes, due_at, priority, status, created_at, completed_at
       FROM tasks WHERE jid = ? AND status = ?
       ORDER BY (due_at IS NULL), due_at ASC, id DESC`,
    )
    .all(jid, status);
}

export function completeTask(jid: string, id: number): boolean {
  const r = db
    .prepare(
      `UPDATE tasks SET status='done', completed_at=strftime('%s','now')
       WHERE id = ? AND jid = ? AND status = 'open'`,
    )
    .run(id, jid);
  return r.changes > 0;
}

export function deleteTask(jid: string, id: number): boolean {
  const r = db.prepare('DELETE FROM tasks WHERE id = ? AND jid = ?').run(id, jid);
  return r.changes > 0;
}

export function getOverdueTasks(jid: string, now: number): any[] {
  return db
    .prepare(
      `SELECT id, title, due_at, priority FROM tasks
       WHERE jid = ? AND status = 'open' AND due_at IS NOT NULL AND due_at < ?
       ORDER BY due_at ASC`,
    )
    .all(jid, now);
}

export function addReminder(jid: string, text: string, fireAt: number): number {
  const r = db
    .prepare('INSERT INTO reminders (jid, text, fire_at) VALUES (?, ?, ?)')
    .run(jid, text, fireAt);
  return Number(r.lastInsertRowid);
}

export function listReminders(jid: string): any[] {
  return db
    .prepare(
      `SELECT id, text, fire_at, fired FROM reminders
       WHERE jid = ? AND fired = 0 ORDER BY fire_at ASC`,
    )
    .all(jid);
}

export function deleteReminder(jid: string, id: number): boolean {
  const r = db.prepare('DELETE FROM reminders WHERE id = ? AND jid = ?').run(id, jid);
  return r.changes > 0;
}

export function popDueReminders(now: number): any[] {
  const rows = db
    .prepare(
      `SELECT id, jid, text, fire_at FROM reminders WHERE fired = 0 AND fire_at <= ?`,
    )
    .all(now) as any[];
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    db.prepare(
      `UPDATE reminders SET fired = 1 WHERE id IN (${ids.map(() => '?').join(',')})`,
    ).run(...ids);
  }
  return rows;
}

export function addNote(
  jid: string,
  title: string | null,
  body: string,
  tags: string | null,
): number {
  const r = db
    .prepare('INSERT INTO notes (jid, title, body, tags) VALUES (?, ?, ?, ?)')
    .run(jid, title, body, tags);
  return Number(r.lastInsertRowid);
}

export function searchNotes(jid: string, query: string): any[] {
  const q = `%${query}%`;
  return db
    .prepare(
      `SELECT id, title, body, tags, created_at FROM notes
       WHERE jid = ? AND (title LIKE ? OR body LIKE ? OR tags LIKE ?)
       ORDER BY id DESC LIMIT 20`,
    )
    .all(jid, q, q, q);
}

export function deleteNote(jid: string, id: number): boolean {
  const r = db.prepare('DELETE FROM notes WHERE id = ? AND jid = ?').run(id, jid);
  return r.changes > 0;
}

export function appendChatHistory(jid: string, role: string, content: string) {
  db.prepare('INSERT INTO chat_history (jid, role, content) VALUES (?, ?, ?)').run(
    jid,
    role,
    content,
  );
}

export function getRecentHistory(jid: string, limit: number): any[] {
  const rows = db
    .prepare(
      `SELECT role, content FROM chat_history WHERE jid = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(jid, limit) as any[];
  return rows.reverse();
}

export function clearHistory(jid: string) {
  db.prepare('DELETE FROM chat_history WHERE jid = ?').run(jid);
}

export function getAllUsersWithBriefAt(hour: number): UserRow[] {
  return db
    .prepare(
      `SELECT * FROM users WHERE morning_brief_enabled = 1 AND morning_brief_hour = ?`,
    )
    .all(hour) as UserRow[];
}
