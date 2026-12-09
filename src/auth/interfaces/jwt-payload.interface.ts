


export interface JWTPayloadInterface{
    id: string;

    /**
     * `User.tokenVersion` en el momento de firmar. Un token sin este campo
     * (emitido antes de que existiera) cuenta como generacion 0, que es la de
     * toda cuenta cuyo `isActive` nunca cambio por la API.
     */
    tokenVersion?: number;

    // TODO: añdir todo lo quiera grabar
}