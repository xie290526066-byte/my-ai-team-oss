// Strict private-path exclusion & outbound sanitization. Zero filesystem writes.
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const DISPLAY_STRIP_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu;
const CANON_STRIP_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}\p{Me}\p{Mc}\u2800]/gu;
const CANON_STRIP_SINGLE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}\p{Me}\p{Mc}\u2800]/u;
const MAX_SYMLINK_HOPS = 16;

const PRIVATE_PATH_PATTERNS = [
  /(?:^|[\\/])(?:\.?_?secrets|\.sandbox-secrets|private|\.ssh|\.aws)(?:$|[\\/])/i,
  /(?:私人目录|个人档案|家庭档案)/,
  /(?:^|[\\/])(?:auth|oauth_creds)\.json$/i,
  /(?:^|[\\/])(?:daemon|session)\.token$/i,
  /(?:^|[\\/])\.cursor[\\/]mcp\.json$/i,
  /(?:^|[\\/])[^\\/]*credentials[^\\/]*\.json$/i,
  /(?:^|[\\/])credentials(?:$|[\\/\s._()[\]{}（）【】《》「」『』-])/i,
  /(?:^|[\\/])\.env(?!\.(?:example|sample|template)$)(?:\.[^\\/]*)?$/i,
  /\.(?:dpapi|pem|key|pfx|p12|kdbx)$/i
];

let runtimeExtraPrivateLiterals = [];

function escapeRegexLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeExtraPrivateList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[,;\r\n]+/);
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const clean = String(item ?? '').trim();
    if (!clean || clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function setExtraPrivatePatterns(list = []) {
  runtimeExtraPrivateLiterals = normalizeExtraPrivateList(list);
}

export function getExtraPrivatePatterns() {
  const fromEnv = normalizeExtraPrivateList(process.env.MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS ?? '');
  return normalizeExtraPrivateList([...fromEnv, ...runtimeExtraPrivateLiterals]);
}

function getExtraPrivateRegexes() {
  return getExtraPrivatePatterns().map(lit => new RegExp(escapeRegexLiteral(lit), 'gi'));
}

function matchesExtraPrivatePattern(s) {
  if (!s) return false;
  const patterns = getExtraPrivatePatterns();
  if (patterns.length === 0) return false;
  const lower = String(s).toLowerCase();
  return patterns.some(lit => lower.includes(lit.toLowerCase()));
}

const CN_PERSONAL_QUALIFIER_SRC = '(?:我[\\s._:-]*的|我[\\s._:-]*家(?:[\\s._:-]*的)?|个人|家庭|本人|父母|孩子|家人)';
const CN_PERSONAL_QUALIFIER_RE = new RegExp(CN_PERSONAL_QUALIFIER_SRC);
const CN_PERSONAL_QUALIFIER_GLOBAL_RE = new RegExp(CN_PERSONAL_QUALIFIER_SRC, 'g');
const PATH_HEALTH_TERM_RE = /(?:健康|health[-_\s]?check)/i;
const TECH_HEALTH_TERM_SRC =
  '(?:每日健康巡检|(?:系统|服务|零额度|接口|节点|端口|网关|定时|自动|Codex\\s*|Grok\\s*|反重力\\s*|AI\\s*)健康(?:检查|巡检)?|(?<![A-Za-z])health[-_\\s]?checks?(?![A-Za-z]))';
const TECH_HEALTH_WHITELIST_RE = new RegExp(TECH_HEALTH_TERM_SRC, 'gi');
const SHALLOW_TECH_HEALTH_RE = new RegExp(TECH_HEALTH_TERM_SRC, 'gi');
const ANY_HEALTH_TERM_RE = new RegExp(
  '(?:每日健康巡检|(?:系统|服务|零额度|接口|节点|端口|网关|定时|自动|Codex\\s*|Grok\\s*|反重力\\s*|AI\\s*)健康(?:检查|巡检)?|健康检查|(?:(?<![A-Za-z])|(?<=my|personal|family))health[-_\\s]?checks?(?![A-Za-z]))',
  'gi'
);
const PRIVATE_SUBSTRING_RE = /(?:健康|房租|体检|用药|病历|體檢|病歷|用藥|(?<![A-Za-z])(?:medical|rent)(?![A-Za-z]))/i;
const CLAUSE_BREAK_CHAR_RE = /[\r\n,，;；。!?！？"'`<>《》【】「」『』\[\]]/;

const BRACKETED_CN_HEALTH_1_RE = new RegExp(
  `${CN_PERSONAL_QUALIFIER_SRC}(?:[\\s._:-]*的)?[\\s._:-]*[【\\[《「『(][^】\\]》」』)\\r\\n]{0,32}(?:健康|health[-_\\s]?check)[^】\\]》」』)\\r\\n]{0,32}[】\\]》」』)](?:[^\\s"'\`<>|）】，；,;()[\\]{}]*\\.[A-Za-z0-9]{1,8})?`,
  'gi'
);
const BRACKETED_CN_HEALTH_2_RE = new RegExp(
  `${CN_PERSONAL_QUALIFIER_SRC}(?:[\\s._:-]*的)?[\\s._:-]*[【\\[《「『(][^】\\]》」』)\\r\\n]{1,32}[】\\]》」』)][\\s._:-]*(?:每日健康巡检|系统健康(?:检查)?|服务健康(?:检查)?|健康检查|健康|health[-_\\s]?check)(?:[^\\s"'\`<>|）】，；,;()[\\]{}]*\\.[A-Za-z0-9]{1,8})?`,
  'gi'
);
const BRACKETED_CN_HEALTH_3_RE = new RegExp(
  `(?:每日健康巡检|系统健康(?:检查)?|服务健康(?:检查)?|健康检查|(?<![A-Za-z])health[-_\\s]?checks?(?![A-Za-z]))[\\s._:-]*[【\\[《「『(][^】\\]》」』)\\r\\n]{0,16}${CN_PERSONAL_QUALIFIER_SRC}[^】\\]》」』)\\r\\n]{0,16}[】\\]》」』)](?:[^\\s"'\`<>|）】，；,;()[\\]{}]*\\.[A-Za-z0-9]{1,8})?`,
  'gi'
);
const FILENAME_CHUNK_RE = /[^\s"'`(（\[【《「『,;:=\\/]+/g;
const FILENAME_TRAIL_CHARS = new Set([
  ' ', '\t', '\r', '\n', '\v', '\f', '\u00a0', '\u3000',
  '"', "'", '`', ')', '）', ']', '】', '》', '」', '』', '>', ',', ';', '。', '：', ':', '!', '?', '！', '？'
]);
function stripFilenameTrailingDelims(str) {
  let end = str.length;
  while (end > 0) {
    const ch = str[end - 1];
    if (FILENAME_TRAIL_CHARS.has(ch) || /\s/.test(ch)) {
      end--;
    } else {
      break;
    }
  }
  return str.slice(0, end);
}
const SLASH_PREFIX_IN_CLAUSE_RE =
  /(?:^|[\s"'`(（\[【《「『,;:=])((?:[A-Za-z]:[\\/]|[.~]{0,2}[\\/]|[^\s"'`()[\]{}（）【】<>《》「」『』,;。：:=!?！？\\/]+[\\/])(?:[^\s"'`<>|）】，；,;:=]*[\\/])?)$/;
const LEFT_EN_GLUED_RE = /(?<![A-Za-z0-9])(my|personal|family)$/i;
const LEFT_EN_SEP_RE =
  /(?:^|[^A-Za-z0-9])((?:my(?!-ai-team(?![A-Za-z0-9]))|personal|family)(?:[-_.\s:()]+(?:[A-Za-z0-9]+[-_.\s:()]+)*|[-_.\s:()]*))$/i;
const LEFT_CN_BEFORE_EN_RE = new RegExp(
  `${CN_PERSONAL_QUALIFIER_SRC}(?:[\\s._:-]*的)?[\\s._:(-]*(?:[A-Za-z0-9]+[-_.\\s:()]+)*$`,
  'i'
);
const LEFT_CN_COMPOUND_RE = new RegExp(
  `${CN_PERSONAL_QUALIFIER_SRC}(?:[\\s._:-]*的)?[\\s._:(-]{0,4}$`
);
const LEFT_CN_BARE_RE = new RegExp(
  `${CN_PERSONAL_QUALIFIER_SRC}(?:[\\s._:-]*的)?[\\s._:(-]{0,4}[^\\s"'\`()[\\]{}（）【】<>《》「」『』,;。：:!?！？\\\\/]{0,4}$`
);
const RIGHT_EN_NONSPACE_RE =
  /^((?:[-_.:()]+(?:[A-Za-z0-9]+[-_.:()]+)*)?(?:my(?!-ai-team(?![A-Za-z0-9]))|personal|family)[A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*(?:\.[A-Za-z0-9]{1,8})?)(?=$|[^A-Za-z0-9])/i;
const RIGHT_EN_SPACE_RE =
  /^(\s+(?:[A-Za-z0-9._-]+\s+){0,2}(?:my(?!-ai-team(?![A-Za-z0-9]))|personal|family)(?:\.[A-Za-z0-9]{1,8})?)(?=$|[^A-Za-z0-9])/i;
const RIGHT_CN_POST_RE = new RegExp(
  `^([\\s._:/\\\\)-]{0,4}(?:的[\\s._:-]*)?${CN_PERSONAL_QUALIFIER_SRC}(?:[^\\s"'\`()[\\]{}（）【】<>《》「」『』,;。：:!?！？\\\\/]*))`
);

function isPersonalEnglishSegment(seg, segHasHealth) {
  const stem = String(seg ?? '').replace(/(?:\.[A-Za-z0-9]{1,8})+$/, '');
  if (/^(?:my|personal|family)(?:[-_.]?\d+)*$/i.test(stem)) return true;
  if (/(?:^|[^A-Za-z0-9])(?:personal|family)(?=$|[^A-Za-z0-9])/i.test(seg)) return true;
  if (
    !/(?:^|[^A-Za-z0-9])my-ai-team(?=$|[^A-Za-z0-9])/i.test(seg) &&
    /(?:^|[^A-Za-z0-9])my(?!-ai-team(?=$|[^A-Za-z0-9]))(?:health[-_\s]?check)?(?=$|[^A-Za-z0-9])/i.test(seg)
  ) {
    return true;
  }
  if (
    segHasHealth &&
    !/(?:^|[^A-Za-z0-9])my-ai-team(?=$|[^A-Za-z0-9])/i.test(seg) &&
    /(?:^|[^A-Za-z0-9])(?:my|personal|family)(?:health[-_\s]?check)?(?=$|[^A-Za-z0-9])/i.test(seg)
  ) {
    return true;
  }
  if (/(?:^|[^A-Za-z0-9])(?:my|personal|family)health[-_\s]?check(?=$|[^A-Za-z0-9])/i.test(seg)) return true;
  return false;
}

function hasPersonalQualifiedHealthInPath(pathStr) {
  const s = String(pathStr ?? '');
  if (!PATH_HEALTH_TERM_RE.test(s)) return false;
  if (CN_PERSONAL_QUALIFIER_RE.test(s)) return true;
  const segments = s.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (isPersonalEnglishSegment(seg, PATH_HEALTH_TERM_RE.test(seg))) return true;
  }
  return false;
}

const EN_RUN_CHAR_RE = /[A-Za-z0-9\-_.\s:()]/;
const EN_SEP_CHAR_RE = /[-_.\s:()]/;
const EN_RIGHT_CHAR_RE = /[A-Za-z0-9\-_.:()]/;
const EN_QUAL_PRESENT_RE = /(?:my(?!-ai-team(?![A-Za-z0-9]))|personal|family)/i;
const EN_QUAL_BOUNDED_RE = /(?:^|[^A-Za-z0-9])(my(?!-ai-team(?![A-Za-z0-9]))|personal|family)(?=$|[^A-Za-z0-9])/gi;
const RIGHT_EN_QUAL_RE = /[-_.:()](my(?!-ai-team(?![A-Za-z0-9]))|personal|family)/i;
const RIGHT_EN_GLUED_START_RE = /^(?:my(?!-ai-team(?![A-Za-z0-9]))|personal|family)/i;
const WS_SEG_PF_RE = /(?:^|[^A-Za-z0-9])(?:personal|family)(?:health[-_\s]?check)?(?=$|[^A-Za-z0-9])/gi;
const WS_SEG_MY_RE = /(?:^|[^A-Za-z0-9])my(?!-ai-team(?![A-Za-z0-9]))(?:health[-_\s]?check)?(?=$|[^A-Za-z0-9])/gi;
const WS_SEG_MY_AI_TEAM_RE = /(?:^|[^A-Za-z0-9])my-ai-team(?=$|[^A-Za-z0-9])/gi;

const SLASH_PREFIX_FAST_RE =
  /(?:secrets|private|\.ssh|\.aws|私人目录|个人档案|家庭档案|我|个人|家庭|本人|父母|孩子|家人|健康|房租|体检|用药|病历|(?:auth|oauth_creds)\.json|(?:daemon|session)\.token|\.cursor|mcp\.json|credentials|\.env|\.(?:dpapi|pem|key|pfx|p12|kdbx)|my(?!-ai-team(?![A-Za-z0-9]))|personal|family)/i;

function isSlashChar(ch) {
  return ch === '/' || ch === '\\';
}

function createClauseScanner(str) {
  const s = String(str ?? '');
  const n = s.length;
  const hasAnySlash = s.indexOf('/') !== -1 || s.indexOf('\\') !== -1;
  let leftStart = -1;
  let rightEnd = -1;
  let clauseHasSlash = false;
  let clauseHasEnQual = false;
  let clauseHasCnQual = false;
  let slashCursor = 0;
  let lastSlash = -1;
  let nextSlash = 0;

  // Monotonic EN-run tracker inside current segment
  let enRunStart = 0;
  let enFirstQualIdx = -1;
  let enCnQualStart = -1;
  let enQualScanCursor = 0;
  let enCursor = 0;

  // Monotonic right EN-run tracker
  let rightEnRunStart = -1;
  let rightEnRunEnd = -1;
  let rightEnHasQual = false;
  let rightEnQualCursor = 0;
  let rightEnNextQualStart = -1;
  let rightEnNextQualEnd = -1;
  let rightEnTailCacheStart = -1;
  let rightEnTailCacheEnd = -1;

  // Monotonic whitespace-run tracker & hoisted bracket map cache for right-slash lookahead
  let rightBracketSegStart = -1;
  let rightBracketSegEnd = -1;
  let rightBracketMatchMap = null;
  let wsRunStart = -1;
  let wsRunEnd = -1;
  let wsHasSlash = false;
  let wsSlashCheckedSegEnd = -1;
  let wsLastPersonalSegStart = -1;
  let wsTailHasPersonal = false;
  let wsSegLastCnStart = -1;
  let wsSegLastPfStart = -1;
  let wsSegLastMyStart = -1;
  let wsSegLastMyAiTeamStart = -1;

  // Monotonic slash-prefix stack and enclosing-slash tracker across entire string
  const slashStack = [];
  const findNextSlash = from => {
    for (let i = from; i < n; i++) {
      if (isSlashChar(s[i])) return i;
    }
    return n;
  };
  let nextAnySlash = hasAnySlash ? findNextSlash(0) : n;
  let segSlashCursor = 0;
  let segSlashPos = -1;
  let segHasSpaceSinceSlash = false;
  const segBracketStack = [];

  const resetEnTracker = idx => {
    enRunStart = idx;
    enFirstQualIdx = -1;
    enCnQualStart = -1;
    enQualScanCursor = idx;
  };

  const enterClause = (start, end) => {
    const prevRight = rightEnd;
    let ls = start;
    const minBack = prevRight >= 0 ? prevRight + 1 : 0;
    while (ls > minBack && !CLAUSE_BREAK_CHAR_RE.test(s[ls - 1])) {
      ls--;
    }
    let re = end;
    while (re < n && !CLAUSE_BREAK_CHAR_RE.test(s[re])) {
      re++;
    }
    leftStart = ls;
    rightEnd = re;
    const clause = s.slice(leftStart, rightEnd);
    clauseHasSlash = hasAnySlash ? (clause.indexOf('/') !== -1 || clause.indexOf('\\') !== -1) : false;
    clauseHasEnQual = EN_QUAL_PRESENT_RE.test(clause);
    clauseHasCnQual = CN_PERSONAL_QUALIFIER_RE.test(clause);
    slashCursor = leftStart;
    lastSlash = -1;
    nextSlash = end;
    enCursor = leftStart;
    resetEnTracker(leftStart);
    rightEnRunStart = -1;
    rightEnRunEnd = -1;
    rightEnHasQual = false;
    rightEnQualCursor = leftStart;
    rightEnNextQualStart = -1;
    rightEnNextQualEnd = -1;
    rightEnTailCacheStart = -1;
    rightEnTailCacheEnd = -1;
  };

  const advanceTo = start => {
    if (clauseHasSlash) {
      while (slashCursor < start) {
        if (isSlashChar(s[slashCursor])) {
          lastSlash = slashCursor;
        }
        slashCursor++;
      }
    } else {
      slashCursor = start;
    }

    if (clauseHasEnQual || clauseHasCnQual) {
      const segStart = lastSlash >= leftStart ? lastSlash + 1 : leftStart;
      if (enCursor < segStart) {
        enCursor = segStart;
        resetEnTracker(segStart);
      }
      while (enCursor < start) {
        const ch = s[enCursor];
        if (!EN_RUN_CHAR_RE.test(ch)) {
          resetEnTracker(enCursor + 1);
        } else if (enCursor === enRunStart && clauseHasCnQual) {
          const preWin = s.slice(Math.max(segStart, enRunStart - 32), enRunStart);
          const cnM = new RegExp(`${CN_PERSONAL_QUALIFIER_SRC}(?:[\\s._:-]*的)?$`).exec(preWin);
          if (cnM) {
            enCnQualStart = enRunStart - cnM[0].length;
          }
        }
        enCursor++;
      }
      if (clauseHasEnQual && enFirstQualIdx === -1 && start > enRunStart && enQualScanCursor < start) {
        const scanFrom = Math.max(enRunStart, enQualScanCursor);
        EN_QUAL_BOUNDED_RE.lastIndex = scanFrom === enRunStart && scanFrom > 0 ? scanFrom - 1 : scanFrom;
        let qm;
        while ((qm = EN_QUAL_BOUNDED_RE.exec(s)) !== null) {
          const qStart = qm.index + (qm[0].length - qm[1].length);
          const qEnd = qStart + qm[1].length;
          if (qStart < enRunStart) {
            enQualScanCursor = qEnd;
            continue;
          }
          if (qEnd > start) {
            enQualScanCursor = qm.index;
            break;
          }
          enQualScanCursor = qEnd;
          if (qEnd < start && EN_SEP_CHAR_RE.test(s[qEnd])) {
            enFirstQualIdx = qStart;
            break;
          }
        }
        if (qm === null) {
          enQualScanCursor = n;
        }
      }
    } else {
      enCursor = start;
    }
  };

  const getNextSlashFrom = end => {
    if (!clauseHasSlash) return rightEnd;
    if (nextSlash < end) nextSlash = end;
    while (nextSlash < rightEnd && !isSlashChar(s[nextSlash])) {
      nextSlash++;
    }
    return nextSlash;
  };

  const getSlashPrefix = start => {
    if (!hasAnySlash || start <= 0 || !isSlashChar(s[start - 1])) {
      return { matched: false, prefixStart: start };
    }
    let curTop = slashStack.length ? slashStack[slashStack.length - 1] : null;
    if (curTop && curTop.end === start) {
      return { matched: curTop.personal, prefixStart: curTop.start };
    }
    let i = start - 1;
    let prefixStart = 0;
    let matchedTop = null;
    while (true) {
      if (curTop && i === curTop.end - 1) {
        matchedTop = curTop;
        prefixStart = curTop.start;
        break;
      }
      if (curTop && i < curTop.end - 1) {
        slashStack.pop();
        curTop = slashStack.length ? slashStack[slashStack.length - 1] : null;
        continue;
      }
      if (!curTop && i < 0) {
        prefixStart = 0;
        break;
      }
      const minBound = curTop ? curTop.end : 0;
      const ch = s[i];
      if (CLOSE_TO_OPEN[ch]) {
        const openIdx = findBalancedBracketStart(s, i, 0);
        if (openIdx === -1) {
          prefixStart = i + 1;
          break;
        }
        i = openIdx - 1;
        continue;
      }
      if (
        ch === ':' &&
        i + 1 < start &&
        isSlashChar(s[i + 1]) &&
        i - 1 >= minBound &&
        /[A-Za-z]/.test(s[i - 1]) &&
        (i - 1 === minBound || !/[A-Za-z0-9_]/.test(s[i - 2]))
      ) {
        prefixStart = i - 1;
        break;
      }
      if (FIRST_SEG_STOP_RE.test(ch)) {
        prefixStart = i + 1;
        break;
      }
      i--;
    }
    const sliceStart = matchedTop ? matchedTop.end : prefixStart;
    const newSlice = s.slice(sliceStart, start);
    const newPersonal = SLASH_PREFIX_FAST_RE.test(newSlice)
      ? matchesPrivatePattern(`${newSlice}health-check`, { shallowWhitelist: true })
      : false;
    const isPersonal = (matchedTop ? matchedTop.personal : false) || newPersonal;
    if (matchedTop) {
      matchedTop.end = start;
      matchedTop.personal = isPersonal;
    } else {
      slashStack.push({ start: prefixStart, end: start, personal: isPersonal });
    }
    return { matched: isPersonal, prefixStart };
  };

  const advanceSegSlashTo = target => {
    if (!hasAnySlash) {
      segSlashCursor = target;
      return;
    }
    while (segSlashCursor < target) {
      if (segSlashPos === -1 && segBracketStack.length === 0 && segSlashCursor < nextAnySlash) {
        if (target <= nextAnySlash) {
          segSlashCursor = target;
          return;
        }
        segSlashCursor = nextAnySlash;
        continue;
      }
      const ch = s[segSlashCursor];
      if (isSlashChar(ch)) {
        segBracketStack.length = 0;
        segSlashPos = segSlashCursor;
        segHasSpaceSinceSlash = false;
        nextAnySlash = findNextSlash(segSlashCursor + 1);
      } else if (isSegmentHardBreakChar(ch)) {
        segBracketStack.length = 0;
        segSlashPos = -1;
        segHasSpaceSinceSlash = false;
      } else if (OPEN_TO_CLOSE[ch]) {
        segBracketStack.push({
          expectedClose: OPEN_TO_CLOSE[ch],
          slash: segSlashPos,
          hasSpace: segHasSpaceSinceSlash
        });
        segSlashPos = -1;
        segHasSpaceSinceSlash = false;
      } else if (CLOSE_TO_OPEN[ch]) {
        if (segBracketStack.length > 0 && segBracketStack[segBracketStack.length - 1].expectedClose === ch) {
          const popped = segBracketStack.pop();
          segSlashPos = popped.slash;
          segHasSpaceSinceSlash = popped.hasSpace;
        } else {
          segBracketStack.length = 0;
          segSlashPos = -1;
          segHasSpaceSinceSlash = false;
        }
      } else if (segBracketStack.length === 0) {
        if (/\s/.test(ch)) {
          if (segSlashPos !== -1) segHasSpaceSinceSlash = true;
        } else if (FIRST_SEG_STOP_RE.test(ch)) {
          segSlashPos = -1;
          segHasSpaceSinceSlash = false;
        }
      }
      segSlashCursor++;
    }
  };

  const isRightPathStopChar = ch =>
    isPathStopChar(ch, true) ||
    ch === '。' ||
    ch === '！' ||
    ch === '？' ||
    ch === '!' ||
    ch === '?' ||
    ch === '：' ||
    ch === ':' ||
    ch === '=';

  const scanRightSlashSpan = fromIdx => {
    let i = fromIdx;
    while (i < n) {
      const ch = s[i];
      if (isRightPathStopChar(ch) || CLOSE_TO_OPEN[ch]) break;
      if (OPEN_TO_CLOSE[ch]) {
        if (i < rightBracketSegStart || i >= rightBracketSegEnd) {
          const computed = computeBracketMatchMap(s, i);
          rightBracketSegStart = i;
          rightBracketSegEnd = computed.segEnd;
          rightBracketMatchMap = computed.map;
        }
        const closeIdx = rightBracketMatchMap.get(i);
        if (closeIdx !== undefined) {
          i = closeIdx + 1;
          continue;
        }
        break;
      }
      i++;
    }
    return i;
  };

  const ensureWsRun = fromIdx => {
    if (fromIdx < wsRunStart || fromIdx >= wsRunEnd) {
      const wEnd = scanRightSlashSpan(fromIdx);
      wsRunStart = fromIdx;
      wsRunEnd = wEnd;
      wsHasSlash = false;
      wsSlashCheckedSegEnd = -1;
      wsLastPersonalSegStart = -1;
      const wsSlice = s.slice(wsRunStart, wsRunEnd);
      wsHasSlash = wsSlice.indexOf('/') !== -1 || wsSlice.indexOf('\\') !== -1;
      if (wsHasSlash && (CN_PERSONAL_QUALIFIER_RE.test(wsSlice) || EN_QUAL_PRESENT_RE.test(wsSlice))) {
        let sp = wsRunStart;
        while (sp < wsRunEnd) {
          while (sp < wsRunEnd && isSlashChar(s[sp])) sp++;
          if (sp >= wsRunEnd) break;
          let se = sp;
          while (se < wsRunEnd && !isSlashChar(s[se])) se++;
          const seg = s.slice(sp, se);
          if (CN_PERSONAL_QUALIFIER_RE.test(seg) || isPersonalEnglishSegment(seg, PATH_HEALTH_TERM_RE.test(seg))) {
            wsLastPersonalSegStart = sp;
          }
          sp = se;
        }
      }
    }
  };

  const computeTailEnd = (qStart, limit) => {
    if (qStart >= rightEnTailCacheStart && qStart < rightEnTailCacheEnd && limit >= rightEnTailCacheEnd) {
      return rightEnTailCacheEnd;
    }
    let p = qStart;
    while (p < limit) {
      const ch = s[p];
      if (/[A-Za-z0-9]/.test(ch)) {
        p++;
      } else if ((ch === '-' || ch === '_' || ch === '.') && p + 1 < limit && /[A-Za-z0-9]/.test(s[p + 1])) {
        p += 2;
      } else {
        break;
      }
    }
    rightEnTailCacheStart = qStart;
    rightEnTailCacheEnd = p;
    return p;
  };

  const findLastMatchStart = (re, text, baseOffset) => {
    re.lastIndex = 0;
    let last = -1;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      const sepLen = /^[^A-Za-z0-9]/.test(m[0]) ? 1 : 0;
      last = baseOffset + m.index + sepLen;
    }
    return last;
  };

  return {
    locate(start, end) {
      if (leftStart === -1 || start >= rightEnd) {
        enterClause(start, end);
      }
      advanceTo(start);
      advanceSegSlashTo(start);
      const segStart = lastSlash >= leftStart ? lastSlash + 1 : leftStart;
      const segEnd = getNextSlashFrom(end);
      const enclosingSlashIdx = hasAnySlash
        ? (start > 0 && isSlashChar(s[start - 1]) ? start - 1 : segSlashPos)
        : -1;
      const enclosingSlashHasSpace = hasAnySlash
        ? (start > 0 && isSlashChar(s[start - 1]) ? false : segHasSpaceSinceSlash)
        : false;
      const slashInfo = enclosingSlashIdx !== -1
        ? getSlashPrefix(enclosingSlashIdx + 1)
        : null;
      return {
        leftStart,
        rightEnd,
        segStart,
        segEnd,
        clauseHasSlash,
        clauseHasEnQual,
        clauseHasCnQual,
        enclosingSlashIdx,
        enclosingSlashHasSpace,
        hasSlashPrefixMatch: slashInfo ? slashInfo.matched : false,
        slashPrefixStart: slashInfo ? slashInfo.prefixStart : start,
        enRunStart,
        enFirstQualIdx,
        enCnQualStart,
        getRightEnMatchEnd(fromIdx) {
          if (!clauseHasEnQual || fromIdx >= segEnd || !EN_RIGHT_CHAR_RE.test(s[fromIdx])) return -1;
          if (fromIdx < rightEnRunStart || fromIdx >= rightEnRunEnd) {
            let rEnd = fromIdx;
            while (rEnd < segEnd && EN_RIGHT_CHAR_RE.test(s[rEnd])) rEnd++;
            rightEnRunStart = fromIdx;
            rightEnRunEnd = rEnd;
            rightEnQualCursor = fromIdx;
            rightEnNextQualStart = -1;
            rightEnNextQualEnd = -1;
            rightEnHasQual = EN_QUAL_PRESENT_RE.test(s.slice(fromIdx, rEnd));
          }
          if (!rightEnHasQual) return -1;
          const ch = s[fromIdx];
          if (ch !== '-' && ch !== '_' && ch !== '.' && ch !== ':' && ch !== '(' && ch !== ')') {
            if (!RIGHT_EN_GLUED_START_RE.test(s.slice(fromIdx, Math.min(rightEnRunEnd, fromIdx + 16)))) {
              return -1;
            }
            return computeTailEnd(fromIdx, rightEnRunEnd);
          }
          if (rightEnNextQualStart !== -1 && rightEnNextQualStart > fromIdx) {
            return rightEnNextQualEnd;
          }
          rightEnNextQualStart = -1;
          const scanStart = Math.max(fromIdx, rightEnQualCursor);
          if (scanStart >= rightEnRunEnd) return -1;
          const qm = RIGHT_EN_QUAL_RE.exec(s.slice(scanStart, rightEnRunEnd));
          if (qm) {
            rightEnNextQualStart = scanStart + qm.index + 1;
            rightEnNextQualEnd = computeTailEnd(rightEnNextQualStart, rightEnRunEnd);
            rightEnQualCursor = rightEnNextQualStart;
            return rightEnNextQualEnd;
          }
          rightEnQualCursor = rightEnRunEnd;
          return -1;
        },
        hasRightSlashPersonal(fromIdx) {
          if (!hasAnySlash || fromIdx >= n || /\s/.test(s[fromIdx]) || isRightPathStopChar(s[fromIdx]) || CLOSE_TO_OPEN[s[fromIdx]]) {
            return false;
          }
          ensureWsRun(fromIdx);
          if (!wsHasSlash || wsLastPersonalSegStart === -1) return false;
          let curSegEnd = segEnd;
          if (curSegEnd < fromIdx || (curSegEnd < wsRunEnd && !isSlashChar(s[curSegEnd]))) {
            curSegEnd = fromIdx;
            while (curSegEnd < wsRunEnd && !isSlashChar(s[curSegEnd])) curSegEnd++;
          }
          if (curSegEnd >= wsRunEnd) return false;
          if (wsSlashCheckedSegEnd !== curSegEnd) {
            wsSlashCheckedSegEnd = curSegEnd;
            wsTailHasPersonal = wsLastPersonalSegStart > curSegEnd;
            const curSegBase = Math.max(wsRunStart, segStart);
            const segSlice = s.slice(curSegBase, curSegEnd);
            CN_PERSONAL_QUALIFIER_GLOBAL_RE.lastIndex = 0;
            let cm;
            wsSegLastCnStart = -1;
            while ((cm = CN_PERSONAL_QUALIFIER_GLOBAL_RE.exec(segSlice)) !== null) {
              wsSegLastCnStart = curSegBase + cm.index;
            }
            wsSegLastPfStart = findLastMatchStart(WS_SEG_PF_RE, segSlice, curSegBase);
            wsSegLastMyStart = findLastMatchStart(WS_SEG_MY_RE, segSlice, curSegBase);
            wsSegLastMyAiTeamStart = findLastMatchStart(WS_SEG_MY_AI_TEAM_RE, segSlice, curSegBase);
          }
          if (wsTailHasPersonal) return true;
          if (wsSegLastCnStart >= fromIdx) return true;
          if (wsSegLastPfStart >= fromIdx) return true;
          if (wsSegLastMyStart >= fromIdx && wsSegLastMyAiTeamStart < fromIdx) return true;
          return false;
        },
        getRightSlashEnd(fromIdx) {
          if (!hasAnySlash) return fromIdx;
          ensureWsRun(fromIdx);
          return wsRunEnd;
        }
      };
    }
  };
}

function getClauseSliceAround(str, start, end) {
  let leftStart = start;
  while (leftStart > 0 && !CLAUSE_BREAK_CHAR_RE.test(str[leftStart - 1])) {
    leftStart--;
  }
  let rightEnd = end;
  while (rightEnd < str.length && !CLAUSE_BREAK_CHAR_RE.test(str[rightEnd])) {
    rightEnd++;
  }
  return {
    leftStart,
    rightEnd,
    left: str.slice(leftStart, start),
    right: str.slice(end, rightEnd)
  };
}

function sliceBoundedWords(str, start, limitEnd, maxWords = 4) {
  let i = start;
  while (i < limitEnd && /\s/.test(str[i])) i++;
  if (i === start) return '';
  let words = 0;
  let inWord = false;
  while (i < limitEnd && words < maxWords) {
    if (/\s/.test(str[i])) {
      if (inWord) {
        words++;
        inWord = false;
      }
    } else {
      inWord = true;
    }
    i++;
  }
  return str.slice(start, i);
}

function findPersonalHealthSpans(canonStr) {
  const s = String(canonStr ?? '');
  if (!s || !PATH_HEALTH_TERM_RE.test(s)) return [];
  const rawSpans = [];

  for (const re of [BRACKETED_CN_HEALTH_1_RE, BRACKETED_CN_HEALTH_2_RE, BRACKETED_CN_HEALTH_3_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      rawSpans.push({ start: m.index, end: m.index + m[0].length });
    }
  }

  FILENAME_CHUNK_RE.lastIndex = 0;
  let fm;
  while ((fm = FILENAME_CHUNK_RE.exec(s)) !== null) {
    const tok = stripFilenameTrailingDelims(fm[0]);
    if (
      tok &&
      /\.[A-Za-z0-9]{1,8}$/.test(tok) &&
      !/[<>|]/.test(tok) &&
      PATH_HEALTH_TERM_RE.test(tok) &&
      (CN_PERSONAL_QUALIFIER_RE.test(tok) || isPersonalEnglishSegment(tok, true))
    ) {
      rawSpans.push({ start: fm.index, end: fm.index + tok.length });
    }
  }

  const scanner = createClauseScanner(s);
  ANY_HEALTH_TERM_RE.lastIndex = 0;
  let hm;
  while ((hm = ANY_HEALTH_TERM_RE.exec(s)) !== null) {
    const term = hm[0];
    const hStart = hm.index;
    const hEnd = hStart + term.length;
    const ctx = scanner.locate(hStart, hEnd);

    let baseEnd = hEnd;
    if (hEnd < ctx.rightEnd && s[hEnd] === '.') {
      const extMatch = /^\.[A-Za-z0-9]{1,8}(?=$|[^A-Za-z0-9])/.exec(s.slice(hEnd, Math.min(ctx.rightEnd, hEnd + 12)));
      if (extMatch) {
        baseEnd += extMatch[0].length;
      }
    }

    let matched = false;
    let spanStart = hStart;
    let spanEnd = baseEnd;

    // 3a. Slash-path prefix before health term
    if (ctx.hasSlashPrefixMatch) {
      spanStart = ctx.slashPrefixStart;
      matched = true;
    }

    // 3b. Clause-local left qualifier inside current path segment (no slash crossing)
    if (!matched && (ctx.clauseHasEnQual || ctx.clauseHasCnQual) && hStart > ctx.segStart) {
      if (/^health/i.test(term)) {
        if (ctx.clauseHasEnQual) {
          const tailSlice = s.slice(Math.max(ctx.segStart, hStart - 16), hStart);
          const glued = LEFT_EN_GLUED_RE.exec(tailSlice);
          if (glued) {
            spanStart = hStart - glued[1].length;
            matched = true;
          } else if (ctx.enFirstQualIdx !== -1 && hStart > ctx.enRunStart && EN_SEP_CHAR_RE.test(s[hStart - 1])) {
            spanStart = ctx.enFirstQualIdx;
            matched = true;
          }
        }
        if (!matched && ctx.clauseHasCnQual) {
          if (hStart > ctx.enRunStart && EN_SEP_CHAR_RE.test(s[hStart - 1])) {
            if (ctx.enCnQualStart !== -1) {
              spanStart = ctx.enCnQualStart;
              matched = true;
            }
          } else if (hStart === ctx.enRunStart || !EN_RUN_CHAR_RE.test(s[hStart - 1])) {
            const cnWin = s.slice(Math.max(ctx.segStart, hStart - 32), hStart);
            const cnEn = LEFT_CN_BEFORE_EN_RE.exec(cnWin);
            if (cnEn) {
              spanStart = hStart - cnEn[0].length;
              matched = true;
            }
          }
        }
      } else if (ctx.clauseHasCnQual) {
        const cnRe = term === '健康检查' ? LEFT_CN_BARE_RE : LEFT_CN_COMPOUND_RE;
        const cnWin = s.slice(Math.max(ctx.segStart, hStart - 32), hStart);
        const cnMatch = cnRe.exec(cnWin);
        if (cnMatch) {
          spanStart = hStart - cnMatch[0].length;
          matched = true;
        }
      }
    }

    // 3c. Right qualifier (within segment, space-separated EN post-qualifier, or CN post-qualifier)
    if (ctx.clauseHasEnQual && hEnd < ctx.segEnd) {
      const rEnEnd = ctx.getRightEnMatchEnd(hEnd);
      if (rEnEnd !== -1) {
        spanEnd = Math.max(spanEnd, rEnEnd);
        matched = true;
      } else if (/\s/.test(s[hEnd])) {
        const rEnSpace = RIGHT_EN_SPACE_RE.exec(sliceBoundedWords(s, hEnd, ctx.segEnd, 4));
        if (rEnSpace) {
          spanEnd = Math.max(spanEnd, hEnd + rEnSpace[1].length);
          matched = true;
        }
      }
    }
    if (ctx.clauseHasCnQual && hEnd < ctx.rightEnd && CN_PERSONAL_QUALIFIER_RE.test(s.slice(hEnd, Math.min(ctx.rightEnd, hEnd + 24)))) {
      let cEnd = hEnd;
      while (cEnd < ctx.rightEnd && !isSlashChar(s[cEnd]) && !/\s/.test(s[cEnd])) cEnd++;
      const rCnPost = RIGHT_CN_POST_RE.exec(s.slice(hEnd, cEnd));
      if (rCnPost) {
        spanEnd = Math.max(spanEnd, hEnd + rCnPost[1].length);
        matched = true;
      }
    }

    // 3d. Right-hand slash segments (e.g. Tech/health check/【personal】/2026.md, Tech/health check/personal/2026.md)
    if (ctx.hasRightSlashPersonal(hEnd)) {
      const rightSlashEnd = ctx.getRightSlashEnd(hEnd);
      const cleanEnd = hEnd + splitTrailingDelimiters(s.slice(hEnd, rightSlashEnd)).token.length;
      spanEnd = Math.max(spanEnd, cleanEnd);
      if (!matched && ctx.enclosingSlashIdx !== -1 && !ctx.enclosingSlashHasSpace) {
        spanStart = Math.min(spanStart, ctx.slashPrefixStart);
      }
      matched = true;
    }

    if (matched) {
      rawSpans.push({ start: spanStart, end: spanEnd });
    }
  }

  if (!rawSpans.length) return [];
  rawSpans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [rawSpans[0]];
  for (let i = 1; i < rawSpans.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = rawSpans[i];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function hasNearbyPersonalQualifier(str, matchStart, matchEnd, scanner = null) {
  const ctx = scanner ? scanner.locate(matchStart, matchEnd) : null;
  const term = str.slice(matchStart, matchEnd);

  if (!ctx) {
    const { left, right } = getClauseSliceAround(str, matchStart, matchEnd);
    const leftSeg = left.split(/[\\/]/).pop() ?? '';
    if (/^health/i.test(term)) {
      if (LEFT_EN_GLUED_RE.test(leftSeg) || LEFT_EN_SEP_RE.test(leftSeg) || LEFT_CN_BEFORE_EN_RE.test(leftSeg)) {
        return true;
      }
    } else {
      const cnRe = term === '健康检查' ? LEFT_CN_BARE_RE : LEFT_CN_COMPOUND_RE;
      if (cnRe.test(leftSeg)) return true;
    }
    const slashMatch = SLASH_PREFIX_IN_CLAUSE_RE.exec(left);
    if (slashMatch && hasPersonalQualifiedHealthInPath(`${slashMatch[1]}health-check`)) {
      return true;
    }
    const rightSeg = right.split(/[\\/]/)[0] ?? '';
    if (RIGHT_EN_NONSPACE_RE.test(rightSeg) || RIGHT_EN_SPACE_RE.test(rightSeg) || RIGHT_CN_POST_RE.test(right)) {
      return true;
    }
    const rightPathHead = right.split(/\s+/)[0] ?? '';
    if (/[\\/]/.test(rightPathHead) && hasPersonalQualifiedHealthInPath(`health-check${rightPathHead}`)) {
      return true;
    }
    return false;
  }

  if (ctx.hasSlashPrefixMatch) return true;

  if ((ctx.clauseHasEnQual || ctx.clauseHasCnQual) && matchStart > ctx.segStart) {
    if (/^health/i.test(term)) {
      if (ctx.clauseHasEnQual) {
        if (LEFT_EN_GLUED_RE.test(str.slice(Math.max(ctx.segStart, matchStart - 16), matchStart))) return true;
        if (ctx.enFirstQualIdx !== -1 && matchStart > ctx.enRunStart && EN_SEP_CHAR_RE.test(str[matchStart - 1])) {
          return true;
        }
      }
      if (ctx.clauseHasCnQual) {
        if (matchStart > ctx.enRunStart && EN_SEP_CHAR_RE.test(str[matchStart - 1])) {
          if (ctx.enCnQualStart !== -1) return true;
        } else if (matchStart === ctx.enRunStart || !EN_RUN_CHAR_RE.test(str[matchStart - 1])) {
          if (LEFT_CN_BEFORE_EN_RE.test(str.slice(Math.max(ctx.segStart, matchStart - 32), matchStart))) return true;
        }
      }
    } else if (ctx.clauseHasCnQual) {
      const cnRe = term === '健康检查' ? LEFT_CN_BARE_RE : LEFT_CN_COMPOUND_RE;
      if (cnRe.test(str.slice(Math.max(ctx.segStart, matchStart - 32), matchStart))) return true;
    }
  }

  if (ctx.clauseHasEnQual && matchEnd < ctx.segEnd) {
    if (ctx.getRightEnMatchEnd(matchEnd) !== -1) {
      return true;
    } else if (/\s/.test(str[matchEnd])) {
      if (RIGHT_EN_SPACE_RE.test(sliceBoundedWords(str, matchEnd, ctx.segEnd, 4))) return true;
    }
  }

  if (
    ctx.clauseHasCnQual &&
    matchEnd < ctx.rightEnd &&
    CN_PERSONAL_QUALIFIER_RE.test(str.slice(matchEnd, Math.min(ctx.rightEnd, matchEnd + 24)))
  ) {
    let cEnd = matchEnd;
    while (cEnd < ctx.rightEnd && !isSlashChar(str[cEnd]) && !/\s/.test(str[cEnd])) cEnd++;
    if (RIGHT_CN_POST_RE.test(str.slice(matchEnd, cEnd))) return true;
  }

  if (ctx.hasRightSlashPersonal(matchEnd)) {
    return true;
  }
  return false;
}

export function hasPersonalQualifiedHealthText(str) {
  const norm = normalizeSecurityText(str);
  return findPersonalHealthSpans(norm).length > 0;
}

export function stripTechHealthWhitelist(str) {
  const norm = normalizeSecurityText(str);
  if (!PATH_HEALTH_TERM_RE.test(norm)) return norm;
  const personalSpans = findPersonalHealthSpans(norm);
  const scanner = createClauseScanner(norm);
  let spIdx = 0;
  return norm.replace(TECH_HEALTH_WHITELIST_RE, (match, offset, full) => {
    const end = offset + match.length;
    while (spIdx < personalSpans.length && personalSpans[spIdx].end <= offset) spIdx++;
    if (spIdx < personalSpans.length && personalSpans[spIdx].start < end && personalSpans[spIdx].end > offset) {
      return match;
    }
    return hasNearbyPersonalQualifier(full, offset, end, scanner) ? match : '';
  });
}

export function decodePercentSequences(str) {
  return String(str ?? '').replace(/(?:%[0-9A-Fa-f]{2})+/g, seq => {
    try {
      return decodeURIComponent(seq);
    } catch {
      let out = '';
      const bytes = seq.match(/%[0-9A-Fa-f]{2}/g) ?? [];
      for (let i = 0; i < bytes.length; ) {
        const b = parseInt(bytes[i].slice(1), 16);
        let expectLen = 0;
        if (b < 0x80) expectLen = 1;
        else if (b >= 0xc2 && b <= 0xdf) expectLen = 2;
        else if (b >= 0xe0 && b <= 0xef) expectLen = 3;
        else if (b >= 0xf0 && b <= 0xf4) expectLen = 4;

        if (expectLen > 0 && i + expectLen <= bytes.length) {
          try {
            out += decodeURIComponent(bytes.slice(i, i + expectLen).join(''));
            i += expectLen;
            continue;
          } catch {}
        }
        out += bytes[i];
        i += 1;
      }
      return out;
    }
  });
}

const PRINTABLE_ASCII_RE = /^[\t\n\r\x20-\x7e]*$/;
const PLAIN_ASCII_CJK_RE = /^[\t\n\r\x20-\x7e\u3001\u3002\u3008-\u3011\u4e00-\u9fff]*$/;

function normalizeDisplaySecurityText(value) {
  const raw = String(value ?? '');
  if (PLAIN_ASCII_CJK_RE.test(raw)) return raw;
  return raw
    .replace(DISPLAY_STRIP_RE, '')
    .normalize('NFKC')
    .replace(DISPLAY_STRIP_RE, '')
    .replace(/\p{Zs}/gu, ' ');
}

export function normalizeSecurityText(value) {
  const raw = String(value ?? '');
  if (PLAIN_ASCII_CJK_RE.test(raw)) return raw;
  return raw
    .normalize('NFD')
    .replace(CANON_STRIP_RE, '')
    .normalize('NFKC')
    .replace(CANON_STRIP_RE, '')
    .replace(/\p{Zs}/gu, ' ');
}

const CANON_CHAR_CACHE = new Map();
let lastCanonCacheKey = null;
let lastCanonCacheVal = null;

function buildCanonicalMap(displayStr) {
  if (displayStr === lastCanonCacheKey && lastCanonCacheVal) {
    return lastCanonCacheVal;
  }
  let canon = '';
  const starts = [];
  const ends = [];
  for (let i = 0; i < displayStr.length; ) {
    const cp = displayStr.codePointAt(i);
    if (cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp <= 0x7e) || (cp >= 0x4e00 && cp <= 0x9fff)) {
      canon += displayStr[i];
      starts.push(i);
      ends.push(i + 1);
      i += 1;
      continue;
    }
    const len = cp > 0xffff ? 2 : 1;
    const ch = displayStr.slice(i, i + len);
    let c = CANON_CHAR_CACHE.get(ch);
    if (c === undefined) {
      c = ch
        .normalize('NFD')
        .replace(CANON_STRIP_RE, '')
        .normalize('NFKC')
        .replace(CANON_STRIP_RE, '')
        .replace(/\p{Zs}/gu, ' ');
      if (CANON_CHAR_CACHE.size >= 4096) CANON_CHAR_CACHE.clear();
      CANON_CHAR_CACHE.set(ch, c);
    }
    for (let j = 0; j < c.length; j++) {
      canon += c[j];
      starts.push(i);
      ends.push(i + len);
    }
    i += len;
  }
  const result = { canon, starts, ends };
  if (displayStr.length <= 2_000_000) {
    lastCanonCacheKey = displayStr;
    lastCanonCacheVal = result;
  }
  return result;
}

function toCanonicalString(displayStr) {
  if (PLAIN_ASCII_CJK_RE.test(displayStr)) return displayStr;
  return buildCanonicalMap(displayStr).canon;
}

function applyCanonSpansToDisplay(displayStr, canonEdits) {
  if (!canonEdits.length) return displayStr;
  const isPlain = PLAIN_ASCII_CJK_RE.test(displayStr);
  const { starts, ends } = isPlain ? { starts: null, ends: null } : buildCanonicalMap(displayStr);
  const mapped = [];
  for (const { cStart, cEnd, rep } of canonEdits) {
    if (cEnd <= cStart) continue;
    if (isPlain) {
      if (cStart >= displayStr.length) continue;
      mapped.push({ dStart: cStart, dEnd: Math.min(cEnd, displayStr.length), rep });
      continue;
    }
    if (cStart >= starts.length) continue;
    const dStart = starts[cStart];
    let dEnd = ends[Math.min(cEnd - 1, ends.length - 1)];
    while (dEnd < displayStr.length) {
      const cp = displayStr.codePointAt(dEnd);
      const len = cp > 0xffff ? 2 : 1;
      if (!CANON_STRIP_SINGLE_RE.test(displayStr.slice(dEnd, dEnd + len))) break;
      dEnd += len;
    }
    mapped.push({ dStart, dEnd, rep });
  }
  mapped.sort((a, b) => a.dStart - b.dStart || b.dEnd - a.dEnd);
  let out = '';
  let pos = 0;
  for (const e of mapped) {
    if (e.dStart < pos) continue;
    out += displayStr.slice(pos, e.dStart) + e.rep;
    pos = e.dEnd;
  }
  out += displayStr.slice(pos);
  return out;
}

function replaceViaCanonical(displayStr, re, replacer) {
  const canon = toCanonicalString(displayStr);
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const gre = new RegExp(re.source, flags);
  const edits = [];
  let m;
  while ((m = gre.exec(canon)) !== null) {
    if (m[0].length === 0) {
      gre.lastIndex++;
      continue;
    }
    const rep = typeof replacer === 'function'
      ? replacer(...m, m.index, canon)
      : String(replacer).replace(/\$([1-9]|&)/g, (_, k) => (k === '&' ? m[0] : (m[Number(k)] ?? '')));
    if (rep !== m[0]) {
      edits.push({ cStart: m.index, cEnd: m.index + m[0].length, rep });
    }
  }
  return applyCanonSpansToDisplay(displayStr, edits);
}

function replaceCanonicalSpans(displayStr, findSpansFn, replacer) {
  const canon = toCanonicalString(displayStr);
  const spans = findSpansFn(canon);
  if (!spans.length) return displayStr;
  const edits = [];
  for (const sp of spans) {
    const rep = replacer(sp.text, sp, canon);
    if (rep !== sp.text) {
      edits.push({ cStart: sp.start, cEnd: sp.end, rep });
    }
  }
  return applyCanonSpansToDisplay(displayStr, edits);
}

function extractFileUriParts(candidate) {
  const rawStr = String(candidate ?? '');
  if (
    !rawStr.includes(':') &&
    !rawStr.includes('\uff1a') &&
    !rawStr.includes('\ufe55') &&
    !rawStr.includes('\ufe13')
  ) {
    return null;
  }
  let s = normalizeSecurityText(rawStr).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!/^file:\/\//i.test(s)) return null;
  const qIdx = s.search(/[?#]/);
  const baseUri = qIdx === -1 ? s : s.slice(0, qIdx);
  const extraRaw = qIdx === -1 ? '' : s.slice(qIdx);
  const extraDec1 = extraRaw ? normalizeSecurityText(decodePercentSequences(extraRaw)) : '';
  const extraDec2 = extraDec1 ? normalizeSecurityText(decodePercentSequences(extraDec1)) : '';
  const baseDec1 = normalizeSecurityText(decodePercentSequences(baseUri));
  const baseDec2 = normalizeSecurityText(decodePercentSequences(baseDec1));
  const decQIdx = baseDec2.search(/[?#]/);
  const extras = [extraRaw, extraDec1, extraDec2];
  if (decQIdx !== -1) {
    extras.push(baseDec2.slice(decQIdx));
  }
  return {
    baseUri,
    extras: [...new Set(extras.filter(Boolean))]
  };
}

function normalizePathForCheck(candidate) {
  let s = normalizeSecurityText(candidate).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(s)) {
    const rest = s.slice(7);
    if (rest.startsWith('/') || /^localhost(?:$|[\\/])/i.test(rest)) {
      const localRest = rest.replace(/^localhost/i, '');
      s = decodePercentSequences(decodePercentSequences(localRest));
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    } else {
      const hostMatch = /^([^\\/]+)([\\/].*)?$/.exec(rest);
      if (hostMatch) {
        const host = decodePercentSequences(decodePercentSequences(hostMatch[1]));
        const tail = decodePercentSequences(decodePercentSequences(hostMatch[2] ?? '')).replace(/\//g, '\\');
        s = `\\\\${host}${tail}`;
      } else {
        s = decodePercentSequences(decodePercentSequences(rest));
      }
    }
    s = normalizeSecurityText(s).trim();
  }
  if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(s)) {
    s = '\\\\' + s.slice(8);
  } else if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(s)) {
    s = s.slice(4);
  }
  return s;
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

function hasWindowsAds(normalized) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) return false;
  let startOffset = 0;
  if (/^[A-Za-z]:/.test(normalized)) {
    startOffset = 2;
  } else {
    const uncMatch = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.exec(normalized);
    if (uncMatch) startOffset = uncMatch[0].length;
  }
  return normalized.indexOf(':', startOffset) !== -1;
}

function matchesPrivatePattern(pathStr, { shallowWhitelist = false } = {}) {
  if (!pathStr) return false;
  const matchesAny = s =>
    PRIVATE_PATH_PATTERNS.some(re => re.test(s)) ||
    matchesExtraPrivatePattern(s) ||
    hasPersonalQualifiedHealthInPath(s) ||
    PRIVATE_SUBSTRING_RE.test(shallowWhitelist ? s.replace(SHALLOW_TECH_HEALTH_RE, '') : stripTechHealthWhitelist(s));
  const matchesVariants = s => {
    if (!s) return false;
    if (matchesAny(s)) return true;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
      const assignMatch = /^[^\s:=\\/]+=([^\r\n]+)$/.exec(s);
      if (assignMatch) {
        const rhs = assignMatch[1].trim();
        if (rhs && matchesAny(rhs)) return true;
        if (rhs) {
          const rhsSym = rhs.replace(/^[^\p{L}\p{N}._~\\/]+/u, '');
          if (rhsSym && rhsSym !== rhs && !/^\/\//.test(rhsSym) && matchesAny(rhsSym)) return true;
        }
      }
    }
    if (/^[A-Za-z]:(?![\\/])/.test(s)) {
      const driveSlash = `${s.slice(0, 2)}/${s.slice(2)}`;
      if (matchesAny(driveSlash)) return true;
      const strippedDrive = stripNtfsTrailingDotsSpaces(driveSlash);
      if (strippedDrive !== driveSlash && matchesAny(strippedDrive)) return true;
    }
    const stripped = stripNtfsTrailingDotsSpaces(s);
    return stripped !== s && matchesAny(stripped);
  };
  if (matchesVariants(pathStr)) return true;
  const symStripped = pathStr.replace(/^[^\p{L}\p{N}._~\\/]+/u, '');
  if (symStripped && symStripped !== pathStr && !/^\/\//.test(symStripped) && matchesVariants(symStripped)) {
    return true;
  }
  if (/[\\/]/.test(pathStr)) {
    const segSymStripped = pathStr
      .split(/([\\/]+)/)
      .map((part, idx) => {
        if (idx % 2 === 1) return part;
        if (!part || part === '.' || part === '..' || /^[A-Za-z]:$/.test(part)) return part;
        return part.replace(/^[^\p{L}\p{N}._~]+/u, '');
      })
      .join('');
    if (
      segSymStripped &&
      segSymStripped !== pathStr &&
      (!/^\/\//.test(segSymStripped) || /^\/\//.test(pathStr)) &&
      matchesVariants(segSymStripped)
    ) {
      return true;
    }
  }
  if (/[()[\]{}（）【】《》「」『』]/.test(pathStr)) {
    const isBracketChar = ch => Boolean(OPEN_TO_CLOSE[ch] || CLOSE_TO_OPEN[ch]);
    const trimTrailingBrackets = s => {
      let e = s.length;
      while (e > 0 && isBracketChar(s[e - 1])) e--;
      return s.slice(0, e);
    };
    const trimLeadingBrackets = s => {
      let st = 0;
      while (st < s.length && isBracketChar(s[st])) st++;
      return s.slice(st);
    };
    const segments = pathStr.split(/([\\/]+)/);
    let cachedSpacedSegs = null;
    const getSpacedSegs = () => {
      if (cachedSpacedSegs) return cachedSpacedSegs;
      const arr = new Array(segments.length);
      for (let idx = 0; idx < segments.length; idx++) {
        const part = segments[idx];
        if (idx % 2 === 1 || !part || part === '.' || part === '..' || /^[A-Za-z]:$/.test(part)) {
          arr[idx] = part;
        } else {
          const spaced = part.replace(/[()[\]{}（）【】《》「」『』]+/gu, ' ').trim();
          arr[idx] = (spaced || part).replace(/^[^\p{L}\p{N}._~]+/u, '');
        }
      }
      cachedSpacedSegs = arr;
      return arr;
    };
    const buildDelimCandidate = mode => {
      if (mode === 'spaced') return getSpacedSegs().join('');
      return segments
        .map((part, idx) => {
          if (idx % 2 === 1) return part;
          if (!part || part === '.' || part === '..' || /^[A-Za-z]:$/.test(part)) return part;
          if (mode === 'tail') {
            const trimmed = trimTrailingBrackets(part);
            let bIdx = trimmed.length - 1;
            while (bIdx >= 0 && !isBracketChar(trimmed[bIdx])) bIdx--;
            const afterDelim = bIdx >= 0 ? trimmed.slice(bIdx + 1) : '';
            return (afterDelim || trimmed || part).replace(/^[^\p{L}\p{N}._~]+/u, '');
          }
          const leadStripped = trimLeadingBrackets(part);
          let bIdx = 0;
          while (bIdx < leadStripped.length && !isBracketChar(leadStripped[bIdx])) bIdx++;
          const beforeDelim = bIdx < leadStripped.length ? leadStripped.slice(0, bIdx) : '';
          return (beforeDelim || leadStripped || part).replace(/^[^\p{L}\p{N}._~]+/u, '');
        })
        .join('');
    };

    for (const cand of new Set([
      buildDelimCandidate('tail'),
      buildDelimCandidate('head'),
      buildDelimCandidate('spaced')
    ])) {
      if (cand && cand !== pathStr && (!/^\/\//.test(cand) || /^\/\//.test(pathStr)) && matchesVariants(cand)) {
        return true;
      }
    }

    // Evaluate delimiter-split sub-tokens locally per segment in O(1) per sub-token (avoiding O(S^2) array clone/join)
    const spacedSegs = getSpacedSegs();
    const segHasHealth = new Uint8Array(segments.length);
    const segIsPersonal = new Uint8Array(segments.length);
    let totalHealthSegs = 0;
    let totalPersonalSegs = 0;
    for (let idx = 0; idx < segments.length; idx += 2) {
      const sp = spacedSegs[idx];
      if (sp) {
        const h = PATH_HEALTH_TERM_RE.test(sp) ? 1 : 0;
        const p = CN_PERSONAL_QUALIFIER_RE.test(sp) || isPersonalEnglishSegment(sp, h === 1) ? 1 : 0;
        segHasHealth[idx] = h;
        segIsPersonal[idx] = p;
        totalHealthSegs += h;
        totalPersonalSegs += p;
      }
    }

    const matchesLocalSub = (sub, idx) => {
      if (
        PRIVATE_PATH_PATTERNS.some(re => re.test(sub)) ||
        matchesExtraPrivatePattern(sub) ||
        PRIVATE_SUBSTRING_RE.test(shallowWhitelist ? sub.replace(SHALLOW_TECH_HEALTH_RE, '') : stripTechHealthWhitelist(sub))
      ) {
        return true;
      }
      if (/^\.cursor$/i.test(sub) && idx + 2 < spacedSegs.length && /^mcp\.json$/i.test(spacedSegs[idx + 2])) {
        return true;
      }
      if (/^mcp\.json$/i.test(sub) && idx >= 2 && /^\.cursor$/i.test(spacedSegs[idx - 2])) {
        return true;
      }
      const subHasHealth = PATH_HEALTH_TERM_RE.test(sub);
      const subIsPersonal = CN_PERSONAL_QUALIFIER_RE.test(sub) || isPersonalEnglishSegment(sub, subHasHealth);
      const otherHasHealth = totalHealthSegs - segHasHealth[idx] > 0;
      const otherHasPersonal = totalPersonalSegs - segIsPersonal[idx] > 0;
      if ((otherHasHealth || subHasHealth) && (otherHasPersonal || subIsPersonal)) {
        return true;
      }
      return false;
    };

    for (let idx = 0; idx < segments.length; idx += 2) {
      const part = segments[idx];
      if (!part || !/[()[\]{}（）【】《》「」『』]/.test(part)) continue;
      const seenSubs = new Set();
      for (const rawSub of part.split(/[()[\]{}（）【】《》「」『』]+/u)) {
        const sub = rawSub.trim().replace(/^[^\p{L}\p{N}._~]+/u, '');
        if (!sub || sub === spacedSegs[idx] || seenSubs.has(sub)) continue;
        seenSubs.add(sub);
        if (matchesLocalSub(sub, idx)) return true;
        const ntfsSub = sub.replace(/[. ]+$/, '');
        if (ntfsSub && ntfsSub !== sub && matchesLocalSub(ntfsSub, idx)) return true;
        if (idx === 0) {
          const assignMatch = /^[^\s:=\\/]+=([^\r\n]+)$/.exec(sub);
          if (assignMatch) {
            const rhs = assignMatch[1].trim();
            if (rhs && matchesLocalSub(rhs, idx)) return true;
            const rhsSym = rhs.replace(/^[^\p{L}\p{N}._~\\/]+/u, '');
            if (rhsSym && rhsSym !== rhs && !/^\/\//.test(rhsSym) && matchesLocalSub(rhsSym, idx)) return true;
          }
        }
      }
    }
  }
  return false;
}

function hasPrivateFileUriExtra(extras) {
  for (const extra of extras) {
    if (extra.includes('\0')) return true;
    for (const seg of extra.split(/[?&#]+/)) {
      if (!seg) continue;
      if (matchesPrivatePattern(seg)) return true;
      if (redactPrivateTokens(seg) !== seg || scrubSecrets(seg) !== seg) return true;
      for (const sub of seg.split(/[\s,;()[\]{}]+/)) {
        if (!sub) continue;
        if (matchesPrivatePattern(sub)) return true;
        if (redactPrivateTokens(sub) !== sub || scrubSecrets(sub) !== sub) return true;
      }
    }
  }
  return false;
}

function hasPrivateHttpUriPayload(uri) {
  const dec1 = normalizeSecurityText(decodePercentSequences(uri));
  const dec2 = normalizeSecurityText(decodePercentSequences(dec1));
  for (const cand of new Set([uri, dec1, dec2])) {
    if (cand.includes('\0')) return true;
    try {
      const parsed = new URL(cand);
      const parts = [decodePercentSequences(parsed.pathname)];
      for (const [k, v] of parsed.searchParams.entries()) {
        parts.push(k, v, decodePercentSequences(v));
      }
      if (parsed.hash) {
        parts.push(decodePercentSequences(parsed.hash.slice(1)));
      }
      for (const rawPart of parts) {
        const part = normalizeSecurityText(rawPart);
        if (!part) continue;
        if (matchesPrivatePattern(part)) return true;
        if (redactPrivateTokens(part) !== part || scrubSecrets(part) !== part) return true;
        for (const sub of part.split(/[\s,;()[\]{}]+/)) {
          if (!sub) continue;
          if (matchesPrivatePattern(sub)) return true;
          if (redactPrivateTokens(sub) !== sub || scrubSecrets(sub) !== sub) return true;
        }
      }
    } catch {
      const qIdx = cand.search(/[?#]/);
      if (qIdx !== -1 && hasPrivateFileUriExtra([cand.slice(qIdx)])) return true;
    }
  }
  return false;
}

export function isPrivatePath(candidatePath, { checkFilesystem = true } = {}) {
  const raw = String(candidatePath ?? '');
  if (raw.includes('\0')) return true;

  const fileUriParts = extractFileUriParts(raw);
  const norm = normalizePathForCheck(fileUriParts ? fileUriParts.baseUri : raw);
  if (norm.includes('\0')) return true;
  if (!norm) return false;
  if (hasWindowsAds(norm)) return true;
  if (matchesPrivatePattern(norm)) return true;
  if (fileUriParts && fileUriParts.extras.length && hasPrivateFileUriExtra(fileUriParts.extras)) {
    return true;
  }
  if (/^https?:\/\//i.test(norm) && hasPrivateHttpUriPayload(norm)) {
    return true;
  }
  if (!checkFilesystem) return false;

  let current;
  try {
    current = resolve(norm);
  } catch {
    return true;
  }

  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    if (hop === MAX_SYMLINK_HOPS) return true;
    if (matchesPrivatePattern(current)) return true;

    let cursor = current;
    const missingSuffix = [];
    let restarted = false;

    while (true) {
      let lst;
      try {
        lst = lstatSync(cursor);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          const parent = dirname(cursor);
          if (parent === cursor) return true; // Missing drive/root -> fail-closed
          missingSuffix.unshift(basename(cursor));
          cursor = parent;
          continue;
        }
        return true; // EPERM / EACCES / unexpected -> fail-closed
      }

      if (lst.isSymbolicLink()) {
        let linkTarget;
        try {
          linkTarget = readlinkSync(cursor);
        } catch {
          return true;
        }
        const targetAbs = resolve(dirname(cursor), linkTarget);
        const targetFull = missingSuffix.length ? join(targetAbs, ...missingSuffix) : targetAbs;
        if (matchesPrivatePattern(targetAbs) || matchesPrivatePattern(targetFull)) return true;
      }

      let realCursor;
      try {
        realCursor = realpathSync.native(cursor);
      } catch {
        return true;
      }

      const reconstructed = missingSuffix.length ? join(realCursor, ...missingSuffix) : realCursor;
      if (matchesPrivatePattern(realCursor) || matchesPrivatePattern(reconstructed)) return true;

      if (reconstructed.toLowerCase() !== current.toLowerCase()) {
        current = reconstructed;
        restarted = true;
        break;
      }

      const parent = dirname(cursor);
      if (parent === cursor) break;
      missingSuffix.unshift(basename(cursor));
      cursor = parent;
    }

    if (!restarted) return false;
  }

  return true;
}

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK_CODES = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];

function isValidChineseIdChecksum(id) {
  if (!/^[1-9]\d{16}[\dXx]$/.test(id)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(id[i]) * ID_WEIGHTS[i];
  }
  return ID_CHECK_CODES[sum % 11] === id[17].toUpperCase();
}

const SECRET_PATTERNS = [
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE KEY-----[\s\S]*?-----END\s+(?:[A-Z0-9]+\s+)*PRIVATE KEY-----/g,
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE KEY-----/g,
  /\bBearer\s+(?:(["'])(?!\[REDACTED_)[A-Za-z0-9._~+/=-]{16,}\1|(?!\[REDACTED_)[A-Za-z0-9._~+/=-]{16,})/gi,
  /\bBasic\s+(?:(["'])(?!\[REDACTED_)[A-Za-z0-9+/=]{8,}\1|(?!\[REDACTED_)[A-Za-z0-9+/=]{8,})/gi,
  /\bmy_ai_team_token=(?:(["'])(?!\[REDACTED_)[^\s"']+\1|(?!\[REDACTED_)[^\s;,'"&]+)/gi,
  /(?<=:\/\/)[^\s/:@"'<>]+:[^\s/@"'<>]+(?=@)/g,
  /(?<![A-Za-z0-9_])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_])xai-[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_])xox[baprs]-[0-9A-Za-z-]{10,}/g,
  /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{25,}/g,
  /(?<![A-Za-z0-9_])ya29\.[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9_])GOCSPX-[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /(?<![A-Za-z0-9_])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b\d{6,}:AA[A-Za-z0-9_-]{20,}\b/g
];

const LABELED_CN_ID_RE = /(身份证(?:号|号码)?\s*[:：=]?\s*)([1-9]\d{5}\d{8}\d{3}[\dXx])/g;
const BARE_CN_ID_RE = /(?<![0-9A-Za-z])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![0-9A-Za-z])/g;
const CN_PHONE_RE = /(?<![0-9A-Za-z])(?:\+?86[- ]?)?1[3-9]\d{9}(?![0-9A-Za-z])/g;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9._%+-])/g;

const runtimeSecrets = new Map();

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function registerRuntimeSecret(secret) {
  const val = typeof secret === 'string' ? secret.trim() : '';
  if (val.length < 16 || val.startsWith('[REDACTED_')) return () => {};
  runtimeSecrets.set(val, (runtimeSecrets.get(val) || 0) + 1);
  return () => unregisterRuntimeSecret(val);
}

export function unregisterRuntimeSecret(secret) {
  const val = typeof secret === 'string' ? secret.trim() : '';
  if (!val) return;
  const cnt = runtimeSecrets.get(val) || 0;
  if (cnt <= 1) runtimeSecrets.delete(val);
  else runtimeSecrets.set(val, cnt - 1);
}

export function scrubSecrets(text) {
  let out = normalizeDisplaySecurityText(text);
  for (const re of SECRET_PATTERNS) {
    out = replaceViaCanonical(out, re, '[REDACTED_SECRET]');
  }
  if (runtimeSecrets.size > 0) {
    const secrets = [...runtimeSecrets.keys()].sort((a, b) => b.length - a.length);
    for (const sec of secrets) {
      if (out.includes(sec)) {
        out = out.split(sec).join('[REDACTED_SECRET]');
      }
      const re = new RegExp(escapeRegExp(sec), 'g');
      out = replaceViaCanonical(out, re, '[REDACTED_SECRET]');
    }
  }
  out = replaceViaCanonical(out, LABELED_CN_ID_RE, '$1[REDACTED_ID]');
  out = replaceViaCanonical(out, BARE_CN_ID_RE, m => (isValidChineseIdChecksum(m) ? '[REDACTED_ID]' : m));
  out = replaceViaCanonical(out, CN_PHONE_RE, '[REDACTED_PHONE]');
  out = replaceViaCanonical(out, EMAIL_RE, '[REDACTED_EMAIL]');
  return out;
}

function escapeHtmlAttrAndText(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const BRACKET_PAIRS = Object.freeze({
  ')': '(',
  ']': '[',
  '}': '{',
  '）': '（',
  '】': '【',
  '》': '《',
  '」': '「',
  '』': '『'
});
const OPEN_TO_CLOSE = Object.freeze({
  '(': ')',
  '[': ']',
  '{': '}',
  '（': '）',
  '【': '】',
  '《': '》',
  '「': '」',
  '『': '』'
});
const CLOSE_TO_OPEN = BRACKET_PAIRS;
const BRACKET_PAIR_ENTRIES = Object.entries(BRACKET_PAIRS);
const BRACKET_INDEX_BY_CHAR = (() => {
  const map = new Map();
  BRACKET_PAIR_ENTRIES.forEach(([cl, op], idx) => {
    map.set(cl, { idx, isClose: true });
    map.set(op, { idx, isClose: false });
  });
  return map;
})();
const ALWAYS_TRAIL_PUNCT_RE = /[.,;。；，]/;

export function splitTrailingDelimiters(rawTok) {
  const str = String(rawTok ?? '');
  let end = str.length;
  let openCounts = null;
  let closeCounts = null;
  while (end > 0) {
    const ch = str[end - 1];
    if (ALWAYS_TRAIL_PUNCT_RE.test(ch)) {
      end--;
      continue;
    }
    const info = BRACKET_INDEX_BY_CHAR.get(ch);
    if (info && info.isClose) {
      if (!openCounts) {
        openCounts = new Int32Array(BRACKET_PAIR_ENTRIES.length);
        closeCounts = new Int32Array(BRACKET_PAIR_ENTRIES.length);
        for (let i = 0; i < end; i++) {
          const entry = BRACKET_INDEX_BY_CHAR.get(str[i]);
          if (entry) {
            if (entry.isClose) closeCounts[entry.idx]++;
            else openCounts[entry.idx]++;
          }
        }
      }
      if (closeCounts[info.idx] > openCounts[info.idx]) {
        closeCounts[info.idx]--;
        end--;
        continue;
      }
    }
    break;
  }
  return {
    token: str.slice(0, end),
    trail: str.slice(end)
  };
}

const WINDOWS_DRIVE_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/;

const PRIVATE_SUBSTRING_TOKEN_RE =
  /(?<=^|[\s"'`()[\]{}（）【】<>《》「」『』,;。：:=!?！？\\/])[^\s"'`()[\]{}（）【】<>《》「」『』,;。：:=!?！？\\/]*(?:健康|房租|体检|用药|病历|體檢|病歷|用藥|(?<![A-Za-z])medical(?![A-Za-z])|(?<![A-Za-z])rent(?=[-_.\d\\/])(?![A-Za-z]))[^\s"'`()[\]{}（）【】<>《》「」『』,;。：:=!?！？\\/]*/gi;

const FIRST_SEG_STOP_RE = /[\s"'`<>|()[\]{}（）【】《》「」『』,;。：:=!?！？]/;
const UNC_PREFIX_RE = /[\s"'`(（\[【《「『,;:=：]/;

function isPathStopChar(ch, stopAtCommaSemicolon) {
  if (/\s/.test(ch)) return true;
  if (ch === '"' || ch === "'" || ch === '`' || ch === '<' || ch === '>' || ch === '|' || ch === '，' || ch === '；') {
    return true;
  }
  if (stopAtCommaSemicolon && (ch === ',' || ch === ';')) return true;
  return false;
}

function isSegmentHardBreakChar(ch) {
  return (
    ch === '\r' ||
    ch === '\n' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === '<' ||
    ch === '>' ||
    ch === '|' ||
    ch === '/' ||
    ch === '\\'
  );
}

function computeBracketMatchMap(str, fromIdx) {
  const stack = [];
  const map = new Map();
  let i = fromIdx;
  for (; i < str.length; i++) {
    const ch = str[i];
    if (isSegmentHardBreakChar(ch)) break;
    const expectedClose = OPEN_TO_CLOSE[ch];
    if (expectedClose) {
      stack.push({ idx: i, cl: expectedClose });
    } else if (CLOSE_TO_OPEN[ch]) {
      if (stack.length > 0 && stack[stack.length - 1].cl === ch) {
        const top = stack.pop();
        map.set(top.idx, i);
      } else {
        stack.length = 0;
      }
    }
  }
  return { segEnd: i, map };
}

function getUnclosedCloseStack(str, endIdx, minLeft = 0) {
  if (endIdx <= minLeft) return null;
  const stack = [];
  for (let i = minLeft; i < endIdx; i++) {
    const ch = str[i];
    if (ch === '\r' || ch === '\n') {
      stack.length = 0;
      continue;
    }
    const expectedClose = OPEN_TO_CLOSE[ch];
    if (expectedClose) {
      stack.push(expectedClose);
    } else if (CLOSE_TO_OPEN[ch]) {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      } else {
        stack.length = 0;
      }
    }
  }
  return stack.length ? new Set(stack) : null;
}

function scanBalancedPathRight(str, startIdx, stopAtCommaSemicolon = true, wrapperCloseSet = null, lookaheadCache = null) {
  let segStartCache = lookaheadCache ? (lookaheadCache.bracketSegStart ?? -1) : -1;
  let segEndCache = lookaheadCache ? (lookaheadCache.bracketSegEnd ?? -1) : -1;
  let matchMap = lookaheadCache ? (lookaheadCache.bracketMatchMap ?? null) : null;
  let i = startIdx;

  const getBracketClose = idx => {
    if (idx < segStartCache || idx >= segEndCache) {
      const computed = computeBracketMatchMap(str, idx);
      segStartCache = idx;
      segEndCache = computed.segEnd;
      matchMap = computed.map;
      if (lookaheadCache) {
        lookaheadCache.bracketSegStart = segStartCache;
        lookaheadCache.bracketSegEnd = segEndCache;
        lookaheadCache.bracketMatchMap = matchMap;
      }
    }
    return matchMap.get(idx);
  };

  const hasLaterWrapperClose = (fromIdx, closeCh) => {
    if (!lookaheadCache || fromIdx >= lookaheadCache.end) {
      const lastClose = lookaheadCache ? lookaheadCache.lastClose : new Map();
      lastClose.clear();
      let j = fromIdx;
      while (j < str.length) {
        const c = str[j];
        if (isPathStopChar(c, stopAtCommaSemicolon)) break;
        if (OPEN_TO_CLOSE[c]) {
          const cIdx = getBracketClose(j);
          if (cIdx !== undefined) {
            j = cIdx + 1;
            continue;
          }
          break;
        }
        if (CLOSE_TO_OPEN[c]) {
          lastClose.set(c, j);
        }
        j++;
      }
      if (lookaheadCache) {
        lookaheadCache.end = j;
      } else {
        const lc = lastClose.get(closeCh);
        return lc !== undefined && lc >= fromIdx;
      }
    }
    const lc = lookaheadCache.lastClose.get(closeCh);
    return lc !== undefined && lc >= fromIdx;
  };

  while (i < str.length) {
    const ch = str[i];
    if (isPathStopChar(ch, stopAtCommaSemicolon)) break;
    if (wrapperCloseSet && wrapperCloseSet.has(ch)) {
      if (hasLaterWrapperClose(i + 1, ch)) {
        i++;
        continue;
      }
      break;
    }
    if (OPEN_TO_CLOSE[ch]) {
      const closeIdx = getBracketClose(i);
      if (closeIdx !== undefined) {
        i = closeIdx + 1;
        continue;
      }
    }
    i++;
  }
  return i;
}

function findBalancedBracketStart(str, closeIdx, minLeft) {
  const firstOp = CLOSE_TO_OPEN[str[closeIdx]];
  if (!firstOp) return -1;
  const stack = [firstOp];
  for (let i = closeIdx - 1; i >= minLeft; i--) {
    const ch = str[i];
    if (isSegmentHardBreakChar(ch)) return -1;
    const innerOp = CLOSE_TO_OPEN[ch];
    if (innerOp) {
      stack.push(innerOp);
      continue;
    }
    if (OPEN_TO_CLOSE[ch]) {
      if (stack[stack.length - 1] !== ch) return -1;
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

function expandSlashLeft(str, slashIdx, minLeft) {
  let i = slashIdx - 1;
  while (i >= minLeft) {
    const ch = str[i];
    if (CLOSE_TO_OPEN[ch]) {
      const openIdx = findBalancedBracketStart(str, i, minLeft);
      if (openIdx === -1) {
        return i + 1;
      }
      i = openIdx - 1;
      continue;
    }
    if (
      ch === ':' &&
      i === slashIdx - 1 &&
      i - 1 >= minLeft &&
      /[A-Za-z]/.test(str[i - 1]) &&
      (i - 1 === minLeft || !/[A-Za-z0-9_]/.test(str[i - 2]))
    ) {
      return i - 1;
    }
    if (FIRST_SEG_STOP_RE.test(ch)) {
      return i + 1;
    }
    i--;
  }
  return minLeft;
}

export function extractUrlSpans(text, { loopbackOnly = false, protocols = ['http', 'https', 'file'] } = {}) {
  const str = String(text ?? '');
  const protoSet = new Set(protocols.map(p => p.toLowerCase()));
  const spans = [];
  const lookaheadCache = { end: -1, lastClose: new Map() };
  let pos = 0;
  while (pos < str.length) {
    const colonIdx = str.indexOf('://', pos);
    if (colonIdx === -1) break;
    let schemeStart = colonIdx;
    while (schemeStart > 0 && schemeStart > colonIdx - 10 && /[A-Za-z0-9+.-]/.test(str[schemeStart - 1])) {
      schemeStart--;
    }
    const scheme = str.slice(schemeStart, colonIdx).toLowerCase();
    if (!protoSet.has(scheme)) {
      pos = colonIdx + 3;
      continue;
    }
    if (loopbackOnly) {
      if (scheme !== 'http' || !/^127\.0\.0\.1:\d+\//.test(str.slice(colonIdx + 3, colonIdx + 24))) {
        pos = colonIdx + 3;
        continue;
      }
    }
    const endIdx = scanBalancedPathRight(str, schemeStart, false, getUnclosedCloseStack(str, schemeStart, pos), lookaheadCache);
    if (endIdx > colonIdx + 3) {
      spans.push({ start: schemeStart, end: endIdx, text: str.slice(schemeStart, endIdx) });
      pos = endIdx;
    } else {
      pos = colonIdx + 3;
    }
  }
  return spans;
}

function extendSummaryWindowsPath(str, start, end, closes, cache) {
  const quote = str[start - 1];
  if ((quote === '"' || quote === "'" || quote === '`') && str[end] !== quote) {
    const close = str.indexOf(quote, end);
    if (close > end) {
      const path = str.slice(start + 2, close);
      if (path.includes(' ') && !/[<>:"|?*\x00-\x1f\uE000]/.test(path)) return close;
    }
  }
  if (str[end] !== ' ') return end;

  // Look past spaces, but commit words only through a path component,
  // filename suffix, or explicit field terminator. Leave other prose alone.
  let confirmed = end;
  let word = str.slice(start + 2, end);
  for (;;) {
    const { token, trail } = splitTrailingDelimiters(word);
    const filename = /\.[a-z0-9]+$/i.test(token);
    let next = end;
    while (str[next] === ' ') next++;
    const ch = str[next];
    if (filename || /[\\/]/.test(token) || /[,;|，；]/.test(ch) || closes?.has(ch)) confirmed = end;
    if (filename || trail || next === end || !ch || isPathStopChar(ch, true) || CLOSE_TO_OPEN[ch] || isSlashChar(ch)) break;
    end = scanBalancedPathRight(str, next, true, closes, cache);
    word = str.slice(next, end);
    if (!word || /[:=?*\x00-\x1f\uE000]/.test(word) || word.includes('[REDACTED_')) break;
  }
  // A speculative scan may have looked beyond the next path prefix.
  if (end > confirmed) cache.end = -1;
  return confirmed;
}

export function extractDrivePathSpans(text) {
  return findDrivePathSpans(text, false);
}

function findDrivePathSpans(text, summary) {
  const str = String(text ?? '');
  const spans = [];
  const lookaheadCache = { end: -1, lastClose: new Map() };
  let pos = 0;
  while (pos < str.length) {
    const colonIdx = str.indexOf(':', pos);
    if (colonIdx === -1) break;
    if (
      colonIdx >= 1 &&
      /[A-Za-z]/.test(str[colonIdx - 1]) &&
      (colonIdx === 1 || !/[A-Za-z0-9_]/.test(str[colonIdx - 2])) &&
      colonIdx + 1 < str.length &&
      isSlashChar(str[colonIdx + 1])
    ) {
      const start = colonIdx - 1;
      const closes = getUnclosedCloseStack(str, start, pos);
      let endIdx = scanBalancedPathRight(str, start, true, closes, lookaheadCache);
      if (summary) endIdx = extendSummaryWindowsPath(str, start, endIdx, closes, lookaheadCache);
      if (endIdx > colonIdx + 2) {
        spans.push({ start: colonIdx - 1, end: endIdx, text: str.slice(colonIdx - 1, endIdx) });
        pos = endIdx;
        continue;
      }
    }
    pos = colonIdx + 1;
  }
  return spans;
}

export function extractUncPathSpans(text) {
  return findUncPathSpans(text, false);
}

function findUncPathSpans(text, summary) {
  const str = String(text ?? '');
  const spans = [];
  const lookaheadCache = { end: -1, lastClose: new Map() };
  let pos = 0;
  while (pos < str.length) {
    const uncIdx = str.indexOf('\\\\', pos);
    if (uncIdx === -1) break;
    if (
      (uncIdx === 0 || UNC_PREFIX_RE.test(str[uncIdx - 1])) &&
      uncIdx + 2 < str.length &&
      !isPathStopChar(str[uncIdx + 2], true)
    ) {
      const closes = getUnclosedCloseStack(str, uncIdx, pos);
      let endIdx = scanBalancedPathRight(str, uncIdx, true, closes, lookaheadCache);
      if (summary) endIdx = extendSummaryWindowsPath(str, uncIdx, endIdx, closes, lookaheadCache);
      if (endIdx > uncIdx + 2) {
        spans.push({ start: uncIdx, end: endIdx, text: str.slice(uncIdx, endIdx) });
        pos = endIdx;
        continue;
      }
    }
    pos = uncIdx + 2;
  }
  return spans;
}

export function extractSlashPathSpans(text) {
  const str = String(text ?? '');
  const spans = [];
  const lookaheadCache = { end: -1, lastClose: new Map() };
  const n = str.length;
  let pos = 0;
  let minLeft = 0;
  while (pos < n) {
    let slashIdx = -1;
    for (let i = pos; i < n; i++) {
      if (isSlashChar(str[i])) {
        slashIdx = i;
        break;
      }
    }
    if (slashIdx === -1) break;
    const start = expandSlashLeft(str, slashIdx, minLeft);
    const end = scanBalancedPathRight(str, slashIdx + 1, true, getUnclosedCloseStack(str, start, minLeft), lookaheadCache);
    if (end - start > 1) {
      spans.push({ start, end, text: str.slice(start, end) });
    }
    minLeft = Math.max(minLeft, end);
    pos = Math.max(pos + 1, end);
  }
  return spans;
}

const KEY_VAL_REDACT_RE =
  /(^|[\s"'`(（\[【《「『,;])([^\s"'`()[\]{}（）【】<>《》「」『』,;。：:=!?！？\\/]+[:=])([^\s"'`<>|，；,;]+)/g;

const PRIVATE_TOKEN_REDACT_PATTERNS = [
  [
    /私人目录|个人档案|家庭档案|_secrets|\.secrets|\.sandbox-secrets|\.ssh|\.aws/gi,
    '[PRIVATE]'
  ],
  // Bare/relative private filenames (keep .env.example / .env.sample / .env.template intact)
  [
    /(?<![A-Za-z0-9_.-])\.env(?!(?:\.(?:example|sample|template))(?![A-Za-z0-9_.-]))(?:\.[A-Za-z0-9_-]+)*(?![A-Za-z0-9_.-])/gi,
    '[PRIVATE]'
  ],
  [/(?<![A-Za-z0-9_.-])(?:auth|oauth_creds)\.json(?![A-Za-z0-9_.-])/gi, '[PRIVATE]'],
  [/(?<![A-Za-z0-9_.-])(?:daemon|session)\.token(?![A-Za-z0-9_.-])/gi, '[PRIVATE]'],
  [/(?<![A-Za-z0-9_.-])\.cursor[\\/]mcp\.json(?![A-Za-z0-9_.-])/gi, '[PRIVATE]'],
  [/(?<![A-Za-z0-9_.-])[A-Za-z0-9._-]*credentials[A-Za-z0-9._-]*\.json(?![A-Za-z0-9_.-])/gi, '[PRIVATE]'],
  [/(?<![A-Za-z0-9_.-])[A-Za-z0-9._-]+\.(?:dpapi|pem|key|pfx|p12|kdbx)(?![A-Za-z0-9_.-])/gi, '[PRIVATE]']
];

function redactPrivateHealthRentTokens(str) {
  let work = normalizeDisplaySecurityText(str);

  // 1. Slash-separated paths (single-pass O(N) linear scanner)
  work = replaceCanonicalSpans(work, extractSlashPathSpans, rawTok => {
    const { token: tok, trail } = splitTrailingDelimiters(rawTok);
    if (tok && isPrivatePath(tok, { checkFilesystem: false })) {
      return `[PRIVATE]${trail}`;
    }
    return rawTok;
  });

  // 2. key[:=]val bare private value redaction
  work = replaceViaCanonical(work, KEY_VAL_REDACT_RE, (full, p1, keyOp, val) => {
    if (val.startsWith('//')) return full;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//i.test(keyOp + val)) return full;
    if (/^[A-Za-z]:[\\/]/.test(keyOp + val)) return full;
    if (/^(?:\d{1,2}:){1,2}\d{2}(?:\.\d+)?Z?$/i.test(val) || /^\d+$/.test(val)) return full;
    const { token: valCore, trail } = splitTrailingDelimiters(val);
    if (!valCore) return full;
    if ((!valCore.includes(':') || /[\\/]/.test(valCore)) && isPrivatePath(valCore, { checkFilesystem: false })) {
      return `${p1}${keyOp}[PRIVATE]${trail}`;
    }
    return full;
  });

  // 3. Unified personal-health span redaction via canonical map
  {
    const canon = toCanonicalString(work);
    const spans = findPersonalHealthSpans(canon);
    if (spans.length) {
      work = applyCanonSpansToDisplay(
        work,
        spans.map(sp => ({ cStart: sp.start, cEnd: sp.end, rep: '[PRIVATE]' }))
      );
    }
  }

  // 4. Tech health whitelist preservation vs private substring redaction in gaps
  const canon = toCanonicalString(work);
  const scanner = createClauseScanner(canon);
  const techRe = new RegExp(TECH_HEALTH_TERM_SRC, 'gi');
  const edits = [];
  let lastIdx = 0;
  let m;
  while ((m = techRe.exec(canon)) !== null) {
    if (m.index > lastIdx) {
      const gap = canon.slice(lastIdx, m.index);
      PRIVATE_SUBSTRING_TOKEN_RE.lastIndex = 0;
      let gm;
      while ((gm = PRIVATE_SUBSTRING_TOKEN_RE.exec(gap)) !== null) {
        edits.push({ cStart: lastIdx + gm.index, cEnd: lastIdx + gm.index + gm[0].length, rep: '[PRIVATE]' });
      }
    }
    const end = m.index + m[0].length;
    if (hasNearbyPersonalQualifier(canon, m.index, end, scanner)) {
      edits.push({ cStart: m.index, cEnd: end, rep: '[PRIVATE]' });
    }
    lastIdx = end;
  }
  if (lastIdx < canon.length) {
    const gap = canon.slice(lastIdx);
    PRIVATE_SUBSTRING_TOKEN_RE.lastIndex = 0;
    let gm;
    while ((gm = PRIVATE_SUBSTRING_TOKEN_RE.exec(gap)) !== null) {
      edits.push({ cStart: lastIdx + gm.index, cEnd: lastIdx + gm.index + gm[0].length, rep: '[PRIVATE]' });
    }
  }
  return applyCanonSpansToDisplay(work, edits);
}

function redactPrivateTokens(str) {
  let out = redactPrivateHealthRentTokens(str);
  for (const [re, rep] of PRIVATE_TOKEN_REDACT_PATTERNS) {
    out = replaceViaCanonical(out, re, rep);
  }
  for (const extraRe of getExtraPrivateRegexes()) {
    out = replaceViaCanonical(out, extraRe, '[PRIVATE]');
  }
  return out;
}

export function isSafeLoopbackAnchor(url) {
  if (!url || /\[REDACTED_/.test(url)) return false;
  const decoded1 = normalizeSecurityText(decodePercentSequences(url));
  const decoded2 = normalizeSecurityText(decodePercentSequences(decoded1));
  for (const cand of [url, decoded1, decoded2]) {
    if (cand.includes('\0')) return false;
    if (/[?&#](?:token|auth|access_token|session|secret|password|passwd|api_?key)=/i.test(cand)) return false;
    if (scrubSecrets(cand) !== cand) return false;
    const suffix = cand.replace(/^http:\/\/127\.0\.0\.1:\d+/i, '');
    if (/(?:file|https?):\/\//i.test(suffix)) return false;
    if (WINDOWS_DRIVE_PATH_RE.test(suffix)) return false;
    if (/(?:^|[=?&#\s])\\\\[^\\/\s]+/.test(suffix) || /\/\/[^/\s]+/.test(suffix)) return false;
    if (redactPrivateTokens(suffix) !== suffix) return false;
    try {
      const parsed = new URL(cand);
      const parts = new Set([decodePercentSequences(parsed.pathname)]);
      for (const [k, v] of parsed.searchParams.entries()) {
        if (/^(?:token|auth|access_token|session|secret|password|passwd|api_?key)$/i.test(k)) {
          return false;
        }
        parts.add(k);
        parts.add(v);
        parts.add(decodePercentSequences(v));
      }
      if (parsed.hash) {
        const rawHash = parsed.hash.slice(1);
        if (/(?:^|[?&#])(?:token|auth|access_token|session|secret|password|passwd|api_?key)=/i.test(rawHash)) {
          return false;
        }
        parts.add(decodePercentSequences(rawHash));
      }
      for (const part of parts) {
        if (!part) continue;
        const normPart = normalizeSecurityText(part);
        if (WINDOWS_DRIVE_PATH_RE.test(normPart) || /^\\\\/.test(normPart) || /(?:file|https?):\/\//i.test(normPart)) {
          return false;
        }
        if (redactPrivateTokens(normPart) !== normPart) return false;
        if (!/^(?:\d{1,2}:){1,2}\d{2}(?:\.\d+)?Z?$/i.test(normPart) && isPrivatePath(normPart, { checkFilesystem: false })) {
          return false;
        }
        for (const sub of normPart.split(/[\s,;()[\]{}]+/)) {
          if (!sub) continue;
          if (!/^(?:\d{1,2}:){1,2}\d{2}(?:\.\d+)?Z?$/i.test(sub) && isPrivatePath(sub, { checkFilesystem: false })) {
            return false;
          }
        }
      }
    } catch {
      if (isPrivatePath(suffix, { checkFilesystem: false })) return false;
    }
  }
  return true;
}

export function sanitizeRemoteSummaryDetailed(text, maxChars = 3500, { escapeHtml = false } = {}) {
  const limit = Math.max(0, Number(maxChars) || 0);
  if (limit === 0) return { text: '', truncated: false, redactedLength: 0 };

  let out = scrubSecrets(String(text ?? '').replace(/\uE000/g, ''));

  const anchors = [];
  out = replaceCanonicalSpans(out, c => extractUrlSpans(c, { loopbackOnly: true, protocols: ['http'] }), m => {
    const { token: url, trail } = splitTrailingDelimiters(m);
    if (!url || !isSafeLoopbackAnchor(url)) return `[REDACTED_URL]${trail}`;
    const idx = anchors.push(url) - 1;
    return `\uE000ANCHOR_${idx}\uE000${trail}`;
  });

  out = replaceCanonicalSpans(out, c => extractUrlSpans(c, { protocols: ['http', 'https', 'file'] }), m => {
    const { trail } = splitTrailingDelimiters(m);
    return `[REDACTED_URL]${trail}`;
  });
  out = replaceCanonicalSpans(out, c => findDrivePathSpans(c, true), m => {
    const { trail } = splitTrailingDelimiters(m);
    return `[LOCAL_PATH]${trail}`;
  });
  out = replaceCanonicalSpans(out, c => findUncPathSpans(c, true), m => {
    const { trail } = splitTrailingDelimiters(m);
    return `[LOCAL_PATH]${trail}`;
  });
  out = redactPrivateTokens(out);

  if (anchors.length > 0 && out.includes('\uE000ANCHOR_')) {
    const markerRe = /\uE000ANCHOR_(\d+)\uE000/g;
    let copiedThrough = 0;
    let repaired = '';
    let match;
    while ((match = markerRe.exec(out)) !== null) {
      const afterIdx = markerRe.lastIndex;
      if (!CLOSE_TO_OPEN[out[afterIdx]]) continue;
      let j = afterIdx + 1;
      while (j < out.length && !isPathStopChar(out[j], false) && !OPEN_TO_CLOSE[out[j]]) {
        j++;
      }
      if (j === afterIdx + 1) continue;
      const url = anchors[Number(match[1])];
      if (!url || isSafeLoopbackAnchor(url + out.slice(afterIdx, j))) continue;

      let dataStart = afterIdx + 1;
      while (dataStart < j && CLOSE_TO_OPEN[out[dataStart]]) dataStart++;
      const { trail } = splitTrailingDelimiters(out.slice(dataStart, j));
      repaired += out.slice(copiedThrough, match.index) + '[REDACTED_URL]' + out.slice(afterIdx, dataStart) + trail;
      copiedThrough = j;
      markerRe.lastIndex = j;
    }
    if (copiedThrough > 0) out = repaired + out.slice(copiedThrough);
  }

  // Restore anchors into atomic tokens BEFORE truncating so URLs, entities, tags, and code points never split.
  if (!escapeHtml && anchors.length === 0 && out.length <= limit) {
    return { text: out, truncated: false, redactedLength: out.length };
  }
  const tokens = [];
  const parts = out.split(/(\uE000ANCHOR_\d+\uE000)/g);
  for (const part of parts) {
    if (!part) continue;
    const anchorMatch = /^\uE000ANCHOR_(\d+)\uE000$/.exec(part);
    if (anchorMatch) {
      const url = anchors[Number(anchorMatch[1])] ?? '';
      if (url) {
        if (escapeHtml) {
          const safeUrl = escapeHtmlAttrAndText(url);
          tokens.push(`<a href="${safeUrl}">${safeUrl}</a>`);
        } else {
          tokens.push(url);
        }
      }
      continue;
    }

    if (escapeHtml) {
      const matches = part.match(/\[(?:REDACTED_[A-Z_]+|LOCAL_PATH|PRIVATE)\]|[\s\S]/gu) ?? [];
      for (const m of matches) {
        if (m === '&') tokens.push('&amp;');
        else if (m === '<') tokens.push('&lt;');
        else if (m === '>') tokens.push('&gt;');
        else tokens.push(m);
      }
    } else {
      const matches = part.match(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);|\[(?:REDACTED_[A-Z_]+|LOCAL_PATH|PRIVATE)\]|[\s\S]/gu) ?? [];
      for (const m of matches) {
        tokens.push(m);
      }
    }
  }

  let totalLen = 0;
  for (const tok of tokens) totalLen += tok.length;
  if (totalLen <= limit) {
    return { text: tokens.join(''), truncated: false, redactedLength: totalLen };
  }

  const budget = Math.max(0, limit - 1);
  let acc = '';
  for (const tok of tokens) {
    if (acc.length + tok.length > budget) break;
    acc += tok;
  }
  return { text: acc + '…', truncated: true, redactedLength: totalLen };
}

export function sanitizeRemoteSummary(text, maxChars = 3500, { escapeHtml = false } = {}) {
  return sanitizeRemoteSummaryDetailed(text, maxChars, { escapeHtml }).text;
}
