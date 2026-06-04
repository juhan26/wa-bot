import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  WAMessage,
} from 'baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import mammoth from 'mammoth';
import { config } from './config.js';
import { askLLM, ChatMessage, ContentBlock } from './llm.js';
import * as db from './db.js';
import { startScheduler } from './scheduler.js';

const logger = pino({ level: 'warn' });
const sentBotMessageIds = new Map<string, Set<string>>();

export async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`Using WA Web v${version.join('.')} (latest=${isLatest})`);

  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\nScan QR ini pakai WhatsApp di HP kamu (Linked Devices):\n');
      qrcode.generate(qr, { small: true });
      await QRCode.toFile('./qr.png', qr, { width: 512 });
      console.log('QR saved to ./qr.png');
    }

    if (connection === 'open') {
      console.log('Bot connected. Ready to chat.');
      startScheduler(async (toJid, text) => {
        const sent = await sock.sendMessage(toJid, { text });
        rememberBotMessage(toJid, sent?.key?.id);
      });
    }

    if (connection === 'close') {
      const code = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log(`Connection closed (code=${code}). Reconnect=${shouldReconnect}`);
      if (shouldReconnect) {
        setTimeout(() => startBot().catch(console.error), 2000);
      } else {
        console.log('Logged out. Hapus folder auth_info dan jalankan ulang untuk pairing baru.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    console.log(`[upsert] type=${type} count=${messages.length}`);
    if (type !== 'notify') return;

    for (const msg of messages) {
      console.log(
        `[msg] from=${msg.key.remoteJid} altJid=${(msg.key as any).remoteJidAlt} fromMe=${msg.key.fromMe} keys=${Object.keys(msg.message || {}).join(',')}`,
      );
      if (msg.key.fromMe) rememberBotMessage(msg.key.remoteJid || '', msg.key.id);
      try {
        await handleMessage(sock, msg);
      } catch (err) {
        console.error('handleMessage error:', err);
      }
    }
  });

  return sock;
}

async function handleMessage(sock: any, msg: WAMessage) {
  if (!msg.message) return;

  const lidJid = msg.key.remoteJid;
  const altJid = (msg.key as any).remoteJidAlt as string | undefined;
  if (!lidJid) return;
  if (lidJid === 'status@broadcast') return;

  const isGroup = lidJid.endsWith('@g.us');
  const senderJid = (msg.key.participant || msg.participant || altJid || lidJid) as string;
  const userJid = !isGroup && altJid && altJid.endsWith('@s.whatsapp.net') ? altJid : senderJid;
  const chatJid = isGroup ? lidJid : userJid;

  const text = extractText(msg);
  const trimmed = text.trim();
  const triggerMatch = trimmed.match(/^ai\b[\s,:]*/i);
  const isTrigger = !!triggerMatch;
  const isReplyToBot = isReplyingToBot(msg, chatJid, sock.user?.id);

  if (isGroup && !isTrigger && !isReplyToBot) return;
  if (msg.key.fromMe && !isTrigger) return;

  if (config.allowedJids.length > 0 && !config.allowedJids.includes(userJid) && !config.allowedJids.includes(chatJid)) {
    return;
  }

  const cleanedText = isTrigger ? trimmed.slice(triggerMatch![0].length).trim() : text;

  if (cleanedText.trim().toLowerCase() === '/reset') {
    db.clearHistory(userJid);
    await sock.sendMessage(chatJid, { text: 'History dibersihkan.' });
    return;
  }

  db.touchUser(userJid, {
    displayName: msg.pushName || null,
    phoneJid: userJid.endsWith('@s.whatsapp.net') ? userJid : altJid || null,
    lidJid: userJid.endsWith('@lid') ? userJid : lidJid.endsWith('@lid') ? lidJid : null,
  });

  const blocks = await buildContentBlocks(msg, cleanedText);
  if (blocks.length === 0) return;

  console.log(`[handle] user=${userJid} chat=${chatJid} blocks=${blocks.length} text="${cleanedText.slice(0, 60)}"`);

  try {
    await sock.sendPresenceUpdate('composing', chatJid);
  } catch (e: any) {
    console.log('[presence] skip:', e?.message);
  }

  const profile = db.getProfile(userJid);
  const profileContext = `User WhatsApp ID: ${userJid}\nNama tersimpan: ${profile.name || '-'}\nNama WhatsApp: ${profile.display_name || '-'}\nRole: ${profile.role || '-'}\nTimezone: ${profile.timezone}`;
  const hasAttachment = blocks.some((b) => b.type === 'image' || b.type === 'document');
  const recent = hasAttachment ? [] : db.getRecentHistory(userJid, config.maxHistory);
  const history: ChatMessage[] = recent.map((r) => ({
    role: r.role as 'user' | 'assistant',
    content: r.content,
  }));
  const attachmentInstruction = hasAttachment
    ? [{ type: 'text' as const, text: 'Attachment tersedia di pesan ini. Jangan bilang tidak bisa melihat file/gambar/PDF. Analisa attachment yang diberikan dan jawab permintaan user.' }]
    : [];
  const messages: ChatMessage[] = [
    ...history,
    { role: 'user', content: [{ type: 'text', text: profileContext }, ...attachmentInstruction, ...blocks] },
  ];

  let reply: string;
  try {
    console.log('[claude] calling...');
    const result = await askLLM(userJid, messages);
    reply = result.reply;
    console.log(`[claude] got reply (${reply.length} chars)`);
  } catch (err: any) {
    console.error('[claude] error:', err?.message || err);
    reply = 'Maaf, ada error pas manggil AI. Coba lagi sebentar ya.';
  }

  const userText =
    cleanedText.trim() ||
    (blocks.some((b) => b.type === 'image')
      ? '[gambar]'
      : blocks.some((b) => b.type === 'document')
        ? '[dokumen]'
        : '');
  if (userText) db.appendChatHistory(userJid, 'user', userText);
  db.appendChatHistory(userJid, 'assistant', reply);

  try {
    await sock.sendPresenceUpdate('paused', chatJid);
  } catch {}

  try {
    const sent = await sock.sendMessage(chatJid, { text: reply });
    rememberBotMessage(chatJid, sent?.key?.id);
    console.log('[send] reply sent');
  } catch (e: any) {
    console.error('[send] error:', e?.message || e);
  }
}

