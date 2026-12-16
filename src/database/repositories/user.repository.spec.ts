import { UserRepository } from './user.repository';

describe('UserRepository.findByEmail', () => {
  const findFirst = jest.fn();
  const repository = new UserRepository({ user: { findFirst } } as never);

  beforeEach(() => findFirst.mockReset());

  it('prefers the account with exactly this email', async () => {
    findFirst.mockResolvedValueOnce({ id: 'exact' });
    await expect(repository.findByEmail('Ada@x.com')).resolves.toEqual({ id: 'exact' });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('falls back to another capitalisation, without treating _ as a wildcard', async () => {
    findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'other-case' });
    await expect(repository.findByEmail('John_Doe@x.com')).resolves.toEqual({ id: 'other-case' });
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { email: { equals: 'John\\_Doe@x.com', mode: 'insensitive' }, deletedAt: null },
      }),
    );
  });
});
