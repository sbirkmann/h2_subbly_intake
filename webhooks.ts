import express, { Request, Response } from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import "dotenv/config";

const app = express();
app.use(cors({ origin: '*' }));
app.use(bodyParser.json());

// Crash the process on unhandled errors so Coolify/Docker restarts it
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

let db: Database;

const initDb = async () => {
  try {
    const dbPath = process.env.DB_PATH || './data/database.sqlite';
    const fs = require('fs');
    const path = require('path');
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)){
        fs.mkdirSync(dir, { recursive: true });
    }

    db = await open({
      filename: dbPath,
      driver: sqlite3.Database
    });

    await db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id TEXT NOT NULL,
        order_payload TEXT,
        invoice_payload TEXT,
        can_handle BOOLEAN DEFAULT 0,
        done BOOLEAN DEFAULT 0,
        error_log TEXT
      );
    `);
    console.log("SQLite Database initialized successfully at " + dbPath);
  } catch (err) {
    console.error("Database initialization failed:", err);
  }
};
initDb();

app.post('/order-created', async (req: Request, res: Response) => {
  const customerId = req.body?.customer?.id;
  
  if (!customerId) {
    return res.status(400).json({ error: 'Missing payload.customer.id' });
  }

  try {
    const updateRes = await db.run(`
      UPDATE tasks 
      SET order_payload = ?,
          can_handle = (invoice_payload IS NOT NULL)
      WHERE customer_id = ? AND done = 0
    `, [JSON.stringify(req.body), String(customerId)]);

    if (updateRes.changes === 0) {
      await db.run(`
        INSERT INTO tasks (customer_id, order_payload, can_handle, done)
        VALUES (?, ?, 0, 0)
      `, [String(customerId), JSON.stringify(req.body)]);
    }
    
    res.status(200).send({ success: true });
  } catch (err) {
    console.error("Error in /order-created:", err);
    res.status(500).send({ error: 'Internal Server Error' });
  }
});

app.post('/invoice-paid', async (req: Request, res: Response) => {
  const customerId = req.body?.customer_id;
  
  if (!customerId) {
    return res.status(400).json({ error: 'Missing customer_id' });
  }

  try {
    const updateRes = await db.run(`
      UPDATE tasks 
      SET invoice_payload = ?,
          can_handle = (order_payload IS NOT NULL)
      WHERE customer_id = ? AND done = 0
    `, [JSON.stringify(req.body), String(customerId)]);

    if (updateRes.changes === 0) {
      await db.run(`
        INSERT INTO tasks (customer_id, invoice_payload, can_handle, done)
        VALUES (?, ?, 0, 0)
      `, [String(customerId), JSON.stringify(req.body)]);
    }
    
    res.status(200).send({ success: true });
  } catch (err) {
    console.error("Error in /invoice-paid:", err);
    res.status(500).send({ error: 'Internal Server Error' });
  }
});

app.get('/status', async (req: Request, res: Response) => {
  try {
    const tasks = await db.all(`
      SELECT * FROM tasks WHERE done = 0 ORDER BY id ASC
    `);
    
    // Parse JSON payloads for readable output
    const parsedTasks = tasks.map(t => ({
      ...t,
      order_payload: t.order_payload ? JSON.parse(t.order_payload) : null,
      invoice_payload: t.invoice_payload ? JSON.parse(t.invoice_payload) : null
    }));

    res.status(200).json({ open_tasks: parsedTasks });
  } catch (err) {
    console.error("Error in /status:", err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Worker logic to process one task every minute
async function processTask() {
  if (!db) return; // DB not initialized yet
  try {
    const task = await db.get(`
      SELECT id, order_payload, invoice_payload
      FROM tasks
      WHERE can_handle = 1 AND done = 0
      ORDER BY id ASC
      LIMIT 1
    `);

    if (!task) {
      return; // No tasks to process
    }

    const targetUrl = process.env.TARGET_URL;

    if (!targetUrl) {
      console.warn("TARGET_URL environment variable is not set. Cannot process task.");
      return;
    }

    try {
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          order_payload: task.order_payload ? JSON.parse(task.order_payload) : null,
          invoice_payload: task.invoice_payload ? JSON.parse(task.invoice_payload) : null
        })
      });

      if (response.ok) {
        await db.run(`UPDATE tasks SET done = 1, error_log = NULL WHERE id = ?`, [task.id]);
        console.log(`Task ${task.id} successfully processed and marked as done.`);
      } else {
        const responseText = await response.text().catch(() => '');
        const errorMsg = `HTTP Error: ${response.status} - ${responseText}`.substring(0, 1500);
        console.error(`Task ${task.id} failed to process. ${errorMsg}`);
        await db.run(`UPDATE tasks SET error_log = ? WHERE id = ?`, [errorMsg, task.id]);
        process.exit(1); // Force container restart on HTTP error
      }
    } catch (fetchErr) {
      const errorMsg = `Fetch Error: ${(fetchErr as any)?.message || fetchErr}`.substring(0, 1500);
      console.error(`Task ${task.id} fetch failed. ${errorMsg}`);
      await db.run(`UPDATE tasks SET error_log = ? WHERE id = ?`, [errorMsg, task.id]);
      process.exit(1); // Force container restart on network error
    }
  } catch (err) {
    console.error("Error fetching task from DB:", err);
    process.exit(1); // Force container restart on DB error
  }
}

// Run every 60 seconds (60000 ms)
setInterval(processTask, 60000);

const port = process.env.PORT || 8080;
app.listen(port, () => {
  console.log(`Webhook endpoints listening on port ${port}`);
});
