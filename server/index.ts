import express from 'express';
import { openDb, DB_PATH } from './db';
import { createRouter } from './routes';

const PORT = Number(process.env.PORT ?? 3001);

const db = openDb();
const app = express();
app.use(express.json());
app.use('/api', createRouter(db));

// Last-resort handler: always JSON, never a stack trace in the response.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

app.listen(PORT, () => {
  console.log(`API on http://localhost:${PORT}  (db: ${DB_PATH})`);
});