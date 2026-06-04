import { DateTime } from 'luxon';
import * as db from './db.js';

export interface ToolDef {
  name: string;
  description: string;
  input_schema: any;
  handler: (jid: string, input: any) => Promise<string> | string;
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function parseDateTime(input: string, tz: string): number | null {
  if (!input) return null;
  const trimmed = input.trim();
  let dt = DateTime.fromISO(trimmed, { zone: tz });
  if (dt.isValid) return Math.floor(dt.toSeconds());
  dt = DateTime.fromFormat(trimmed, 'yyyy-MM-dd HH:mm', { zone: tz });
  if (dt.isValid) return Math.floor(dt.toSeconds());
  dt = DateTime.fromFormat(trimmed, 'yyyy-MM-dd', { zone: tz });
  if (dt.isValid) return Math.floor(dt.toSeconds());
  return null;
}

function fmtDateTime(unix: number | null, tz: string): string {
  if (!unix) return '-';
  return DateTime.fromSeconds(unix, { zone: tz }).toFormat('yyyy-MM-dd HH:mm');
}

export const tools: ToolDef[] = [
  {
    name: 'current_time',
    description:
      'Get the current date and time in the user timezone. Always call this first when you need to compute "today", "tomorrow", "next week", or any relative time before scheduling a task or reminder.',
    input_schema: { type: 'object', properties: {} },
    handler: (jid) => {
      const u = db.getProfile(jid);
      const dt = DateTime.now().setZone(u.timezone);
      return JSON.stringify({
        iso: dt.toISO(),
        formatted: dt.toFormat('yyyy-MM-dd HH:mm EEEE'),
        timezone: u.timezone,
        unix: Math.floor(dt.toSeconds()),
      });
    },
  },
  {
    name: 'get_profile',
    description: 'Get the user profile (name, role, timezone, morning brief settings).',
    input_schema: { type: 'object', properties: {} },
    handler: (jid) => JSON.stringify(db.getProfile(jid)),
  },
  {
    name: 'set_profile',
    description:
      'Update user profile fields. Use when user says their name, role, timezone, or wants to change morning brief settings. Only include fields that are actually changing.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        role: { type: 'string', description: 'job role/title' },
        timezone: {
          type: 'string',
          description: 'IANA timezone, e.g. Asia/Jakarta, America/New_York',
        },
        morning_brief_hour: {
          type: 'integer',
          minimum: 0,
          maximum: 23,
          description: 'Hour (0-23) for morning brief in user local time',
        },
        morning_brief_enabled: { type: 'boolean' },
      },
    },
    handler: (jid, input) => {
      const patch: any = { ...input };
      if ('morning_brief_enabled' in patch) {
        patch.morning_brief_enabled = patch.morning_brief_enabled ? 1 : 0;
      }
      db.setProfile(jid, patch);
      return JSON.stringify({ ok: true, profile: db.getProfile(jid) });
    },
  },
  {
    name: 'add_task',
    description:
      'Add a task or todo for the user. Only set due_at if the user gave a specific date/time. For relative times like "besok jam 3", first call current_time to know "now", then compute the absolute datetime.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        notes: { type: 'string' },
        due_at: {
          type: 'string',
          description:
            'ISO 8601 datetime in the user timezone, e.g. 2026-05-22T15:00:00+07:00 or 2026-05-22 15:00',
        },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
      },
      required: ['title'],
    },
    handler: (jid, input) => {
      const u = db.getProfile(jid);
      const due = input.due_at ? parseDateTime(input.due_at, u.timezone) : null;
      const id = db.addTask(
        jid,
        input.title,
        input.notes || null,
        due,
        input.priority || 'normal',
      );
      return JSON.stringify({
        ok: true,
        id,
        due_at: fmtDateTime(due, u.timezone),
      });
    },
  },
  {
    name: 'list_tasks',
    description:
      'List the user tasks. Default returns open (not yet done) tasks ordered by due date.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'done'], default: 'open' },
      },
    },
    handler: (jid, input) => {
      const u = db.getProfile(jid);
      const rows = db.listTasks(jid, input.status || 'open');
      return JSON.stringify(
        rows.map((r) => ({
          id: r.id,
          title: r.title,
          due_at: fmtDateTime(r.due_at, u.timezone),
          priority: r.priority,
          status: r.status,
        })),
      );
    },
  },
  {
    name: 'complete_task',
    description: 'Mark a task as done by its id.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'integer' } },
      required: ['id'],
    },
    handler: (jid, input) => {
      const ok = db.completeTask(jid, input.id);
      return JSON.stringify({ ok });
    },
  },
  {
    name: 'delete_task',
    description: 'Delete a task by id. Use when user wants to cancel/remove a task.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'integer' } },
      required: ['id'],
    },
    handler: (jid, input) => {
      const ok = db.deleteTask(jid, input.id);
      return JSON.stringify({ ok });
    },
  },
  {
    name: 'set_reminder',
    description:
      'Schedule a reminder. The bot will WhatsApp the user at fire_at. For relative times like "in 2 hours" or "besok jam 9", first call current_time then compute the absolute fire_at.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'What to remind the user about' },
        fire_at: {
          type: 'string',
          description: 'ISO 8601 datetime in user timezone, e.g. 2026-05-22T15:00:00+07:00',
        },
      },
      required: ['text', 'fire_at'],
    },
    handler: (jid, input) => {
      const u = db.getProfile(jid);
      const fireAt = parseDateTime(input.fire_at, u.timezone);
      if (!fireAt) return JSON.stringify({ ok: false, error: 'invalid fire_at' });
      if (fireAt <= nowSec())
        return JSON.stringify({ ok: false, error: 'fire_at is in the past' });
      const id = db.addReminder(jid, input.text, fireAt);
      return JSON.stringify({
        ok: true,
        id,
        fire_at: fmtDateTime(fireAt, u.timezone),
      });
    },
  },
  {
    name: 'list_reminders',
    description: 'List pending (not yet fired) reminders for the user.',
    input_schema: { type: 'object', properties: {} },
    handler: (jid) => {
      const u = db.getProfile(jid);
      const rows = db.listReminders(jid);
      return JSON.stringify(
        rows.map((r) => ({
          id: r.id,
          text: r.text,
          fire_at: fmtDateTime(r.fire_at, u.timezone),
        })),
      );
    },
  },
  {
    name: 'delete_reminder',
    description: 'Cancel a pending reminder by id.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'integer' } },
      required: ['id'],
    },
    handler: (jid, input) => {
      const ok = db.deleteReminder(jid, input.id);
      return JSON.stringify({ ok });
    },
  },
  {
    name: 'save_note',
    description:
      'Save a free-form note for the user. Use when user wants to remember information that is not a task or reminder (e.g. ideas, contacts, references).',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        tags: { type: 'string', description: 'comma-separated tags' },
      },
      required: ['body'],
    },
    handler: (jid, input) => {
      const id = db.addNote(jid, input.title || null, input.body, input.tags || null);
      return JSON.stringify({ ok: true, id });
    },
  },
  {
    name: 'search_notes',
    description: 'Search the user notes by keyword (case-insensitive).',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    handler: (jid, input) => {
      const u = db.getProfile(jid);
      const rows = db.searchNotes(jid, input.query);
      return JSON.stringify(
        rows.map((r) => ({
          id: r.id,
          title: r.title,
          body: r.body,
          tags: r.tags,
          created_at: fmtDateTime(r.created_at, u.timezone),
        })),
      );
    },
  },
  {
    name: 'delete_note',
    description: 'Delete a note by id.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'integer' } },
      required: ['id'],
    },
    handler: (jid, input) => {
      const ok = db.deleteNote(jid, input.id);
      return JSON.stringify({ ok });
    },
  },
];

export const toolMap = new Map(tools.map((t) => [t.name, t]));
