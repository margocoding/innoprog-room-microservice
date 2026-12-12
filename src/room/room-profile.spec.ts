import { fetchRoomAvatar, resolveRoomProfile } from './room-profile';

describe('Room profile avatar', () => {
  const teacher = 'https://api.innoprog.ru/image/teacher/teacher_1.jpg';

  afterEach(() => jest.restoreAllMocks());

  it('only accepts platform names and rewrites trusted avatar paths', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    const names = { first_name: 'Пётр', last_name: 'Петров' };
    fetchMock.mockResolvedValueOnce(Response.json({ ...names, avatar_url: teacher }))
      .mockResolvedValueOnce(Response.json({ ...names, avatar_url: 'https://other.invalid/example.jpg' }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await resolveRoomProfile('a', 'invalid')).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    const actual = await resolveRoomProfile('a', 'Bearer test');
    expect(actual?.avatar?.source).toBe(teacher);
    expect(actual?.display.avatar_url).toBe('/api/room/a/profile/avatar/' + actual?.avatar?.key);
    expect((await resolveRoomProfile('a', 'Bearer test'))?.display).toEqual({ ...names, avatar_url: null });
    expect(await resolveRoomProfile('a', 'Bearer test')).toBeUndefined();
  });

  it.each([null, '   ', { title: 'Untrusted' }, 'a'.repeat(101)])('omits invalid positions', async position => {
    const names = { first_name: 'Иван', last_name: 'Иванов', avatar_url: null };
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ ...names, position }));
    expect((await resolveRoomProfile('a', 'Bearer test'))?.display).toStrictEqual(names);
  });

  it('rejects unknown origins and paths before fetching', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected'));
    for (const url of [teacher + '?test', teacher + '/other.jpg', 'https://bot.innoprog.ru/image/client/name',
        'https://api.innoprog.ru.other.invalid/image/teacher/a.png']) {
      expect(await fetchRoomAvatar(url)).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks non-raster, oversized and failed responses', async () => {
    jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(5 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } }))
      .mockRejectedValueOnce(new Error('redirect'));
    for (let i = 0; i < 3; i++) expect(await fetchRoomAvatar(teacher)).toBeUndefined();
  });
});
