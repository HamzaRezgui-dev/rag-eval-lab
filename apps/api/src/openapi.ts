import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';

/**
 * The public api contract (plan.md section 8). Generated from the controllers and DTOs and
 * committed as apps/api/openapi.json, which the web client's contract test reads; a unit
 * test fails when the two drift (`npm run openapi` regenerates it). No Swagger UI is
 * served (threat model EXP-6, EXP-7).
 */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('rag-eval-lab api')
    .setDescription(
      'Public api behind web (/api/*). Every error is {code, message}; 429 and 503 carry ' +
        'Retry-After. Question and paragraph text is HotpotQA / Wikipedia, CC BY-SA 4.0.',
    )
    .setVersion('m3')
    .build();
  return SwaggerModule.createDocument(app, config);
}

/** Stable text form: 2-space JSON plus a trailing newline. */
export function serializeOpenApi(doc: OpenAPIObject): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
