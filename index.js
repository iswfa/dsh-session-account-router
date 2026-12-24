/**
 * dsh-session-account-router —— host 半包（并发版，自足插件）。
 *
 * 会话级账号绑定 + 真并发计费。零补丁：全部基于 workbuddy 官方导出的类。
 *
 * 架构：
 *
 *   账本  $DSH_HOME/session-accounts.cn.json  { sessionId → accountId }
 *
 *   每个绑定账号一套独立栈（懒建）：
 *     WorkBuddyCredentialStore + selectAccount(id)  ← 固定记这个账号
 *     WorkBuddyUpstreamClient + WorkBuddyCatalog
 *     createWorkBuddyShim（独立本地网关）+ createWorkBuddyAdapter
 *     ← 栈不注册进模型选择器：takeover 直接拦截 workbuddy 请求
 *
 *   路由（llm/stream 瀑布，同步监听器）：瀑布契约 = 最外层监听器的返回值就是
 *   本次请求的 stream。绑定会话的请求 → 直接返回该账号栈的 stream（完全接管，
 *   绕过默认 workbuddy 路径）；未绑定 → next() 走全局池。每条请求独立，
 *   并行会话互不干扰。
 *
 *   自测路由 /selftest：不依赖宿主 UI，直接通过指定账号栈发一条真实小请求，
 *   返回实际服务的账号与响应片段——用于部署后的端到端自验。
 */

import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes, createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";

// Bare specifiers inside workbuddy's isolated pnpm layout do not resolve from
// our module URL, so we resolve it the way the host does.
const requireFromHere = createRequire(import.meta.url);

const STATE_VERSION = 2;

/**
 * The two routes this router serves, keyed exactly as the official package keys
 * them (`WORKBUDDY_PROVIDERS`). Region is never guessed: on the request path it
 * comes from the host's own `options.provider`, and on the panel path from the
 * `modelSelection` projection the model picker writes.
 *
 * WHY PER-REGION FILES rather than one ledger with a region column: the region
 * is then implicit in the file name, so `bindings` / `facts` / `log` keep the
 * EXACT schema they already have and an existing cn ledger needs no migration
 * at all. It also matches the official convention (`.workbuddy-pool.<region>.json`).
 */
const REGIONS = ["cn", "global"];
const PROVIDER_BY_REGION = { cn: "workbuddy", global: "workbuddy-global" };
const REGION_BY_PROVIDER = { workbuddy: "cn", "workbuddy-global": "global" };
/** Absent region means cn, so a client that predates dual-region keeps working. */
const DEFAULT_REGION = "cn";

const isRegion = (value) => value === "cn" || value === "global";
const regionOfProvider = (provider) => REGION_BY_PROVIDER[provider];
const stateFilename = (region) => `session-accounts.${region}.json`;
/**
 * The provider id handed to the official adapter factory.
 *
 * It MUST be the id the official package recognises. `createWorkBuddyAdapter`
 * derives a model's CN compatibility flags from `regionOfProvider(providerId)`,
 * and that function is an EXACT match against `{cn:"workbuddy",
 * global:"workbuddy-global"}`. A private id such as `workbuddy-acct-<hex>`
 * matches nothing, so `regionOfProvider` returns undefined and the models lose
 * `compat.supportsMidConvoSystemMessages` — the host then assembles the prompt
 * as if this were not the CN route.
 *
 * Using the real id is safe because this router never registers its adapter
 * with the host (`ctx.llm.registerAdapter` appears nowhere here): the id only
 * travels inside our own stack, so it cannot collide with the official
 * registration. Per-account isolation lives in the `stacks` map key, not in
 * the provider id.
 */
const providerForRegion = (region) => PROVIDER_BY_REGION[region];

/**
 * Deep copy of a settings value with every `{get(): T}` live reference replaced
 * by what it resolves to.
 *
 * The official plugin marks several config fields `volatile`, which schemastery
 * may materialise as a live reference rather than a plain value. Its own readers
 * peel one level (`unwrapVolatile`) or the whole tree (`unwrapVolatileDeep`);
 * this is the same walk, so a value read here means what the official card means
 * by it. On a schemastery build without volatile support it is an identity copy.
 */
function unwrapLive(value) {
	if (value === null || typeof value !== "object") return value;
	if (typeof value.get === "function") return unwrapLive(value.get());
	if (Array.isArray(value)) return value.map((entry) => unwrapLive(entry));
	const out = {};
	for (const key of Object.keys(value)) out[key] = unwrapLive(value[key]);
	return out;
}

function dshHome() {
	const fromEnv = process.env.DSH_HOME;
	if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv.trim();
	return join(homedir(), ".dsh");
}

function statePath(region) {
	return join(dshHome(), stateFilename(isRegion(region) ? region : DEFAULT_REGION));
}

/**
 * Locate the installed `dsh-connect-workbuddy` entry.
 *
 * This router does not bundle workbuddy and does not patch it — it imports the
 * classes that package already exports. So the path has to be discovered
 * rather than hardcoded: the profile directory is not necessarily called
 * `desktop`, and a published install may sit under any profile name.
 *
 * Order:
 *   1. `DSH_WORKBUDDY_PATH` — an explicit escape hatch (tests, unusual layouts).
 *   2. Bare `require.resolve` — works when this package is installed as a
 *      sibling inside the same profile's node_modules.
 *   3. Every `$DSH_HOME/profiles/<name>/node_modules/dsh-connect-workbuddy`
 *      that actually exists.
 *
 * Returns the first candidate that resolves to a readable file, or undefined.
 * Callers treat undefined as "workbuddy is not installed" and say so, rather
 * than throwing a path error that hides the real reason.
 */
function workbuddyPath() {
	const explicit = process.env.DSH_WORKBUDDY_PATH;
	if (typeof explicit === "string" && explicit.trim() !== "") {
		const trimmed = explicit.trim();
		try {
			if (statSync(trimmed).isFile()) return trimmed;
		} catch {}
		return undefined;
	}
	// 2. sibling install (the normal case for a profile-installed plugin)
	try {
		return requireFromHere.resolve("dsh-connect-workbuddy/lib/index.js");
	} catch {}
	// 3. scan profiles
	try {
		const profilesRoot = join(dshHome(), "profiles");
		for (const name of readdirSync(profilesRoot)) {
			const candidate = join(profilesRoot, name, "node_modules", "dsh-connect-workbuddy", "lib", "index.js");
			try {
				if (statSync(candidate).isFile()) return candidate;
			} catch {}
		}
	} catch {}
	return undefined;
}

/**
 * Read one named export from the installed workbuddy package, or undefined.
 *
 * Cached per path: the module is already loaded by the host, so `require`
 * returns the same instance and this costs one map lookup after the first call.
 * Returns undefined rather than throwing when the package is absent or the
 * export does not exist on this version — every caller has a documented
 * fallback, because a missing helper must degrade to the old behaviour instead
 * of taking the whole router down.
 */
const exportCache = new Map();
function pickExport(name) {
	const path = workbuddyPath();
	if (path === undefined) return undefined;
	let mod = exportCache.get(path);
	if (mod === undefined) {
		try {
			mod = requireFromHere(path);
		} catch {
			mod = null;
		}
		exportCache.set(path, mod);
	}
	if (mod === null || mod === undefined) return undefined;
	const direct = mod[name];
	if (direct !== undefined) return direct;
	const wrapped = mod.default;
	return wrapped !== null && typeof wrapped === "object" ? wrapped[name] : undefined;
}

function emptyState() {
	return { version: STATE_VERSION, updatedAtMs: 0, bindings: {}, facts: {} };
}

function coerceState(parsed) {
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const doc = parsed;
	if (doc.version !== STATE_VERSION && doc.version !== 1) return undefined;
	const bindings = {};
	const raw = typeof doc.bindings === "object" && doc.bindings !== null && !Array.isArray(doc.bindings) ? doc.bindings : {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof key !== "string" || key === "" || typeof value !== "string") continue;
		// Real sessions are `session-<uuid>`; anything else is a stale/foreign
		// key (e.g. a leftover "par-X") that would never match a live session.
		if (!/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key)) continue;
		if (value !== "" && !/^[0-9a-f]{24}$/.test(value)) continue;
		bindings[key] = value;
	}
	const facts = {};
	const rawFacts = typeof doc.facts === "object" && doc.facts !== null && !Array.isArray(doc.facts) ? doc.facts : {};
	for (const [key, value] of Object.entries(rawFacts)) {
		if (typeof key !== "string" || key === "") continue;
		if (!/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key)) continue;
		if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
		if (typeof value.accountId !== "string" || !/^[0-9a-f]{24}$/.test(value.accountId)) continue;
		facts[key] = { accountId: value.accountId, atMs: typeof value.atMs === "number" ? value.atMs : 0 };
	}
	// Log: validate, then keep only the LATEST entry per (accountId, model) so
	// the same invariant appendRoutingLog enforces also holds for data written
	// before that rule existed.
	const kept = [];
	if (Array.isArray(doc.log)) {
		for (const entry of doc.log) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
			kept.push(entry);
		}
	}
	const byKey = new Map();
	for (const entry of kept) {
		const key = `${entry.accountId ?? ""}\u0000${entry.model ?? ""}`;
		byKey.set(key, entry);
	}
	const log = [...byKey.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).slice(-200);
	return { version: STATE_VERSION, updatedAtMs: typeof doc.updatedAtMs === "number" ? doc.updatedAtMs : 0, bindings, facts, log };
}

