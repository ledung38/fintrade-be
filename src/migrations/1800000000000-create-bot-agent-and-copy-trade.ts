import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateBotAgentAndCopyTrade1800000000000 implements MigrationInterface {
  name = 'CreateBotAgentAndCopyTrade1800000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Bảng bot_agent: thực thể Bot/Agent độc lập chứa artifact .py + .json, kết quả Simulation Gate & Model NAV
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "bot_agent" (
        "id" SERIAL NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "code" character varying(80) NOT NULL,
        "name" character varying(120) NOT NULL,
        "description" text,
        "creator_user_id" integer NOT NULL,
        "status" character varying(24) NOT NULL DEFAULT 'DRAFT',
        "visibility" character varying(16) NOT NULL DEFAULT 'PUBLIC',
        "mode" character varying(24) NOT NULL DEFAULT 'SPOT_LONG_ONLY',
        "universe" character varying(20) NOT NULL DEFAULT 'TOP30',
        "candle_interval" character varying(10) NOT NULL DEFAULT '1h',
        "max_weight" numeric(10,6) NOT NULL DEFAULT '0.400000',
        "barrier_timeout_sec" numeric(8,2) NOT NULL DEFAULT '3.00',
        "min_bars_required" integer NOT NULL DEFAULT 200,
        "requires_derivatives" boolean NOT NULL DEFAULT false,
        "version" integer NOT NULL DEFAULT 1,
        "config_json" jsonb NOT NULL,
        "source_files" jsonb NOT NULL,
        "artifact_sha256" character varying(64) NOT NULL,
        "simulation_report" jsonb,
        "simulated_at" TIMESTAMP WITH TIME ZONE,
        "model_nav" numeric(28,8) NOT NULL DEFAULT '100.00000000',
        "model_positions" jsonb NOT NULL DEFAULT '{"cashUsdt":"100.00000000","holdings":{}}'::jsonb,
        "live_roi_pct" numeric(18,6) NOT NULL DEFAULT '0.000000',
        "live_max_drawdown_pct" numeric(18,6) NOT NULL DEFAULT '0.000000',
        "live_peak_nav" numeric(28,8) NOT NULL DEFAULT '100.00000000',
        "active_copiers_count" integer NOT NULL DEFAULT 0,
        CONSTRAINT "PK_bot_agent_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_bot_agent_code" UNIQUE ("code"),
        CONSTRAINT "FK_bot_agent_creator" FOREIGN KEY ("creator_user_id")
          REFERENCES "admin"("id") ON DELETE CASCADE
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bot_agent_status_visibility"
      ON "bot_agent" ("status", "visibility");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bot_agent_creator_status"
      ON "bot_agent" ("creator_user_id", "status");
    `);

    // 2. Bảng bot_agent_equity_snapshot: chuỗi thời gian Live Model NAV / ROI% / Drawdown% cho chợ Bot (/bots)
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "bot_agent_equity_snapshot" (
        "id" SERIAL NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "bot_agent_id" integer NOT NULL,
        "snapshot_time" bigint NOT NULL,
        "nav" numeric(28,8) NOT NULL DEFAULT '100.00000000',
        "roi_pct" numeric(18,6) NOT NULL DEFAULT '0.000000',
        "drawdown_pct" numeric(18,6) NOT NULL DEFAULT '0.000000',
        "trigger_source" character varying(24) NOT NULL DEFAULT 'CRON',
        CONSTRAINT "PK_bot_agent_equity_snapshot_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_bot_agent_equity_snapshot_agent" FOREIGN KEY ("bot_agent_id")
          REFERENCES "bot_agent"("id") ON DELETE CASCADE
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bot_agent_equity_snapshot_agent_time"
      ON "bot_agent_equity_snapshot" ("bot_agent_id", "snapshot_time");
    `);

    // 3. Liên kết bot_config (BotSubscription / phiên copy của User) với bot_agent + vốn cấp ròng cho TWR
    await queryRunner.query(`
      ALTER TABLE "bot_config"
        ADD COLUMN IF NOT EXISTS "bot_agent_id" integer,
        ADD COLUMN IF NOT EXISTS "net_capital_usdt" numeric(28,8);
    `);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'FK_bot_config_bot_agent'
        ) THEN
          ALTER TABLE "bot_config"
            ADD CONSTRAINT "FK_bot_config_bot_agent"
            FOREIGN KEY ("bot_agent_id") REFERENCES "bot_agent"("id") ON DELETE SET NULL;
        END IF;
      END $$;
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_bot_config_agent_active"
      ON "bot_config" ("bot_agent_id", "is_active");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_bot_config_agent_active";`);
    await queryRunner.query(`ALTER TABLE "bot_config" DROP CONSTRAINT IF EXISTS "FK_bot_config_bot_agent";`);
    await queryRunner.query(`
      ALTER TABLE "bot_config"
        DROP COLUMN IF EXISTS "net_capital_usdt",
        DROP COLUMN IF EXISTS "bot_agent_id";
    `);
    await queryRunner.query(`DROP TABLE IF EXISTS "bot_agent_equity_snapshot";`);
    await queryRunner.query(`DROP TABLE IF EXISTS "bot_agent";`);
  }
}
