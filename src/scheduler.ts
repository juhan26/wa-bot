import cron from 'node-cron';
import { DateTime } from 'luxon';
import * as db from './db.js';
import { askLLM } from './llm.js';

type SendFn = (jid: string, text: string) => Promise<void>;

export function startScheduler(send: SendFn) {
  cron.schedule('* * * * *', async () => {
    try {
      const now = Math.floor(Date.now() / 1000);

      const due = db.popDueReminders(now);
      for (const r of due) {
        await send(r.jid, `Reminder: ${r.text}`).catch((e) =>
          console.error('reminder send error', e),
        );
      }

      const users = db
        .getAllUsersWithBriefAt(0)
        .concat(...Array.from({ length: 23 }, (_, i) => db.getAllUsersWithBriefAt(i + 1)));

      for (const u of users) {
        const local = DateTime.now().setZone(u.timezone);
        if (local.hour !== u.morning_brief_hour) continue;
        if (local.minute !== 0) continue;
        await sendMorningBrief(u.jid, send).catch((e) =>
          console.error('morning brief error', e),
        );
      }
    } catch (e) {
      console.error('scheduler tick error', e);
    }
  });

  console.log('Scheduler started (per-minute tick).');
}

async function sendMorningBrief(jid: string, send: SendFn) {
  const u = db.getProfile(jid);
  const now = Math.floor(Date.now() / 1000);
  const overdue = db.getOverdueTasks(jid, now);
  const allTasks = db.listTasks(jid, 'open');
  const reminders = db.listReminders(jid);

  const todayStart = DateTime.now().setZone(u.timezone).startOf('day').toSeconds();
  const todayEnd = DateTime.now().setZone(u.timezone).endOf('day').toSeconds();

  const today = allTasks.filter(
    (t) => t.due_at && t.due_at >= todayStart && t.due_at <= todayEnd,
  );

  const summaryInput = JSON.stringify({
    name: u.name,
    timezone: u.timezone,
    overdue,
    today,
    reminders_today: reminders.filter(
      (r) => r.fire_at >= todayStart && r.fire_at <= todayEnd,
    ),
    open_task_count: allTasks.length,
  });

  const { reply } = await askLLM(
    jid,
    [
      {
        role: 'user',
        content: `Buat morning brief singkat dan ramah dalam Bahasa Indonesia berdasarkan data berikut. Sapa user pakai namanya kalau ada. Sebut task overdue dulu (kalau ada), task hari ini, dan reminder hari ini. Kalau semua kosong, kasih semangat singkat. Maksimal 6 baris.\n\nData:\n${summaryInput}`,
      },
    ],
    'Kamu lagi bikin morning brief otomatis. Jangan panggil tool. Langsung respon teks.',
  );

  await send(jid, `🌅 *Morning Brief*\n\n${reply}`);
}
