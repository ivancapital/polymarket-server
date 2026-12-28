import express, { Application } from 'express';
import dotenv from 'dotenv';

import { assignRoutes } from './routes';
import { logger } from './monitor/logger';
import { generateKeys } from './utils/hash';
import { startSocketServer } from './services/socket-api';

const main = async () : Promise<void> => {
  dotenv.config();

  // before listening: without a valid access code the server must not accept logins
  generateKeys();

  const app: Application = express();

  // body parsing middlewares
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // routes
  assignRoutes(app);

  // start server
  try {
    app.listen(process.env.HTTP_PORT, async (): Promise<void> => {
      logger.info(`polymarket server started.`);
      logger.info(`polymarket server listening on ${process.env.HTTP_PORT} port...`);

      try {
        await startSocketServer(app);

      } catch (error) {
        logger.error(`starting service error! `, error);
      }
    });
  } catch (error) {
    logger.error(`starting server error! `, error);
  }
}

main().catch(error => {
  logger.error('[main] error', error);
  // the logger writes asynchronously, so its message can be lost on exit
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
