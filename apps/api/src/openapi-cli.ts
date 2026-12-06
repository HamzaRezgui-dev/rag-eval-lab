import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { buildOpenApiDocument, serializeOpenApi } from './openapi';

/** Writes apps/api/openapi.json. Needs no database or ml: nothing connects until a
 * request arrives. */
async function main(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const file = join(__dirname, '..', 'openapi.json');
  writeFileSync(file, serializeOpenApi(buildOpenApiDocument(app)));
  await app.close();
  process.stdout.write(`wrote ${file}\n`);
}

void main();
