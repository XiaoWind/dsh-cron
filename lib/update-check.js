/**
 * Shared update-notification support for the dsh-* plugins.
 *
 * The plugin asks GitHub for the newest commit of its own repository and reads
 * the `version` in that commit's `package.json`. When that version is newer
 * than the running one, it posts one notice into the session telling the human
 * which version is available, which one is installed, whether the new version
 * requires a newer DeepSeek Harness, and how to install it.
 *
 * It deliberately never installs anything: a plugin update may require a newer
 * DSH runtime, and installing it behind the human's back would break clients
 * that have not been upgraded yet. Updating stays a human decision made in
 * Settings -> Plugins.
 *
 * This file imports only Node builtins so the same copy can live in dsh-cron,
 * dsh-loop and dsh-vault and be unit-tested standalone. Keep the three copies
 * byte-identical.
 *
 * @module lib/update-check
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Default span between checks once the first check ran. */
const DEFAULT_INTERVAL_MS = 6 * HOUR;
/** Default delay before the first check after a plugin (re)starts. */
const DEFAULT_INITIAL_DELAY_MS = 90_000;
/** Notices older than this are dropped instead of delivered. */
const NOTICE_TTL_MS = 30 * 24 * HOUR;
/** Per-request timeout against GitHub. */
const REQUEST_TIMEOUT_MS = 10_000;
/** A lookup that failed (network, HTTP, bad manifest) retries this soon. */
const CHECK_RETRY_MS = 15 * MINUTE;

const USER_AGENT = "dsh-plugin-update-check";

/** True when the deployment explicitly opted out of update checks. */
function updateChecksDisabledByEnvironment() {
  return process.env.DSH_PLUGIN_AUTO_UPDATE === "0";
}

function positiveNumber(value, fallback, minimum) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum ? value : fallback;
}

// ── semver ────────────────────────────────────────────────────────────────

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(
    String(value ?? "").trim(),
  );
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

function compareIdentifiers(a, b) {
  const aNumeric = /^\d+$/u.test(a);
  const bNumeric = /^\d+$/u.test(b);
  if (aNumeric && bNumeric) return Number(a) - Number(b);
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compare two semantic versions, build metadata ignored.
 *
 * @returns {number} negative when `a` precedes `b`, positive when it follows,
 *   zero when they are equal; an unparseable `a` or `b` sorts first.
 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === null || right === null) {
    const leftText = String(a ?? "");
    const rightText = String(b ?? "");
    return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
  }
  for (const field of ["major", "minor", "patch"]) {
    if (left[field] !== right[field]) return left[field] - right[field];
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const order = compareIdentifiers(leftPart, rightPart);
    if (order !== 0) return order;
  }
  return 0;
}

/** True when `candidate` is a strict semantic-version successor of `current`. */
export function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) > 0;
}

/** Expand `^`/`~` shorthands and split a range into comparators. */
function expandComparators(range) {
  const comparators = [];
  for (const token of String(range ?? "").trim().split(/\s+/u).filter(Boolean)) {
    const match = /^(\^|~|>=|<=|>|<|=)?(.+)$/u.exec(token);
    const operator = match[1] ?? "=";
    const version = match[2];
    const parsed = parseVersion(version);
    if (parsed === null) return null;
    if (operator === "^") {
      const upper =
        parsed.major > 0
          ? `${parsed.major + 1}.0.0`
          : parsed.minor > 0
            ? `0.${parsed.minor + 1}.0`
            : `0.0.${parsed.patch + 1}`;
      comparators.push({ operator: ">=", version }, { operator: "<", version: upper });
    } else if (operator === "~") {
      comparators.push(
        { operator: ">=", version },
        { operator: "<", version: `${parsed.major}.${parsed.minor + 1}.0` },
      );
    } else {
      comparators.push({ operator, version });
    }
  }
  return comparators.length === 0 ? null : comparators;
}

