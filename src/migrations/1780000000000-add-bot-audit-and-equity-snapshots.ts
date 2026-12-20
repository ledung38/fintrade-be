import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddBotAuditAndEquitySnapshots1780000000000 implements MigrationInterface {
  name = 'AddBotAuditAndEquitySnapshots1780000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Gắn bot_id lên order và trade (Source of Truth để truy vết & Self-Audit profit của Bot)
    await queryRunner.query(`
      ALTER TABLE "order"
        ADD COLUMN IF NOT EXISTS "bot_id" integer;
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_order_bot_id_created"
      ON "order" ("bot_id", "created_at");
    `);

    await queryRunner.query(`
      ALTER TABLE "trade"
        ADD COLUMN IF NOT EXISTS "bot_id" integer;
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_trade_bot_id_created"
      ON "trade" ("bot_id", "created_at");
    `);

    // 2. Bảng Read Model cho Chart Profit / Equity Curve của từng Bot
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "bot_equity_snapshot" (
        "id" SERIAL NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "bot_id" integer NOT NULL,
        "user_id" integer NOT NULL,
        "execution_mode" character varying(24) NOT NULL DEFAULT 'PAPER',
        "snapshot_time" bigint NOT NULL,
        "initial_capital_usdt" numeric(28,8) NOT NULL,
        "equity_usdt" numeric(28,8) NOT NULL,
        "realized_pnl" numeric(28,8) NOT NULL DEFAULT '0.00000000',
        "unrealized_pnl" numeric(28,8) NOT NULL DEFAULT '0.00000000',
        "total_pnl" numeric(28,8) NOT NULL DEFAULT '0.00000000',
        "roi_pct" numeric(18,6) NOT NULL DEFAULT '0.000000',
        "trigger_source" character varying(24) NOT NULL DEFAULT 'CRON',
        CONSTRAINT "PK_bot_equity_snapshot_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_bot_equity_snapshot_bot" FOREIGN KEY ("bot_id")
          REFERENCES "bot_config"("id") ON DELETE CASCADE
      );
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bot_equity_snapshot_bot_time"
      ON "bot_equity_snapshot" ("bot_id", "snapshot_time");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bot_equity_snapshot_user_time"
      ON "bot_equity_snapshot" ("user_id", "snapshot_time");
    `);

    // 3. Bảng Read Model cho Personal Equity Curve (tách riêng PAPER vs LIVE/TESTNET)
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "portfolio_equity_snapshot" (
        "id" SERIAL NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "user_id" integer NOT NULL,
        "execution_mode" character varying(24) NOT NULL DEFAULT 'PAPER',
        "credential_id" integer,
        "snapshot_time" bigint NOT NULL,
        "total_equity_usdt" numeric(28,8) NOT NULL,
        "net_deposits_usdt" numeric(28,8) NOT NULL DEFAULT '0.00000000',
        "total_pnl_usdt" numeric(28,8) NOT NULL DEFAULT '0.00000000',
        "roi_pct" numeric(18,6) NOT NULL DEFAULT '0.000000',
        CONSTRAINT "PK_portfolio_equity_snapshot_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_portfolio_equity_snapshot_user" FOREIGN KEY ("user_id")
          REFERENCES "admin"("id") ON DELETE CASCADE
      );
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_portfolio_equity_user_mode_time"
      ON "portfolio_equity_snapshot" ("user_id", "execution_mode", "snapshot_time");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "portfolio_equity_snapshot";`);
    await queryRunner.query(`DROP TABLE IF EXISTS "bot_equity_snapshot";`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_trade_bot_id_created";`);
    await queryRunner.query(`ALTER TABLE "trade" DROP COLUMN IF EXISTS "bot_id";`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_order_bot_id_created";`);
    await queryRunner.query(`ALTER TABLE "order" DROP COLUMN IF EXISTS "bot_id";`);
  }
}
