import { escapeLikePattern } from '../../common/sql-text-search';

/** Los filtros y la paginacion, en `test/user-administration.db-spec.ts`. */
describe('escapeLikePattern', () => {
  it.each([
    ['ana', 'ana'],
    ['100%', '100\\%'],
    ['a_b', 'a\\_b'],
    ['a\\b', 'a\\\\b'],
    ['%_\\', '\\%\\_\\\\'],
  ])('%s', (text, expected) => {
    expect(escapeLikePattern(text)).toBe(expected);
  });
});
