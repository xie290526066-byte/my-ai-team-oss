// V3.1 deterministic supervisor, write-mode safety primitives, lease hygiene, and quarantine diffing.
// Zero external npm dependencies.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSupervisorSchema } from './db.mjs';
import {
  AGY_READONLY_MCP_ALLOW,
  queryProcessStartTimeMsSync,
  readAgyGlobalPermissions
} from './cli-runner.mjs';
import { resolveToolPath } from './paths.mjs';
import { isPrivatePath } from './private-path.mjs';

const MAX_SYMLINK_HOPS = 16;
const EMPTY_PATCH_SHA256 = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

export const AGY_MUTATING_MCP_DENY = Object.freeze([
  'mcp(codex_bridge/*)',
  'mcp(work_memory/memory_capture)',
  'mcp(work_memory/memory_grant_consume)',
  'mcp(work_memory/memory_grant_revoke)',
  'mcp(work_memory/memory_propose)',
  'mcp(work_memory/memory_revert)'
]);

export const AGY_DANGEROUS_COMMAND_DENY = Object.freeze([
  'command(rm *)',
  'command(del *)',
  'command(erase *)',
  'command(rmdir *)',
  'command(format *)',
  'command(powershell *)',
  'command(pwsh *)',
  'command(cmd *)',
  'command(git push *)',
  'command(git reset *)',
  'command(git clean *)',
  'command(gh *)',
  'command(curl *)',
  'command(wget *)'
]);

export const STRICT_READONLY_COMMANDS = Object.freeze([
  'gcloud billing budgets list',
  'gcloud projects list',
  'agy -p /quota',
  'agy -p /credits'
]);

export const ACTIVE_LEASE_STATUSES = Object.freeze(
  new Set(['active', 'starting', 'running', 'verifying'])
);

export const INACTIVE_LEASE_STATUSES = Object.freeze(
  new Set([
    'lost',
    'dispatch_lost',
    'liveness_unknown',
    'exited_unverified',
    'completed',
    'quota_exhausted',
    'failed',
    'cancelled',
    'aborted',
    'expired',
    'expired_dead_pid',
    'released',
    'quarantined',
    'paused_quota',
    'paused_human',
    'blocked'
  ])
);

const EXCLUDED_EXTERNAL_STATES = new Set(['quota_exhausted', 'dispatch_lost', 'cancelled']);

const KNOWN_MEMBER_ALIASES = new Map([
  ['codex-high', 'codex-cli'],
  ['codex-cli', 'codex-cli'],
  ['codex', 'codex-cli'],
  ['agy-opus', 'opus'],
  ['opus', 'opus'],
  ['agy-neon', 'neon'],
  ['neon', 'neon'],
  ['agy-carbon', 'carbon'],
  ['carbon', 'carbon'],
  ['agy-hydrogen', 'hydrogen'],
  ['hydrogen', 'hydrogen'],
  ['grok-main', 'grok'],
  ['grok-fast', 'grok'],
  ['grok', 'grok'],
  ['cursor-fable', 'fable'],
  ['cursor-fable-high', 'fable'],
  ['cursor-fable-low', 'fable'],
  ['fable', 'fable']
]);

function normalizeMemberKey(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (KNOWN_MEMBER_ALIASES.has(s)) return KNOWN_MEMBER_ALIASES.get(s);
  if (/(?:^|[-_.])opus(?:$|[-_.0-9])/.test(s) || /^claude[-_]opus/.test(s)) return 'opus';
  if (/(?:^|[-_.])fable(?:$|[-_.0-9])/.test(s) || /cursor[_-]fable/.test(s)) return 'fable';
  return s;
}

function makeCodedError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function stripDevicePrefix(p) {
  if (/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(p)) {
    return '\\\\' + p.slice(8);
  }
  if (/^[\\/]{2}[?.][\\/]/.test(p)) {
    return p.slice(4);
  }
  return p;
}

function hasNtfsAdsColon(p) {
  const s = String(p ?? '');
  if (/^[A-Za-z]:[\\/]/.test(s)) {
    return s.indexOf(':', 2) !== -1;
  }
  const uncMatch = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.exec(s);
  if (uncMatch) {
    return s.indexOf(':', uncMatch[0].length) !== -1;
  }
  return s.indexOf(':') !== -1;
}

function stripNtfsTrailingDotsSpaces(pathStr) {
  const parts = String(pathStr ?? '').split(/([\\/]+)/);
  return parts
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      if (!seg || seg === '.' || seg === '..' || /^[A-Za-z]:$/.test(seg)) return seg;
      return seg.replace(/[. ]+$/, '');
    })
    .join('');
}

function normalizeCanonicalForm(reconstructed) {
  let p = stripDevicePrefix(String(reconstructed ?? ''));
  if (process.platform === 'win32') {
    p = stripNtfsTrailingDotsSpaces(p);
  }
  // Preserve drive root C:\, POSIX /, and UNC \\server\share
  const uncRootMatch = /^\\\\[^\\]+\\[^\\]+\\?$/.exec(p);
  if (/^[A-Za-z]:[\\/]?$/.test(p)) {
    p = `${p[0]}:\\`;
  } else if (uncRootMatch) {
    p = p.replace(/[\\/]+$/, '');
  } else if (p !== '/' && p !== '\\') {
    p = p.replace(/[\\/]+$/, '');
  }
  if (process.platform === 'win32') {
    p = p.toLowerCase();
  }
  return p;
}

function _canonSingle(targetPath, cwd = undefined, { precheckRoot = undefined } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw makeCodedError('INVALID_PATH', 'targetPath must be a non-empty string');
  }
  const raw = targetPath;
  if (raw.includes('\0') || /[\x00-\x1f]/.test(raw)) {
    throw makeCodedError('INVALID_PATH', 'NUL or control character in path');
  }

  const trimmed = raw.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw makeCodedError('INVALID_PATH', `URI scheme not permitted in filesystem canon: ${trimmed}`);
  }
  if (/^[\\/]\?\?(?:[\\/]|$)/.test(trimmed)) {
    throw makeCodedError('INVALID_PATH', `NT object namespace path not permitted: ${targetPath}`);
  }
  const hadDevicePrefix = /^[\\/]{2}[?.](?:[\\/]|$)/.test(trimmed);
  let p = stripDevicePrefix(trimmed);
  if (hadDevicePrefix && /^[\\/]*UNC(?:[\\/]|$)/i.test(trimmed.slice(4))) {
    if (!/^\\\\[^\\/]+[\\/][^\\/]+/.test(p)) {
      throw makeCodedError('INVALID_PATH', `incomplete or malformed UNC device path: ${targetPath}`);
    }
  }

  if (/^[A-Za-z]:(?![\\/])/.test(p)) {
    throw makeCodedError('INVALID_PATH', `drive-relative path not supported: ${p}`);
  }
  if (hasNtfsAdsColon(p)) {
    throw makeCodedError('INVALID_PATH', `NTFS ADS stream forbidden: ${p}`);
  }
  if (isPrivatePath(raw, { checkFilesystem: false }) || isPrivatePath(p, { checkFilesystem: false })) {
    throw makeCodedError('PRIVATE_PATH_BLOCKED', `private path blocked: ${targetPath}`);
  }

  const isDriveAbs = /^[A-Za-z]:[\\/]/.test(p);
  const isUncAbs = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(p);
  const isPosixAbs = process.platform !== 'win32' && p.startsWith('/');
  const isRooted = isDriveAbs || isUncAbs || isPosixAbs;
  if (hadDevicePrefix && !isRooted) {
    throw makeCodedError('INVALID_PATH', `unsupported device path: ${targetPath}`);
  }

  let canonCwd = null;
  let resolved;
  if (cwd !== undefined && cwd !== null && String(cwd).trim() !== '') {
    canonCwd = _canonSingle(String(cwd), undefined);
    resolved = isRooted ? resolve(p) : resolve(canonCwd, p);
  } else {
    if (!isRooted) {
      throw makeCodedError('INVALID_PATH', `cwd is required for relative path: ${targetPath}`);
    }
    resolved = resolve(p);
  }

  if (isUncAbs && precheckRoot !== undefined && precheckRoot !== null && String(precheckRoot).trim() !== '') {
    const canonRootPrecheck = (canonCwd !== null && String(precheckRoot) === String(cwd))
      ? canonCwd
      : _canonSingle(String(precheckRoot), undefined);
    if (!/^[\\/]{2}/.test(canonRootPrecheck)) {
      throw makeCodedError('ROOT_ESCAPE', `path ${normalizeCanonicalForm(resolved)} resolves outside allowed root ${canonRootPrecheck}`);
    }
  }

  let cursor = resolved;
  let missing = [];
  let hops = 0;
  let realAncestor = null;

  while (true) {
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw makeCodedError('SYMLINK_LOOP', `symlink loop resolving ${targetPath}`);
      }
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const parent = dirname(cursor);
        if (parent === cursor) {
          throw makeCodedError('INVALID_DRIVE_ROOT', `missing filesystem root ${cursor}`);
        }
        missing.unshift(basename(cursor));
        cursor = parent;
        continue;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      try {
        realAncestor = stripDevicePrefix(realpathSync.native(cursor));
      } catch (err) {
        if (err?.code === 'ELOOP') {
          throw makeCodedError('SYMLINK_LOOP', `symlink loop resolving ${targetPath}`);
        }
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          if (++hops > MAX_SYMLINK_HOPS) {
            throw makeCodedError('SYMLINK_LOOP', `too many symlink hops resolving ${targetPath}`);
          }
          const linkTarget = readlinkSync(cursor);
          const nextTarget = resolve(dirname(cursor), linkTarget);
          if (isPrivatePath(nextTarget, { checkFilesystem: false })) {
            throw makeCodedError('PRIVATE_PATH_BLOCKED', `symlink target points to private path: ${nextTarget}`);
          }
          cursor = missing.length ? join(nextTarget, ...missing) : nextTarget;
          missing = [];
          continue;
        }
        throw err;
      }
      break;
    }

    try {
      realAncestor = stripDevicePrefix(realpathSync.native(cursor));
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw makeCodedError('SYMLINK_LOOP', `symlink loop resolving ${targetPath}`);
      }
      throw err;
    }
    break;
  }

  const reconstructed = missing.length ? join(realAncestor, ...missing) : realAncestor;
  if (isPrivatePath(reconstructed, { checkFilesystem: true })) {
    throw makeCodedError('PRIVATE_PATH_BLOCKED', `resolved path is private: ${reconstructed}`);
  }
  return normalizeCanonicalForm(reconstructed);
}

