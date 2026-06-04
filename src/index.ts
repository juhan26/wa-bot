import { startBot } from './wa.js';

startBot().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});

process.on('uncaughtException', (err) => console.error('uncaughtException:', err));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
