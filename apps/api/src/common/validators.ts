import { ValidationOptions, registerDecorator } from 'class-validator';
import { utf8Bytes } from './text';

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