/**
 * Whether `version` satisfies a semver range such as `>=0.2.2-rc.5 <0.3.0`.
 *
 * Supports space-separated comparators, `||` alternatives, and `^`/`~`
 * shorthands — enough for the `engines.dsh` values plugins actually publish.
 * Prerelease versions compare by precedence; this is a permissive reading, not
 * the full npm range grammar.
 *
 * @returns {boolean|undefined} `undefined` when the range itself is unparseable,
 *   so callers can stay quiet instead of warning incorrectly.
 */
export function satisfiesRange(version, range) {
  if (parseVersion(version) === null) return undefined;
  for (const alternative of String(range ?? "").split("||")) {
    const comparators = expandComparators(alternative);
    if (comparators === null) return undefined;
    let satisfied = true;
    for (const { operator, version: bound } of comparators) {
      const order = compareVersions(version, bound);
      if (operator === ">=" && order < 0) satisfied = false;
      else if (operator === ">" && order <= 0) satisfied = false;
      else if (operator === "<=" && order > 0) satisfied = false;
      else if (operator === "<" && order >= 0) satisfied = false;
      else if (operator === "=" && order !== 0) satisfied = false;
      if (!satisfied) break;
    }
    if (satisfied) return true;
  }
  return false;
}

/** @type {string|null|undefined} */
let runtimeVersion;

/**
 * The running DSH runtime version, read from the installed
 * `@deepseek-ai/dsh-home-paths` manifest (every dsh package shares the runtime
 * version). Plugins cannot inject a runtime-version service, and importing
 * `@deepseek-ai/dsh-app-boot` would pull the whole loader graph in, so reading
 * the sibling manifest is the cheap, side-effect-free route.
 *
 * @returns {string|undefined} `undefined` when the manifest cannot be resolved.
 */
export function dshRuntimeVersion() {
  if (runtimeVersion !== undefined) return runtimeVersion;
  try {
    const require = createRequire(import.meta.url);
    const manifest = JSON.parse(readFileSync(require.resolve("@deepseek-ai/dsh-home-paths/package.json"), "utf8"));
    runtimeVersion = typeof manifest?.version === "string" ? manifest.version : null;
  } catch {
    runtimeVersion = null;
  }
  return runtimeVersion ?? undefined;
}

// ── persisted state ───────────────────────────────────────────────────────

function statePath(stateRoot, plugin) {
  return join(stateRoot, `${plugin}.json`);
}

function emptyState() {
  return { lastCheckAt: 0, lastCheckSha: "", lastError: null, notice: null, notifiedVersion: "" };
}

/**
 * Read the update state for one plugin. Missing or corrupt state reads as an
 * empty record; update state is advisory and never worth crashing over.
 */
export function readUpdateState(stateRoot, plugin) {
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(statePath(stateRoot, plugin), "utf8"));
  } catch {
    return emptyState();
  }
  if (parsed === null || typeof parsed !== "object") return emptyState();
  return {
    lastCheckAt: typeof parsed.lastCheckAt === "number" ? parsed.lastCheckAt : 0,
    lastCheckSha: typeof parsed.lastCheckSha === "string" ? parsed.lastCheckSha : "",
    lastError:
      parsed.lastError !== null && typeof parsed.lastError === "object" &&
      typeof parsed.lastError.message === "string"
        ? { at: Number(parsed.lastError.at) || 0, message: parsed.lastError.message }
        : null,
    notice:
      parsed.notice !== null && typeof parsed.notice === "object" &&
      typeof parsed.notice.text === "string" && typeof parsed.notice.at === "number"
        ? { text: parsed.notice.text, at: parsed.notice.at }
        : null,
    notifiedVersion: typeof parsed.notifiedVersion === "string" ? parsed.notifiedVersion : "",
  };
}

/** Replace the update state atomically (write a sibling file, then rename). */
export function writeUpdateState(stateRoot, plugin, state) {
  mkdirSync(stateRoot, { recursive: true });
  const path = statePath(stateRoot, plugin);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, "utf8");
  renameSync(temporary, path);
}

// ── GitHub lookup ─────────────────────────────────────────────────────────

