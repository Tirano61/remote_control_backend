import { AdministeredUserResponse } from '../administered-user';

/** Respuesta de `GET /auth/users`: misma envoltura que el historial. */
export interface UserListResponse {
  items: AdministeredUserResponse[];
  /** Pagina y tamano aplicados (los pedidos o los valores por defecto). */
  page: number;
  limit: number;
  /** Cuentas que cumplen los filtros, en todas las paginas. */
  total: number;
  /** `ceil(total / limit)`; `0` sin resultados. */
  totalPages: number;
}
