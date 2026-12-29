import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import pinoHttp from 'pino-http';
import { logger } from './core/logger/logger';
import { swaggerSpec } from './core/http/swagger';
import { renderStatusPage } from './core/http/statusPage';
import { errorMiddleware, notFoundMiddleware } from './core/http/errorMiddleware';
import { identityRouter } from './modules/identity/routes';
import { sessionRouter } from './modules/identity/sessions';
import { catalogRouter } from './modules/sales/catalog/routes';
import { leadRouter } from './modules/sales/leads/routes';
import { opportunityRouter } from './modules/sales/opportunities/routes';
import { customerRouter } from './modules/customers/routes';
import { quotationRouter } from './modules/sales/quotations/routes';
import { salesQueryRouter } from './modules/sales/queries/routes';
import { departmentRouter } from './modules/departments/routes';
import { notificationRouter } from './modules/notifications/routes';
import { picklistRouter } from './modules/picklists/routes';
import { geoRouter } from './modules/geo/routes';
import { hrmsRouter } from './modules/hrms/routes';
import { brandingRouter } from './modules/branding/routes';
import { filesRouter } from './modules/files/routes';
import { mastersRouter } from './modules/masters/routes';
import { redisStatus } from './core/redis/client';
import { storageStatus } from './core/storage';
import { limits } from './core/rateLimit/rateLimit';

export function createApp() {
  const app = express();

  // Behind Nginx on the same host: take the client IP from X-Forwarded-For.
  app.set('trust proxy', 'loopback');
  app.use(helmet());
  app.use(cors());
  app.use(express.json());
  app.use(pinoHttp({ logger }));

  app.get('/', (_req, res) => res.type('html').send(renderStatusPage()));
  // Redis being down is reported but isn't unhealthy: the API works without it.
  app.get('/health', async (_req, res) => {
    res.json({ success: true, data: { status: 'ok', redis: redisStatus(), storage: await storageStatus() } });
  });

  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
  app.get('/api-docs.json', (_req, res) => res.json(swaggerSpec));

  const v1 = express.Router();
  // Every API call: 300/min per signed-in user, 120/min per anonymous IP.
  // Tighter per-route limits (login, uploads, exports, geocoding) sit on the routes.
  v1.use(limits.api);
  v1.use(identityRouter);
  v1.use(sessionRouter);
  v1.use(catalogRouter);
  v1.use(leadRouter);
  v1.use(opportunityRouter);
  v1.use(customerRouter);
  v1.use(quotationRouter);
  v1.use(salesQueryRouter);
  v1.use(departmentRouter);
  v1.use(notificationRouter);
  v1.use(picklistRouter);
  v1.use(geoRouter);
  v1.use(hrmsRouter);
  v1.use(brandingRouter);
  v1.use(filesRouter);
  v1.use(mastersRouter);
  app.use('/api/v1', v1);

  app.use(notFoundMiddleware);
  app.use(errorMiddleware);

  return app;
}
