import { type ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { getMetadataStorage } from 'class-validator';

const allowedCache = new Map<unknown, Set<string>>();

function allowedKeys(metatype: new (...args: unknown[]) => unknown): Set<string> {
  let keys = allowedCache.get(metatype);
  if (!keys) {
    keys = new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(metatype, '', true, false)
        .map((m) => m.propertyName),
    );
    allowedCache.set(metatype, keys);
  }
  return keys;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * ValidationPipe that also rejects raw keys the DTO does not declare, checked BEFORE
 * class-transformer runs. Needed because class-transformer silently drops `constructor`
 * and `__proto__`, so `forbidNonWhitelisted` never sees them (threat model SQL-3:
 * unknown fields are rejected, review N2).
 */
export class StrictValidationPipe extends ValidationPipe {
  override async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    const { metatype, type } = metadata;
    if ((type === 'body' || type === 'query') && metatype && isPlainObject(value)) {
      const allowed = allowedKeys(metatype as new (...args: unknown[]) => unknown);
      if (allowed.size > 0 && Object.keys(value).some((k) => !allowed.has(k))) {
        throw new BadRequestException();
      }
    }
    return super.transform(value, metadata);
  }
}
