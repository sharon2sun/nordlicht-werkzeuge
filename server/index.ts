import express from 'express';
import { openDb, DB_PATH } from './db';
import { createRouter } from './routes';

const PORT = Number(process.env.PORT ?? 3001);

void (async () => {
  const db = await openDb();
  const app = express();
  app.use(express.json());
  app.use('/api', createRouter(db));

  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err);
    res.status(500).json({ error: err.message });
  });

  const server = app.listen(PORT, () => {
    console.log(`API on http://localhost:${PORT}  (db: ${DB_PATH})`);
  });

  const shutdown = () => {
    server.close((error) => {
      if (error) {
        console.error('[server] shutdown failed', error);
        process.exitCode = 1;
      }
      void db.close().catch((closeError: unknown) => {
        console.error('[db] close failed', closeError);
        process.exitCode = 1;
      });
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
})().catch((error: unknown) => {
  console.error('[server] startup failed', error);
  process.exitCode = 1;
});