function requestHeaders(token) {
  const headers = { accept: "application/vnd.github+json", "user-agent": USER_AGENT };
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

function timeoutSignal(milliseconds) {
  return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(milliseconds) : undefined;
}

async function fetchText(fetchImpl, url, options) {
  const response = await fetchImpl(url, {
    headers: requestHeaders(options.token),
    signal: timeoutSignal(positiveNumber(options.timeoutMs, REQUEST_TIMEOUT_MS, 1_000)),
  });
  if (response.ok !== true) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  }
  return response.text();
}

/** Decode the GitHub contents API body (`{ content, encoding }`) into text. */
function decodeContents(text) {
  const payload = JSON.parse(text);
  const content = typeof payload?.content === "string" ? payload.content : "";
  const encoding = payload?.encoding ?? "base64";
  if (content === "") throw new Error("GitHub returned an empty manifest");
  if (encoding !== "base64") return content;
  return Buffer.from(content.replace(/\s+/gu, ""), "base64").toString("utf8");
}

/**
 * Read one commit's `package.json`. The raw host is canonical but unreachable
 * from some networks, so the GitHub contents API and the jsDelivr mirror are
 * tried as fallbacks.
 *
 * @returns {Promise<{manifest: object, source: string}>}
 */
async function fetchManifest(fetchImpl, options) {
  const { repo, sha } = options;
  const sources = [
    [`https://api.github.com/repos/${repo}/contents/package.json?ref=${sha}`, decodeContents],
    [`https://raw.githubusercontent.com/${repo}/${sha}/package.json`, (text) => text],
    [`https://cdn.jsdelivr.net/gh/${repo}@${sha}/package.json`, (text) => text],
  ];
  const failures = [];
  for (const [source, decode] of sources) {
    try {
      const text = await fetchText(fetchImpl, source, { token: options.token, timeoutMs: options.timeoutMs });
      return { manifest: JSON.parse(decode(text)), source };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(`${new URL(source).host}: ${reason}`);
    }
  }
  throw new Error(`could not read package.json of ${repo}@${sha.slice(0, 7)} (${failures.join("; ")})`);
}

/**
 * Ask GitHub for the repository's newest commit, the version its `package.json`
 * carries, and the DSH engine range that version declares.
 *
 * @returns {Promise<{status: 'current'|'newer', sha: string, version: string,
 *   enginesDsh: string|null}>}
 * @throws when the repository, the manifest, or its name/version is unusable.
 */
export async function checkForNewerVersion(options) {
  const { repo, packageName, currentVersion, fetchImpl = globalThis.fetch } = options;
  if (typeof fetchImpl !== "function") throw new Error("no fetch implementation is available");
  const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;

  const commitsUrl = `https://api.github.com/repos/${repo}/commits?per_page=1`;
  const commits = JSON.parse(await fetchText(fetchImpl, commitsUrl, { token, timeoutMs: options.timeoutMs }));
  const sha = Array.isArray(commits) && commits.length > 0 ? String(commits[0]?.sha ?? "") : "";
  if (!/^[0-9a-f]{40}$/u.test(sha)) {
    throw new Error(`GitHub returned no usable commit for ${repo}`);
  }

  const { manifest, source: manifestUrl } = await fetchManifest(fetchImpl, { repo, sha, token, timeoutMs: options.timeoutMs });
  if (manifest?.name !== packageName) {
    throw new Error(`${manifestUrl} declares package "${String(manifest?.name)}", expected "${packageName}"`);
  }
  const version = typeof manifest.version === "string" ? manifest.version : "";
  if (parseVersion(version) === null) {
    throw new Error(`${manifestUrl} carries an invalid version "${version}"`);
  }
  const enginesDsh = typeof manifest.engines?.dsh === "string" ? manifest.engines.dsh : null;

  return {
    sha,
    version,
    status: isNewerVersion(version, currentVersion) ? "newer" : "current",
    enginesDsh,
  };
}

// ── agent-facing helpers ──────────────────────────────────────────────────

/** The live root agents (never subagents), tolerant of an absent registry. */
function liveRootAgents(ctx) {
  try {
    const registry = typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
    const agents = typeof registry?.list === "function" ? registry.list() : [];
    return agents.filter((agent) => agent?.session?.header?.origin !== "subagent");
  } catch {
    return [];
  }
}

/**
 * One-line description of a check result, for the plugin's `/update` command.
 */