export function within(rootCanon, childCanon) {
  const r = normalizeCanonicalForm(String(rootCanon ?? ''));
  const c = normalizeCanonicalForm(String(childCanon ?? ''));
  if (!r || !c) return false;
  if (c === r) return true;
  const prefix = r.endsWith(sep) || r.endsWith('/') || r.endsWith('\\') ? r : `${r}${sep}`;
  return c.startsWith(prefix);
}

export function overlaps(aCanon, bCanon) {
  return within(aCanon, bCanon) || within(bCanon, aCanon);
}

export function canon(targetPath, cwd = undefined, { root = cwd } = {}) {
  const norm = _canonSingle(targetPath, cwd, { precheckRoot: root });
  if (root !== undefined && root !== null && String(root).trim() !== '') {
    const canonRoot = _canonSingle(String(root), undefined);
    if (!within(canonRoot, norm)) {
      throw makeCodedError('ROOT_ESCAPE', `path ${norm} resolves outside allowed root ${canonRoot}`);
    }
  }
  return norm;
}

const SHELL_META_RE = /[%*?;&|><`$(){}[\]^\0\r\n\v\f]/;
const SAFE_COMMAND_ALLOWLIST = new Set(['git', 'node']);
const SAFE_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show']);
const DANGEROUS_GIT_FLAG_RE = /^(?:-c|-C|--exec-path|--git-dir|--work-tree|--upload-pack|--ext-diff|--output|--no-index|--config-env)(?:=|$)/i;
const DANGEROUS_NODE_FLAG_RE = /^(?:-e|--eval|-p|--print|--import|--require|-r|--loader|--experimental-[^=]+|-c|--check|-i|--interactive|--input-type|--no-warnings|--env-file|--run|--inspect|--inspect-brk|--inspect-port|--watch|--watch-path)(?:=|$)/i;

function tokenizeCommandPrefix(p) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === ' ') {
      if (inToken) {
        if (!cur) {
          throw new Error(`Unsafe empty quoted token in command prefix: ${p}`);
        }
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (quote) {
    throw new Error(`Unsafe unclosed quote in command prefix: ${p}`);
  }
  if (inToken) {
    if (!cur) {
      throw new Error(`Unsafe empty quoted token in command prefix: ${p}`);
    }
    tokens.push(cur);
  }
  return tokens;
}

function isSafeNodeScriptArg(arg, { allowDirectory = false } = {}) {
  if (typeof arg !== 'string' || !arg || arg.startsWith('-')) return false;
  if (/^[\\/]{2}/.test(arg)) return false;
  if (arg !== arg.replace(/[. ]+$/, '')) return false;
  if (hasNtfsAdsColon(arg) || isPrivatePath(arg, { checkFilesystem: false })) return false;
  if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(arg)) return false;
  if (/\.(?:mjs|js|cjs)$/i.test(arg)) return true;
  if (allowDirectory) {
    // Allow directory/path targets (no non-JS file extension like .bat/.cmd/.ps1)
    const base = arg.replace(/^.*[\\/]/, '');
    return Boolean(base) && base !== '.' && !/\.[A-Za-z0-9]+$/.test(base);
  }
  return false;
}

function validateSafeCommandPrefix(rawPrefix) {
  const raw = String(rawPrefix ?? '');
  if (SHELL_META_RE.test(raw)) {
    throw new Error(`Unsafe shell metacharacter in command prefix: ${raw}`);
  }
  const p = raw.trim().replace(/\s+/g, ' ');
  if (!p) {
    throw new Error('Unsafe empty command prefix is not allowed');
  }
  const tokens = tokenizeCommandPrefix(p);
  if (tokens.length === 0) {
    throw new Error('Unsafe empty command prefix is not allowed');
  }

  const exeToken = tokens[0];
  if (exeToken !== exeToken.replace(/[. ]+$/, '')) {
    throw new Error(`Unsafe command prefix rejected: ${p}`);
  }
  if (/^[\\/]{2}/.test(exeToken)) {
    throw new Error(`Unsafe UNC command path rejected: ${p}`);
  }
  const isDriveRooted = /^[A-Za-z]:[\\/]/.test(exeToken);
  if (/[\\/]/.test(exeToken) && !isDriveRooted) {
    throw new Error(`Unsafe relative command path rejected: ${p}`);
  }
  if (isDriveRooted) {
    if (hasNtfsAdsColon(exeToken.slice(2)) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(exeToken)) {
      throw new Error(`Unsafe command prefix rejected: ${p}`);
    }
    if (isPrivatePath(exeToken, { checkFilesystem: false })) {
      throw new Error(`Unsafe private command path rejected: ${p}`);
    }
  } else if (hasNtfsAdsColon(exeToken)) {
    throw new Error(`Unsafe command prefix rejected: ${p}`);
  }

  const rawBase = exeToken.replace(/^.*[\\/]/, '');
  if (!rawBase || rawBase !== rawBase.replace(/[. ]+$/, '')) {
    throw new Error(`Unsafe command prefix rejected: ${p}`);
  }
  const lowerBase = rawBase.toLowerCase();
  if (isDriveRooted && !lowerBase.endsWith('.exe')) {
    throw new Error(`Unsafe extensionless drive-rooted command path rejected: ${p}`);
  }
  // Allow ONLY exact bare name or .exe (reject .bat, .cmd, .ps1, .com, etc.)
  const cmd = lowerBase.endsWith('.exe') ? lowerBase.slice(0, -4) : lowerBase;
  const args = tokens.slice(1);

  if (!SAFE_COMMAND_ALLOWLIST.has(cmd)) {
    throw new Error(`Unsafe command prefix rejected: ${p}`);
  }

  for (const a of args) {
    if (/^[\\/]{2}/.test(a) || hasNtfsAdsColon(a) || isPrivatePath(a, { checkFilesystem: false })) {
      throw new Error(`Unsafe command argument rejected: ${p}`);
    }
  }

  if (cmd === 'git') {
    const sub = String(args[0] ?? '').toLowerCase();
    if (!SAFE_GIT_SUBCOMMANDS.has(sub) || args.some(a => DANGEROUS_GIT_FLAG_RE.test(a) || a.toLowerCase().startsWith('-c'))) {
      throw new Error(`Unsafe command prefix rejected: ${p}`);
    }
    return p;
  }

  if (cmd === 'node') {
    if (args.length === 0 || args.some(a => DANGEROUS_NODE_FLAG_RE.test(a))) {
      throw new Error(`Unsafe command prefix rejected: ${p}`);
    }
    if (args[0] === '--test') {
      if (args.length < 2 || !args[1] || args[1].startsWith('-')) {
        throw new Error(`Unsafe bare node --test rejected: ${p}`);
      }
      if (!args.slice(1).every(a => isSafeNodeScriptArg(a, { allowDirectory: true }))) {
        throw new Error(`Unsafe command prefix rejected: ${p}`);
      }
      return p;
    }
    if (isSafeNodeScriptArg(args[0], { allowDirectory: false })) {
      return p;
    }
    throw new Error(`Unsafe command prefix rejected: ${p}`);
  }

  throw new Error(`Unsafe command prefix rejected: ${p}`);
}

export function buildAgyWriteSettings({
  cwd,
  readDirs = [],
  mode = 'write',
  globalPerms = undefined,
  globalFile = undefined,
  denyAllCommands = false,
  allowedCommandPrefixes = [],
  allowedReadOnlyCommands = [],
  sandbox = true
} = {}) {
  const perms = globalPerms ?? readAgyGlobalPermissions(globalFile);
  if (cwd && isPrivatePath(cwd)) {
    throw makeCodedError('PRIVATE_PATH_BLOCKED', `private cwd blocked: ${cwd}`);
  }
  for (const d of readDirs) {
    if (d && isPrivatePath(d)) {
      throw makeCodedError('PRIVATE_PATH_BLOCKED', `private readDir blocked: ${d}`);
    }
  }

  const isWrite = mode === 'write';
  if (!isWrite && Array.isArray(allowedCommandPrefixes) && allowedCommandPrefixes.length > 0) {
    throw new Error('Wildcard allowedCommandPrefixes forbidden in read-only mode');
  }

  const normalizedPrefixes = [];
  for (const rawPrefix of allowedCommandPrefixes ?? []) {
    normalizedPrefixes.push(validateSafeCommandPrefix(rawPrefix));
  }

  const roRules = [];
  for (const rawRo of allowedReadOnlyCommands ?? []) {
    const rawStr = String(rawRo ?? '');
    if (SHELL_META_RE.test(rawStr)) {
      throw new Error(`Read-only command not in strict allowlist: ${rawStr}`);
    }
    const c = rawStr.trim().replace(/\s+/g, ' ');
    if (!c) continue;
    if (!STRICT_READONLY_COMMANDS.includes(c)) {
      throw new Error(`Read-only command not in strict allowlist: ${c}`);
    }
    roRules.push(`command(${c})`);
  }

  const globalAllow = Array.isArray(perms?.allow) ? perms.allow : [];
  const globalDeny = Array.isArray(perms?.deny) ? perms.deny : [];

  // Fixed agy-guard.mjs:48 bug: honor per-session allowedCommandPrefixes even when globalAllow has no command(...) rule.
  const globalHasCommandAllow = globalAllow.some(r => /^(?:command|unsandboxed)\(/.test(r));
  const dropCommandDeny = isWrite && !denyAllCommands && (normalizedPrefixes.length > 0 || globalHasCommandAllow);

  const readRules = isWrite
    ? (readDirs ?? []).filter(Boolean).map(d => `read_file(${d})`)
    : [];
  const prefixRules = isWrite && !denyAllCommands
    ? normalizedPrefixes.map(p => `command(${p} *)`)
    : [];

  const allow = [...new Set([...(isWrite ? globalAllow : []), ...AGY_READONLY_MCP_ALLOW, ...readRules, ...roRules, ...prefixRules])];
  const baseDeny = globalDeny.filter(r => r !== 'mcp(*)' && !(dropCommandDeny && r === 'command(*)'));
  const deny = [...new Set([
    ...baseDeny,
    ...(dropCommandDeny ? [] : ['command(*)']),
    ...AGY_MUTATING_MCP_DENY,
    ...AGY_DANGEROUS_COMMAND_DENY
  ])];

  return {
    trustedWorkspaces: isWrite ? (cwd ? [cwd] : []) : [cwd, ...(readDirs ?? [])].filter(Boolean),
    ...(sandbox ? { enableTerminalSandbox: true } : {}),
    permissions: { allow, deny }
  };
}

export const agySessionSettings = buildAgyWriteSettings;

export function isActiveLeaseStatus(status) {
  const s = String(status ?? '').trim().toLowerCase();
  return ACTIVE_LEASE_STATUSES.has(s);
}

const AFFIRMATIVE_AUTH_STRINGS = new Set([
  'true', '1', 'yes', 'y', 'on', 'authorized', 'allow', 'approved'
]);

function isExplicitlyAuthorizedValue(val) {
  if (val === true || val === 1) return true;
  if (typeof val !== 'string') return false;
  return AFFIRMATIVE_AUTH_STRINGS.has(val.trim().toLowerCase());
}

export function validateTeamComposition(members = [], {
  existingMembers = [],
  maxExternalMembersPerParent = 2,
  externalCountExcludes = ['codex-cli'],
  exclusivePairs = [['opus', 'fable']],
  fableAuthorized = false,
  authorize = '',
  authorizedMembers = [],
  requireOpusStandingAuth = false,
  opusAuthorized = true
} = {}) {
  const normalizeEntry = (entry) => {
    if (typeof entry === 'string') {
      return {
        raw: entry,
        key: normalizeMemberKey(entry),
        l1State: null,
        authorized: false,
        authorize: ''
      };
    }
    const id = entry?.memberId ?? entry?.member ?? entry?.id ?? entry?.backendId ?? entry?.roleId ?? '';
    return {
      raw: id,
      key: normalizeMemberKey(id),
      l1State: entry?.l1State ?? entry?.l1_state ?? null,
      authorized: isExplicitlyAuthorizedValue(entry?.authorized),
      authorize: isExplicitlyAuthorizedValue(entry?.authorize) ? String(entry?.authorize).trim() : ''
    };
  };

  const incoming = (members ?? []).map(normalizeEntry).filter(e => e.key);
  const existing = (existingMembers ?? []).map(normalizeEntry).filter(e => e.key);
  const combined = [...existing, ...incoming];
  const violations = [];

  // 1. Exclusive pairs (opus vs fable) hold across ALL runs regardless of l1State
  const allKeys = new Set(combined.map(e => e.key));
  for (const pair of exclusivePairs ?? []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [a, b] = pair.map(normalizeMemberKey);
    if (allKeys.has(a) && allKeys.has(b)) {
      violations.push(`exclusive_pair: ${a} and ${b} cannot both be used under the same parent task`);
    }
  }

  // 2. Explicit authorization check for fable (and optional standing check for opus)
  const authSet = new Set((authorizedMembers ?? []).map(normalizeMemberKey));
  const hasFable = incoming.some(e => e.key === 'fable');
  if (hasFable) {
    const entryAuth = incoming.some(
      e => e.key === 'fable' && (e.authorized || Boolean(e.authorize))
    );
    const globalAuth = isExplicitlyAuthorizedValue(fableAuthorized) || isExplicitlyAuthorizedValue(authorize) || authSet.has('fable');
    if (!entryAuth && !globalAuth) {
      violations.push('unauthorized_member: fable requires explicit user authorization');
    }
  }
  if (requireOpusStandingAuth && incoming.some(e => e.key === 'opus') && !isExplicitlyAuthorizedValue(opusAuthorized) && !authSet.has('opus')) {
    violations.push('unauthorized_member: opus standing authorization required');
  }

  // 3. External member cap (default 2, excluding codex-cli and failed-to-start l1States)
  const excludeSet = new Set((externalCountExcludes ?? ['codex-cli']).map(normalizeMemberKey));
  const activeExternalKeys = [];
  const seenExternal = new Set();
  for (const e of combined) {
    if (excludeSet.has(e.key)) continue;
    if (e.l1State && EXCLUDED_EXTERNAL_STATES.has(String(e.l1State).toLowerCase())) continue;
    if (!seenExternal.has(e.key)) {
      seenExternal.add(e.key);
      activeExternalKeys.push(e.key);
    }
  }

  if (activeExternalKeys.length > maxExternalMembersPerParent) {
    violations.push(
      `max_external_members_exceeded: ${activeExternalKeys.length} > ${maxExternalMembersPerParent} (${activeExternalKeys.join(', ')})`
    );
  }

  return {
    ok: violations.length === 0,
    violations,
    externalMembers: activeExternalKeys,
    externalCount: activeExternalKeys.length,
    reason: violations[0] ?? null
  };
}

export function captureQuarantineDiff(repoDirOrOpts, outPatchPathArg = undefined, optionsArg = {}) {
  let repoDir;
  let repoRoot;
  let outPatchPath;
  let scopePaths;
  let gitBin;
  let execGit;

  if (repoDirOrOpts && typeof repoDirOrOpts === 'object' && !Array.isArray(repoDirOrOpts)) {
    const opts = repoDirOrOpts;
    repoRoot = opts.repoRoot ?? opts.worktreePath;
    repoDir = opts.worktreePath ?? opts.repoRoot;
    scopePaths = opts.scopePaths ?? null;
    outPatchPath = opts.outPatchPath ?? (
      opts.outputDir
        ? join(opts.outputDir, `quarantine-${Date.now()}-${randomUUID().slice(0, 8)}.patch`)
        : undefined
    );
    gitBin = opts.gitBin ?? resolveToolPath('git') ?? 'git';
    execGit = opts.execGit;
  } else {
    repoDir = repoDirOrOpts;
    outPatchPath = outPatchPathArg;
    repoRoot = optionsArg.repoRoot ?? repoDir;
    scopePaths = optionsArg.scopePaths ?? null;
    gitBin = optionsArg.gitBin ?? resolveToolPath('git') ?? 'git';
    execGit = optionsArg.execGit;
  }

  if (typeof outPatchPath !== 'string' || !outPatchPath.trim()) {
    throw makeCodedError('INVALID_PATH', 'outPatchPath must be a non-empty string');
  }
  if (outPatchPath.includes('\0') || hasNtfsAdsColon(stripDevicePrefix(outPatchPath)) || isPrivatePath(outPatchPath)) {
    throw makeCodedError('INVALID_PATH', `invalid or private outPatchPath: ${outPatchPath}`);
  }

  const worktreeCanon = canon(repoDir);
  canon(repoRoot);
  const worktreeReal = stripDevicePrefix(realpathSync.native(resolve(stripDevicePrefix(repoDir))));
  const resolvedOut = resolve(outPatchPath);
  mkdirSync(dirname(resolvedOut), { recursive: true });

  const runGit = (args, { allowNonZero = false } = {}) => {
    if (typeof execGit === 'function') {
      const result = execGit(args, { cwd: worktreeReal, allowNonZero });
      if (result?.status !== 0 && !(allowNonZero && Number.isInteger(result?.status) && result.status > 0)) {
        throw new Error(`git ${args[0]} failed (status ${result?.status})`);
      }
      return result;
    }
    try {
      const stdout = execFileSync(gitBin, ['-C', worktreeReal, ...args], {
        encoding: 'buffer',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 64 << 20
      });
      return { status: 0, stdout, stderr: Buffer.alloc(0) };
    } catch (err) {
      if (allowNonZero && !err?.code && Number.isInteger(err?.status) && err.status > 0) {
        return {
          status: err.status,
          stdout: Buffer.isBuffer(err?.stdout) ? err.stdout : Buffer.from(String(err?.stdout ?? ''), 'utf8'),
          stderr: Buffer.isBuffer(err?.stderr) ? err.stderr : Buffer.from(String(err?.stderr ?? ''), 'utf8')
        };
      }
      throw err;
    }
  };

  const headCheck = runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowNonZero: true });
  let base = 'HEAD';
  if (headCheck.status !== 0) {
    if (headCheck.status !== 1) throw new Error(`git rev-parse failed (status ${headCheck.status})`);
    const ref = runGit(['symbolic-ref', 'HEAD']).stdout.toString('utf8').trim();
    if (!ref.startsWith('refs/heads/') || runGit(['show-ref', '--verify', '--quiet', ref], { allowNonZero: true }).status !== 1) {
      throw new Error('Could not confirm an unborn HEAD');
    }
    base = runGit(['hash-object', '-t', 'tree', '--stdin']).stdout.toString('utf8').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw new Error('Invalid empty tree hash');
  }

  const listPaths = args => runGit(args).stdout.toString('utf8').split('\0').filter(Boolean);

  const writeAndVerify = (buf, extra = {}) => {
    writeFileSync(resolvedOut, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const verifySha = createHash('sha256').update(readFileSync(resolvedOut)).digest('hex');
    if (sha256 !== verifySha) {
      throw new Error(`Quarantine patch SHA-256 read-back mismatch (${sha256} !== ${verifySha})`);
    }
    return {
      ok: true,
      patchPath: resolvedOut,
      sha256,
      bytes: buf.length,
      empty: buf.length === 0,
      base,
      ...extra
    };
  };

  const isSafeWorktreeEntry = (fRel) => {
    if (typeof fRel !== 'string' || !fRel || fRel.includes('\0') || hasNtfsAdsColon(fRel)) {
      return false;
    }
    if (isAbsolute(fRel) || fRel === '..' || fRel.startsWith('../') || fRel.startsWith('..\\')) {
      return false;
    }
    const absFile = resolve(worktreeReal, fRel);
    if (!within(worktreeCanon, normalizeCanonicalForm(absFile))) {
      return false;
    }
    if (isPrivatePath(absFile, { checkFilesystem: false })) {
      return false;
    }

    const verifyExistingAncestors = (startDir) => {
      let cursor = startDir;
      while (normalizeCanonicalForm(cursor) !== worktreeCanon) {
        if (!within(worktreeCanon, normalizeCanonicalForm(cursor))) return false;
        try {
          const ancLst = lstatSync(cursor);
          if (ancLst.isSymbolicLink()) return false;
          const realAnc = normalizeCanonicalForm(realpathSync.native(cursor));
          if (!within(worktreeCanon, realAnc)) return false;
          if (isPrivatePath(realAnc, { checkFilesystem: true })) return false;
        } catch (ancErr) {
          if (ancErr?.code !== 'ENOENT' && ancErr?.code !== 'ENOTDIR') {
            return false;
          }
        }
        const parent = dirname(cursor);
        if (parent === cursor) return false;
        cursor = parent;
      }
      return true;
    };

    let lst;
    try {
      lst = lstatSync(absFile);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return verifyExistingAncestors(dirname(absFile));
      }
      return false;
    }
    if (lst.isSymbolicLink()) {
      return false;
    }

    let realFile;
    try {
      realFile = normalizeCanonicalForm(realpathSync.native(absFile));
    } catch {
      return false;
    }
    if (!within(worktreeCanon, realFile) || isPrivatePath(realFile, { checkFilesystem: true })) {
      return false;
    }
    return verifyExistingAncestors(dirname(absFile));
  };

  const runGitDiffBinary = (diffBase, files) => {
    const chunks = [];
    let current = [];
    let currentLen = 0;
    for (const f of files) {
      const addLen = f.length + 3;
      if (current.length > 0 && (current.length >= 200 || currentLen + addLen > 20_000)) {
        chunks.push(runGit(['diff', '--binary', diffBase, '--', ...current]).stdout);
        current = [];
        currentLen = 0;
      }
      current.push(f);
      currentLen += addLen;
    }
    if (current.length > 0) {
      chunks.push(runGit(['diff', '--binary', diffBase, '--', ...current]).stdout);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  };

  if (Array.isArray(scopePaths) && scopePaths.length > 0) {
    const validatedScopes = [];
    for (const sp of scopePaths) {
      // Anchor scopePaths resolution and containment strictly to worktreeCanon / worktreeReal
      const canonSp = canon(sp, worktreeCanon, { root: worktreeCanon });
      const relFromCanon = relative(worktreeCanon, canonSp);
      let absTarget = relFromCanon ? join(worktreeReal, relFromCanon) : worktreeReal;
      if (existsSync(absTarget)) {
        try {
          absTarget = stripDevicePrefix(realpathSync.native(absTarget));
        } catch {}
      }
      if (isPrivatePath(absTarget)) {
        throw makeCodedError('PRIVATE_PATH_BLOCKED', `private scope path blocked: ${sp}`);
      }
      const rel = (relative(worktreeReal, absTarget) || '.').replaceAll('\\', '/');
      validatedScopes.push({ sp, canonSp, absTarget, rel });
    }

    const untrackedFiles = listPaths(['ls-files', '--others', '--exclude-standard', '-z']);
    const trackedFiles = listPaths(['ls-files', '-z']);
    // Inventory rename sources as deletions; ls-files supplies the destinations.
    const deletedFiles = listPaths(['diff', '--no-renames', '--name-only', '--diff-filter=D', base, '-z']);
    const stagedDeletedFiles = listPaths(['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=D', '-z']);

    const matchesAnyScope = (fRel) => {
      const fCanon = normalizeCanonicalForm(resolve(worktreeReal, fRel));
      return validatedScopes.some(s => within(s.canonSp, fCanon));
    };

    const safeUntrackedSet = new Set();
    const safeFileSet = new Set();
    const seenCanonFiles = new Set();

    for (const fRel of untrackedFiles) {
      if (matchesAnyScope(fRel) && isSafeWorktreeEntry(fRel)) {
        safeUntrackedSet.add(fRel);
        safeFileSet.add(fRel);
        seenCanonFiles.add(normalizeCanonicalForm(resolve(worktreeReal, fRel)));
      }
    }
    for (const fRel of [...trackedFiles, ...deletedFiles, ...stagedDeletedFiles]) {
      if (matchesAnyScope(fRel) && isSafeWorktreeEntry(fRel)) {
        safeFileSet.add(fRel);
        seenCanonFiles.add(normalizeCanonicalForm(resolve(worktreeReal, fRel)));
      }
    }

    for (const { absTarget, rel } of validatedScopes) {
      // Only add explicit regular file directly (never pass a directory like '.' or 'sub' to git add -N)
      if (rel !== '.' && existsSync(absTarget)) {
        let isDir = false;
        try {
          isDir = lstatSync(absTarget).isDirectory();
        } catch {}
        const absCanon = normalizeCanonicalForm(absTarget);
        if (!isDir && isSafeWorktreeEntry(rel) && !safeFileSet.has(rel) && !seenCanonFiles.has(absCanon)) {
          safeUntrackedSet.add(rel);
          safeFileSet.add(rel);
          seenCanonFiles.add(absCanon);
        }
      }
    }

    const safeUntracked = [...safeUntrackedSet];
    const safeFiles = [...safeFileSet];
    if (safeFiles.length === 0) {
      return writeAndVerify(Buffer.alloc(0), { paths: [], sha256ExpectedEmpty: EMPTY_PATCH_SHA256 });
    }

    for (let i = 0; i < safeUntracked.length; i += 100) {
      runGit(['add', '-N', '--', ...safeUntracked.slice(i, i + 100)]);
    }
    const diffOut = runGitDiffBinary(base, safeFiles);
    return writeAndVerify(diffOut, { paths: safeFiles });
  }

  // Whole-worktree diff: filter both untracked and tracked entries for containment + !isPrivatePath
  const untracked = listPaths(['ls-files', '--others', '--exclude-standard', '-z']);
  const safeUntracked = untracked.filter(isSafeWorktreeEntry);
  for (let i = 0; i < safeUntracked.length; i += 100) {
    runGit(['add', '-N', '--', ...safeUntracked.slice(i, i + 100)]);
  }

  const tracked = listPaths(['ls-files', '-z']);
  const deletedFiles = listPaths(['diff', '--no-renames', '--name-only', '--diff-filter=D', base, '-z']);
  const stagedDeletedFiles = listPaths(['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=D', '-z']);
  const safeFiles = [
    ...new Set([
      ...tracked.filter(isSafeWorktreeEntry),
      ...deletedFiles.filter(isSafeWorktreeEntry),
      ...stagedDeletedFiles.filter(isSafeWorktreeEntry),
      ...safeUntracked
    ])
  ];
  if (safeFiles.length === 0) {
    return writeAndVerify(Buffer.alloc(0), { paths: [], sha256ExpectedEmpty: EMPTY_PATCH_SHA256 });
  }
  const diffOut = runGitDiffBinary(base, safeFiles);
  return writeAndVerify(diffOut, { paths: safeFiles });
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    return err?.code === 'EPERM' ? true : null;
  }
}

function readLeasePidStartMs(pid) {
  if (process.platform === 'win32') return queryProcessStartTimeMsSync(Number(pid));
  const out = execFileSync('ps', ['-p', String(Number(pid)), '-o', 'etimes='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2000
  }).trim();
  return /^\d+$/.test(out) ? Date.now() - Number(out) * 1000 : null;
}

function tableHasColumn(db, tableName, colName) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some(c => c.name === colName);
  } catch {
    return false;
  }
}

function tableExists(db, tableName) {
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName)
  );
}

export function acquireRunSlot(db, {
  parentRootId = null,
  parentTaskId = null,
  taskId = null,
  memberId = null,
  member = null,
  role = 'writer',
  quotaBucket = 'default',
  modelRequested = null,
  mode = 'read',
  fableAuthorized = false,
  authorize = '',
  authorizedMembers = [],
  maxExternalMembersPerParent = 2,
  exclusivePairs = [['opus', 'fable']],
  runId = null
} = {}) {
  const rootTaskId = parentRootId ?? parentTaskId ?? taskId;
  const rawMember = memberId ?? member;
  const targetTaskId = taskId ?? rootTaskId;
  if (!rootTaskId || !rawMember) {
    return { ok: false, reason: 'invalid_run_slot_args' };
  }

  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db.prepare(`
      SELECT r.member_id, r.l1_state
      FROM runs r
      WHERE r.task_id = ?
         OR r.task_id IN (SELECT task_id FROM tasks WHERE parent_task_id = ?)
    `).all(rootTaskId, rootTaskId);

    const existingMembers = rows.map(r => ({ memberId: r.member_id, l1State: r.l1_state }));
    const check = validateTeamComposition(
      [{ memberId: rawMember, authorized: fableAuthorized, authorize }],
      {
        existingMembers,
        maxExternalMembersPerParent,
        exclusivePairs,
        fableAuthorized,
        authorize,
        authorizedMembers
      }
    );

    if (!check.ok) {
      if (check.reason?.startsWith('max_external_members_exceeded')) {
        db.prepare(`UPDATE tasks SET status = 'paused_quota', updated_at = ? WHERE task_id = ?`)
          .run(nowIso, rootTaskId);
      }
      db.exec('COMMIT');
      return { ok: false, reason: check.reason, violations: check.violations, externalCount: check.externalCount };
    }

    const assignedRunId = runId ?? `run_${randomUUID().slice(0, 12)}`;
    const roleRow = db.prepare(`SELECT current_epoch FROM task_role_state WHERE task_id = ? AND role = ?`)
      .get(targetTaskId, role);
    const epoch = roleRow?.current_epoch ?? 1;

    db.prepare(`
      INSERT INTO runs (
        run_id, task_id, epoch, role, member_id, quota_bucket, model_requested, mode, l1_state, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?)
    `).run(
      assignedRunId,
      targetTaskId,
      epoch,
      role,
      rawMember,
      quotaBucket,
      modelRequested ?? rawMember,
      mode,
      nowIso
    );

    db.exec('COMMIT');
    return {
      ok: true,
      runId: assignedRunId,
      externalCount: check.externalCount,
      externalMembers: check.externalMembers
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

const tickInstance = randomUUID();
const liveTickClaims = new Set();

export function createSupervisor({
  dbPath = null, teamDb = null, teamConfig = null,
  probePidAlive = isPidAlive, readPidStartMs = readLeasePidStartMs, execWorktreeGit = execFileSync
} = {}) {
  function tickPidStart(pid) {
    try {
      const ms = readPidStartMs(pid);
      return Number.isFinite(ms) && ms > 0 ? ms : null;
    } catch { return null; }
  }

  function tickClaimIsLive(claim) {
    if (claim.instance === tickInstance) return liveTickClaims.has(claim.id);
    let alive;
    try { alive = probePidAlive(claim.pid); } catch { return true; }
    if (alive === false) return false;
    if (alive !== true || !Number.isFinite(claim.start) || claim.start <= 0) return true;
    const start = tickPidStart(claim.pid);
    // POSIX etimes has whole-second resolution and ps has a two-second timeout.
    const toleranceMs = process.platform === 'win32' ? 0 : 3000;
    return start == null || Math.abs(start - claim.start) <= toleranceMs;
  }

  const ownsDb = !teamDb;
  const db = teamDb ?? new DatabaseSync(dbPath || ':memory:');
  if (ownsDb) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }
  ensureSupervisorSchema(db, { includeV3PendingActions: ownsDb });

  const knownMembers = new Set([
    'codex-cli', 'codex-high', 'codex',
    'neon', 'agy-neon',
    'carbon', 'agy-carbon',
    'hydrogen', 'agy-hydrogen',
    'opus', 'agy-opus',
    'grok', 'grok-main', 'grok-fast',
    'fable', 'cursor-fable'
  ]);
  if (teamConfig?.backends) {
    for (const id of Object.keys(teamConfig.backends)) {
      knownMembers.add(id.toLowerCase());
    }
  }

  function resolveBucketForTarget(target) {
    if (teamConfig?.backends?.[target]?.bucket) {
      return teamConfig.backends[target].bucket;
    }
    const norm = normalizeMemberKey(target);
    if (norm === 'codex-cli') return 'codex_sub';
    if (norm === 'neon' || norm === 'carbon' || norm === 'hydrogen') return 'agy_gemini';
    if (norm === 'opus') return 'agy_opus';
    if (norm === 'grok') return 'grok_sub';
    return null;
  }

  function createProject({ projectKey, repoRoot = null, defaultMasterChain = [], defaultWriterChain = [], failoverPolicy = 'auto_notify_1tap', memoryNamespace = null }) {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO projects (project_key, repo_root, default_master_chain, default_writer_chain, failover_policy, memory_namespace, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
      ON CONFLICT(project_key) DO UPDATE SET
        repo_root = COALESCE(excluded.repo_root, projects.repo_root),
        updated_at = excluded.updated_at
    `).run(
      projectKey,
      repoRoot,
      JSON.stringify(defaultMasterChain),
      JSON.stringify(defaultWriterChain),
      failoverPolicy,
      memoryNamespace ?? projectKey,
      now
    );
    return db.prepare('SELECT * FROM projects WHERE project_key = ?').get(projectKey);
  }

  function createTask({
    taskId = null,
    projectKey = null,
    parentTaskId = null,
    roomId = null,
    title = null,
    goalSpec = {},
    assignedMaster = 'codex-cli',
    repoRoot = null
  } = {}) {
    const id = taskId ?? `tsk_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    let resolvedProjectKey = projectKey;
    if (!resolvedProjectKey && roomId && tableExists(db, 'rooms')) {
      const room = db.prepare('SELECT project_key FROM rooms WHERE room_id = ?').get(roomId);
      resolvedProjectKey = room?.project_key ?? null;
    }
    resolvedProjectKey = resolvedProjectKey ?? roomId ?? 'workflow-core';
    const resolvedTitle = title ?? (typeof goalSpec === 'string' ? goalSpec : 'Untitled task');
    const goalSpecJson = typeof goalSpec === 'string' ? JSON.stringify({ summary: goalSpec }) : JSON.stringify(goalSpec ?? {});

    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT supervisor_createTask' : 'BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO projects (project_key, repo_root, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(project_key) DO UPDATE SET
          repo_root = COALESCE(excluded.repo_root, projects.repo_root),
          updated_at = excluded.updated_at
      `).run(resolvedProjectKey, repoRoot, now);

      db.prepare(`
        INSERT INTO tasks (task_id, project_key, parent_task_id, room_id, title, goal_spec_json, status, current_epoch, assigned_master, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)
      `).run(id, resolvedProjectKey, parentTaskId, roomId, resolvedTitle, goalSpecJson, assignedMaster, now, now);

      const upsertRole = db.prepare(`
        INSERT INTO task_role_state (task_id, role, current_epoch, assigned_member, updated_at)
        VALUES (?, ?, 1, ?, ?)
      `);
      upsertRole.run(id, 'master', assignedMaster, now);
      upsertRole.run(id, 'reviewer', null, now);
      upsertRole.run(id, 'writer', null, now);

      db.prepare(`
        INSERT INTO epochs (task_id, epoch, role, member_id, reason, checkpoint_ref, created_at)
        VALUES (?, 1, 'master', ?, 'task_created', NULL, ?)
      `).run(id, assignedMaster, now);

      db.exec(nested ? 'RELEASE supervisor_createTask' : 'COMMIT');
      return db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id);
    } catch (err) {
      try { db.exec(nested ? 'ROLLBACK TO supervisor_createTask; RELEASE supervisor_createTask' : 'ROLLBACK'); } catch {}
      throw err;
    }
  }

  function assignRole({ taskId, roleId = null, role = null, memberId = null, epoch = 1 }) {
    const r = role ?? roleId;
    if (!taskId || !r) throw new Error('assignRole requires taskId and role/roleId');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO task_role_state (task_id, role, current_epoch, assigned_member, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task_id, role) DO UPDATE SET
        current_epoch = excluded.current_epoch,
        assigned_member = COALESCE(excluded.assigned_member, task_role_state.assigned_member),
        updated_at = excluded.updated_at
    `).run(taskId, r, epoch, memberId, now);
    return db.prepare('SELECT * FROM task_role_state WHERE task_id = ? AND role = ?').get(taskId, r);
  }

  function startRun({
    runId = null,
    taskId,
    role = 'writer',
    memberId,
    quotaBucket = 'default',
    modelRequested = 'default',
    mode = 'read',
    pid = null,
    pidStartedAt = null
  }) {
    const id = runId ?? `run_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const roleRow = db.prepare('SELECT current_epoch FROM task_role_state WHERE task_id = ? AND role = ?').get(taskId, role);
    const epoch = roleRow?.current_epoch ?? 1;
    db.prepare(`
      INSERT INTO runs (run_id, task_id, epoch, role, member_id, quota_bucket, model_requested, mode, pid, pid_started_at, l1_state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
    `).run(id, taskId, epoch, role, memberId, quotaBucket, modelRequested, mode, pid, pidStartedAt, now);
    return db.prepare('SELECT * FROM runs WHERE run_id = ?').get(id);
  }

  function isLeasePidDead(pid, expectedStartMs) {
    if (pid == null) return false;
    try {
      const alive = probePidAlive(pid);
      if (alive !== true) return alive === false;
      const exp = Number(expectedStartMs);
      if (!Number.isFinite(exp) || exp <= 0) return false;
      const actual = Number(readPidStartMs(pid));
      return Number.isFinite(actual) && actual > 0 && Math.abs(actual - exp) > (process.platform === 'win32' ? 1000 : 5000);
    } catch {
      return false;
    }
  }

  function reclaimDeadLeases() {
    const nowIso = new Date().toISOString();
    const active = db.prepare(`
      SELECT l.lease_id, l.pid, l.pid_started_at, l.expires_at, r.l1_state,
             CASE WHEN r.pid = l.pid THEN r.pid_started_at END AS run_pid_started_at
      FROM leases l
      LEFT JOIN runs r ON r.run_id = l.run_id
      WHERE l.status = 'active'
    `).all();

    let reclaimed = 0;
    const upd = db.prepare(`UPDATE leases SET status = 'expired_dead_pid' WHERE lease_id = ? AND status = 'active'`);
    for (const l of active) {
      const expired = l.expires_at && l.expires_at <= nowIso;
      const deadRun = l.l1_state != null && !isActiveLeaseStatus(l.l1_state);
      const deadPid = isLeasePidDead(l.pid, l.pid_started_at ?? l.run_pid_started_at);
      if (expired || deadRun || deadPid) {
        reclaimed += upd.run(l.lease_id).changes;
      }
    }
    return { ok: true, reclaimed };
  }

  function leasePathFailure(err) {
    const failure = { ok: false, reason: 'PATH_VALIDATION_FAILED' };
    const code = err?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) failure.code = code;
    return failure;
  }

  function acquireLeases({
    runId = null,
    taskId,
    epoch = 1,
    scopePaths = [],
    worktreePath = null,
    pid = process.pid,
    pidStartedAt = null,
    ttlMs = 600_000,
    root = undefined
  }) {
    const canonScopes = [];
    try {
      for (const sp of scopePaths) {
        canonScopes.push(canon(sp, root, { root }));
      }
    } catch (err) {
      return leasePathFailure(err);
    }

    reclaimDeadLeases();

    if (pid != null && pidStartedAt == null) {
      try {
        const start = Number(readPidStartMs(pid));
        if (Number.isFinite(start) && start > 0) pidStartedAt = start;
      } catch {}
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < canonScopes.length; i++) {
        for (let j = i + 1; j < canonScopes.length; j++) {
          if (overlaps(canonScopes[i], canonScopes[j])) {
            db.exec('ROLLBACK');
            return { ok: false, reason: 'LEASE_CONFLICT' };
          }
        }
      }
      const existingActive = db.prepare(`SELECT lease_id, scope_path FROM leases WHERE status = 'active'`).all();
      for (const cs of canonScopes) {
        for (const ex of existingActive) {
          if (overlaps(cs, ex.scope_path)) {
            db.exec('ROLLBACK');
            return { ok: false, reason: 'LEASE_CONFLICT', conflictLeaseId: ex.lease_id };
          }
        }
      }

      const ins = db.prepare(`
        INSERT INTO leases (
          lease_id, run_id, task_id, epoch, scope_path, worktree_path, pid, pid_started_at, status, acquired_at, last_heartbeat_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
      `);
      const created = [];
      for (const cs of canonScopes) {
        const lid = `ls_${randomUUID().slice(0, 12)}`;
        ins.run(lid, runId, taskId, epoch, cs, worktreePath, pid, pidStartedAt, nowIso, nowIso, expiresAt);
        created.push(db.prepare('SELECT * FROM leases WHERE lease_id = ?').get(lid));
      }
      db.exec('COMMIT');
      return { ok: true, leases: created };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      if (/UNIQUE constraint failed/i.test(err?.message ?? '')) {
        return { ok: false, reason: 'LEASE_CONFLICT' };
      }
      throw err;
    }
  }

  function acquireWriteLease({
    taskId,
    repoRoot,
    writePaths = [],
    ownerPid = process.pid,
    useWorktree = false,
    runId = null,
    epoch = null
  }) {
    let canonRepo;
    try {
      canonRepo = canon(repoRoot);
    } catch (err) {
      return leasePathFailure(err);
    }

    const targets = writePaths.length ? writePaths : [canonRepo];
    const resolvedScopes = [];
    try {
      for (const wp of targets) {
        resolvedScopes.push(canon(wp, canonRepo, { root: canonRepo }));
      }
    } catch (err) {
      return leasePathFailure(err);
    }

    let worktreePath = null;
    let wtRepo, wtRoot, wtStat;
    const ownsWorktree = () => {
      if (!wtStat?.ino || dirname(worktreePath) !== wtRoot) return false;
      try {
        const current = lstatSync(worktreePath, { bigint: true });
        return current.isDirectory() && current.dev === wtStat.dev && current.ino === wtStat.ino &&
          relative(worktreePath, stripDevicePrefix(realpathSync.native(worktreePath))) === '';
      } catch {
        return false;
      }
    };
    const cleanupWorktree = () => {
      if (!ownsWorktree()) return;
      try {
        execWorktreeGit(resolveToolPath('git') ?? 'git', ['-C', wtRepo, 'worktree', 'remove', '--force', worktreePath], {
          windowsHide: true,
          stdio: 'pipe'
        });
      } catch {}
    };

    if (useWorktree) {
      try {
        wtRepo = stripDevicePrefix(realpathSync.native(resolve(stripDevicePrefix(repoRoot))));
        wtRoot = join(dirname(wtRepo), '.wt');
        mkdirSync(wtRoot, { recursive: true });
        if (!lstatSync(wtRoot).isDirectory() || relative(wtRoot, stripDevicePrefix(realpathSync.native(wtRoot))) !== '') {
          throw new Error('Invalid worktree root');
        }
        worktreePath = mkdtempSync(join(wtRoot, 'wt-'));
        wtStat = lstatSync(worktreePath, { bigint: true });
        if (!ownsWorktree()) throw new Error('Could not verify reserved worktree directory');
        execWorktreeGit(resolveToolPath('git') ?? 'git', ['-C', wtRepo, 'worktree', 'add', '--detach', worktreePath], {
          windowsHide: true,
          stdio: 'pipe'
        });
        if (!ownsWorktree() || !lstatSync(join(worktreePath, '.git'), { throwIfNoEntry: false })?.isFile()) {
          throw new Error('worktree .git missing after git worktree add');
        }
      } catch {
        // A failed add does not establish Git ownership. Release only an empty reservation.
        if (ownsWorktree()) {
          try { rmdirSync(worktreePath); } catch {}
        }
        return {
          ok: false,
          reason: 'WORKTREE_CREATE_FAILED',
          error: 'git worktree add failed'
        };
      }
    }

    let leaseRes;
    try {
      const taskRow = db.prepare('SELECT current_epoch FROM tasks WHERE task_id = ?').get(taskId);
      const effectiveEpoch = epoch ?? taskRow?.current_epoch ?? 1;
      leaseRes = acquireLeases({
        runId,
        taskId,
        epoch: effectiveEpoch,
        scopePaths: resolvedScopes,
        worktreePath,
        pid: ownerPid,
        root: canonRepo
      });
    } catch (err) {
      cleanupWorktree();
      throw err;
    }
    if (!leaseRes?.ok) cleanupWorktree();
    return leaseRes;
  }

  function releaseLease({ leaseId }) {
    const res = db.prepare(`UPDATE leases SET status = 'released' WHERE lease_id = ? AND status = 'active'`).run(leaseId);
    return { ok: res.changes > 0, changes: res.changes };
  }

  function swapMaster({
    taskId,
    roleId = 'master',
    targetMember = null,
    targetBackend = null,
    reason = 'human_swap',
    checkpointRef = null
  }) {
    const target = targetMember ?? targetBackend;
    if (!target || typeof target !== 'string') {
      return { ok: false, reason: 'unknown_member' };
    }
    const lowerTarget = target.trim().toLowerCase();
    const normTarget = normalizeMemberKey(lowerTarget);
    if (!knownMembers.has(lowerTarget) && !knownMembers.has(normTarget)) {
      return { ok: false, reason: 'unknown_member' };
    }

    const nowIso = new Date().toISOString();
    const health = db.prepare('SELECT * FROM member_health WHERE member_id IN (?, ?)').get(target, normTarget);
    if (health) {
      if (health.status === 'disabled') {
        return { ok: false, reason: 'member_disabled' };
      }
      if (health.status === 'cooldown' && (!health.cooldown_until || health.cooldown_until > nowIso)) {
        return { ok: false, reason: 'member_in_cooldown' };
      }
    }

    if (tableExists(db, 'quota_buckets')) {
      const bucketId = resolveBucketForTarget(target);
      if (bucketId) {
        const bRow = db.prepare('SELECT * FROM quota_buckets WHERE bucket_id = ?').get(bucketId);
        if (bRow && bRow.state !== 'healthy' && (!bRow.cooldown_until || bRow.cooldown_until > nowIso)) {
          return { ok: false, reason: 'bucket_in_cooldown' };
        }
      }
    }

    const TARGET_TO_BACKEND = new Map([
      ['codex', 'codex-high'],
      ['codex-cli', 'codex-high'],
      ['codex-high', 'codex-high'],
      ['neon', 'agy-neon'],
      ['agy-neon', 'agy-neon'],
      ['carbon', 'agy-carbon'],
      ['agy-carbon', 'agy-carbon'],
      ['hydrogen', 'agy-hydrogen'],
      ['agy-hydrogen', 'agy-hydrogen'],
      ['opus', 'agy-opus'],
      ['agy-opus', 'agy-opus'],
      ['grok', 'grok-main'],
      ['grok-main', 'grok-main'],
      ['grok-fast', 'grok-fast']
    ]);
    const resolvedBackend = targetBackend
      ?? (teamConfig?.backends?.[target] ? target : TARGET_TO_BACKEND.get(lowerTarget) ?? TARGET_TO_BACKEND.get(normTarget) ?? null);
    const roleStateId = roleId === 'master' ? 'chief' : roleId;

    db.exec('BEGIN IMMEDIATE');
    try {
      const roleState = db.prepare(`SELECT current_epoch FROM task_role_state WHERE task_id = ? AND role = 'master'`).get(taskId);
      const taskRow = db.prepare('SELECT current_epoch, room_id FROM tasks WHERE task_id = ?').get(taskId);
      if (!roleState && !taskRow) {
        db.exec('ROLLBACK');
        return { ok: false, reason: 'task_not_found' };
      }
      const prevEpoch = roleState?.current_epoch ?? taskRow?.current_epoch ?? 1;
      const nextEpoch = prevEpoch + 1;

      db.prepare(`
        INSERT INTO task_role_state (task_id, role, current_epoch, assigned_member, updated_at)
        VALUES (?, 'master', ?, ?, ?)
        ON CONFLICT(task_id, role) DO UPDATE SET
          current_epoch = excluded.current_epoch,
          assigned_member = excluded.assigned_member,
          updated_at = excluded.updated_at
      `).run(taskId, nextEpoch, target, nowIso);

      db.prepare(`UPDATE tasks SET current_epoch = ?, assigned_master = ?, updated_at = ? WHERE task_id = ?`)
        .run(nextEpoch, target, nowIso, taskId);

      db.prepare(`
        INSERT INTO epochs (task_id, epoch, role, member_id, reason, checkpoint_ref, created_at)
        VALUES (?, ?, 'master', ?, ?, ?, ?)
      `).run(taskId, nextEpoch, target, reason, checkpointRef, nowIso);

      if (tableExists(db, 'pending_actions')) {
        if (tableHasColumn(db, 'pending_actions', 'task_id') && tableHasColumn(db, 'pending_actions', 'role')) {
          db.prepare(`
            UPDATE pending_actions
            SET status = 'superseded', resolved_at = ?, resolved_by = 'human_swap'
            WHERE task_id = ? AND role = 'master' AND action_kind != 'promote_claim' AND status = 'pending'
          `).run(nowIso, taskId);
        } else if (tableHasColumn(db, 'pending_actions', 'role_id') && roleStateId) {
          db.prepare(`
            UPDATE pending_actions
            SET status = 'superseded', resolved_at = ?, resolved_by = 'human_swap'
            WHERE role_id = ? AND action_kind != 'promote_claim' AND status = 'pending'
          `).run(nowIso, roleStateId);
        }
      }

      if (tableExists(db, 'role_state') && roleStateId) {
        const rs = db.prepare('SELECT epoch FROM role_state WHERE role_id = ?').get(roleStateId);
        if (rs) {
          db.prepare(`UPDATE role_state SET epoch = ?, active_backend = COALESCE(?, active_backend), updated_at = ? WHERE role_id = ?`)
            .run(rs.epoch + 1, resolvedBackend, nowIso, roleStateId);
        }
      }

      db.exec('COMMIT');
      return { ok: true, epoch: nextEpoch, taskId, targetMember: target, backendId: resolvedBackend };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function submitRunVerdict({ runId, taskId, role, epoch, l1State, l2Status, summary = '', artifactDigest = null }) {
    const nowIso = new Date().toISOString();
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT supervisor_submitRunVerdict' : 'BEGIN IMMEDIATE');
    try {
      const trs = db.prepare(`SELECT current_epoch FROM task_role_state WHERE task_id = ? AND role = ?`).get(taskId, role);
      const runRow = db.prepare(`SELECT task_id, role, epoch FROM runs WHERE run_id = ?`).get(runId);
      if (!runRow || runRow.task_id !== taskId || runRow.role !== role) {
        db.exec(nested ? 'ROLLBACK TO supervisor_submitRunVerdict; RELEASE supervisor_submitRunVerdict' : 'ROLLBACK');
        return { ok: false, reason: 'RUN_IDENTITY_MISMATCH' };
      }
      if (!trs || trs.current_epoch !== epoch || runRow.epoch !== epoch) {
        db.exec(nested ? 'ROLLBACK TO supervisor_submitRunVerdict; RELEASE supervisor_submitRunVerdict' : 'ROLLBACK');
        return { ok: false, reason: 'STALE_EPOCH_REJECTED' };
      }

      db.prepare(`
        UPDATE runs
        SET l1_state = ?, l2_status = ?, summary = ?, artifact_digest = COALESCE(?, artifact_digest), finished_at = ?
        WHERE run_id = ? AND task_id = ? AND role = ?
      `).run(l1State, l2Status, summary, artifactDigest, nowIso, runId, taskId, role);

      db.exec(nested ? 'RELEASE supervisor_submitRunVerdict' : 'COMMIT');
      return { ok: true, runId, epoch };
    } catch (err) {
      try { db.exec(nested ? 'ROLLBACK TO supervisor_submitRunVerdict; RELEASE supervisor_submitRunVerdict' : 'ROLLBACK'); } catch {}
      throw err;
    }
  }

  function commitRoleResult({ taskId, roleId, epoch, output = '' }) {
    const nowIso = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const taskRow = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId);
      if (!taskRow) {
        db.exec('ROLLBACK');
        return { ok: false, reason: 'TASK_NOT_FOUND', code: 'NOT_FOUND' };
      }
      let rs = null;
      if (tableExists(db, 'role_state')) {
        rs = db.prepare('SELECT epoch FROM role_state WHERE role_id = ?').get(roleId);
        if (rs && rs.epoch !== epoch) {
          db.exec('ROLLBACK');
          return { ok: false, reason: 'STALE_EPOCH_REJECTED', code: 'STALE_EPOCH' };
        }
      }
      const trs = db.prepare('SELECT current_epoch FROM task_role_state WHERE task_id = ? AND role = ?').get(taskId, roleId)
        ?? (roleId === 'chief' ? db.prepare(`SELECT current_epoch FROM task_role_state WHERE task_id = ? AND role = 'master'`).get(taskId) : null);
      if (!rs && !trs) {
        db.exec('ROLLBACK');
        return { ok: false, reason: 'ROLE_NOT_FOUND', code: 'NOT_FOUND' };
      }
      if (trs && trs.current_epoch !== epoch) {
        db.exec('ROLLBACK');
        return { ok: false, reason: 'STALE_EPOCH_REJECTED', code: 'STALE_EPOCH' };
      }

      db.prepare(`
        INSERT INTO events (ts, task_id, epoch, actor, event_type, payload_json)
        VALUES (?, ?, ?, ?, 'role_result', ?)
      `).run(nowIso, taskId, epoch, roleId, JSON.stringify({ output }));

      db.exec('COMMIT');
      return { ok: true, taskId, roleId, epoch };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function tickObligations({
    now = new Date(), dispatchFn = null, allowedExecKinds = null, deferTailOnFailure = false
  } = {}) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();

    if (allowedExecKinds != null && !Array.isArray(allowedExecKinds)) {
      throw new TypeError('allowedExecKinds must be an array or null');
    }

    let kindList = null;
    if (Array.isArray(allowedExecKinds)) {
      kindList = allowedExecKinds.map(k => String(k)).filter(Boolean);
      if (kindList.length === 0) {
        return { ok: true, dispatched: [] };
      }
    }

    const kindClause = kindList
      ? ` AND exec_kind IN (${kindList.map(() => '?').join(', ')})`
      : '';
    const selectSql = `
      SELECT * FROM obligations
      WHERE status = 'active' AND (next_run_at IS NULL OR next_run_at <= ?)${kindClause}
      ORDER BY next_run_at ASC, obligation_id ASC
    `;
    const selectParams = kindList ? [nowIso, ...kindList] : [nowIso];
    // A force request supplies snapshots, not claims. Revalidate each one under
    // the same write lock as a scheduled item, even when its next run is in the future.
    const forcedRows = arguments[0]?.forcedObligations;
    const dispatchForcedOnce = forcedRows != null && arguments[0]?.dispatchForcedOnce === true;
    const due = forcedRows == null ? db.prepare(selectSql).all(...selectParams)
      : forcedRows.filter(ob => !kindList || kindList.includes(ob.exec_kind));
    const dispatched = [];
    const dispatchErrors = [];
    const unprocessed = [];
    let i = 0;
    const skipRest = reason => {
      while (i < due.length) unprocessed.push({ obligationId: due[i++].obligation_id, reason });
    };
    if (typeof dispatchFn !== 'function') skipRest('no_dispatch_fn');

    const atomic = fn => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    };
    const current = db.prepare(`SELECT * FROM obligations WHERE obligation_id = ? AND status = 'active'
      AND exec_kind = ? AND command_spec_json IS ? AND last_run_at IS ? AND next_run_at IS ?`);
    const latest = db.prepare(`SELECT event_type, payload_json FROM events
      WHERE actor = 'obligation-tick' AND event_type IN ('obligation_claim', 'obligation_result')
        AND json_extract(payload_json, '$.obligationId') = ? ORDER BY seq DESC LIMIT 1`);
    const record = db.prepare(`INSERT INTO events (ts, actor, event_type, payload_json)
      VALUES (?, 'obligation-tick', ?, ?)`);
    const advance = db.prepare(`UPDATE obligations SET last_run_at = ?, next_run_at = ?
      WHERE obligation_id = ? AND last_run_at IS ? AND next_run_at IS ?`);
    let start;

    // Keep the synchronous API for synchronous dispatch. Never hold a DB transaction
    // across user code (in particular, across an await on the server's shared handle).
    const step = () => {
      while (i < due.length) {
        const batch = dispatchForcedOnce ? due : [due[i]];
        i += batch.length;
        const claims = atomic(() => {
          const members = batch.map(snapshot => {
            const obligationId = snapshot.obligation_id;
            const ob = current.get(obligationId, snapshot.exec_kind, snapshot.command_spec_json, snapshot.last_run_at, snapshot.next_run_at);
            if (!ob) return { obligationId, reason: 'no_longer_due' };
            const last = latest.get(obligationId);
            if (last?.event_type === 'obligation_claim' && tickClaimIsLive(JSON.parse(last.payload_json))) return { obligationId, reason: 'in_flight' };
            if (last?.event_type === 'obligation_result' && JSON.parse(last.payload_json).outcome === 'unresolved') return { obligationId, reason: 'unresolved' };
            return { obligationId, ob, id: randomUUID(), nextRunAt: ob.next_run_at };
          });
          if (members.some(member => member.reason)) {
            for (const { obligationId, reason } of members) unprocessed.push({ obligationId, reason: reason ?? 'group_conflict' });
            return [];
          }
          if (start === undefined) start = tickPidStart(process.pid);
          for (const { obligationId, id } of members) {
            record.run(nowIso, 'obligation_claim', JSON.stringify({ obligationId, id, instance: tickInstance, pid: process.pid, start }));
          }
          return members;
        });
        if (!claims.length) continue;
        for (const { id } of claims) liveTickClaims.add(id);
        const finish = (value, threw = false) => {
          const unsupported = !threw && value?.unsupported === true;
          const failed = threw || unsupported || value === false || value?.ok === false;
          let error = failed ? String(threw ? (value?.message ?? value) : (value?.error?.message ?? value?.error ?? value?.reason ?? 'dispatch_failed')) : null;
          let outcome = unsupported ? 'unsupported' : failed ? 'failed' : 'completed';
          atomic(() => {
            if (!failed) {
              // One callback can cover several claims. Undo any partial schedule
              // advance on a conflict, but commit the unresolved result for each claim.
              db.exec('SAVEPOINT tick_schedule');
              for (const { obligationId, ob, nextRunAt } of claims) {
                if (!advance.run(nowIso, nextRunAt, obligationId, ob.last_run_at, ob.next_run_at).changes) {
                  db.exec('ROLLBACK TO tick_schedule');
                  outcome = 'unresolved';
                  error = 'Obligation schedule changed during dispatch';
                  break;
                }
              }
              db.exec('RELEASE tick_schedule');
            }
            for (const { obligationId, id } of claims) {
              const last = latest.get(obligationId);
              if (last?.event_type !== 'obligation_claim' || JSON.parse(last.payload_json).id !== id) throw new Error('Obligation claim lost');
              record.run(nowIso, 'obligation_result', JSON.stringify({ obligationId, id, outcome, error }));
            }
          });
          for (const { obligationId, id, ob, nextRunAt } of claims) {
            liveTickClaims.delete(id);
            if (outcome !== 'completed') dispatchErrors.push({ obligationId, outcome, error });
            else dispatched.push({ ...ob, last_run_at: nowIso, next_run_at: nextRunAt });
          }
          if (failed && deferTailOnFailure && !unsupported) skipRest('after_dispatch_failure');
        };
        let value;
        try {
          const first = claims[0];
          if (forcedRows == null) first.nextRunAt = computeNextCronIso(first.ob.cadence_cron, nowDate);
          value = dispatchFn({ ...first.ob, last_run_at: nowIso, next_run_at: first.nextRunAt });
          if (value != null && typeof value.then === 'function') {
            return Promise.resolve(value).then(v => finish(v), err => finish(err, true)).then(step);
          }
        } catch (err) {
          finish(err, true);
          continue;
        }
        finish(value);
      }
      return {
        ok: dispatchErrors.length === 0 && unprocessed.length === 0,
        dispatched,
        ...(dispatchErrors.length ? { dispatchErrors } : {}),
        ...(unprocessed.length ? { unprocessed } : {})
      };
    };
    return step();
  }

  function canFinalReview({ writerFamily, reviewerFamily } = {}) {
    if (teamConfig?.sameFamilyNotFinalReview === false) return true;
    if (!writerFamily || !reviewerFamily) return false;
    return String(writerFamily).trim().toLowerCase() !== String(reviewerFamily).trim().toLowerCase();
  }

  return {
    db,
    close() {
      if (ownsDb) {
        try { db.close(); } catch {}
      }
    },
    createProject,
    createTask,
    assignRole,
    startRun,
    acquireLeases,
    acquireWriteLease,
    reclaimDeadLeases,
    releaseLease,
    swapMaster,
    submitRunVerdict,
    commitRoleResult,
    tickObligations,
    computeNextCronIso,
    canFinalReview,
    acquireRunSlot: (opts) => acquireRunSlot(db, opts)
  };
}

