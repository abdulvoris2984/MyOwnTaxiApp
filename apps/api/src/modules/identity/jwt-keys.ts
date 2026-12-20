import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JwksResponse } from "@taxi/contracts";
import { exportJWK } from "jose";
import type { Logger } from "pino";
import type { Config } from "../../platform/config";

export type SigningKey = { kid: string; privateKey: KeyObject; publicKey: KeyObject };

/**
 * Набор ключей подписи access-токенов (ADR 0020).
 * - Подписываем ОДНИМ активным ключом (по умолчанию самым новым kid).
 * - Проверяем ЛЮБЫМ ключом из набора: так при ротации старые токены живут до своего exp.
 * - Наружу (JWKS) отдаём только публичные части: выпускать токены может только API.
 */
export class JwtKeyStore {
  private readonly byKid: Map<string, SigningKey>;
  readonly active: SigningKey;

  constructor(keys: SigningKey[], activeKid?: string | null) {
    if (keys.length === 0) throw new Error("Нет ни одного ключа подписи JWT");
    this.byKid = new Map(keys.map((k) => [k.kid, k]));
    const sorted = [...keys].sort((a, b) => a.kid.localeCompare(b.kid));
    const chosen = activeKid ? this.byKid.get(activeKid) : sorted[sorted.length - 1];
    if (!chosen) throw new Error(`JWT_ACTIVE_KID=${activeKid}: такого ключа нет в папке`);
    this.active = chosen;
  }

  get(kid: string): SigningKey | undefined {
    return this.byKid.get(kid);
  }

  get kids(): string[] {
    return [...this.byKid.keys()].sort();
  }

  async jwks(): Promise<JwksResponse> {
    const keys = await Promise.all(
      this.kids.map(async (kid) => {
        const key = this.byKid.get(kid) as SigningKey;
        const jwk = await exportJWK(key.publicKey);
        return { kty: jwk.kty ?? "OKP", crv: jwk.crv, x: jwk.x, kid, alg: "EdDSA", use: "sig" };
      }),
    );
    return { keys };
  }

  /** Ключ «на лету» — только для dev и тестов, если папка пуста (после перезапуска старые токены станут невалидны). */
  static ephemeral(kid = "ephemeral"): JwtKeyStore {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    return new JwtKeyStore([{ kid, privateKey, publicKey }]);
  }
}

/** Прочитать все <kid>.pem из папки. В production пустая папка — ошибка запуска (fail fast). */
export function loadJwtKeyStore(config: Pick<Config, "appEnv" | "auth">, log: Logger): JwtKeyStore {
  const dir = config.auth.keysDir;
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".pem")) : [];
  if (files.length === 0) {
    if (config.appEnv === "production") {
      throw new Error(`Нет ключей подписи JWT в ${dir} — создай их: npm run jwt:keys`);
    }
    log.warn({ dir }, "нет ключей JWT — использую временный ключ в памяти (выполни npm run jwt:keys)");
    return JwtKeyStore.ephemeral();
  }
  const keys = files.map((file) => {
    const kid = file.replace(/\.pem$/, "");
    const privateKey = createPrivateKey(readFileSync(join(dir, file)));
    if (privateKey.asymmetricKeyType !== "ed25519") {
      throw new Error(`${file}: ожидается ключ Ed25519, а это ${privateKey.asymmetricKeyType}`);
    }
    return { kid, privateKey, publicKey: createPublicKey(privateKey) };
  });
  const store = new JwtKeyStore(keys, config.auth.activeKid);
  log.info({ kids: store.kids, active: store.active.kid }, "ключи подписи JWT загружены");
  return store;
}
