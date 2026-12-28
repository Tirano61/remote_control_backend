import {
  DEVICE_ALIAS_MAX_LENGTH,
  isDeviceAlias,
  normalizeDeviceAlias,
} from './device-alias.rules';

const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);

describe('alias del dispositivo', () => {
  it.each([
    ['  Balanza Planta Norte ', 'Balanza Planta Norte'],
    ['Balanza  2', 'Balanza  2'],
    ['', null],
    [' \t\n ', null],
    [null, null],
  ])('normaliza %j a %j', (sent, stored) =>
    expect(normalizeDeviceAlias(sent)).toBe(stored),
  );

  it.each([
    ['null', null],
    ['vacio', ''],
    ['solo espacios', '   '],
    ['acentos y simbolos', 'Báscula Ñandú N.º 2 (50%) / _A_'],
    ['un emoji simple', 'Balanza 🚜'],
    ['el maximo', 'a'.repeat(DEVICE_ALIAS_MAX_LENGTH)],
    ['el maximo mas espacios', ` ${'a'.repeat(DEVICE_ALIAS_MAX_LENGTH)} `],
    ['el maximo en emojis', '🚜'.repeat(DEVICE_ALIAS_MAX_LENGTH)],
  ])('acepta %s', (_, value) => expect(isDeviceAlias(value)).toBe(true));

  it.each([
    ['ausente', undefined],
    ['un numero', 7],
    ['un objeto', {}],
    ['una lista', ['Balanza']],
    ['uno mas del maximo', 'a'.repeat(DEVICE_ALIAS_MAX_LENGTH + 1)],
    ['un salto de linea', 'Balanza\nNorte'],
    ['un tabulador', 'Balanza\tNorte'],
    ['el caracter nulo', 'Balanza\0'],
    ['un control bidi', `Balanza${RIGHT_TO_LEFT_OVERRIDE}etroN`],
    ['un separador de linea', `Balanza${LINE_SEPARATOR}Norte`],
  ])('rechaza %s', (_, value) => expect(isDeviceAlias(value)).toBe(false));
});
