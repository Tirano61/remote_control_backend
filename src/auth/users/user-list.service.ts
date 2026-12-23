import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, SelectQueryBuilder } from 'typeorm';
import { User } from '../entities/user.entity';
import { toAdministeredUser } from './administered-user';
import {
  QueryUsersDto,
  USERS_DEFAULT_LIMIT,
  USERS_DEFAULT_PAGE,
} from './dto/query-users.dto';
import { UserListResponse } from './dto/user-list-response.dto';

/**
 * Expresion SQL de un texto sin acentos y en minusculas, para comparar y para
 * ordenar: `José` y `jose` son lo mismo, y `Álvarez` va entre la A y la B y no
 * detras de la Z.
 *
 * Sin la extension `unaccent`, que habria que instalar en la base. Descompone
 * cada letra (`é` -> `e` + acento) y quita los acentos, asi que no depende de la
 * configuracion regional del servidor.
 */
const folded = (expression: string): string =>
  `LOWER(regexp_replace(normalize(${expression}, NFD), '[\\u0300-\\u036f]', '', 'g'))`;

/** `%`, `_` y `\` buscados como texto, no como comodines de LIKE. */
export const escapeLikePattern = (text: string): string =>
  text.replace(/[\\%_]/g, '\\$&');

/**
 * Listado administrativo de cuentas (`GET /auth/users`). Solo lectura.
 *
 * Aparte de `UserAdministrationService`, que es el dueno de los cambios. Sigue
 * las convenciones de `RemoteSessionHistoryService`: filtros, orden y paginacion
 * en PostgreSQL, con todos los valores como parametros enlazados.
 */
@Injectable()
export class UserListService {
  constructor(private readonly dataSource: DataSource) {}

  async findUsers(query: QueryUsersDto): Promise<UserListResponse> {
    const page = query.page ?? USERS_DEFAULT_PAGE;
    const limit = query.limit ?? USERS_DEFAULT_LIMIT;

    // REPEATABLE READ: la pagina y el total salen de la misma foto de la base.
    const { rows, total } = await this.dataSource.transaction(
      'REPEATABLE READ',
      async (manager) => {
        const rows = await this.filtered(manager, query)
          // Columnas enumeradas: ni el hash ni `tokenVersion` llegan a leerse.
          .select([
            'account.id',
            'account.email',
            'account.fullName',
            'account.roles',
            'account.isActive',
          ])
          // Por nombre, que es como se busca a una persona, y `id` para que dos
          // nombres iguales no cambien de orden entre una pagina y la siguiente.
          .orderBy(folded('account."fullName"'), 'ASC')
          .addOrderBy('account.id', 'ASC')
          .offset((page - 1) * limit)
          .limit(limit)
          .getMany();
        const total = await this.filtered(manager, query).getCount();

        return { rows, total };
      },
    );

    return {
      items: rows.map(toAdministeredUser),
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  private filtered(
    manager: EntityManager,
    { role, isActive, search }: QueryUsersDto,
  ): SelectQueryBuilder<User> {
    // Las cuentas eliminadas no existen para la API: ni en la pagina ni en el
    // total.
    const query = manager
      .createQueryBuilder(User, 'account')
      .where('account.deletedAt IS NULL');

    if (role !== undefined)
      query.andWhere(':role = ANY(account.roles)', { role });

    if (isActive !== undefined)
      query.andWhere('account.isActive = :isActive', { isActive });

    if (search !== undefined) {
      // Lo buscado pasa por la misma expresion que las columnas.
      const pattern = `'%' || ${folded('CAST(:search AS text)')} || '%'`;

      query.andWhere(
        `(${folded('account."fullName"')} LIKE ${pattern}
          OR ${folded('account.email')} LIKE ${pattern})`,
        { search: escapeLikePattern(search) },
      );
    }

    return query;
  }
}
