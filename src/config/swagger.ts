import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

const customCss = `.opblock-summary-operation-id {white-space: nowrap}`;

export const initAPIDocs = ({ app, endpoint }: { app: INestApplication; endpoint: string }): void => {
  const title = 'FinTrade Engine API';
  const config = new DocumentBuilder()
    .addBearerAuth()
    .setTitle(title)
    .setDescription(
      'High-Throughput Algorithmic Trading, Double-Entry Ledger, Paper/Live Binance Execution, Multi-Alpha Portfolio Rebalancer & Realtime Analytics API',
    )
    .setVersion('1.0')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup(endpoint, app, document, {
    customSiteTitle: 'FinTrade Engine API Docs',
    customCss,
    swaggerOptions: {
      displayOperationId: true,
      displayRequestDuration: true,
      persistAuthorization: true,
    },
  });
};