export function describeCheckResult(result, packageName) {
  switch (result?.status) {
    case "available":
      return result.text ?? `${packageName} ${result.version} is available (installed ${result.currentVersion}).`;
    case "known":
      return `${packageName} ${result.version} is available (installed ${result.currentVersion}); you were notified about this version already.`;
    case "current":
      return `${packageName} ${result.currentVersion ?? result.version} is the newest version on GitHub.`;
    case "throttled":
      return `${packageName} was checked recently; the next automatic check is scheduled later.`;
    case "disabled":
      return `Update checks are disabled for ${packageName}.`;
    case "error":
      return `Checking ${packageName} for updates failed: ${result.error ?? "unknown error"}`;
    default:
      return `${packageName} update check finished (${String(result?.status ?? "unknown")}).`;
  }
}

// ── plugin integration ────────────────────────────────────────────────────

/**
 * Wire update notifications into a plugin.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx Owning plugin context.
 * @param {object} options
 * @param {string} options.plugin Short plugin name, e.g. `cron`.
 * @param {string} options.packageName npm package name, e.g. `dsh-cron`.
 * @param {string} options.repo GitHub `owner/name`.
 * @param {string} options.currentVersion Version the running code reports.
 * @param {string} options.stateRoot Absolute directory for state files.
 * @param {(text: string) => object} options.notice Builds the notice message
 *   injected into an agent (the plugin owns the message shape).
 * @param {(level: 'info'|'warn', message: string) => void} [options.log]
 * @param {object} [options.config] Plugin config: `updateCheck`,
 *   `updateCheckIntervalMs`, `updateInitialDelayMs`. A legacy
 *   `autoUpdate: false` disables checks too.
 * @param {string} [options.runtimeVersion] Running DSH version used to judge
 *   the remote `engines.dsh`; defaults to {@link dshRuntimeVersion}.
 * @param {Function} [options.fetchImpl] Test seam.
 * @returns {object} `{ checkNow, pumpNotices, dispose }`.
 */
