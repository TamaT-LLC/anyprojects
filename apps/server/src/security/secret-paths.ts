import { isAbsolute, join, relative, sep } from "node:path";

export const SECRET_PATH_DENIAL =
  "デーモンの認証情報を保護するため、control.key とデータディレクトリ内の secrets にはアクセスできません。";

// 本文や検索パターンには適用せず、パスの要素だけを判定する。
export function isControlKeyName(name: string): boolean {
  return name.toLowerCase() === "control.key";
}

export function isSecretRepositoryPath(path: string) {
  const parts = path.toLowerCase().split("/");
  return parts.some(
    (name, index) =>
      isControlKeyName(name) ||
      /^(?:\.env.*|\.git|\.ssh|\.aws|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|(?:.*[-_.])?(?:credentials?|private[-_]?key|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt|xml|conf))?|.*\.(?:key|pem|p12|pfx))$/.test(
        name,
      ) ||
      (name === "config" && parts[index - 1] === ".kube"),
  );
}

export function isWithinDirectory(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// dataDir/worktrees などは正当な検証対象なので、秘密ディレクトリとの重なりだけを拒否する。
export function overlapsDaemonSecrets(realRoot: string, realDataDir: string): boolean {
  const secrets = join(realDataDir, "secrets");
  return isWithinDirectory(realRoot, secrets) || isWithinDirectory(secrets, realRoot);
}
