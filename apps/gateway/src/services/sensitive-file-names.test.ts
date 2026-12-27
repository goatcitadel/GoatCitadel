import { describe, expect, it } from "vitest";
import { isSensitiveFileName } from "./sensitive-file-names.js";

describe("isSensitiveFileName", () => {
  it.each<[string, string[]]>([
    [
      "environment files",
      [
        ".env",
        "apps/web/.env.local",
        "apps\\web\\.ENV.Production",
        ".env.staging",
        ".env-prod",
        "deploy/production.env",
        "docker.env",
        ".envrc",
        ".dev.vars",
      ],
    ],
    [
      "sign-in files of tools",
      [".npmrc", ".pypirc", ".netrc", "_netrc", ".pgpass", ".git-credentials", "www/.htpasswd"],
    ],
    [
      "private keys",
      [
        "keys/id_rsa",
        "keys/id_ecdsa",
        "keys/id_ed25519_work",
        "certs/server.pem",
        "certs/server.KEY",
        "certs/example.com.key",
        "android/release.keystore",
      ],
    ],
    ["Terraform's values and state", ["terraform.tfvars", "prod.auto.tfvars.json", "infra/terraform.tfstate"]],
    [
      "data that is named for what it holds",
      [
        "config/secrets.yml",
        "k8s/secret.yaml",
        "secrets.production.json",
        "credentials.json",
        "credentials-prod.json",
        "google_credentials.json",
        "credentials.toml",
        "service-account.json",
        "serviceAccountKey.json",
        "client_secret_123.apps.example.com.json",
      ],
    ],
    [
      "copies of such files",
      [".env.bak", "prod.env.old", "id_rsa.bak", "server.key.bak", "terraform.tfstate.backup", "secrets.yml~"],
    ],
    ["all of a folder for keys and sign-ins", [".aws/credentials", "deploy/.ssh/config", ".docker/config.json"]],
  ])("withholds %s", (_kind, paths) => {
    expect(paths.filter((path) => !isSensitiveFileName(path))).toEqual([]);
  });

  it.each<[string, string[]]>([
    [
      "code",
      [
        "src/environment.ts",
        "src/vite-env.d.ts",
        "src/keys.ts",
        "keyboard.key.ts",
        "src/secrets.ts",
        "src/credentials.py",
      ],
    ],
    [
      "examples, which show the names of the values only",
      [
        ".env.example",
        ".env.sample",
        ".env.template",
        ".env.staging.example",
        "example.env",
        "terraform.tfvars.example",
        "credentials.example.json",
      ],
    ],
    ["public keys", ["keys/id_rsa.pub"]],
    [
      "names that only sound like it",
      [
        ".github/secret_scanning.yml",
        "charts/serviceaccount.yaml",
        "docs/ssh.md",
        "docker/Dockerfile",
        "package.json",
        "",
      ],
    ],
  ])("lets through %s", (_kind, paths) => {
    expect(paths.filter(isSensitiveFileName)).toEqual([]);
  });
});
