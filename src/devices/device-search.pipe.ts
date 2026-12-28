import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/** El mismo limite que la busqueda de usuarios. */
export const DEVICES_MAX_SEARCH_LENGTH = 100;

/**
 * `GET /devices?search=`: ausente, o un texto de 1 a 100 caracteres ya recortado.
 *
 * Un pipe del parametro y no un DTO de query: con `forbidNonWhitelisted`, un DTO
 * convertiria en `400` cualquier otro parametro, que hasta ahora se ignoraba.
 */
@Injectable()
export class DeviceSearchPipe
  implements PipeTransform<unknown, string | undefined>
{
  transform(value: unknown): string | undefined {
    if (value === undefined) return undefined;

    const search = typeof value === 'string' ? value.trim() : '';

    // PostgreSQL no admite el caracter nulo en un texto.
    if (
      search.length < 1 ||
      search.length > DEVICES_MAX_SEARCH_LENGTH ||
      search.includes('\0')
    )
      throw new BadRequestException(
        `search must be a text of 1 to ${DEVICES_MAX_SEARCH_LENGTH} characters`,
      );

    return search;
  }
}