function parseCronField(field, minVal, maxVal) {
  if (field === '*') return null;
  const allowed = new Set();
  for (const part of String(field).split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const stepParts = trimmed.split('/');
    const step = stepParts.length === 2 ? Number.parseInt(stepParts[1], 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    const rangePart = stepParts[0];
    let start = minVal;
    let end = maxVal;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(x => Number.parseInt(x, 10));
        if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
        start = Math.max(minVal, a);
        end = Math.min(maxVal, b);
      } else {
        const n = Number.parseInt(rangePart, 10);
        if (!Number.isInteger(n)) return null;
        start = n;
        end = stepParts.length === 2 ? maxVal : n;
      }
    }
    for (let v = start; v <= end; v += step) {
      if (v >= minVal && v <= maxVal) allowed.add(v);
    }
  }
  return allowed.size > 0 ? allowed : null;
}

export function computeNextCronIso(cronExpr, fromDate) {
  const baseDate = fromDate instanceof Date ? fromDate : new Date(fromDate);
  const fallback = new Date(baseDate.getTime() + 60 * 60 * 1000).toISOString();
  const parts = String(cronExpr ?? '').trim().split(/\s+/);
  if (parts.length !== 5) return fallback;
  const mins = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const doms = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12);
  const dows = parseCronField(parts[4], 0, 7);
  const normDows = dows
    ? new Set([...dows].map(d => (d === 7 ? 0 : d)))
    : null;

  const cursor = new Date(baseDate.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);

  const limitMs = baseDate.getTime() + 366 * 24 * 60 * 60 * 1000;
  while (cursor.getTime() <= limitMs) {
    if (months && !months.has(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if ((doms && !doms.has(cursor.getUTCDate())) || (normDows && !normDows.has(cursor.getUTCDay()))) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (hours && !hours.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (mins && !mins.has(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.toISOString();
  }
  return fallback;
}
