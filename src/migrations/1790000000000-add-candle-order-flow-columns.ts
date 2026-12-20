import { EntityNameConst } from 'src/constant/entity-name';
import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCandleOrderFlowColumns1790000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.MARKET_CANDLE}"
        ADD COLUMN IF NOT EXISTS "quote_volume" numeric(28, 8) NOT NULL DEFAULT '0.00000000',
        ADD COLUMN IF NOT EXISTS "taker_buy_volume" numeric(28, 8) NOT NULL DEFAULT '0.00000000',
        ADD COLUMN IF NOT EXISTS "taker_buy_quote_volume" numeric(28, 8) NOT NULL DEFAULT '0.00000000';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.MARKET_CANDLE}"
        DROP COLUMN IF EXISTS "taker_buy_quote_volume",
        DROP COLUMN IF EXISTS "taker_buy_volume",
        DROP COLUMN IF EXISTS "quote_volume";
    `);
  }
}
