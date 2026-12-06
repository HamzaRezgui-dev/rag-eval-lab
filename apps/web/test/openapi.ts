import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Loader and a small, strict JSON-schema (OpenAPI 3.0 subset) validator for the contract
 * test. It covers exactly what apps/api/openapi.json uses: $ref, allOf, type, nullable,
 * enum, required, properties, additionalProperties, items, pattern, minimum/maximum,
 * minLength/maxLength and format uuid/date-time. Strict on purpose: an object property
 * that the schema does not declare is an error unless additionalProperties allows it, so
 * a field renamed on either side fails the test. No dependency needed for ~80 lines.
 */

export type Schema = {
  $ref?: string;
  allOf?: Schema[];
  type?: string;
  nullable?: boolean;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
  items?: Schema;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
};

export interface Parameter {
  name: string;
  in: 'query' | 'path';
  required?: boolean;
  schema: Schema;
}

export interface Operation {
  parameters?: Parameter[];
  requestBody?: { content: Record<string, { schema: Schema }> };
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
}

export interface OpenApiDoc {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
}

export const OPENAPI_PATH = fileURLToPath(new URL('../../api/openapi.json', import.meta.url));

export function loadOpenApi(): OpenApiDoc {
  return JSON.parse(readFileSync(OPENAPI_PATH, 'utf8')) as OpenApiDoc;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validate(doc: OpenApiDoc, schema: Schema, value: unknown, at = '$'): string[] {
  if (schema.$ref) {
    const name = schema.$ref.replace('#/components/schemas/', '');
    const target = doc.components.schemas[name];
    if (!target) return [`${at}: unknown $ref ${schema.$ref}`];
    return validate(doc, target, value, at);
  }
  if (value === null) return schema.nullable ? [] : [`${at}: null but not nullable`];
  if (schema.allOf) return schema.allOf.flatMap((s) => validate(doc, s, value, at));
  const errors: string[] = [];
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${at}: ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return [`${at}: expected string`];
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
        errors.push(`${at}: ${value} does not match ${schema.pattern}`);
      }
      if (schema.format === 'uuid' && !UUID_RE.test(value)) errors.push(`${at}: not a uuid`);
      if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) {
        errors.push(`${at}: not a date-time`);
      }
      if (schema.minLength !== undefined && [...value].length < schema.minLength) {
        errors.push(`${at}: shorter than ${schema.minLength}`);
      }
      if (schema.maxLength !== undefined && [...value].length > schema.maxLength) {
        errors.push(`${at}: longer than ${schema.maxLength}`);
      }
      return errors;
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return [`${at}: expected number`];
      if (schema.type === 'integer' && !Number.isInteger(value))
        errors.push(`${at}: not an integer`);
      if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: < minimum`);
      if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: > maximum`);
      return errors;
    case 'boolean':
      return typeof value === 'boolean' ? errors : [`${at}: expected boolean`];
    case 'array':
      if (!Array.isArray(value)) return [`${at}: expected array`];
      return value.flatMap((v, i) =>
        schema.items ? validate(doc, schema.items, v, `${at}[${i}]`) : [],
      );
    case 'object':
    case undefined: {
      if (schema.type === undefined && !schema.properties && !schema.additionalProperties) {
        return errors; // unconstrained
      }
      if (typeof value !== 'object' || Array.isArray(value)) return [`${at}: expected object`];
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (!(key in obj)) errors.push(`${at}: missing required ${key}`);
      }
      for (const [key, v] of Object.entries(obj)) {
        const prop = schema.properties?.[key];
        if (prop) errors.push(...validate(doc, prop, v, `${at}.${key}`));
        else if (typeof schema.additionalProperties === 'object') {
          errors.push(...validate(doc, schema.additionalProperties, v, `${at}.${key}`));
        } else if (schema.additionalProperties !== true) {
          errors.push(`${at}: property ${key} is not in the schema`);
        }
      }
      return errors;
    }
    default:
      return [`${at}: unsupported schema type ${schema.type}`];
  }
}

/** The 200 response schema of an operation. */
export function okSchema(doc: OpenApiDoc, method: string, path: string): Schema {
  const op = doc.paths[path]?.[method];
  const schema = op?.responses['200']?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`no 200 JSON schema for ${method} ${path}`);
  return schema;
}

/** Match a concrete path to an OpenAPI path template; returns template and path params. */
export function matchPath(
  doc: OpenApiDoc,
  path: string,
): { template: string; params: Record<string, string> } | null {
  for (const template of Object.keys(doc.paths)) {
    const names: string[] = [];
    const re = new RegExp(
      `^${template.replace(/\{([^}]+)\}/g, (_, n: string) => {
        names.push(n);
        return '([^/]+)';
      })}$`,
    );
    const m = re.exec(path);
    if (m) {
      return {
        template,
        params: Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1])])),
      };
    }
  }
  return null;
}

/** Validate a string parameter value (query or path) against its schema, coercing numbers. */
export function validateParam(doc: OpenApiDoc, p: Parameter, raw: string): string[] {
  const s = p.schema;
  const value =
    s.type === 'integer' || s.type === 'number'
      ? /^-?[0-9]+$/.test(raw)
        ? Number(raw)
        : raw
      : raw;
  return validate(doc, s, value, `${p.in}.${p.name}`);
}
