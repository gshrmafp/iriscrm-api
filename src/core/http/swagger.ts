import swaggerJsdoc from 'swagger-jsdoc';

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'IRIS CRM Platform API',
      version: '1.0.0',
      description: 'Sales Module (Module 1 of 8) — Identity/RBAC + Sales endpoints',
    },
    servers: [{ url: '/api/v1' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
    },
    security: [{ bearerAuth: [] }],
  },
  // Every module file — routers that aren't named routes.ts (e.g. hrms/attendance/shifts.ts) carry docs too.
  apis: ['./src/modules/**/*.ts'],
});
