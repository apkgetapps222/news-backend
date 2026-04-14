import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { setupDatabase } from './server/db.js';
import { setupRoutes } from './server/routes.js';
import { startCronJobs } from './server/cron.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json());

  // Initialize Database
  const db = setupDatabase();

  // Setup API Routes
  setupRoutes(app, db);

  // Start Background Workers
  startCronJobs(db);

  // Auto-submit pending news on startup if enabled
  const autoSubmit = db.prepare('SELECT value FROM settings WHERE key = ?').get('auto_submit') as { value: string } | undefined;
  if (autoSubmit?.value === 'ON') {
    console.log('Auto-submit is ON. Checking for pending news to submit...');
    const pendingNews = db.prepare('SELECT * FROM news WHERE submitted = 0 LIMIT 100').all();
    if (pendingNews.length > 0) {
      console.log(`Found ${pendingNews.length} pending news items. Starting background submission...`);
      const { submitNewsToSheet } = await import('./server/sheet.js');
      for (const newsItem of pendingNews) {
        submitNewsToSheet(db, newsItem).catch(err => console.error('Startup submission failed:', err));
      }
    }
  }

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