function extractText(msg: WAMessage): string {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.documentMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  );
}

function isReplyingToBot(msg: WAMessage, chatJid: string, botJid?: string): boolean {
  const contextInfo =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.documentMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.audioMessage?.contextInfo;
  const stanzaId = contextInfo?.stanzaId;
  if (!stanzaId) return false;
  const byId = sentBotMessageIds.get(chatJid)?.has(stanzaId) || false;
  const quotedParticipant = normalizeJid(contextInfo?.participant);
  const bot = normalizeJid(botJid);
  const byParticipant = !!quotedParticipant && !!bot && quotedParticipant === bot;
  console.log(
    `[reply-check] chat=${chatJid} stanza=${stanzaId} byId=${byId} participant=${quotedParticipant || '-'} bot=${bot || '-'} byParticipant=${byParticipant}`,
  );
  return byId || byParticipant || chatJid.endsWith('@g.us');
}

function rememberBotMessage(chatJid: string, id?: string | null) {
  if (!chatJid || !id) return;
  const ids = sentBotMessageIds.get(chatJid) || new Set<string>();
  ids.add(id);
  while (ids.size > 100) {
    const oldest = ids.values().next().value;
    if (!oldest) break;
    ids.delete(oldest);
  }
  sentBotMessageIds.set(chatJid, ids);
}

function normalizeJid(jid?: string | null): string | null {
  if (!jid) return null;
  const [user, server] = jid.split('@');
  return `${user.split(':')[0]}@${server}`;
}

async function buildContentBlocks(msg: WAMessage, text: string): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  await addMediaBlocks(blocks, msg, 'message');

  const quotedMessage = getQuotedMessage(msg);
  if (quotedMessage) {
    const quotedMsg = {
      key: {
        remoteJid: msg.key.remoteJid,
        id: getContextInfo(msg)?.stanzaId,
        participant: getContextInfo(msg)?.participant,
      },
      message: quotedMessage,
    } as WAMessage;
    await addMediaBlocks(blocks, quotedMsg, 'quoted');
  }

  if (text && text.trim()) {
    blocks.push({ type: 'text', text });
  } else if (blocks.length > 0 && !blocks.some((b) => b.type === 'text')) {
    blocks.push({ type: 'text', text: 'Tolong analisa file/gambar di atas.' });
  }

  return blocks;
}

