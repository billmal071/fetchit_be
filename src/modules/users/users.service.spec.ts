import { Test, TestingModule } from '@nestjs/testing';
import { UsersService } from './users.service';
import { IUserRepository, USER_REPOSITORY } from '@/database/repositories';
import {
  EmailAlreadyExistsException,
  UsernameAlreadyExistsException,
  NotFoundException,
  ForbiddenException,
  EmailNotVerifiedException,
} from '@/common/exceptions';
import { UserRole, UserStatus, AuthProvider } from '@prisma/client';
import { PaginationDto } from '@common/dto/pagination.dto';
import type { User } from '@prisma/client';
import * as hashUtil from '@/common/utils/hash.util';

const mockUser: User = {
  id: 'user-1',
  username: 'johndoe',
  email: 'john@example.com',
  password: 'hashed_password',
  role: UserRole.CUSTOMER,
  status: UserStatus.ACTIVE,
  emailVerified: true,
  refreshToken: null,
  avatar: null,
  phone: null,
  lastLoginAt: null,
  provider: AuthProvider.LOCAL,
  googleId: null,
  onboardedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  tokensValidAfter: null,
};

describe('UsersService', () => {
  let service: UsersService;
  let userRepository: jest.Mocked<IUserRepository>;

  beforeEach(async () => {
    userRepository = {
      findById: jest.fn(),
      findByEmail: jest.fn(),
      findByUsername: jest.fn(),
      findByGoogleId: jest.fn(),
      findAll: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      softDelete: jest.fn(),
      updateLastLogin: jest.fn(),
      updatePassword: jest.fn(),
      updateEmailVerified: jest.fn(),
      updateRole: jest.fn(),
      emailExists: jest.fn(),
      usernameExists: jest.fn(),
    } as unknown as jest.Mocked<IUserRepository>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [UsersService, { provide: USER_REPOSITORY, useValue: userRepository }],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ── create ──────────────────────────────────────────────────────────

  describe('create', () => {
    const createUserDto = {
      username: 'johndoe',
      email: 'john@example.com',
      password: 'P@ssword1',
    };

    it('should create a user with hashed password', async () => {
      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.findByUsername.mockResolvedValue(null);
      userRepository.create.mockResolvedValue(mockUser);
      jest.spyOn(hashUtil, 'hashPassword').mockResolvedValue('hashed_password');

      const result = await service.create(createUserDto);

      expect(userRepository.findByEmail).toHaveBeenCalledWith(createUserDto.email);
      expect(userRepository.findByUsername).toHaveBeenCalledWith(createUserDto.username);
      expect(hashUtil.hashPassword).toHaveBeenCalledWith(createUserDto.password);
      expect(userRepository.create).toHaveBeenCalledWith({
        ...createUserDto,
        password: 'hashed_password',
      });
      expect(result).toHaveProperty('id', 'user-1');
      expect(result).toHaveProperty('email', 'john@example.com');
    });

    it('should throw EmailAlreadyExistsException if email already exists', async () => {
      userRepository.findByEmail.mockResolvedValue(mockUser);

      await expect(service.create(createUserDto)).rejects.toThrow(EmailAlreadyExistsException);
      expect(userRepository.create).not.toHaveBeenCalled();
    });

    it('should throw UsernameAlreadyExistsException if username already exists', async () => {
      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.findByUsername.mockResolvedValue(mockUser);

      await expect(service.create(createUserDto)).rejects.toThrow(UsernameAlreadyExistsException);
      expect(userRepository.create).not.toHaveBeenCalled();
    });
  });

  // ── findAll ─────────────────────────────────────────────────────────

  describe('findAll', () => {
    it('should return paginated results with meta', async () => {
      const users = [mockUser];
      userRepository.findAll.mockResolvedValue(users);
      userRepository.count.mockResolvedValue(1);

      const result = await service.findAll(
        Object.assign(new PaginationDto(), { page: 1, limit: 10 }),
      );

      expect(result.data).toHaveLength(1);
      expect(result.meta).toEqual(
        expect.objectContaining({
          page: 1,
          limit: 10,
          total: 1,
          totalPages: 1,
        }),
      );
      expect(userRepository.findAll).toHaveBeenCalledWith({
        skip: 0,
        take: 10,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
    });

    it('should fall back to createdAt when sortBy is not an allowed field', async () => {
      userRepository.findAll.mockResolvedValue([]);
      userRepository.count.mockResolvedValue(0);

      await service.findAll(Object.assign(new PaginationDto(), { sortBy: 'foo' }));
      await service.findAll(Object.assign(new PaginationDto(), { sortBy: 'password' }));

      expect(userRepository.findAll).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
      );
      expect(userRepository.findAll).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] }),
      );
    });

    it('should honour an allowed sortBy', async () => {
      userRepository.findAll.mockResolvedValue([]);
      userRepository.count.mockResolvedValue(0);

      await service.findAll(
        Object.assign(new PaginationDto(), { sortBy: 'email', sortOrder: 'ASC' as const }),
      );

      expect(userRepository.findAll).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ email: 'asc' }, { id: 'asc' }] }),
      );
    });

    it('should apply default pagination when no params given', async () => {
      userRepository.findAll.mockResolvedValue([]);
      userRepository.count.mockResolvedValue(0);

      const result = await service.findAll(new PaginationDto());

      expect(result.data).toHaveLength(0);
      expect(result.meta.total).toBe(0);
    });
  });

  // ── findOne ─────────────────────────────────────────────────────────

  describe('findOne', () => {
    it('should return user DTO when found', async () => {
      userRepository.findById.mockResolvedValue(mockUser);

      const result = await service.findOne('user-1');

      expect(result).toHaveProperty('id', 'user-1');
      expect(result).toHaveProperty('email', 'john@example.com');
      expect(userRepository.findById).toHaveBeenCalledWith('user-1');
    });

    it('should throw NotFoundException when user not found', async () => {
      userRepository.findById.mockResolvedValue(null);

      await expect(service.findOne('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });

  // ── update ──────────────────────────────────────────────────────────

  describe('update', () => {
    const updateDto = { username: 'janedoe' };

    it('should update and return user DTO', async () => {
      const updatedUser = { ...mockUser, username: 'janedoe' };
      userRepository.findById.mockResolvedValue(mockUser);
      userRepository.update.mockResolvedValue(updatedUser);

      const result = await service.update('user-1', updateDto);

      expect(result).toHaveProperty('username', 'janedoe');
      expect(userRepository.update).toHaveBeenCalledWith('user-1', updateDto);
    });

    it('should throw NotFoundException when user not found', async () => {
      userRepository.findById.mockResolvedValue(null);

      await expect(service.update('nonexistent', updateDto)).rejects.toThrow(NotFoundException);
      expect(userRepository.update).not.toHaveBeenCalled();
    });
  });

  // ── remove ──────────────────────────────────────────────────────────

  describe('remove', () => {
    it('should soft delete by default', async () => {
      userRepository.findById.mockResolvedValue(mockUser);
      userRepository.softDelete.mockResolvedValue(undefined);

      await service.remove('user-1');

      expect(userRepository.softDelete).toHaveBeenCalledWith('user-1');
      expect(userRepository.delete).not.toHaveBeenCalled();
    });

    it('should hard delete when hard=true', async () => {
      userRepository.findById.mockResolvedValue(mockUser);
      userRepository.delete.mockResolvedValue(undefined);

      await service.remove('user-1', true);

      expect(userRepository.delete).toHaveBeenCalledWith('user-1');
      expect(userRepository.softDelete).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when user not found', async () => {
      userRepository.findById.mockResolvedValue(null);

      await expect(service.remove('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });

  // ── onboard ─────────────────────────────────────────────────────────

  describe('onboard', () => {
    it('should update role and return user DTO', async () => {
      const onboardedUser = { ...mockUser, role: UserRole.HANDYMAN };
      userRepository.findById.mockResolvedValue(mockUser);
      userRepository.updateRole.mockResolvedValue(onboardedUser);

      const result = await service.onboard('user-1', UserRole.HANDYMAN);

      expect(result).toHaveProperty('role', 'HANDYMAN');
      expect(userRepository.updateRole).toHaveBeenCalledWith('user-1', 'HANDYMAN');
    });

    it('should throw NotFoundException when user not found', async () => {
      userRepository.findById.mockResolvedValue(null);

      await expect(service.onboard('nonexistent', UserRole.CUSTOMER)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw EmailNotVerifiedException when email not verified', async () => {
      const unverifiedUser = { ...mockUser, emailVerified: false };
      userRepository.findById.mockResolvedValue(unverifiedUser);

      await expect(service.onboard('user-1', UserRole.CUSTOMER)).rejects.toThrow(
        EmailNotVerifiedException,
      );
    });

    it('should throw ForbiddenException when user is ADMIN', async () => {
      const adminUser = { ...mockUser, role: UserRole.ADMIN };
      userRepository.findById.mockResolvedValue(adminUser);

      await expect(service.onboard('user-1', UserRole.CUSTOMER)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should throw ForbiddenException when user has already been onboarded', async () => {
      const alreadyOnboardedUser = { ...mockUser, onboardedAt: new Date('2026-01-01') };
      userRepository.findById.mockResolvedValue(alreadyOnboardedUser);

      await expect(service.onboard('user-1', UserRole.HANDYMAN)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userRepository.updateRole).not.toHaveBeenCalled();
    });
  });

  // ── findByEmail / findById (delegation) ─────────────────────────────

  describe('findByEmail', () => {
    it('should delegate to repository', async () => {
      userRepository.findByEmail.mockResolvedValue(mockUser);

      const result = await service.findByEmail('john@example.com');

      expect(result).toEqual(mockUser);
      expect(userRepository.findByEmail).toHaveBeenCalledWith('john@example.com');
    });

    it('should return null when not found', async () => {
      userRepository.findByEmail.mockResolvedValue(null);

      const result = await service.findByEmail('nobody@example.com');

      expect(result).toBeNull();
    });
  });

  describe('findById', () => {
    it('should delegate to repository', async () => {
      userRepository.findById.mockResolvedValue(mockUser);

      const result = await service.findById('user-1');

      expect(result).toEqual(mockUser);
      expect(userRepository.findById).toHaveBeenCalledWith('user-1');
    });

    it('should return null when not found', async () => {
      userRepository.findById.mockResolvedValue(null);

      const result = await service.findById('nonexistent');

      expect(result).toBeNull();
    });
  });
});
