import { describe, expect, test } from "bun:test";
import { logger, onLog } from "../src/log";
import { redact } from "../src/security/redact";

describe("expanded secret redaction and global log sanitization (Phase 3)", () => {
  test("redacts PEM private keys, DB/Redis URIs, Discord/Slack webhooks, and hyphenated/dotted config secrets", () => {
    const sample = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretline123456\n-----END RSA PRIVATE KEY-----",
      "mysql://mcuser:SuperDbPass99@10.0.0.12:3306/luckperms",
      "jdbc:mariadb://admin:MariaSecret42@db.internal:3306/survival",
      "redis://:RedisPass123!@10.0.0.13:6379/0",
      "https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz1234567890",
      "https://hooks.slack.com/services/example_only/invalid_webhook_for_redaction",
      'forwarding-secret = "vel-forward-secret-998877"',
      "rcon.password=RconSecretValue123",
      '{"forwarding-secret":"vel-json-secret-1122","ptla":"ptla_ABCDEFGHIJKLMNOPQRSTUVWXYZ"}',
    ].join("\n");

    const out = redact(sample);
    for (const secret of [
      "MIIEowIBAAKCAQEAsecretline123456",
      "SuperDbPass99",
      "MariaSecret42",
      "RedisPass123!",
      "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890",
      "example_only/invalid_webhook_for_redaction",
      "vel-forward-secret-998877",
      "RconSecretValue123",
      "vel-json-secret-1122",
      "ptla_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("[redacted-private-key]");
    expect(out).toContain("https://hooks.slack.com/services/[redacted]");
    expect(out).toContain("mysql://mcuser:[redacted]@10.0.0.12:3306/luckperms");
    expect(out).toContain("redis://:[redacted]@10.0.0.13:6379/0");
  });

  test("preserves UUIDs and ordinary Unix pwd=/home/container lines", () => {
    const line =
      "server uuid a1b2c3d4-e5f6-4789-9abc-def012345678 booted at pwd=/home/container with 32hex 0123456789abcdef0123456789abcdef";
    expect(redact(line)).toBe(line);
  });

  test("stays linear (no ReDoS) on 100 KB adversarial repeated-prefix text", () => {
    const adversarial = "a_token_prefix_".repeat(8000) + " tail";
    const t0 = performance.now();
    const out = redact(adversarial);
    const elapsedMs = performance.now() - t0;
    expect(out).toBe(adversarial);
    expect(elapsedMs).toBeLessThan(100);
  });

  test("structured diagnostics mask short and escaped secrets and preserve ordinary fields", () => {
    const captured: string[] = [];
    const unsub = onLog((line) => captured.push(line));
    try {
      logger.info("checking configuration", {
        nested: { password: 'sample-"quoted"', apiKey: "tiny", count: 3 },
        detail: "server ready\npassword=sample-value",
      });
    } finally {
      unsub();
    }
    expect(JSON.parse(captured[0])).toMatchObject({
      nested: { password: "[redacted]", apiKey: "[redacted]", count: 3 },
      detail: "server ready\npassword=[redacted]",
    });
  });

  test("logger sanitizes emitted log lines before listeners and stdout", () => {
    const captured: string[] = [];
    const unsub = onLog((line) => captured.push(line));
    try {
      logger.info("connecting backend", {
        uri: "postgresql://op:VerySecretPgPass@db.local:5432/app",
        token: "sk-proj1234567890abcdefghij",
      });
    } finally {
      unsub();
    }
    expect(captured).toHaveLength(1);
    expect(captured[0]).not.toContain("VerySecretPgPass");
    expect(captured[0]).not.toContain("sk-proj1234567890abcdefghij");
    expect(captured[0]).toContain("[redacted]");
  });
});
