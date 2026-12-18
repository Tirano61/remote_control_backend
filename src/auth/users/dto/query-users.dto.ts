import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  NotContains,
} from 'class-validator';
import { ValidRoles } from '../../interfaces/valid-roles';

/** Los mismos valores que el historial de asistencias. */
export const USERS_DEFAULT_PAGE = 1;
export const USERS_DEFAULT_LIMIT = 20;
export const USERS_MAX_LIMIT = 100;
export const USERS_MAX_PAGE = 10_000;

export const USERS_MAX_SEARCH_LENGTH = 100;

/**
 * Solo `true` y `false`, escritos asi. `Boolean('false')` es `true`, asi que una
 * conversion automatica daria la lista contraria a la pedida.
 */
const parseBoolean = (value: unknown): unknown => {
  if (value === 'true') return true;
  if (value === 'false') return false;

  return value;
};

/**
 * Query de `GET /auth/users`. Todo es opcional y los filtros se combinan (AND).
 *
 * Igual que en el historial: el controlador le aplica un `ValidationPipe` con
 * `transform`, y un parametro desconocido o repetido es `400`.
 */
export class QueryUsersDto {
  /** Pagina, empezando en 1. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(USERS_MAX_PAGE)
  page?: number;

  /** Usuarios por pagina. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(USERS_MAX_LIMIT)
  limit?: number;

  /** Cuentas que tienen este rol, solo o junto a otros. */
  @IsOptional()
  @IsEnum(ValidRoles)
  role?: ValidRoles;

  /** Sin filtro: activas e inactivas. */
  @IsOptional()
  @Transform(({ value }) => parseBoolean(value))
  @IsBoolean()
  isActive?: boolean;

  /**
   * Parte del nombre o del email. Sin distinguir mayusculas ni acentos.
   *
   * PostgreSQL no admite el caracter nulo en un texto: sin rechazarlo aqui, la
   * consulta fallaria con un `500`.
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(USERS_MAX_SEARCH_LENGTH)
  @NotContains('\0')
  search?: string;
}
