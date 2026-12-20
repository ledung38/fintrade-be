import { JwtService } from '@nestjs/jwt';
import { RoleCode } from 'src/constant/role';
import { Admin } from 'src/entities/admin.entity';
import { adminHelper } from 'src/helper/admin-helper.service';
import { roleHelper } from 'src/helper/role-helper.service';
import { App404Exception, AppExistedException } from 'src/middleware/app-error-handler';
import { HashUtil } from 'src/utils/hash';
import { AdminService } from './admin.service';

describe('AdminService - register', () => {
  let service: AdminService;
  let jwtService: jest.Mocked<JwtService>;
  let cacheManager: { del: jest.Mock };

  beforeEach(() => {
    jwtService = {
      signAsync: jest.fn(),
    } as unknown as jest.Mocked<JwtService>;
    cacheManager = {
      del: jest.fn().mockResolvedValue(undefined),
    };
    service = new AdminService(jwtService, cacheManager as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers a new USER account with hashed password and returns JWT payload', async () => {
    jest.spyOn(adminHelper, 'isUserNameExisted').mockResolvedValue(false);
    jest.spyOn(adminHelper, 'isEmailExisted').mockResolvedValue(false);
    jest
      .spyOn(roleHelper, 'getRoleByCode')
      .mockResolvedValue({ id: 3, code: RoleCode.USER } as any);
    jest.spyOn(HashUtil, 'hashPassword').mockResolvedValue('hashed-secret');

    let savedEntity: Admin | undefined;
    const saveSpy = jest
      .spyOn(Admin.prototype, 'save')
      .mockImplementation(async function (this: Admin) {
        this.id = 42;
        savedEntity = this;
        return this;
      });

    const tokenResult = {
      payload: { sub: 42, username: 'trader01' },
      token: 'jwt-token-42',
      expiresIn: 604800,
    };
    jest
      .spyOn(HashUtil, 'signAccessToken')
      .mockResolvedValue(tokenResult);

    const result = await service.register({
      username: ' trader01 ',
      password: 'MyPassword@123',
      fullName: ' Nguyen Van A ',
      email: ' trader01@example.com ',
      phoneNumber: ' +84328111597 ',
    });

    expect(adminHelper.isUserNameExisted).toHaveBeenCalledWith('trader01');
    expect(adminHelper.isEmailExisted).toHaveBeenCalledWith('trader01@example.com');
    expect(roleHelper.getRoleByCode).toHaveBeenCalledWith(RoleCode.USER);
    expect(HashUtil.hashPassword).toHaveBeenCalledWith('MyPassword@123');

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(savedEntity).toBeDefined();
    expect(savedEntity!.username).toBe('trader01');
    expect(savedEntity!.email).toBe('trader01@example.com');
    expect(savedEntity!.fullName).toBe('Nguyen Van A');
    expect(savedEntity!.phoneNumber).toBe('+84328111597');
    expect(savedEntity!.password).toBe('hashed-secret');
    expect(savedEntity!.roleId).toBe(3);
    expect(savedEntity!.isSupperAdmin).toBe(false);
    expect(savedEntity!.parentId).toBeNull();

    expect(HashUtil.signAccessToken).toHaveBeenCalledWith(42, 'trader01', jwtService);
    expect(cacheManager.del).toHaveBeenCalledTimes(1);
    expect(result).toEqual(tokenResult);
  });

  it('throws AppExistedException when username already exists', async () => {
    jest.spyOn(adminHelper, 'isUserNameExisted').mockResolvedValue(true);

    await expect(
      service.register({
        username: 'admin',
        password: 'MyPassword@123',
        fullName: 'Duplicate User',
      }),
    ).rejects.toThrow(AppExistedException);
  });

  it('throws AppExistedException when email already exists', async () => {
    jest.spyOn(adminHelper, 'isUserNameExisted').mockResolvedValue(false);
    jest.spyOn(adminHelper, 'isEmailExisted').mockResolvedValue(true);

    await expect(
      service.register({
        username: 'trader02',
        password: 'MyPassword@123',
        fullName: 'Duplicate Email',
        email: 'taken@example.com',
      }),
    ).rejects.toThrow(AppExistedException);
  });

  it('throws App404Exception when USER role is missing', async () => {
    jest.spyOn(adminHelper, 'isUserNameExisted').mockResolvedValue(false);
    jest.spyOn(roleHelper, 'getRoleByCode').mockResolvedValue(null);

    await expect(
      service.register({
        username: 'trader03',
        password: 'MyPassword@123',
        fullName: 'No Role User',
      }),
    ).rejects.toThrow(App404Exception);
  });
});