async function readState(region) {
	try {
		const state = coerceState(JSON.parse(await readFile(statePath(region), "utf8")));
		return state ?? emptyState();
	} catch {
		return emptyState();
	}
}

const LOG_LIMIT = 200;

/**
 * Read every failure the panel should show, from BOTH sources, grouped BY
 * ACCOUNT.
 *
 * 1. The official plugin's probe store (`.workbuddy-pool.<region>.json`) — the
 *    requests that went through the official path. One probe per account.
 * 2. This router's own ledger `log` — the requests a bound session sent through
 *    one of our per-account stacks, which the official plugin never saw. One
 *    entry per (account, model).
 *
 * WHY GROUPED. An account is the unit a user thinks in and the unit the cache
 * is partitioned by; a model is a detail of *which* request failed. Listing
 * (account, model) pairs flat produced the same account four times in the old
 * panel, which read as four separate problem accounts. The panel renders one
 * row per account and expands to the per-model detail only when there is more
 * than one distinct model.
 *
 * DEDUPLICATION. Same (account, model) from both sources keeps only the newer
 * record — a failure from three weeks ago next to today's is noise, not a
 * ledger. The official store is already one-probe-per-account, so the collapse
 * mainly merges a probe with our own record of the same failure.
 *
 * @returns one record per account that has any failure, newest activity first:
 *   `{ accountId, accountName, atMs, failures: [{ modelId, outcome, atMs,
 *      retryAtMs, message, source }] }` with `failures` newest first.
 */
async function readUpstreamFailures(region) {
	const scoped = isRegion(region) ? region : DEFAULT_REGION;
	// (accountId, modelId) -> record
	const byAccountModel = new Map();
	const nameOf = new Map();

	const add = (record) => {
		const accountId = record.accountId;
		if (accountId === "") return;
		const modelId = record.modelId || "";
		const key = `${accountId}\u0000${modelId}`;
		const prev = byAccountModel.get(key);
		// Keep the newest observation of this exact (account, model).
		if (prev === undefined || record.atMs >= prev.atMs) byAccountModel.set(key, record);
		// A named record wins over an unnamed one for the same account.
		if (record.accountName !== "") nameOf.set(accountId, record.accountName);
	};

	// --- source 1: the official plugin's pool store, THIS region only ---
	const path = join(dshHome(), `.workbuddy-pool.${scoped}.json`);
	let probes = {};
	try {
		const parsed = JSON.parse(await readFile(path, "utf8"));
		probes = parsed !== null && typeof parsed === "object" && parsed.probes !== null && typeof parsed.probes === "object" ? parsed.probes : {};
	} catch {
		probes = {};
	}
	for (const [accountId, value] of Object.entries(probes)) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
		const outcome = typeof value.outcome === "string" ? value.outcome : "";
		// `ok` is not a failure; anything else the upstream recorded is shown as-is.
		if (outcome === "" || outcome === "ok") continue;
		add({
			accountId,
			accountName: typeof value.accountName === "string" ? value.accountName : "",
			outcome,
			atMs: typeof value.atMs === "number" ? value.atMs : 0,
			retryAtMs: typeof value.retryAtMs === "number" ? value.retryAtMs : undefined,
			modelId: typeof value.modelId === "string" ? value.modelId : "",
			message: typeof value.message === "string" ? value.message.slice(0, 300) : "",
			source: typeof value.source === "string" ? value.source : "",
		});
	}

	// --- source 2: our own ledger for THIS region (bound sessions never reach
	// the official plugin). Region is implicit in the file, so no row carries it.
	const state = await readState(scoped);
	for (const entry of Array.isArray(state.log) ? state.log : []) {
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
		const outcome = typeof entry.outcome === "string" ? entry.outcome : "";
		if (outcome === "") continue;
		add({
			accountId: typeof entry.accountId === "string" ? entry.accountId : "",
			accountName: typeof entry.accountName === "string" ? entry.accountName : "",
			outcome,
			atMs: typeof entry.at === "number" ? entry.at : 0,
			retryAtMs: typeof entry.retryAtMs === "number" ? entry.retryAtMs : undefined,
			modelId: typeof entry.model === "string" ? entry.model : "",
			message: typeof entry.message === "string" ? entry.message.slice(0, 300) : "",
			source: typeof entry.source === "string" ? entry.source : "router",
		});
	}

	// --- fold into one row per account ---
	const accounts = new Map();
	for (const record of byAccountModel.values()) {
		const row = accounts.get(record.accountId);
		if (row === undefined) {
			accounts.set(record.accountId, {
				accountId: record.accountId,
				accountName: record.accountName,
				atMs: record.atMs,
				failures: [record],
			});
		} else {
			row.failures.push(record);
			if (record.atMs > row.atMs) row.atMs = record.atMs;
			if (row.accountName === "" && record.accountName !== "") row.accountName = record.accountName;
		}
	}

	const out = [...accounts.values()];
	for (const row of out) {
		row.failures.sort((a, b) => b.atMs - a.atMs);
		if (row.accountName === "" && nameOf.has(row.accountId)) row.accountName = nameOf.get(row.accountId);
		// Tag the region on the way OUT so the panel can label a merged view.
		// Storage stays region-implicit; only the wire shape carries it.
		row.region = scoped;
	}
	out.sort((a, b) => b.atMs - a.atMs);
	return out;
}

/**
 * Record one failure OUR stacks saw, into the ledger.
 *
 * Responsibility 2 is "record and show the errors the official plugin received".
 * A bound session's request never reaches the official plugin: this router hands
 * it to a per-account stack with its own shim, so the official probe file stays
 * silent about it and the panel would only ever show the unbound traffic. This
 * is the write side of that job, using the official callback's own shape
 * `(accountId, { status, kind, message, modelId? })`.
 *
 * `kind` is stored as `outcome` so both sources render through one code path;
 * `source: "router"` marks who saw it. Dedup is by account+model in
 * {@link appendRoutingLog}, so a flapping model keeps only its latest failure.
 */
/**
 * Record one failure into the ledger, and REPORT WHY when it does not.
 *
 * The return value exists for one reason: a missing ledger row is otherwise
 * ambiguous between "the official shim never called us" and "it called us and
 * we declined". Returning the reason lets the caller log which of the two it
 * was, so the next occurrence is diagnosable from the log alone.
 */
async function recordAccountFailure(region, accountId, failure) {
	if (typeof accountId !== "string" || accountId === "") return "skip:bad-account";
	if (failure === null || typeof failure !== "object") return "skip:bad-failure";
	const kind = typeof failure.kind === "string" ? failure.kind : "";
	const message = typeof failure.message === "string" ? failure.message : "";
	// A success outcome is not a failure; the official callback never sends one,
	// but the guard keeps the ledger honest if a future shape does.
	if (kind === "") return "skip:empty-kind";
	if (kind === "ok") return "skip:ok";
	return withState(region, async () => {
		const state = await readState(region);
		await appendRoutingLog(region, state, {
			at: Date.now(),
			sessionId: "",
			accountId,
			model: typeof failure.modelId === "string" ? failure.modelId : "",
			// `outcome` stays the bare kind so the panel's existing mapping
			// (rate-limited → 限流, server → 上游异常 …) keeps working; the HTTP
			// status and upstream text ride along in `message`, which the row
			// already shows as its tooltip.
			outcome: kind,
			message: `${typeof failure.status === "number" ? `${failure.status} ` : ""}${message}`.trim().slice(0, 300),
			source: "router",
		});
		return "written";
	});
}

/**
 * Append one routing record to THIS region's bounded log.
 *
 * Dedup stays account+model because the region is already implicit in the file:
 * a cn row and a global row for the same account id live in different ledgers
 * and can never clobber each other.
 */
async function appendRoutingLog(region, state, entry) {
	const log = Array.isArray(state.log) ? state.log : [];
	// Dedup key = accountId + model: a failing model keeps only its LATEST
	// record, so the ledger is bounded by (accounts × models) instead of
	// growing with every request.
	const key = `${entry.accountId ?? ""}\u0000${entry.model ?? ""}`;
	for (let i = log.length - 1; i >= 0; i -= 1) {
		const prev = log[i];
		if (prev !== null && typeof prev === "object" && `${prev.accountId ?? ""}\u0000${prev.model ?? ""}` === key) {
			log.splice(i, 1);
		}
	}
	log.push(entry);
	while (log.length > LOG_LIMIT) log.shift();
	state.log = log;
	await writeState(region, state);
}

