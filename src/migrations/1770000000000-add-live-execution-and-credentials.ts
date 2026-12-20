import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLiveExecutionAndCredentials1770000000000 implements MigrationInterface {
  name = 'AddLiveExecutionAndCredentials1770000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Tạo bảng lưu trữ API Key mã hóa AES-256-GCM + Pre-Trade Risk Controls
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "exchange_credential" (
        "id" SERIAL NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "user_id" integer NOT NULL,
        "label" character varying(80) NOT NULL,
        "exchange" character varying(24) NOT NULL DEFAULT 'BINANCE',
        "environment" character varying(24) NOT NULL DEFAULT 'TESTNET',
        "api_key_masked" character varying(40) NOT NULL,
        "api_key_encrypted" text NOT NULL,
        "api_secret_encrypted" text NOT NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "max_order_notional_usdt" numeric(28,8) NOT NULL DEFAULT '1000.00000000',
        "kill_switch_enabled" boolean NOT NULL DEFAULT false,
        "last_verified_at" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_exchange_credential_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_exchange_credential_user" FOREIGN KEY ("user_id")
          REFERENCES "admin"("id") ON DELETE CASCADE
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_exchange_credential_user_env"
      ON "exchange_credential" ("user_id", "exchange", "environment");
    `);

    // 2. Bổ sung cột execution_mode & exchange metadata vào bảng order
    await queryRunner.query(`
      ALTER TABLE "order"
        ADD COLUMN IF NOT EXISTS "execution_mode" character varying(24) NOT NULL DEFAULT 'PAPER',
        ADD COLUMN IF NOT EXISTS "credential_id" integer,
        ADD COLUMN IF NOT EXISTS "exchange_order_id" character varying(64),
        ADD COLUMN IF NOT EXISTS "exchange_client_order_id" character varying(64),
        ADD COLUMN IF NOT EXISTS "average_fill_price" numeric(28,8);
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_order_execution_mode_status"
      ON "order" ("execution_mode", "status");
    `);

    // 3. Bổ sung cột execution_mode & exchange_trade_id vào bảng trade
    await queryRunner.query(`
      ALTER TABLE "trade"
        ADD COLUMN IF NOT EXISTS "execution_mode" character varying(24) NOT NULL DEFAULT 'PAPER',
        ADD COLUMN IF NOT EXISTS "exchange_trade_id" character varying(64),
        ADD COLUMN IF NOT EXISTS "fee_asset" character varying(20);
    `);

    // 4. Bổ sung execution_mode & credential_id vào bot_config và bot_position
    await queryRunner.query(`
      ALTER TABLE "bot_config"
        ADD COLUMN IF NOT EXISTS "execution_mode" character varying(24) NOT NULL DEFAULT 'PAPER',
        ADD COLUMN IF NOT EXISTS "credential_id" integer;
    `);

    await queryRunner.query(`
      ALTER TABLE "bot_position"
        ADD COLUMN IF NOT EXISTS "execution_mode" character varying(24) NOT NULL DEFAULT 'PAPER';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "bot_position" DROP COLUMN IF EXISTS "execution_mode";
    `);
    await queryRunner.query(`
      ALTER TABLE "bot_config"
        DROP COLUMN IF EXISTS "credential_id",
        DROP COLUMN IF EXISTS "execution_mode";
    `);
    await queryRunner.query(`
      ALTER TABLE "trade"
        DROP COLUMN IF EXISTS "fee_asset",
        DROP COLUMN IF EXISTS "exchange_trade_id",
        DROP COLUMN IF EXISTS "execution_mode";
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_order_execution_mode_status";
    `);
    await queryRunner.query(`
      ALTER TABLE "order"
        DROP COLUMN IF EXISTS "average_fill_price",
        DROP COLUMN IF EXISTS "exchange_client_order_id",
        DROP COLUMN IF EXISTS "exchange_order_id",
        DROP COLUMN IF EXISTS "credential_id",
        DROP COLUMN IF EXISTS "execution_mode";
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "IDX_exchange_credential_user_env";
    `);
    await queryRunner.query(`
      DROP TABLE IF EXISTS "exchange_credential";
    `);
  }
}
