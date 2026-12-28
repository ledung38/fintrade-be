import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFuturesLedgerEnumValues1810000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ledger_entry_reference_type_enum') THEN
          ALTER TYPE "ledger_entry_reference_type_enum" ADD VALUE IF NOT EXISTS 'MARGIN_LOCK';
          ALTER TYPE "ledger_entry_reference_type_enum" ADD VALUE IF NOT EXISTS 'MARGIN_UNLOCK';
          ALTER TYPE "ledger_entry_reference_type_enum" ADD VALUE IF NOT EXISTS 'FUTURES_PNL_SETTLEMENT';
          ALTER TYPE "ledger_entry_reference_type_enum" ADD VALUE IF NOT EXISTS 'FUNDING_FEE';
          ALTER TYPE "ledger_entry_reference_type_enum" ADD VALUE IF NOT EXISTS 'LIQUIDATION';
        END IF;
      END
      $$;
    `);
  }

  public async down(): Promise<void> {
    // PostgreSQL does not support dropping enum values safely without rebuilding the type.
  }
}