async function writeState(region, state) {
	const path = statePath(region);
	const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	await mkdir(dshHome(), { recursive: true });
	await writeFile(tmp, `${JSON.stringify({ ...state, updatedAtMs: Date.now() }, null, 2)}\n`, "utf8");
	await rename(tmp, path);
}

/**
 * Serialize every read-modify-write of the ledger.
 *
 * The official shim reports failures per account, and one turn can produce
 * several callbacks at once (retry storms especially). Without a queue each
 * callback ran its own `readState → mutate → writeState`, so two things broke:
 * concurrent writers clobbered each other's rows (a failure that WAS reported
 * never appeared in the ledger), and the tmp→rename commits raced on the same
 * target. Measured on 0.4.2's `failure-cb` diagnostic: 17 of 35 callbacks in one
 * day ended `result=threw`.
 *
 * The queue chains on the previous task's SETTLEMENT, not its success, so one
 * failing write cannot wedge every later write.
 *
 * ONE QUEUE PER REGION. The two ledgers are separate files, so a global write
 * must not wait behind a cn write (and vice versa) — but two writes to the SAME
 * file still have to be strictly ordered.
 */
const stateQueues = new Map();
function withState(region, task) {
	const key = isRegion(region) ? region : DEFAULT_REGION;
	const prev = stateQueues.get(key) ?? Promise.resolve();
	const run = prev.then(task, task);
	// Keep the chain alive even when `task` rejects; callers still see the error.
	stateQueues.set(key, run.then(() => undefined, () => undefined));
	return run;
}

function loopbackOk(req, res) {
	const host = typeof req.headers.host === "string" ? req.headers.host : "";
	if (!/^127\.0\.0\.1(:|$)|^localhost(:|$)|^\[::1\](:|$)/.test(host)) {
		res.writeHead(403, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: false, error: "host-not-trusted" }));
		return false;
	}
	const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
	if (origin !== "" && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) {
		res.writeHead(403, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: false, error: "origin-not-trusted" }));
		return false;
	}
	return true;
}

async function readBody(req, limit = 65536) {
	let body = "";
	for await (const chunk of req) body += chunk;
	if (body.length > limit) throw new Error("body too large");
	const parsed = JSON.parse(body);
	return typeof parsed === "object" && parsed !== null ? parsed : {};
}

/** Same id math as workbuddy's vault: sha256("workbuddy\0" + uin/uid)[:24]. */
function accountIdOfCredential(credential) {
	const stable = credential?.uin ?? credential?.uid ?? credential?.nickname ?? "unknown";
	return createHash("sha256").update(`workbuddy\0${stable}`).digest("hex").slice(0, 24);
}

export const name = "dsh-session-account-router";

/** The port the workbuddy routes live on (same web server as our routes). */
const webPortRef = { port: undefined };

