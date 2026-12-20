import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';
import { ENV } from 'src/config/environment';

/**
 * Mã hóa / Giải mã Exchange API Key & Secret bằng AES-256-GCM (Authenticated Encryption).
 * Format lưu DB: `v1:<iv_hex>:<auth_tag_hex>:<ciphertext_hex>`
 * - Random 12-byte IV cho mỗi lần mã hóa (chống trùng ciphertext)
 * - 16-byte GCM AuthTag (phát hiện mọi chỉnh sửa trái phép trong DB)
 */
@Injectable()
export class CredentialCryptoService {
  private readonly ALGORITHM = 'aes-256-gcm';
  private readonly IV_BYTES = 12;
  private readonly VERSION = 'v1';

  private deriveKey(secretOverride?: string): Buffer {
    const raw = secretOverride || ENV.SECURITY.CREDENTIAL_ENCRYPTION_KEY;
    return crypto.createHash('sha256').update(raw, 'utf8').digest();
  }

  encrypt(plaintext: string, secretOverride?: string): string {
    const key = this.deriveKey(secretOverride);
    const iv = crypto.randomBytes(this.IV_BYTES);
    const cipher = crypto.createCipheriv(this.ALGORITHM, key, iv);

    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return [this.VERSION, iv.toString('hex'), authTag.toString('hex'), encrypted.toString('hex')].join(':');
  }

  decrypt(payload: string, secretOverride?: string): string {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== this.VERSION) {
      throw new Error('Định dạng dữ liệu mã hóa API Key không hợp lệ');
    }

    const [, ivHex, tagHex, ctHex] = parts;
    const key = this.deriveKey(secretOverride);
    const decipher = crypto.createDecipheriv(this.ALGORITHM, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));

    const decrypted = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  }

  maskApiKey(rawKey: string): string {
    const trimmed = rawKey.trim();
    if (trimmed.length <= 8) {
      return `${trimmed.slice(0, 2)}••••`;
    }
    return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
  }
}
