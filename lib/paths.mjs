// Dynamic tool path resolution (env -> latestVersionDir -> candidates -> PATH).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export const TEAM_ROOT = resolve(import.meta.dirname, '..');

function expandEnv(p) {
  return String(p ?? '').replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? `%${k}%`);
}

function parseSemverParts(v) {
  const [core, ...preParts] = String(v ?? '').split('-');
  const nums = core.split('.').map(n => (/^\d+$/.test(n) ? Number.parseInt(n, 10) : -1));
  const pre = preParts.join('-');
  return { nums, pre };
}

function compareSemverDesc(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const da = i < pa.nums.length ? pa.nums[i] : 0;
    const db = i < pb.nums.length ? pb.nums[i] : 0;
    if (da !== db) return db - da;
  }
  if (!pa.pre && pb.pre) return -1;
  if (pa.pre && !pb.pre) return 1;
  return b.localeCompare(a);
}

function isRegularFile(p) {
  if (!p || !existsSync(p)) return false;
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

let cachedConfigPath = null;
let cachedConfigMtimeMs = null;
let cachedConfigSize = null;
let cachedPaths = null;

export function loadPathsConfig() {
  const envOverride = String(process.env.MY_AI_TEAM_PATHS_CONFIG ?? '').trim();
  const configPath = envOverride ? resolve(expandEnv(envOverride)) : join(TEAM_ROOT, 'config', 'paths.json');
  const st = statSync(configPath);
  if (
    !cachedPaths ||
    cachedConfigPath !== configPath ||
    cachedConfigMtimeMs !== st.mtimeMs ||
    cachedConfigSize !== st.size
  ) {
    cachedPaths = JSON.parse(readFileSync(configPath, 'utf8'));
    cachedConfigPath = configPath;
    cachedConfigMtimeMs = st.mtimeMs;
    cachedConfigSize = st.size;
  }
  return cachedPaths;
}

export function resolveToolPath(name) {
  const cfg = loadPathsConfig()[name];
  if (!cfg) return null;

  if (cfg.env && Object.prototype.hasOwnProperty.call(process.env, cfg.env)) {
    const rawStr = String(process.env[cfg.env] ?? '');
    if (rawStr.length > 0) {
      const trimmed = rawStr.trim();
      if (!trimmed) return null;
      const envPath = expandEnv(trimmed);
      return isRegularFile(envPath) ? resolve(envPath) : null;
    }
  }

  if (cfg.latestVersionDir) {
    const parent = expandEnv(cfg.latestVersionDir.parent);
    if (existsSync(parent)) {
      try {
        const dirs = readdirSync(parent, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => d.name)
          .sort(compareSemverDesc);
        for (const d of dirs) {
          const candidate = join(parent, d, cfg.latestVersionDir.suffix);
          if (isRegularFile(candidate)) return resolve(candidate);
        }
      } catch {}
    }
  }

  for (const raw of cfg.candidates ?? []) {
    const candidate = expandEnv(raw);
    if (isRegularFile(candidate)) return resolve(candidate);
  }

  if (cfg.which) {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const whichArg = process.platform === 'win32' ? cfg.which : String(cfg.which).replace(/\.exe$/i, '');
    const res = spawnSync(cmd, [whichArg], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (res.status === 0 && res.stdout) {
      const hits = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(s => s && isRegularFile(s));
      const preferred = process.platform === 'win32'
        ? (hits.find(s => /\.exe$/i.test(s)) ?? hits[0])
        : hits[0];
      if (preferred) return resolve(preferred);
    }
  }

  return null;
}