function getContextInfo(msg: WAMessage): any {
  return (
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.documentMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.audioMessage?.contextInfo
  );
}

function getQuotedMessage(msg: WAMessage): any {
  return getContextInfo(msg)?.quotedMessage || null;
}

async function addMediaBlocks(blocks: ContentBlock[], msg: WAMessage, source: 'message' | 'quoted') {
  const m = msg.message;
  if (!m) return;

  if (m.imageMessage) {
    const buf = await downloadMessage(msg);
    if (buf) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: m.imageMessage.mimetype || 'image/jpeg',
          data: buf.toString('base64'),
        },
      });
      if (source === 'quoted') blocks.push({ type: 'text', text: 'User me-reply gambar ini.' });
    } else {
      blocks.push({ type: 'text', text: '[Gambar gagal diunduh dari WhatsApp. Minta user kirim ulang.]' });
    }
  }

  if (m.documentMessage) {
    const mimetype = m.documentMessage.mimetype || '';
    const fileName = m.documentMessage.fileName || 'tanpa nama';
    const lowerName = fileName.toLowerCase();
    const isPdf = mimetype === 'application/pdf' || lowerName.endsWith('.pdf');
    const isDocx =
      mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      lowerName.endsWith('.docx');
    const isImage =
      mimetype.startsWith('image/') ||
      ['.jpg', '.jpeg', '.png', '.webp', '.gif'].some((ext) => lowerName.endsWith(ext));

    console.log(`[doc] source=${source} file="${fileName}" mime="${mimetype || '-'}"`);

    if (isPdf || isDocx || isImage) {
      const buf = await downloadMessage(msg);
      if (!buf) {
        blocks.push({
          type: 'text',
          text: `[File ${fileName} gagal diunduh dari WhatsApp. Minta user kirim ulang.]`,
        });
      } else if (isPdf) {
        blocks.push({ type: 'text', text: `User ${source === 'quoted' ? 'me-reply' : 'mengirim'} PDF: ${fileName}.` });
        blocks.push({
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: buf.toString('base64'),
          },
        });
      } else if (isDocx) {
        const extracted = await mammoth.extractRawText({ buffer: buf });
        const body = extracted.value.trim();
        blocks.push({
          type: 'text',
          text: body
            ? `User ${source === 'quoted' ? 'me-reply' : 'mengirim'} DOCX: ${fileName}. Isi dokumen:\n\n${body}`
            : `User ${source === 'quoted' ? 'me-reply' : 'mengirim'} DOCX: ${fileName}, tapi teksnya kosong atau tidak bisa diekstrak.`,
        });
      } else {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: mimetype || guessImageMime(lowerName),
            data: buf.toString('base64'),
          },
        });
        if (source === 'quoted') blocks.push({ type: 'text', text: `User me-reply gambar/file: ${fileName}.` });
      }
    } else {
      blocks.push({
        type: 'text',
        text: `[User ${source === 'quoted' ? 'me-reply' : 'mengirim'} file ${fileName} (${mimetype || 'mimetype tidak diketahui'}). Format ini belum didukung — minta user kirim PDF, DOCX, atau gambar.]`,
      });
    }
  }

  if (m.audioMessage) {
    blocks.push({
      type: 'text',
      text: '[User mengirim voice note. Bot belum support transcribe audio. Jelaskan secara singkat ke user.]',
    });
  }

  if (m.videoMessage && !m.imageMessage) {
    blocks.push({
      type: 'text',
      text: '[User mengirim video. Bot belum support analisa video. Jelaskan secara singkat ke user.]',
    });
  }
}

function guessImageMime(fileName: string): string {
  if (fileName.endsWith('.png')) return 'image/png';
  if (fileName.endsWith('.webp')) return 'image/webp';
  if (fileName.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

async function downloadMessage(msg: WAMessage): Promise<Buffer | null> {
  try {
    const buf = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: (async () => msg) as any },
    );
    return buf as Buffer;
  } catch (err) {
    console.error('download error:', err);
    return null;
  }
}