export function installUpdateCheck(ctx, options) {
  const {
    plugin,
    packageName,
    repo,
    currentVersion,
    stateRoot,
    notice,
    config = {},
    fetchImpl = globalThis.fetch,
  } = options;
  const log = typeof options.log === "function" ? options.log : () => {};
  const intervalMs = positiveNumber(config.updateCheckIntervalMs, DEFAULT_INTERVAL_MS, 5 * MINUTE);
  const initialDelayMs = positiveNumber(config.updateInitialDelayMs, DEFAULT_INITIAL_DELAY_MS, 5_000);
  const enabled =
    config.updateCheck !== false &&
    config.autoUpdate !== false &&
    !updateChecksDisabledByEnvironment();

  let disposed = false;
  let timer = null;
  let inFlight = false;
  /** Mirrors state().notice so agent/created avoids a disk read. */
  let noticeHint = readUpdateState(stateRoot, plugin).notice !== null;

  const state = () => readUpdateState(stateRoot, plugin);
  const save = (value) => writeUpdateState(stateRoot, plugin, value);

  /** The human-facing sentence for an available version. */
  function availableText(target) {
    const spec = `github:${repo}#${target.sha}`;
    const head = `${packageName} ${target.version} is available (installed ${currentVersion}).`;
    const requirement = target.enginesDsh;
    const runtime = options.runtimeVersion ?? dshRuntimeVersion();
    if (requirement !== null && runtime !== undefined) {
      const compatible = satisfiesRange(runtime, requirement);
      if (compatible === false) {
        return `${head} It requires DSH "${requirement}" and this runtime is ${runtime}; update DeepSeek Harness before upgrading the plugin.`;
      }
      if (compatible === true) {
        return `${head} Update it from Settings -> Plugins, or reinstall with ${spec}.`;
      }
    }
    if (requirement !== null) {
      return `${head} It declares DSH "${requirement}"; update DeepSeek Harness first if this client is older. Reinstall with ${spec}.`;
    }
    return `${head} Update it from Settings -> Plugins, or reinstall with ${spec}.`;
  }

  /** Deliver the pending notice to every live root agent, then clear it. */
  function pumpNotices() {
    if (disposed) return;
    let current;
    try {
      current = state();
    } catch {
      return;
    }
    if (current.notice === null) {
      noticeHint = false;
      return;
    }
    if (Date.now() - current.notice.at > NOTICE_TTL_MS) {
      current.notice = null;
      noticeHint = false;
      try {
        save(current);
      } catch {
        // A failed write only delays the cleanup.
      }
      return;
    }
    const targets = liveRootAgents(ctx);
    if (targets.length === 0) return;
    for (const agent of targets) {
      try {
        agent.inject(notice(current.notice.text));
      } catch {
        // A busy or disposed agent is retried on its next creation.
      }
    }
    const fresh = state();
    if (fresh.notice !== null && fresh.notice.at === current.notice.at) {
      fresh.notice = null;
      noticeHint = false;
      try {
        save(fresh);
      } catch {
        // Delivery already happened; a stale notice is harmless.
      }
    }
  }

  function recordFailure(error) {
    const message = error instanceof Error ? error.message : String(error);
    log("warn", `update check failed: ${message}`);
    try {
      const current = state();
      current.lastCheckAt = Date.now();
      current.lastError = { at: Date.now(), message: message.slice(0, 500) };
      save(current);
    } catch {
      // The state file is advisory.
    }
  }

  async function checkNow(options2 = {}) {
    if (disposed) return { status: "stopped" };
    if (inFlight) return { status: "throttled" };
    inFlight = true;
    try {
      const manual = options2.manual === true;
      const current = state();
      const now = Date.now();
      if (!manual && current.lastCheckAt > 0 && now - current.lastCheckAt < intervalMs) {
        return { status: "throttled" };
      }
      let target;
      try {
        target = await checkForNewerVersion({ repo, packageName, currentVersion, fetchImpl });
      } catch (error) {
        recordFailure(error);
        return { status: "error", error: error instanceof Error ? error.message : String(error) };
      }
      if (disposed) return { status: "stopped" };

      const fresh = state();
      fresh.lastCheckAt = Date.now();
      fresh.lastCheckSha = target.sha;
      fresh.lastError = null;
      if (target.status !== "newer") {
        save(fresh);
        return { status: "current", version: target.version, currentVersion };
      }

      const text = availableText(target);
      const alreadyKnown = fresh.notifiedVersion === target.version;
      if (!alreadyKnown) {
        fresh.notice = { text, at: Date.now() };
        fresh.notifiedVersion = target.version;
      }
      save(fresh);
      noticeHint = fresh.notice !== null;
      if (noticeHint) pumpNotices();
      log("info", `update available: ${packageName} ${currentVersion} -> ${target.version}`);
      return {
        status: manual || !alreadyKnown ? "available" : "known",
        version: target.version,
        currentVersion,
        sha: target.sha,
        text,
      };
    } catch (error) {
      recordFailure(error);
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    } finally {
      inFlight = false;
    }
  }

  function schedule(delay, force = false) {
    if (disposed || !enabled) return;
    timer = setTimeout(() => {
      timer = null;
      void tick(force);
    }, delay);
    timer.unref?.();
  }

  async function tick(force = false) {
    let delay = intervalMs;
    let retryForced = false;
    try {
      const result = await checkNow(force ? { manual: true } : {});
      if (result.status === "error") {
        delay = CHECK_RETRY_MS;
        retryForced = true;
      }
    } catch (error) {
      recordFailure(error);
      delay = CHECK_RETRY_MS;
      retryForced = true;
    }
    schedule(delay, retryForced);
  }

  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      const offCreated =
        typeof ctx.on === "function"
          ? ctx.on("agent/created", () => {
              if (noticeHint) pumpNotices();
            })
          : () => {};
      // The first check deliberately bypasses the 6-hour throttle: it runs once
      // per plugin start, so a freshly installed version learns about the next
      // release without waiting a full interval.
      schedule(initialDelayMs, true);
      return () => {
        disposed = true;
        offCreated();
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    });
  }
  pumpNotices();

  const dispose = () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return { checkNow, pumpNotices, dispose };
}