export function apply(ctx) {
	/** Per-account stacks: accountId → { provider, adapter, store, release }. */
	const stacks = new Map();
	const building = new Map();
	// Per-account memory of the last `X-Conversation-ID` we saw, so a flip can
	// be reported the moment it happens instead of being reconstructed later.
	const lastAffinityKey = new Map();

	/**
	 * The official plugin's LIVE settings, read the same way its own card reads
	 * them: `settings.describe()` keyed by the Loader entry id, with every
	 * `{get(): T}` volatile reference resolved.
	 *
	 * WHY THIS EXISTS. This router does not forward to the official adapter — it
	 * builds its OWN store/client/catalog/shim/adapter from the official exported
	 * classes and takes over `llm/stream`. Every option the official entry passes
	 * and we omit is a feature silently missing on bound sessions. Reading the
	 * same settings row is how those switches stay in step without touching the
	 * official package.
	 *
	 * Read LIVE (per call), never sampled at construction: the official card
	 * saves mid-session and its own readers use `current()` for exactly that
	 * reason. Returns `{}` when the settings service or the row is absent, which
	 * makes every consumer fall back to the official DEFAULT rather than to a
	 * different behaviour.
	 */
	const officialConfig = () => {
		try {
			const settings = ctx.get("settings");
			if (settings === undefined || typeof settings.describe !== "function") return {};
			const row = settings.describe().find((entry) => String(entry.ns).includes("workbuddy"));
			return unwrapLive(row?.value ?? {});
		} catch {
			return {};
		}
	};
	const regionConfig = (config, region) => {
		const regions = config.regions;
		const scoped = isRegion(region) ? region : DEFAULT_REGION;
		const row = regions !== null && typeof regions === "object" ? regions[scoped] : undefined;
		return row !== null && typeof row === "object" ? row : {};
	};

	/**
	 * Context rescue for bound sessions.
	 *
	 * `createWorkBuddyAdapter` only installs the rescue when `resolveContextRescue`
	 * is supplied — `withContextRescue` returns the api untouched otherwise. The
	 * official entry always supplies one; omitting it meant a bound session that
	 * hit a confirmed context-overflow or body-oversize refusal replayed the same
	 * oversized history forever, while an unbound session folded and recovered.
	 *
	 * The cause CLASSIFICATION stays upstream's: `withContextRescue` calls
	 * `rescueCauseOf` itself and only invokes us for `window` / `body-bytes`. We
	 * implement the folding half against the same three host services the official
	 * rescue uses (`tokenMeter`, `compaction`, `agents`).
	 *
	 * Behaviour and constants mirror `dsh-connect-workbuddy` (MIT, © 2026 LaoDing),
	 * `src/context-rescue.ts`. Kept here because `createContextRescue` is not among
	 * that package's exports.
	 */
	const RESCUE_TARGET_FRACTION = 0.6;
	const RESCUE_BODY_TARGET_FRACTION = 0.9;
	const RESCUE_CHUNK_FRACTION = 0.35;
	const RESCUE_MAX_ROUNDS = 8;
	const RESCUE_MAX_SHRINK = 24;
	const RESCUE_FOLD_TIMEOUT_MS = 180000;
	const rescueInflight = new Set();
	const rescue = {
		async rescue(sessionId, window, cause = "window") {
			if (rescueInflight.has(sessionId)) return false;
			rescueInflight.add(sessionId);
			try {
				return await foldUntilFits(sessionId, window, cause);
			} catch (error) {
				ctx.logger.warn("dsh-session-account-router: context rescue failed", error);
				return false;
			} finally {
				rescueInflight.delete(sessionId);
			}
		},
	};
	const foldUntilFits = async (sessionId, window, cause) => {
		const meter = ctx.get("tokenMeter");
		const compaction = ctx.get("compaction");
		const agents = ctx.get("agents");
		if (meter === undefined || compaction === undefined || agents === undefined) return false;
		const agent = agents.get(sessionId);
		if (agent === undefined) return false;
		let target = Number.NaN;
		let foldedAny = false;
		let previous = Number.POSITIVE_INFINITY;
		for (let round = 0; round < RESCUE_MAX_ROUNDS; round += 1) {
			const measurement = meter.measure(agent.session);
			if (round === 0) {
				// Two causes, two quantities: an oversized BODY must shrink relative
				// to what was measured, an over-window prompt relative to the window.
				// Using the window for both is the unit bug upstream's #258 fixed.
				target = cause === "body-bytes"
					? Math.max(1, Math.floor(measurement.totalTokens * RESCUE_BODY_TARGET_FRACTION))
					: Math.max(1, Math.floor(window * RESCUE_TARGET_FRACTION));
			}
			if (measurement.totalTokens <= target) return foldedAny;
			// No progress since the last round: stop rather than burn the budget.
			if (measurement.totalTokens >= previous) return foldedAny;
			previous = measurement.totalTokens;
			if (!await foldOnce(compaction, agent, measurement, window, target)) return foldedAny;
			foldedAny = true;
		}
		return foldedAny;
	};
	const foldOnce = async (compaction, agent, measurement, window, target) => {
		const nodes = measurement.nodes;
		if (!Array.isArray(nodes) || nodes.length < 2) return false;
		const budget = Math.floor(window * RESCUE_CHUNK_FRACTION);
		const excess = measurement.totalTokens - target;
		const chunk = Math.max(1, Math.min(budget, excess));
		const head = nodes[0];
		if (head === undefined) return false;
		let end = -1;
		let accumulated = 0;
		for (let index = 0; index < nodes.length - 1; index += 1) {
			const node = nodes[index];
			if (node === undefined) break;
			accumulated += node.tokens;
			end = index;
			if (accumulated >= chunk) break;
		}
		if (end < 0) return false;
		const signal = AbortSignal.timeout(RESCUE_FOLD_TIMEOUT_MS);
		const floor = Math.max(0, end - RESCUE_MAX_SHRINK);
		// The host refuses a range that splits a tool call from its result, and
		// refuses before appending anything — so a refused attempt costs no
		// durable state and the tail edge can simply move inward.
		for (; end >= floor; end -= 1) {
			const tail = nodes[end];
			if (tail === undefined) break;
			try {
				await compaction.compactRegion(head.seq, tail.seq, agent, signal);
				return true;
			} catch (error) {
				if (signal.aborted) {
					ctx.logger.warn("dsh-session-account-router: context rescue timed out", error);
					return false;
				}
			}
		}
		void appendListen("rescue: no foldable range");
		return false;
	};

	/**
	 * Seed a per-account catalog from the MAIN workbuddy provider's live model
	 * list (the usage route's `models` array — same entries the main adapter
	 * serves). Without this, the per-account catalog only has the built-in
	 * fallback (missing glm-5.3-flash / hy4flash etc.) and prepareCall fails
	 * for any model the session actually uses.
	 */
	const seedCatalogFromMain = async (catalog, region) => {
		if (webPortRef.port === undefined) return false;
		try {
			// The two regions have DIFFERENT directories (global carries gpt/gemini/
			// grok rows and the paid `-sg` twin), so the seed must ask for the
			// stack's own region or prepareCall fails on every global model.
			const res = await fetch(`http://127.0.0.1:${webPortRef.port}/plugins/dsh-connect-workbuddy/usage?region=${region}&detail=fast`);
			const doc = await res.json();
			const models = Array.isArray(doc.models) ? doc.models : [];
			if (models.length === 0) return false;
			// Modality MUST be derived the way the official adapter derives it, not
			// read off the usage projection's `supportsImages`.
			//
			// `toWebModel` DROPS `supportsImages` when the catalog entry lacks it,
			// and the global catalog does lack it: measured 22/22 cn rows carry
			// `supportsImages: true` while 0/37 global rows carry the field at all.
			// Trusting it therefore marked EVERY global model text-only, and any
			// image-bearing turn died with `pi-ai model "…" does not support image
			// input` — including `deepseek-v4.1-flash`, which the official
			// `NATIVE_MODALITY_BY_MODEL_ID` documents as `multimodal`.
			//
			// The official effective set is a UNION of the saved/platform flags and
			// the vendor-verified defaults (`effectiveImageIds` = saved ∪ defaults,
			// then `withImageSelection`). So we union too:
			//
			//   supportsImages === true   — what the platform/card already granted
			//   imageDefaultFor(model)    — the documented native modality
			//
			// Union, not replacement, is required in BOTH directions. Replacement
			// would regress cn: `glm-5.4` carries `supportsImages: true` there while
			// `imageDefaultFor` answers false (its id is not in the documented table),
			// so trusting the helper alone would strip a capability cn already had.
			// A platform `supportsImages: false` still vetoes inside the helper.
			const imageDefaultFor = pickExport("imageDefaultFor");
			/**
			 * PASS FIELDS THROUGH, PRESERVING ABSENCE.
			 *
			 * The previous mapping invented defaults for anything the projection
			 * omitted (`creditMultiplier: 0`, `supportsImages: false`,
			 * `supportsToolCall: true`). That silently assumed the CN projection's
			 * shape applies to BOTH regions. Measured field coverage:
			 *
			 *   field              cn      global
			 *   creditMultiplier   22/22   0/37
			 *   reasoning          22/22   0/37
			 *   supportsImages     22/22   0/37
			 *   promos             10/22   0/37
			 *
			 * So every invented default fired on all 37 global rows. Two concrete
			 * consequences: images were refused everywhere (fixed below), and the
			 * PAID `deepseek-v4.1-flash-sg` twin displayed as `x0.00` — i.e. free —
			 * because an absent multiplier became 0.
			 *
			 * Upstream's own `parseUpstreamModel` keeps a field only when the raw
			 * document actually carries it (`typeof raw[...] === "boolean" ? … :
			 * undefined`, then spread-if-present). This mirrors that rule, so a
			 * region whose roster is the static fallback stays honestly sparse
			 * instead of being padded with CN-shaped guesses.
			 */
			const entries = models.map((model) => ({
				id: model.id,
				name: model.name,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				...(model.nativeContextWindow === undefined ? {} : { nativeContextWindow: model.nativeContextWindow }),
				...(typeof model.creditMultiplier === "number" ? { creditMultiplier: model.creditMultiplier } : {}),
				...(model.supportsImages === undefined ? {} : { supportsImages: model.supportsImages }),
				...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
				...(typeof model.supportsToolCall === "boolean" ? { supportsToolCall: model.supportsToolCall } : {}),
				...(model.busyLevel === undefined ? {} : { busyLevel: model.busyLevel }),
				...(model.promos === undefined ? {} : { promos: model.promos }),
				// The ONE derived field. `workBuddyModelInput` reads `multimodal`,
				// and the usage projection does not carry the region's effective
				// image set — so it must be derived, not copied. Union of the
				// platform flag and the documented native modality; see above.
				multimodal: model.supportsImages === true
					|| (imageDefaultFor !== undefined && imageDefaultFor(model) === true),
			}));
			catalog.set(entries, "derived");
			return true;
		} catch (error) {
			ctx.logger.warn("dsh-session-account-router: catalog seed failed", error);
			return false;
		}
	};

	/** Build one full per-account stack from workbuddy's exported classes. */
	// The installed package resolves via createRequire from OUR module URL:
	// pnpm's isolated layout doesn't put workbuddy in our package's dep graph,
	// so a bare specifier fails. Resolve it the way the host does.
	const buildStack = async (region, accountId) => {
		const entry = workbuddyPath();
		const missingEntry = entry === undefined;
		const workbuddy = missingEntry ? {} : requireFromHere(entry);
		const wbKeys = Object.keys(workbuddy ?? {}).slice(0, 40);
		const pick = (name) => {
			const v = workbuddy?.[name];
			if (v !== void 0) return v;
			// interop shapes: { default: {...} } or { mod: {...} }
			const d = workbuddy?.default;
			if (d !== void 0 && typeof d === "object" && d[name] !== void 0) return d[name];
			return void 0;
		};
		const WorkBuddyCredentialStore = pick("WorkBuddyCredentialStore");
		const WorkBuddyUpstreamClient = pick("WorkBuddyUpstreamClient");
		const WorkBuddyCatalog = pick("WorkBuddyCatalog");
		const createWorkBuddyAdapter = pick("createWorkBuddyAdapter");
		const createWorkBuddyShim = pick("createWorkBuddyShim");
		// The affinity key the shim puts on every upstream request as
		// `X-Conversation-ID`. Exported by the official package, so we can
		// compute the SAME value it will send instead of guessing.
		const deriveStableConversationId = pick("deriveStableConversationId");
		const missing = missingEntry
			? ["dsh-connect-workbuddy（未安装，或 DSH_WORKBUDDY_PATH / profile 布局不可见）"]
			: [WorkBuddyCredentialStore, WorkBuddyUpstreamClient, WorkBuddyCatalog, createWorkBuddyAdapter, createWorkBuddyShim]
				.map((v, i) => (v === void 0 ? ["WorkBuddyCredentialStore", "WorkBuddyUpstreamClient", "WorkBuddyCatalog", "createWorkBuddyAdapter", "createWorkBuddyShim"][i] : null))
				.filter(Boolean);
		if (missingEntry) {
			// Fail here with the real reason rather than at `new Undefined(...)`.
			throw new Error(
				"dsh-session-account-router: 找不到 dsh-connect-workbuddy。请先安装它，或设置 DSH_WORKBUDDY_PATH 指向它的 lib/index.js",
			);
		}

		const provider = providerForRegion(region);
		let client;
		const store = new WorkBuddyCredentialStore({
			region,
			// Honour the region's «自动刷新即将过期的登录» switch. Upstream 5.41.0
			// stopped refreshing still-valid credentials on EVERY use path when
			// that switch is off; a store that refreshes regardless would keep
			// rotating refresh tokens behind the user's back — and a rotation is
			// what can invalidate the same account's session elsewhere.
			// Returning the credential unchanged is the store's own "no refresh"
			// outcome, so a genuinely expired token still fails loudly instead of
			// being sent upstream silently.
			refresh: (credential) => {
				const scoped = regionConfig(officialConfig(), region);
				if (scoped.refreshCredentials === false) return Promise.resolve(credential);
				return client.refreshToken(credential);
			},
		});
		client = new WorkBuddyUpstreamClient((message) => {
			ctx.logger.warn(`dsh-session-account-router[${region}/${accountId.slice(0, 8)}]: ${message}`);
		}, {
			// MUST match the official plugin's default (`stableConversationId`
			// defaults to true there). With this false/absent the shim takes the
			// `stableConversationId === true ? deriveStableConversationId(body)
			// : undefined` branch in `conversationHeaders`, which falls back to
			// `id()` — a FRESH RANDOM UUID per request. The upstream partitions
			// its prompt cache by that key, so a fresh key each request makes the
			// same conversation drift between cache shards: the prefix is
			// byte-identical, yet one request reads 560k tokens of cache and the
			// next only the system prompt. That is exactly the alternating
			// low-hit pattern this router used to show while the official path
			// did not.
			stableConversationId: true,
			// Mirror the official identity switches. Both default to the values
			// below, so this is behaviour-neutral until the user changes them —
			// and then our stack follows instead of silently ignoring the card.
			usageIdentity: officialConfig().usageIdentity === true,
			...(officialConfig().wireProfile === undefined ? {} : { profile: officialConfig().wireProfile }),
		}, {
			// DELIBERATELY NOT MIRRORED: `cnBase` (upstream #220) and the device
			// identity options (`deviceProfiles` / `realDevice` / `deviceTokenFile`).
			//
			// `cnBase` decides WHICH HOST receives the bearer token. The client's
			// contract is that the value was already checked against the official
			// allowlist (`resolveCnGateway`), and that validator is not exported —
			// forwarding a raw settings string here would let an unvalidated host
			// receive credentials. Omitting it keeps the built-in gateway, which is
			// the safe direction to be wrong in. Recorded in README as a known gap.
			//
			// The device options are omitted because this host runs `mode: virtual`
			// with no per-account overrides and the SDK disabled, where passing them
			// is byte-identical to passing nothing. Wiring them would need the
			// official SDK reader, which is also not exported.
		});
		const catalog = new WorkBuddyCatalog(region);
		await seedCatalogFromMain(catalog, region);
		const shim = createWorkBuddyShim({
			store,
			client,
			catalog,
			logger: ctx.logger,
			// Mirror the official prompt/channel switches. Each default below is the
			// official default, so this changes nothing until the user saves a
			// different value — at which point a bound session honours it too.
			channelPerturbation: officialConfig().channelPerturbation ?? "failure",
			keepPromptLast: officialConfig().keepPromptLast === true,
			sessionConversationId: () => officialConfig().sessionConversationId === true,
			extraInjectedPrefixes: officialConfig().extraInjectedPrefixes ?? [],
			sessionTitle: officialConfig().sessionTitle ?? {},
			// Responsibility 2: record what the upstream refused, for the panel.
			// Our stacks carry their own shim, so the official plugin's probe
			// file (`.workbuddy-pool.<region>.json`) never sees these failures —
			// the panel would show only the requests that happened to go through
			// the official path. The callback shape is the official one:
			// (accountId, { status, kind, message, modelId? }).
			// Diagnostic: log EVERY invocation, including the ones we decline.
			// A ledger row that never appears is otherwise ambiguous between
			// "the shim never called us" and "it called us and we skipped it".
			// With this line, `router-listener.log` alone answers which.
			onAccountFailure: (failedAccountId, failure) => {
				const kind = failure && typeof failure === "object" && typeof failure.kind === "string" ? failure.kind : "?";
				const status = failure && typeof failure === "object" && typeof failure.status === "number" ? failure.status : "?";
				const model = failure && typeof failure === "object" && typeof failure.modelId === "string" ? failure.modelId : "?";
				const who = typeof failedAccountId === "string" ? failedAccountId.slice(0, 8) : "?";
				void recordAccountFailure(region, failedAccountId, failure)
					.then((result) => {
						void appendListen(`failure-cb region=${region} account=${who} kind=${kind} status=${status} model=${model} result=${result}`);
					})
					.catch((error) => {
						void appendListen(`failure-cb region=${region} account=${who} kind=${kind} status=${status} model=${model} result=threw`);
						ctx.logger.warn("dsh-session-account-router: recording an account failure failed", error);
					});
			},
			// Diagnostic (read-only): log the affinity key the shim is about to
			// send for this exact body, plus its size. `X-Conversation-ID` is
			// derived from the PREPARED body, so this is the only place the
			// value can be observed without touching the official code. A body
			// whose key flips is what makes the upstream treat a long
			// conversation as new — that is the thing we are chasing.
			// Never throws out of here: `prepareChatBody` already ran and the
			// request is forwarded regardless of what this does.
			onRequestBody: (body) => {
				if (deriveStableConversationId === void 0) return;
				try {
					const key = deriveStableConversationId(body);
					const short = key === void 0 ? "none" : String(key).slice(0, 8);
					const bytes = Buffer.byteLength(body, "utf8");
					const memoryKey = `${region}\u0000${accountId}`;
					const prev = lastAffinityKey.get(memoryKey);
					lastAffinityKey.set(memoryKey, short);
					// A flip is the event we are hunting: the upstream keys its
					// prompt cache by this value, so a change mid-conversation
					// means the whole history is billed as new. Mark it loudly
					// so `router-listener.log` alone answers the question.
					const flipped = prev !== void 0 && prev !== short;
					void appendListen(
						`affinity region=${region} account=${accountId.slice(0, 8)} key=${short} bodyBytes=${bytes} stable=1` +
						(flipped ? ` KEY-CHANGED from=${prev}` : ""),
					);
				} catch (error) {
					ctx.logger.warn("dsh-session-account-router: affinity log failed", error);
				}
			},
		});
		await shim.ready;
		const adapter = createWorkBuddyAdapter({
			shim,
			store,
			catalog,
			provider,
			displayName: "WorkBuddy·会话绑定",
			resolveAttachments,
			// The rescue is the one option here that is active regardless of config:
			// the official entry always builds one. Without it a bound session never
			// folded its history after a confirmed overflow/oversize refusal.
			resolveContextRescue: () => rescue,
			imageRequestBudgetMiB: () => officialConfig().imageRequestBudgetMiB ?? 0,
			defaultThinkingEfforts: () => regionConfig(officialConfig(), region).defaultThinkingEfforts ?? {},
			dropForeignThinking: () => officialConfig().dropForeignThinking === true,
			dropAllThinking: () => officialConfig().dropAllThinking === true,
			sessionConversationId: () => officialConfig().sessionConversationId === true,
			onForeignThinking: (blocks) => {
				const count = Array.isArray(blocks) ? blocks.length : 0;
				void appendListen(`foreign-thinking dropped=${count} region=${region} account=${accountId.slice(0, 8)}`);
			},
		});
		const adapterInstance = adapter.adapter;
		// Internal-only stack: NOT registered as a selectable provider — the
		// takeover routing intercepts 'workbuddy' requests directly, so exposing
		// it in the model picker would only add clutter.
		store.selectAccount(accountId);
		// `release` MUST close the shim. `createWorkBuddyShim` starts a loopback
		// HTTP server per stack and returns `close()` to shut it down; a no-op
		// here leaked one server (and its sockets) per bound account on every
		// plugin unload / hot reload, because the disposer below calls
		// `stack.release()` for every stack it owns.
		return {
			provider,
			region,
			adapter: adapterInstance,
			invalidate: adapter.invalidate,
			// Kept so a later catalog refresh can re-seed THIS stack in place.
			catalog,
			store,
			release: () => shim.close(),
			keys: wbKeys,
			missing,
			preparedCalls: new Map(),
		};
	};

	/**
	 * Re-seed one stack's catalog from the official live directory.
	 *
	 * WHY. `seedCatalogFromMain` ran ONCE at build time and stacks are cached for
	 * the process lifetime, so a model the vendor published later (measured:
	 * `hy4.1-flash` / `hy4.1-flash-paid` appeared while the official roster grew
	 * 22 → 26) was missing from every existing stack. `prepareCall` then failed
	 * and the session saw «账号栈无法服务模型 …（栈未就绪）» while the official
	 * provider served the same model fine.
	 *
	 * Clears the prepared-call cache and invalidates the adapter so the next
	 * request rebuilds its model descriptor from the new roster.
	 */
	const reseedStack = async (stack, region) => {
		const ok = await seedCatalogFromMain(stack.catalog, region);
		if (!ok) return false;
		stack.preparedCalls.clear();
		try { stack.invalidate?.(); } catch {}
		return true;
	};

	/** Re-seed every stack of one region (used by the host's catalog-change event). */
	const reseedRegion = async (region) => {
		let n = 0;
		for (const [key, stack] of stacks) {
			if (!key.startsWith(`${region}\u0000`)) continue;
			if (await reseedStack(stack, region).catch(() => false)) n += 1;
		}
		if (n > 0) void appendListen(`catalog-refresh region=${region} stacks=${n}`);
		return n;
	};

	const resolveAttachments = () => {
		try {
			return ctx.get("attachments");
		} catch (error) {
			return undefined;
		}
	};
	// NOTE: resolveAttachments is called at REQUEST time inside the takeover
	// generator — by then the attachments service is up. It is deliberately
	// NOT a startup inject: that deadlocked host startup when web auth had
	// not completed (attachments service absent until then).

	/**
	 * One stack per (region, account).
	 *
	 * The key MUST carry the region: `accountId` is `sha256("workbuddy\0"+uin)`,
	 * so the same person signed into both regions can produce the SAME id in two
	 * different vault directories. Keying by id alone would hand a global request
	 * the cn stack — wrong credentials, wrong catalog, bill in the wrong region.
	 */
	const stackKey = (region, accountId) => `${region}\u0000${accountId}`;

	/**
	 * The host's dispatch projections, applied before we hand a request to our
	 * own adapter.
	 *
	 * WHY THIS EXISTS. Taking over `llm/stream` and calling `call.stream()`
	 * ourselves skips everything `next()` would have done. The host's own
	 * dispatch runs, in order:
	 *
	 *   resolveCallWithInfo → projectFilesToText → projectImagesForTextModel
	 *                       → projectToolUpdates
	 *
	 * Skipping them produced two real failures on bound sessions that the
	 * official path did not have, on the SAME session and account:
	 *   - `pi-ai tool update references undeclared tool "team_task_create"`
	 *   - `pi-ai model "…" does not support image input`
	 * Both are pi-ai refusing a transcript the host would have projected first.
	 *
	 * WHY THE TOOL PROJECTION IS ONE FILTER, NOT A STATE MACHINE.
	 * `projectToolUpdates` branches on `modelInfo.toolUpdate`, which the host
	 * derives in `conversationUpdates(model)`: it is set only when the model's
	 * compat advertises `supportsMidConvoToolAdditions` (openai-completions) or
	 * the responses-family equivalents. The official `toPiModel` sets ONLY
	 * `supportsReasoningEffort` and `supportsMidConvoSystemMessages`, so for every
	 * workbuddy model `toolUpdate` is undefined — and in that branch the host
	 * does exactly `withoutDeveloperMessages(messages)` plus stripping
	 * `deferLoading` from the tool list.
	 *
	 * That is a derived fact, not an assumption, so it is RE-CHECKED per request:
	 * if a future upstream adds tool-addition support, `toolUpdate` stops being
	 * undefined and this simplification no longer holds. We then leave the
	 * transcript alone and log loudly rather than silently applying a stale rule.
	 *
	 * Behaviour mirrors DSH's own dispatch (see the host's `projectToolUpdates` /
	 * `projectImagesForTextModel` / `projectFilesToText`). File handles use the
	 * PUBLIC `llm.fileRequestText`, so their wording never drifts from the host's.
	 */
	const toolUpdateCapability = (model) => {
		const compat = model?.compat;
		if (compat === undefined || compat === null || compat.supportsMidConvoSystemMessages !== true) return undefined;
		const api = model?.api;
		if (api === "anthropic-messages" && compat.supportsMidConvoToolChanges === true) return "in-history";
		if (api === "openai-completions" && compat.supportsMidConvoToolAdditions === true) return "addition-only";
		if ((api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses")
			&& (compat.supportsAdditionalTools === true || compat.supportsToolSearch === true)) return "addition-only";
		return undefined;
	};
	const hasBlock = (messages, type) => Array.isArray(messages)
		&& messages.some((m) => Array.isArray(m?.content) && m.content.some((b) => b?.type === type));
	const projectForDispatch = (options, model) => {
		let messages = Array.isArray(options?.messages) ? options.messages : undefined;
		let tools = Array.isArray(options?.tools) ? options.tools : undefined;
		if (messages === undefined) return { messages, tools, changed: false };
		let changed = false;

		// ① file references → model-facing handles, via the host's own wording.
		if (hasBlock(messages, "file")) {
			const llm = ctx.get("llm");
			const render = typeof llm?.fileRequestText === "function" ? (ref) => llm.fileRequestText(ref) : undefined;
			if (render !== undefined) {
				messages = messages.map((m) => {
					if (!Array.isArray(m?.content)) return m;
					let touched = false;
					const content = m.content.map((b) => {
						if (b?.type !== "file") return b;
						touched = true;
						return { type: "text", text: render(b.attachment) };
					});
					return touched ? { ...m, content } : m;
				});
				changed = true;
			}
		}

		// ② images → placeholder when the model accepts text only.
		const input = Array.isArray(model?.input) ? model.input : undefined;
		if (input !== undefined && !input.includes("image") && hasBlock(messages, "image")) {
			messages = messages.map((m) => {
				if (!Array.isArray(m?.content)) return m;
				let touched = false;
				const content = m.content.map((b) => {
					if (b?.type !== "image") return b;
					touched = true;
					const id = String(b.attachment?.attachmentId ?? "");
					return { type: "text", text: `[image omitted because this model accepts text only; attachment sha256:${id.slice(7, 15)}]` };
				});
				return touched ? { ...m, content } : m;
			});
			changed = true;
		}

		// ③ tool-update blocks. Only the `toolUpdate === undefined` shape is
		// reproduced; anything else is left untouched and reported.
		const capability = toolUpdateCapability(model);
		if (capability === undefined) {
			const kept = messages.filter((m) => m?.role !== "developer");
			if (kept.length !== messages.length) { messages = kept; changed = true; }
			if (tools !== undefined && tools.some((t) => t?.deferLoading === true)) {
				tools = tools.map(({ deferLoading: _deferLoading, ...rest }) => rest);
				changed = true;
			}
		} else if (hasBlock(messages, "tool-addition") || hasBlock(messages, "tool-removal")) {
			void appendListen(`projection-gap: model advertises toolUpdate=${capability}; developer tool blocks left unprojected`);
			ctx.logger.warn("dsh-session-account-router: the model now advertises mid-conversation tool updates; this router's dispatch projection no longer covers that shape");
		}

		return { messages, tools, changed };
	};
	const stackFor = async (region, accountId) => {
		const key = stackKey(region, accountId);
		const existing = stacks.get(key);
		if (existing !== undefined) return existing;
		const inFlight = building.get(key);
		if (inFlight !== undefined) return inFlight;
		const promise = buildStack(region, accountId).then((stack) => {
			stacks.set(key, stack);
			building.delete(key);
			return stack;
		}).catch((error) => {
			building.delete(key);
			throw error;
		});
		building.set(key, promise);
		return promise;
	};

	/** Warm the binding index for the SYNC llm/stream listener. */
	const listenLog = join(dshHome(), "router-listener.log");
	const appendListen = (line) => {
		void (async () => {
			try {
				await (await import("node:fs/promises")).appendFile(listenLog, `${Date.now()} ${line}\n`);
			} catch {}
		})();
	};
	/** `${region}\0${sessionId}` → accountId, for the SYNC llm/stream listener. */
	const bindingIndex = new Map();
	const refreshIndex = async () => {
		try {
			// Each region's ledger holds its own bindings, so one session can keep
			// a cn account AND a global account at the same time; switching the
			// model between regions no longer drops the other binding.
			const next = new Map();
			for (const region of REGIONS) {
				const state = await readState(region);
				for (const [sessionId, accountId] of Object.entries(state.bindings)) {
					next.set(`${region}\u0000${sessionId}`, accountId);
				}
			}
			bindingIndex.clear();
			for (const [key, value] of next) bindingIndex.set(key, value);
		} catch (error) {
			ctx.logger.warn("dsh-session-account-router: binding index refresh failed", error);
		}
	};
	void refreshIndex();
	const indexTimer = setInterval(() => void refreshIndex(), 10000);
	ctx.effect(() => () => clearInterval(indexTimer));

	/** Prebuild stacks for all bound accounts so the first bound request routes. */
	const ensureStacks = async () => {
		try {
			for (const region of REGIONS) {
				const state = await readState(region);
				const ids = [...new Set(Object.values(state.bindings))];
				for (const accountId of ids) {
					if (typeof accountId !== "string" || accountId === "") continue;
					const key = stackKey(region, accountId);
					if (stacks.has(key) || building.has(key)) continue;
					void stackFor(region, accountId).catch((error) => {
						ctx.logger.warn(`dsh-session-account-router: stack build failed for ${region}/${accountId.slice(0, 8)}`, error);
					});
				}
			}
		} catch (error) {
			ctx.logger.warn("dsh-session-account-router: ensureStacks failed", error);
		}
	};
	void ensureStacks();
	const stackTimer = setInterval(() => void ensureStacks(), 15000);
	ctx.effect(() => () => clearInterval(stackTimer));

	/**
	 * Follow the official provider's catalog changes.
	 *
	 * The host emits `llm/models-updated(provider)` whenever a route's advertised
	 * models change. Without following it, a stack built before the vendor added
	 * a model keeps a stale roster for the whole process lifetime — the measured
	 * symptom was «账号栈无法服务模型 hy4.1-flash（栈未就绪）» while the official
	 * provider listed and served that model.
	 *
	 * The prepareCall path also re-seeds on demand, so a missed event (or a host
	 * that does not emit it) still recovers on the next request.
	 */
	ctx.on("llm/models-updated", (provider) => {
		const region = regionOfProvider(provider);
		if (region === undefined) return;
		void reseedRegion(region).catch((error) => {
			ctx.logger.warn("dsh-session-account-router: catalog refresh failed for " + region, error);
		});
	});

	/**
	 * The routing waterfall: SYNC listener. For a bound session, TAKE OVER the
	 * request by returning the per-account stack's stream (the waterfall's
	 * outermost listener return value IS the request's stream — bypassing the
	 * default workbuddy path entirely). Unbound sessions: next() → global pool.
	 * Each request is independent: parallel sessions cannot interfere.
	 */
	ctx.on("llm/stream", (options, next) => {
		void (async () => {
			try {
				const fs = await import("node:fs/promises");
				await fs.appendFile(join(dshHome(), "router-listener.log"), `${Date.now()} provider=${options?.provider} model=${options?.model} sessionId=${options?.sessionId ?? "NONE"}
`);
			} catch {}
		})();
		const sessionId = typeof options?.sessionId === "string" ? options.sessionId : "";
		// Region comes from the host's own provider id — never guessed. Any other
		// provider (trae / dumate / …) is none of our business.
		const region = regionOfProvider(options?.provider);
		if (sessionId === "" || region === undefined) return next();
		const bound = bindingIndex.get(`${region}\u0000${sessionId}`);
		if (bound === undefined || bound === "") {
			void appendListen(`fallback: no binding for ${region}/${sessionId.slice(0, 16)}`);
			return next();
		}
		// Resolve the bound account's stack. If it is still building because the
		// user chose the pill and messaged immediately, AWAIT it inside the
		// generator rather than falling back to the global pool — a silent pool
		// fallback would bill a different account than the pill displays.
		let stack = stacks.get(stackKey(region, bound));
		const stackPromise = stack !== undefined
			? Promise.resolve(stack)
			: stackFor(region, bound).catch((error) => {
				ctx.logger.warn(`dsh-session-account-router: stack build failed for ${region}/${bound.slice(0, 8)}`, error);
				return undefined;
			});
		const modelKey = typeof options?.model === "string" ? options.model : "";

		// TAKE OVER: return our own async generator. The host iterates it with
		// for-await. All async preparation happens inside the generator so a
		// bound session NEVER falls through to the global pool.
		const routed = (async function* () {
			stack = await stackPromise;
			if (stack === undefined) {
				const failure = `会话绑定的账号栈无法就绪（${bound.slice(0, 8)}）`;
				void appendListen(`error: ${failure}`);
				throw new Error(failure);
			}
		if (modelKey !== "" && !stack.preparedCalls.has(modelKey)) {
				stack.preparedCalls.set(modelKey, (async () => {
					try {
						return await stack.adapter.prepareCall(stack.provider, modelKey, undefined);
					} catch (error) {
						// A model the vendor added AFTER this stack was built is absent
						// from our seeded catalog, and prepareCall fails with a
						// "stack not ready" style error even though the official
						// provider already lists it. Re-seed from the official live
						// directory and retry ONCE before giving up.
						const reseeded = await reseedStack(stack, region).catch(() => false);
						if (reseeded) {
							try {
								const retry = await stack.adapter.prepareCall(stack.provider, modelKey, undefined);
								void appendListen(`reseed-ok region=${region} account=${bound.slice(0, 8)} model=${modelKey}`);
								return retry;
							} catch {}
						}
						throw error;
					}
				})().catch(async (error) => {
					stack.preparedCalls.delete(modelKey);
					const reason = String(error instanceof Error ? error.message : error).slice(0, 160);
					ctx.logger.warn("dsh-session-account-router: prepareCall failed for " + modelKey, error);
					try {
						await withState(region, async () => {
							const s = await readState(region);
							s.facts[sessionId] = { accountId: bound, atMs: Date.now(), lastError: reason };
							await appendRoutingLog(region, s, {
								at: Date.now(),
								sessionId,
								accountId: bound,
								model: modelKey,
								outcome: `rejected: ${reason}`,
							});
						});
					} catch {}
					return undefined;
				}));
			}
			const prepared = modelKey !== "" ? stack.preparedCalls.get(modelKey) : undefined;
			let call = prepared !== undefined ? await prepared : undefined;
			if (call === undefined || call === null || typeof call.stream !== "function") {
				// NO silent pool fallback: a bound session that cannot serve
				// fails loudly — silent account switching is worse than an error.
				const message = `会话绑定的账号栈无法服务模型 ${options?.model}（栈未就绪）`;
				void appendListen(`error: ${message}`);
				throw new Error(message);
			}
			// Hand the request to the bound account's adapter UNCHANGED apart from
			// the provider id. Never rewrite messages here: any per-request edit
			// makes the prefix differ from the previous request, which invalidates
			// the provider's prefix cache for the whole conversation.
			// Apply the host's dispatch projections that `next()` would have run.
			// Without them pi-ai refuses transcripts the official path accepts.
			const projected = projectForDispatch(options, call?.model);
			const requestOptions = {
				...options,
				provider: stack.provider,
				...(projected.changed ? { messages: projected.messages } : {}),
				...(projected.changed && projected.tools !== undefined ? { tools: projected.tools } : {}),
			};
			if (projected.changed) {
				const before = Array.isArray(options?.messages) ? options.messages.length : 0;
				const after = Array.isArray(projected.messages) ? projected.messages.length : 0;
				void appendListen(`projected region=${region} account=${bound.slice(0, 8)} messages=${before}->${after}`);
			}
			// Drive the bound account's stream MANUALLY so we only commit the
			// fact after the upstream ACCEPTS the request (first chunk).
			const upstream = call.stream(requestOptions);
			let firstChunk = undefined;
			try {
				firstChunk = await upstream.next();
			} catch (error) {
				// An image-budget failure is NOT an account problem: the host's
				// dsh-compaction-image-offload owns it. Hand it back in the shape
				// the host's own adapter boundary produces (a terminal finish
				// chunk carrying code + offloadImages) so that waterfall can
				// offload the oldest images and retry. Do not record it here.
				const carried = error !== null && typeof error === "object" ? error.failure : undefined;
				if (carried !== undefined && carried !== null && carried.code === "IMAGE_OFFLOAD_REQUIRED") {
					void appendListen(`offload-required: ${String(carried.message ?? "").slice(0, 120)}`);
					yield { type: "finish", reason: { kind: "error", failure: carried } };
					return;
				}
				const raw = String(error instanceof Error ? error.message : error).slice(0, 200);
				void appendListen(`error: ${raw}`);
				ctx.logger.warn("dsh-session-account-router: bound account rejected the request", error);
				// Do NOT classify or store this failure: the upstream plugin records
				// its own live-request failures into its pool store, and the panel
				// reads them from there. Duplicating the classification here would
				// drift from the upstream's rules.
				throw error;
			}
			// PROOF: upstream accepted — record the actual serving account.
			// Successful requests do NOT enter the log: the ledger exists purely
			// to surface limit/failure events. facts keeps "who served last".
			void (async () => {
				try {
					await withState(region, async () => {
						const s = await readState(region);
						s.facts[sessionId] = { accountId: bound, atMs: Date.now() };
						await writeState(region, s);
					});
				} catch {}
			})();
			if (firstChunk.done !== true) yield firstChunk.value;
			// stream the rest; upstream failures are recorded with their true
			// reasons: in-band error chunks (额度用尽 / 限流) carry their message
			// in the chunk, mid-stream throws carry the transport error.
			// NOTE: no empty-stream detection — legitimate no-text streams
			// (tool-call turns, task status updates) are NOT failures.
			while (true) {
				let next_chunk;
				try {
					next_chunk = await upstream.next();
				} catch (error) {
					// mid-stream failure: upstream already accepted. Relay the throw
					// the way the host's adapter boundary does; the upstream plugin
					// records its own failures, so nothing is classified here.
					throw error;
				}
				if (next_chunk.done === true) return;
				// Chunks are relayed UNCHANGED. Recording/classifying a failure is
				// the upstream plugin's job (it writes its own pool store); this
				// router only shows what that store already says.
				yield next_chunk.value;
			}
		})();
		return routed;
	}, { global: true });

	ctx.inject(["webServer"], (webCtx) => {
		try {
			const port = webCtx?.webServer?.port;
			if (typeof port === "number" && port > 0) webPortRef.port = port;
		} catch (error) {
			// 端口未知：seed/proxy 不可用，但不影响核心路由
		}
		ctx.effect(() => {
			const disposeBindings = webCtx.webServer.register({
				kind: "exact",
				path: "/plugins/dsh-session-account-router/bindings",
				handler: async (req, res) => {
					if (!loopbackOk(req, res)) return;
					try {
						if (req.method === "GET") {
							const url = new URL(req.url ?? "/", "http://127.0.0.1");
							const sessionId = (url.searchParams.get("sessionId") ?? "").trim();
							const wantLog = url.searchParams.get("log") === "1";
							// `region=all` is the panel's merged ledger view: it asks for
							// both regions' failures at once, each row tagged with its own
							// region. Binding/fact stay single-region because a pill is
							// always about the region the session's model belongs to.
							const asked = (url.searchParams.get("region") ?? "").trim();
							const region = isRegion(asked) ? asked : DEFAULT_REGION;
							const state = await readState(region);
							const accountId = sessionId !== "" ? (state.bindings[sessionId] ?? "") : "";
							const fact = sessionId !== "" ? (state.facts[sessionId] ?? null) : null;
							// The panel shows what the UPSTREAM plugin recorded, not a
							// second copy maintained here.
							const failures = wantLog
								? (asked === "all"
									? (await Promise.all(REGIONS.map((r) => readUpstreamFailures(r)))).flat().sort((a, b) => b.atMs - a.atMs)
									: await readUpstreamFailures(region))
								: undefined;
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ ok: true, sessionId, region, accountId, fact, ...(wantLog ? { failures } : {}) }));
							return;
						}
						if (req.method !== "POST") {
							res.writeHead(405, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "method not allowed" }));
							return;
						}
						const body = await readBody(req);
						const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
						const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
						const asked = typeof body.region === "string" ? body.region.trim() : "";
						const region = isRegion(asked) ? asked : DEFAULT_REGION;
						if (sessionId === "" || (accountId !== "" && !/^[0-9a-f]{24}$/.test(accountId))) {
							res.writeHead(400, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "sessionId must be non-empty; accountId must be empty or a 24-hex account id" }));
							return;
						}
						await withState(region, async () => {
							const state = await readState(region);
							if (accountId === "") delete state.bindings[sessionId];
							else state.bindings[sessionId] = accountId;
							delete state.facts[sessionId];
							await writeState(region, state);
						});
						// Refresh the in-memory binding index IMMEDIATELY. Waiting for
						// the 10s poll left a window where the just-chosen pill had not
						// taken effect and the request fell through to the global pool.
						await refreshIndex();
						// Prebuild the stack before returning so the first message after
						// the click routes to the bound account instead of warming lazily.
						if (accountId !== "") {
							try { await stackFor(region, accountId); } catch {}
						}
						res.writeHead(200, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ ok: true, sessionId, region, accountId }));
					} catch (error) {
						res.writeHead(500, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ ok: false, error: String(error instanceof Error ? error.message : error) }));
					}
				}
			});
			/**
			 * Accounts+credits proxy for the picker UI.
			 *
			 * `?credits=1` is REQUIRED to fan out to the official per-account
			 * credits route. That route reads upstream ONCE PER ACCOUNT, and the
			 * official card deliberately calls it only while its panel is open.
			 * Polling it in the background from every session pill multiplied
			 * those upstream reads by the number of open sessions; each read is
			 * also a chance for the gateway to answer 401, which makes the
			 * official store demote that credential file and drop the account
			 * from its roster until the host restarts. So the roster poll asks
			 * for the account list only, and credits are fetched on demand.
			 */
			const disposeUsage = webCtx.webServer.register({
				kind: "exact",
				path: "/plugins/dsh-session-account-router/accounts",
				handler: async (req, res) => {
					if (!loopbackOk(req, res)) return;
					try {
						const wantCredits = /[?&]credits=1(?:&|$)/.test(String(req.url ?? ""));
						const url = new URL(req.url ?? "/", "http://127.0.0.1");
						const asked = (url.searchParams.get("region") ?? "").trim();
						const region = isRegion(asked) ? asked : DEFAULT_REGION;
						const port = webCtx.webServer.port ?? "0";
						const res2 = await fetch(`http://127.0.0.1:${port}/plugins/dsh-connect-workbuddy/usage?region=${region}&detail=fast`);
						const doc = await res2.json();
						let credits = null;
						if (wantCredits) {
							const creditsRes = await fetch(`http://127.0.0.1:${port}/plugins/dsh-connect-workbuddy/account-credits?region=${region}`);
							credits = creditsRes.ok ? await creditsRes.json() : null;
						}
						const creditMap = new Map((credits !== null && Array.isArray(credits.accounts) ? credits.accounts : []).map((a) => [a.id, a.credits]));
						const accounts = Array.isArray(doc.accounts) ? doc.accounts.map((a) => ({
							id: a.id,
							name: a.accountName || a.id || "",
							credits: creditMap.has(a.id) ? creditMap.get(a.id) : undefined,
							selected: a.selected === true,
						})) : [];
						res.writeHead(200, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ ok: true, region, status: doc.status, accounts, servingId: doc.accountId, servingName: doc.accountName }));
					} catch (error) {
						res.writeHead(500, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ ok: false, error: String(error instanceof Error ? error.message : error) }));
					}
				}
			});
			/**
			 * SELF-TEST: fire a real tiny chat request through a bound account's
			 * own stack and report which account actually served it.
			 */
			const disposeSelftest = webCtx.webServer.register({
				kind: "exact",
				path: "/plugins/dsh-session-account-router/selftest",
				handler: async (req, res) => {
					if (!loopbackOk(req, res)) return;
					try {
						const body = await readBody(req);
						const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
						const model = typeof body.model === "string" && body.model !== "" ? body.model : "hy4flash";
						const askedRegion = typeof body.region === "string" ? body.region.trim() : "";
						const region = isRegion(askedRegion) ? askedRegion : DEFAULT_REGION;
						if (!/^[0-9a-f]{24}$/.test(accountId)) {
							res.writeHead(400, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "accountId must be a 24-hex account id" }));
							return;
						}
						const stack = await stackFor(region, accountId);
						const diag = {
							adapterType: stack.adapter === null || stack.adapter === void 0 ? String(stack.adapter) : stack.adapter.constructor?.name ?? "unknown",
							streamType: typeof stack.adapter?.stream,
							prepareType: typeof stack.adapter?.prepareCall,
							proto: stack.adapter === null || stack.adapter === void 0 ? "" : Object.getOwnPropertyNames(Object.getPrototypeOf(stack.adapter)).slice(0, 12).join(","),
							stackKeys: stack.keys ?? [],
						};
						const credential = await stack.store.resolve();
						const servedAccount = accountIdOfCredential(credential);
						let text = "";
						let chunkCount = 0;
						const call = await stack.adapter.prepareCall(stack.provider, model, undefined);
						const stream = call.stream({
							provider: stack.provider,
							model,
							sessionId: "router-selftest",
							messages: [{ role: "user", content: [{ type: "text", text: "只回复两个字母：ok" }] }],
							maxTokens: 512,
							signal: AbortSignal.timeout(60000),
						});
						const chunkTypes = [];
						for await (const chunk of stream) {
							chunkCount += 1;
							chunkTypes.push(chunk === null || typeof chunk !== "object" ? String(typeof chunk) : (chunk.type ?? "no-type"));
							if (chunk !== null && typeof chunk === "object") {
								if (chunk.type === "error") {
									// 额度用尽/限流 surfaces here — record it
									const reason = String(chunk.errorMessage ?? chunk.error?.errorMessage ?? chunk.error?.message ?? "").slice(0, 160);
									try {
										await withState(region, async () => {
											const s = await readState(region);
											await appendRoutingLog(region, s, {
												at: Date.now(),
												sessionId: "selftest",
												accountId,
												model,
												outcome: `error: ${reason}`,
											});
										});
									} catch {}
								}
								if (typeof chunk.text === "string") text += chunk.text;
								else if (chunk.type === "text" && typeof chunk.delta === "string") text += chunk.delta;
							}
							if (text.length > 60) break;
						}
						res.writeHead(200, { "Content-Type": "application/json" });
						res.end(JSON.stringify({
							ok: true,
							diag,
							requestedAccount: accountId,
							servedAccount,
							servedMatch: servedAccount === accountId,
							model,
							chunkCount,
							chunkTypes: chunkTypes.slice(0, 10),
							sample: text.slice(0, 60),
						}));
					} catch (error) {
						// Surface the diag even on failure: the adapter shape mystery
						// is exactly what this route exists to resolve.
						let diagOnFail = null;
						try {
							diagOnFail = {
								adapterType: stack?.adapter?.constructor?.name ?? "unknown",
								streamType: typeof stack?.adapter?.stream,
								prepareType: typeof stack?.adapter?.prepareCall,
								proto: stack?.adapter ? Object.getOwnPropertyNames(Object.getPrototypeOf(stack.adapter)).slice(0, 14).join(",") : "",
								stackKeys: (stack?.keys ?? []).slice(0, 40),
								missing: stack?.missing ?? [],
							};
						} catch {}
						res.writeHead(500, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ ok: false, error: String(error instanceof Error ? error.message : error), diag: diagOnFail }));
					}
				}
			});
			return async () => {
				try {
					disposeBindings();
				} catch {}
				try {
					disposeUsage();
				} catch {}
				try {
					disposeSelftest();
				} catch {}
				// Await every shim's close: `release()` now returns the promise
				// from `shim.close()`, and dropping it would let the host finish
				// unloading while loopback servers were still listening.
				const owned = [...stacks.values()];
				stacks.clear();
				await Promise.allSettled(owned.map((stack) => {
					try {
						return stack.release();
					} catch {
						return undefined;
					}
				}));
			};
		});
	});
}
