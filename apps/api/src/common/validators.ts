import { ValidationOptions, registerDecorator } from 'class-validator';
import { codePoints, utf8Bytes } from './text';

export function MaxUtf8Bytes(max: number, options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'maxUtf8Bytes',
      target: target.constructor,
      propertyName,
      constraints: [max],
      options,
      validator: {
        validate: (value: unknown) => typeof value === 'string' && utf8Bytes(value) <= max,
      },
    });
}

/** min..max Unicode code points (validator.js isLength skips variation selectors, so it
 * disagreed with ml-serve's len() on strings such as 300 letters + U+FE0F). */
export function CodePointLength(min: number, max: number, options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'codePointLength',
      target: target.constructor,
      propertyName,
      constraints: [min, max],
      options,
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' && codePoints(value) >= min && codePoints(value) <= max,
      },
    });
}
