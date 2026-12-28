import { Gender } from 'src/constant/enum-common';
import { SeedingConst } from 'src/constant/seeding';
import { Admin } from 'src/entities/admin.entity';

// Default password is: Admin@123 (hashed with bcrypt)
const DEFAULT_PASSWORD_HASH = '$2b$10$BSb3semiKnAhYdEZXNHRU.B0WLZ5KHRxBl1jT6fPcJJglrqp0Fcfe';

const TestUsersData: Partial<Admin>[] = Array.from({ length: 100 }, (_, i) => {
  const num = String(i + 1).padStart(3, '0');
  return {
    id: SeedingConst.ADMIN_SYSTEM_ID + i + 1,
    username: `test${num}`,
    email: `test${num}@fintrade.local`,
    password: DEFAULT_PASSWORD_HASH,
    fullName: `Test User ${num}`,
    gender: Gender.MALE,
    dateOfBirth: new Date('1995-01-01'),
    isSupperAdmin: false,
    roleId: SeedingConst.ROLE_USER_ID,
  };
});

export const AdminData: Partial<Admin>[] = [
  {
    id: SeedingConst.ADMIN_SYSTEM_ID,
    username: 'admin',
    email: 'admin@base.local',
    password: DEFAULT_PASSWORD_HASH,
    fullName: 'System Administrator',
    gender: Gender.MALE,
    dateOfBirth: new Date('1990-01-01'),
    isSupperAdmin: true,
    roleId: SeedingConst.ROLE_ADMIN_SYSTEM_ID,
  },
  ...TestUsersData,
];
