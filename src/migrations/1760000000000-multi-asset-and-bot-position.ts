import { EntityNameConst } from 'src/constant/entity-name';
import { MigrationConst } from 'src/constant/migration';
import { CurrencyEnum, MarginModeEnum, MarketModeEnum, PositionSideEnum } from 'src/constant/trading.enum';
import { MigrationInterface, QueryRunner, Table, TableForeignKey, TableIndex } from 'typeorm';

export class MultiAssetAndBotPosition1760000000000 implements MigrationInterface {
  private botPositionTable = new Table({
    name: EntityNameConst.BOT_POSITION,
    columns: [
      MigrationConst.idPrimaryColumn,
      MigrationConst.createdAtColumn,
      MigrationConst.updatedAtColumn,
      MigrationConst.intColumn('bot_id'),
      MigrationConst.varcharColumn('symbol', { length: '20' }),
      MigrationConst.varcharColumn('market_mode', {
        length: '16',
        default: `'${MarketModeEnum.SPOT}'`,
      }),
      MigrationConst.varcharColumn('position_side', {
        length: '10',
        default: `'${PositionSideEnum.LONG}'`,
      }),
      MigrationConst.numericColumn('quantity', 28, 8, {
        default: "'0.00000000'",
      }),
      MigrationConst.numericColumn('avg_entry_price', 28, 8, {
        default: "'0.00000000'",
      }),
      {
        name: 'leverage',
        type: 'smallint',
        default: 1,
      },
      MigrationConst.varcharColumn('margin_mode', {
        length: '16',
        default: `'${MarginModeEnum.ISOLATED}'`,
      }),
      MigrationConst.numericColumn('isolated_margin', 28, 8, {
        default: "'0.00000000'",
      }),
      MigrationConst.numericColumn('liquidation_price', 28, 8, {
        isNullable: true,
      }),
      MigrationConst.numericColumn('unrealized_pnl', 28, 8, {
        default: "'0.00000000'",
      }),
    ],
  });

  private universeSnapshotTable = new Table({
    name: EntityNameConst.UNIVERSE_SNAPSHOT,
    columns: [
      {
        name: 'universe_name',
        type: 'varchar',
        length: '32',
        isPrimary: true,
      },
      {
        name: 'snapshot_date',
        type: 'date',
        isPrimary: true,
      },
      {
        name: 'market_mode',
        type: 'varchar',
        length: '16',
        isPrimary: true,
        default: `'${MarketModeEnum.SPOT}'`,
      },
      MigrationConst.jsonbColumn('symbols'),
      MigrationConst.numericColumn('min_adv', 28, 8, {
        default: "'1000000.00000000'",
      }),
      MigrationConst.createdAtColumn,
    ],
  });

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Mở khóa đa tài sản: chuyển account.currency từ ENUM -> varchar(20)
    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.ACCOUNT}"
        ALTER COLUMN "currency" DROP DEFAULT,
        ALTER COLUMN "currency" TYPE varchar(20) USING "currency"::text,
        ALTER COLUMN "currency" SET DEFAULT '${CurrencyEnum.USDT}';
    `);
    await queryRunner.query(`DROP TYPE IF EXISTS "account_currency_enum";`);

    // 2. Mở khóa đa tài sản: chuyển order.locked_currency từ ENUM -> varchar(20)
    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.ORDER}"
        ALTER COLUMN "locked_currency" TYPE varchar(20) USING "locked_currency"::text;
    `);
    await queryRunner.query(`DROP TYPE IF EXISTS "order_locked_currency_enum";`);

    // 3. Thêm các cột dự phòng cho Futures trên bảng order và bot_config
    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.ORDER}"
        ADD COLUMN IF NOT EXISTS "market_mode" varchar(16) NOT NULL DEFAULT '${MarketModeEnum.SPOT}',
        ADD COLUMN IF NOT EXISTS "position_side" varchar(10) NULL,
        ADD COLUMN IF NOT EXISTS "leverage" smallint NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS "reduce_only" boolean NOT NULL DEFAULT false;
    `);

    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.BOT_CONFIG}"
        ADD COLUMN IF NOT EXISTS "market_mode" varchar(16) NOT NULL DEFAULT '${MarketModeEnum.SPOT}',
        ADD COLUMN IF NOT EXISTS "leverage" smallint NOT NULL DEFAULT 1;
    `);

    // 4. Bổ sung PORTFOLIO_REBALANCE vào enum bot_config_bot_type_enum (idempotent)
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_type
          WHERE typname = 'bot_config_bot_type_enum'
        ) AND NOT EXISTS (
          SELECT 1
          FROM pg_enum e
          JOIN pg_type t ON e.enumtypid = t.oid
          WHERE t.typname = 'bot_config_bot_type_enum'
            AND e.enumlabel = 'PORTFOLIO_REBALANCE'
        ) THEN
          ALTER TYPE bot_config_bot_type_enum ADD VALUE 'PORTFOLIO_REBALANCE';
        END IF;
      END $$;
    `);

    // 5. Tạo bảng bot_position (cô lập vị thế theo từng bot + dự phòng Futures)
    await queryRunner.createTable(this.botPositionTable, true);

    await queryRunner.createIndex(
      EntityNameConst.BOT_POSITION,
      new TableIndex({
        name: 'IDX_bot_position_unique_key',
        columnNames: ['bot_id', 'symbol', 'market_mode', 'position_side'],
        isUnique: true,
      }),
    );

    await queryRunner.createIndex(
      EntityNameConst.BOT_POSITION,
      new TableIndex({
        name: 'IDX_bot_position_bot_id',
        columnNames: ['bot_id'],
      }),
    );

    await queryRunner.createForeignKey(
      EntityNameConst.BOT_POSITION,
      new TableForeignKey({
        name: 'FK_bot_position_bot_config',
        columnNames: ['bot_id'],
        referencedTableName: EntityNameConst.BOT_CONFIG,
        referencedColumnNames: ['id'],
        onDelete: 'CASCADE',
      }),
    );

    // 6. Tạo bảng universe_snapshot (lưu snapshot TOP10..TOP100, ALL hằng ngày)
    await queryRunner.createTable(this.universeSnapshotTable, true);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable(EntityNameConst.UNIVERSE_SNAPSHOT, true);
    await queryRunner.dropTable(EntityNameConst.BOT_POSITION, true);

    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.BOT_CONFIG}"
        DROP COLUMN IF EXISTS "leverage",
        DROP COLUMN IF EXISTS "market_mode";
    `);

    await queryRunner.query(`
      ALTER TABLE "${EntityNameConst.ORDER}"
        DROP COLUMN IF EXISTS "reduce_only",
        DROP COLUMN IF EXISTS "leverage",
        DROP COLUMN IF EXISTS "position_side",
        DROP COLUMN IF EXISTS "market_mode";
    `);
  }
}
