import { IsEmail, Matches } from 'class-validator';
import { IsSwaggerString } from 'src/decorator/swagger.decorator';

export class RegisterAdminDto {
  @IsSwaggerString({ default: 'trader01', minLength: 3, maxLength: 50 })
  @Matches(/^[a-zA-Z0-9_.-]+$/, {
    message: 'username may only contain letters, numbers, dots, underscores, and hyphens',
  })
  readonly username: string;

  @IsSwaggerString({ default: 'Trader@123', minLength: 6, maxLength: 100 })
  readonly password: string;

  @IsSwaggerString({ default: 'Nguyen Van A', minLength: 2, maxLength: 100 })
  readonly fullName: string;

  @IsSwaggerString({ default: 'trader01@example.com', maxLength: 150 }, false)
  @IsEmail()
  readonly email?: string;

  @IsSwaggerString({ default: '+84328111597', maxLength: 20 }, false)
  readonly phoneNumber?: string;
}
