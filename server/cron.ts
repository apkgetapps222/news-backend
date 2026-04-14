import cron from 'node-cron';
import { Database } from 'better-sqlite3';
import { fetchFeedArticles, extractImage } from './rss.js';
import { getCategories, matchCategory } from './categories.js';
import { submitNewsToSheet } from './sheet.js';

export async function importNewsForWebsite(db: Database, website: any, allowedCategories: string[]) {
  console.log(`Fetching feed for ${website.name} (${website.rss_url})`);
  const articles = await fetchFeedArticles(website.rss_url);
  let count = 0;
  
  for (const item of articles) {
    const articleUrl = item.link;
    if (!articleUrl) continue;

    // Normalize URL by removing query parameters for duplicate check
    const normalizedUrl = articleUrl.split('?')[0];
    const normalizedTitle = item.title.toLowerCase().trim();

    // Check for duplicate by URL or Title
    const existing = db.prepare(`
      SELECT id FROM news 
      WHERE article_url LIKE ? 
      OR LOWER(TRIM(title)) = ?
    `).get(`${normalizedUrl}%`, normalizedTitle);
    
    if (existing) continue;

    // Category matching logic
    let finalCategory: string;
    
    if (website.category && website.category !== 'All') {
      // If website is set to a specific category, try to match it first
      const matched = matchCategory(item, [website.category]);
      if (matched === website.category) {
        finalCategory = website.category;
      } else {
        // If it doesn't match the specific category, find the best match among all allowed categories
        finalCategory = matchCategory(item, allowedCategories);
      }
    } else {
      // Website is set to "All", find the best match among all allowed categories
      finalCategory = matchCategory(item, allowedCategories);
    }

    const title = item.title;
    const description = item.description;
    const image = item.image;
    const publishDate = new Date(item.date).toISOString();

    try {
      const result = db.prepare(`
        INSERT INTO news (title, description, image, source_id, category, article_url, publish_date)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(title, description, image, website.id, finalCategory, articleUrl, publishDate);
      
      const newsId = result.lastInsertRowid;
      count++;

      // Check for auto-submit
      const autoSubmit = db.prepare('SELECT value FROM settings WHERE key = ?').get('auto_submit') as { value: string } | undefined;
      
      if (autoSubmit?.value === 'ON') {
        const newsItem = {
          id: newsId,
          title,
          description,
          image,
          category: finalCategory,
          article_url: articleUrl,
          publish_date: publishDate,
          source: website.name
        };
        
        console.log(`Auto-submitting news to sheet: "${title}"`);
        // Don't await here, the submission queue handles them sequentially in the background
        submitNewsToSheet(db, newsItem).catch(err => {
          console.error(`Auto-submit failed for "${title}":`, err.message);
        });
      } else {
        console.log(`Auto-submit is OFF. Skipping submission for: "${title}"`);
      }
    } catch (err) {
      console.error('Error inserting article:', err);
    }
  }

  // Update last_sync time
  try {
    db.prepare('UPDATE websites SET last_sync = CURRENT_TIMESTAMP WHERE id = ?').run(website.id);
  } catch (err) {
    console.error(`Failed to update last_sync for ${website.name}:`, err);
  }

  return count;
}

let isImporting = false;

export function startCronJobs(db: Database) {
  // Run every 5 minutes
  cron.schedule('*/5 * * * *', async () => {
    if (isImporting) {
      console.log('News import skipped: previous job still running.');
      return;
    }

    isImporting = true;
    console.log('Running news import engine...');
    
    try {
      const allowedCategories = await getCategories();
      const websites = db.prepare('SELECT * FROM websites WHERE status = ? AND rss_url IS NOT NULL').all('Active') as any[];
      
      console.log(`Starting import for ${websites.length} websites...`);
      
      // Process websites in parallel with a concurrency limit
      const concurrencyLimit = 3;
      for (let i = 0; i < websites.length; i += concurrencyLimit) {
        const chunk = websites.slice(i, i + concurrencyLimit);
        await Promise.all(chunk.map(website => importNewsForWebsite(db, website, allowedCategories)));
      }
      
      console.log('News import complete.');
      
      // Update last_cron_run time
      try {
        db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(new Date().toISOString(), 'last_cron_run');
      } catch (err) {
        console.error('Failed to update last_cron_run:', err);
      }
    } catch (error) {
      console.error('Error in cron job:', error);
    } finally {
      isImporting = false;
    }
  });
}
