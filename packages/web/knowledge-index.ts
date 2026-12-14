import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { g120Records, g120Model, g120SourceId, g120Revision, g120Reference, g120ManualUrl } from "./knowledge/g120.ts";
import { faultKnowledgeContext } from "./knowledge-context.ts";
import { ToolInputError } from "./tools/contracts.ts";
import {
	cosineSimilarity,
	getEmbeddingConfig,
	getFaultKnowledgeQueryVector,
	getStoredVectorIndex,
	getVectorIndexPath,
	vectorIndexMatches,
} from "./knowledge-vectors.ts";

export interface FaultKnowledgeRecord {
	id: string;
	source_id: string;
	source_file: string;
	locator: string;
	page: number | null;
	title: string;
	kind: string;
	trust: string;
	codes: string[];
	text: string;
	agent_use: string;
}

export interface FaultKnowledgeSource {
	sourceId: string;
	title: string;
	kind: string;
	file: string;
	trust: string;
	records: number;
}

interface SearchOptions {
	q?: string;
	code?: string;
	id?: string;
	source?: string;
	kind?: string;
	limit?: number;
}

export interface FaultKnowledgeRetrievalLog {
	query: string;
	retrieval: "hybrid" | "keyword";
	embedding_configured: boolean;
	embedding_model: string | null;
	vector_index_ready: boolean;
	vector_query_used: boolean;
	candidate_count: number;
	returned_count: number;
	semantic_threshold: number;
	/** 查询点名的设备系列与来源归属冲突、被排除或降权的来源；无冲突时缺省。 */
	family_conflict?: string[];
	/** 兼容系列没有可用条目时，是否回退到冲突来源作为参考手册。 */
	family_fallback?: boolean;
	/** 点名型号时去掉的平行章节，或正文完全相同的重复条目。 */
	collapsed?: { kept_id: string; dropped_ids: string[] }[];
	fallback: string | null;
}

const knowledgePath = resolve(fileURLToPath(new URL("./knowledge/data/knowledge.jsonl", import.meta.url)));
export const maxLimit = 20;
const minimumSemanticScore = 0.15;
const faultCodeInQuery = /(?:^|[^A-Za-z0-9])([FANW]\d{4,6})(?!\d)/i;
// 型号形如 G120、CU250、YFB801-2、90L-4：字母数字混合、含连字符或以字母开头、长度 ≥3。
const equipmentModelInQuery = /[a-z0-9]+(?:-[a-z0-9]+)*/g;
// 查询点名某驱动系列（如 G120）时，语料中归属其它系列（S120/S150）的来源被排除，避免冒充适用手册。
const incompatibleFamilies: Record<string, readonly string[]> = { g120: ["s120-fault-manual"] };
const sourceFamilyDesignators: Record<string, readonly string[]> = { "s120-fault-manual": ["s120", "s150"] };
// 口语说法 → 手册/章节标题用语。检索时把扩展出的词以较低权重并入查询词组。
const symptomExpansionRules: readonly (readonly [RegExp, readonly string[]])[] = [
	[/嗡嗡/, ["嗡嗡异响"]],
	[/送电|上电/, ["通电"]],
	[/(?:不|没|无法|不能)(?:转|启动|转动)/, ["不启动"]],
	[/转得[^，。；]*慢|转速不够|转速上不去|速度上不来/, ["转速不足"]],
	[/没劲|无力|出力不够|带不动|转矩不够/, ["出力不足"]],
	[/烫|发热|温度高|超温|越来越热/, ["过热"]],
	[/时有时无|断断续续|卡顿|刷新中断|断连|丢包/, ["通讯", "数据丢包"]],
	[/下不去|下发不了|修改不了|写不进去/, ["下发"]],
	[/缺相|断相/, ["缺相"]],
	[/(?:响|哼)[^，。；？]{0,20}(?:轴|起不来)|轴[^，。；？]{0,10}(?:不动|原地|没转)|光哼不转/, ["不启动"]],
	[/抖|晃|震得|震动|摩擦声/, ["振动", "异响"]],
	[/进潮|受潮|潮气|淋潮|摇表|绝缘[^，。；？]*(?:降|偏低)/, ["受潮", "绝缘电阻下降"]],
	[/仓库|备机|闲置|长期存放|收起来/, ["设备贮存", "闲置保养"]],
	[/不能随便|明令|禁做|禁止/, ["安全禁令"]],
	[/地线|接地线|重新接|压动力线/, ["电气接线"]],
	[/油脂|润滑脂|补脂|用哪种脂/, ["润滑与维护"]],
	[/转速[^，。；？]*(?:上不去|掉速)|皮带打滑/, ["转速不足", "出力偏小"]],
	[/画面[^，。；？]*卡|屏幕[^，。；？]*不动|下发[^，。；？]*没反应/, ["通讯异常", "数据丢包"]],
	[/少了?一路|一根[^，。；？]*没电/, ["缺相"]],
	[/电压[^，。；？]*(?:高低不一|一路[^，。；？]*低|不一样)|三路[^，。；？]*高低不一/, ["三相电压不平衡"]],
	[/反方向|方向[^，。；？]*反|倒着跑/, ["反转", "相序错误"]],
	[/限流|力矩[^，。；？]*顶到头|负载扭矩[^，。；？]*调大/, ["变频器过载", "转矩超限"]],
	[/变频参数|极数[^，。；？]*铭牌/, ["变频参数匹配错误"]],
	[/接触时好时坏|线[^，。；？]*压得不牢|端子[^，。；？]*松/, ["变频输出虚接", "电机侧接触不良"]],
	[/(?:散热片|带翅片|散热器)[^，。；？]*(?:温度|热|烫)/, ["逆变器散热器过热"]],
	[/(?:母线|直流)[^。；？]*(?:上冲|往上冲|越过上限|抬得太高|过压)/, ["直流母线过电压"]],
	[/(?:母线|直流)[^。；？]*(?:掉下去|供不上电|欠压)|主电[^，。；？]*一闪/, ["直流母线欠压"]],
	[/累积过载|重载[^，。；？]*一阵|长时间[^，。；？]*额定电流/, ["功率单元过载", "工作周期"]],
	[/再上一次电|重新断一下电|重新上电/, ["组件需要重新上电"]],
	[/碰地|输出对地|漏到外壳/, ["功率单元接地"]],
];
const expandedTokenWeight = 0.5;

/** 扩展规则指向的手册用语。检索行为仍是命中即扩；测试用来核对这些用语是否在语料中。 */
export function symptomExpansionTargets(): readonly string[] {
	return [...new Set(symptomExpansionRules.flatMap(([, terms]) => terms))];
}
// 每份 docx 的首段是标题/元数据概览（无章节标题），词法上吸引所有该文档的查询，按导航内容降权。
const overviewLocatorPattern = /^段落 1-\d/;
const overviewScoreFactor = 0.35;
const recordModelAffinityScore = 8;
const sourceModelAffinityScore = 6;
let indexPromise: Promise<FaultKnowledgeRecord[]> | undefined;

function normalize(value: string): string {
	return value.toLocaleLowerCase().replace(/[\u0000-\u001f]/g, " ").trim();
}

function tokens(value: string): string[] {
	const parts = normalize(value).split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
	const result: string[] = [];
	for (const part of parts) {
		// 拉丁/数字片段（含型号）保留整段；CJK 片段切 2-gram，让口语短语能与手册用语部分重叠。
		if (!/\p{Script=Han}/u.test(part)) {
			if (part.length >= 2) result.push(part);
			continue;
		}
		if (part.length === 1) continue;
		for (let index = 0; index < part.length - 1; index++) result.push(part.slice(index, index + 2));
	}
	return result;
}

interface QueryTerms {
	direct: string[];
	expanded: string[];
	phrases: string[];
	models: string[];
	literalIdentifiers: string[];
	preferredSources: Set<string>;
	conflicts: string[];
}

function inferFaultCode(query: string): string {
	return query.match(faultCodeInQuery)?.[1]?.trim() ?? "";
}

function inferEquipmentModels(query: string): string[] {
	return (normalize(query).match(equipmentModelInQuery) ?? [])
		.filter(
			(model) =>
				model.length >= 3 &&
				/\p{L}/u.test(model) &&
				/\d/.test(model) &&
				// 故障码（F30004 等）不是设备型号。
				! /^[fancw]\d{4,6}$/i.test(model),
		);
}

/** 查询点名某驱动系列且未同时点名冲突来源自身的系列时，返回应排除的来源。 */
function inferFamilyConflicts(models: string[]): string[] {
	const named = new Set(models.map((model) => model.replace(/-/g, "")));
	const conflicts = new Set<string>();
	for (const model of models) {
		for (const source of incompatibleFamilies[model.replace(/-/g, "")] ?? []) {
			if (!(sourceFamilyDesignators[source] ?? []).some((designator) => named.has(designator))) conflicts.add(source);
		}
	}
	return [...conflicts];
}

function queryTerms(query: string): QueryTerms {
	const normalized = normalize(query);
	const models = inferEquipmentModels(query);
	const direct = [...new Set(tokens(query))];
	const phrases = [...new Set(symptomExpansionRules.flatMap(([pattern, terms]) => pattern.test(normalized) ? terms : []))];
	const expanded = [...new Set(phrases.flatMap(tokens))].filter((token) => !direct.includes(token));
	const normalizedModels = models.map(compactIdentity);
	const preferredSources = new Set(
		bundledSourceAliases.filter(({ models: aliases }) => aliases.some((model) => normalizedModels.includes(model)))
			.map(({ sourceId }) => sourceId),
	);
	if (/对拖|试验方案/.test(normalized)) preferredSources.add("0.75kw-1.5kw-drag-test");
	const literalIdentifiers = [...new Set(models.filter((model) =>
		!bundledSourceAliases.some(({ models: aliases }) => aliases.includes(compactIdentity(model))),
	))];
	return { direct, expanded, phrases, models, literalIdentifiers, preferredSources, conflicts: inferFamilyConflicts(models) };
}

function isRecord(value: unknown): value is FaultKnowledgeRecord {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.id === "string" &&
		typeof item.source_id === "string" &&
		typeof item.source_file === "string" &&
		typeof item.locator === "string" &&
		(item.page === null || typeof item.page === "number") &&
		typeof item.title === "string" &&
		typeof item.kind === "string" &&
		typeof item.trust === "string" &&
		Array.isArray(item.codes) &&
		item.codes.every((code) => typeof code === "string") &&
		typeof item.text === "string" &&
		typeof item.agent_use === "string"
	);
}

async function loadIndex(): Promise<FaultKnowledgeRecord[]> {
	const contents = await readFile(knowledgePath, "utf8");
	const records: FaultKnowledgeRecord[] = [];
	for (const [lineNumber, line] of contents.split(/\r?\n/).entries()) {
		if (!line.trim()) continue;
		let value: unknown;
		try {
			value = JSON.parse(line) as unknown;
		} catch {
			throw new Error(`知识库索引第 ${lineNumber + 1} 行不是有效 JSON`);
		}
		if (!isRecord(value)) throw new Error(`知识库索引第 ${lineNumber + 1} 行字段无效`);
		records.push(value);
	}
	if (!records.length) throw new Error("知识库索引为空");
	return records;
}

export async function getFaultKnowledgeIndex(): Promise<FaultKnowledgeRecord[]> {
	indexPromise ??= loadIndex().catch((error: unknown) => {
		indexPromise = undefined;
		throw error;
	});
	return indexPromise;
}

interface LexicalContext {
	terms: QueryTerms;
	requestedCode: string;
	/** token → 出现该 token 的记录数；IDF 加权用，随索引缓存。 */
	documentFrequency: Map<string, number>;
	totalRecords: number;
}

const lexicalStats = new WeakMap<FaultKnowledgeRecord[], Map<string, number>>();

/** 一次性统计每个 token 出现在多少条记录里；常见字组（“电机”“手册”）IDF 低，现象词 IDF 高。 */
function getLexicalContext(records: FaultKnowledgeRecord[], terms: QueryTerms, requestedCode: string): LexicalContext {
	let stats = lexicalStats.get(records);
	if (!stats) {
		stats = new Map();
		const seen = new Set<string>();
		for (const item of records) {
			seen.clear();
			for (const token of tokens(`${item.title} ${item.text} ${item.codes.join(" ")}`)) {
				if (seen.has(token)) continue;
				seen.add(token);
				stats.set(token, (stats.get(token) ?? 0) + 1);
			}
		}
		lexicalStats.set(records, stats);
	}
	return { terms, requestedCode, documentFrequency: stats, totalRecords: records.length };
}

/** 查询里的型号在该记录自身文本中出现的次数：≥1 说明这条记录讲的就是这台设备。 */
function recordModelAffinity(item: FaultKnowledgeRecord, models: string[]): number {
	if (!models.length) return 0;
	const haystack = normalize(item.text);
	return models.reduce((sum, model) => sum + (haystack.includes(model) ? 1 : 0), 0);
}

/** 查询里的型号在记录所属来源（含标题）中出现的次数：来源级归属信号。 */
function sourceModelAffinity(item: FaultKnowledgeRecord, models: string[]): number {
	if (!models.length) return 0;
	const haystack = normalize(`${item.title} ${item.text}`);
	return models.reduce((sum, model) => sum + (haystack.includes(model) ? 1 : 0), 0);
}

function score(item: FaultKnowledgeRecord, query: string, lexical: LexicalContext): number {
	const { terms, requestedCode, documentFrequency, totalRecords } = lexical;
	const exactCode = Boolean(requestedCode) && item.codes.some((code) => normalize(code) === normalize(requestedCode));
	const haystack = normalize(`${item.title} ${item.text} ${item.codes.join(" ")}`);
	const title = normalize(item.title);
	const weighted = (tokenList: string[], weight: number) =>
		tokenList.reduce((sum, token) => {
			if (!haystack.includes(token)) return sum;
			const idf = Math.log(1 + totalRecords / (documentFrequency.get(token) ?? 1));
			return sum + idf * weight;
		}, 0);
	const tokenScore = weighted(terms.direct, 1) + weighted(terms.expanded, expandedTokenWeight);
	const titleScore = [...terms.direct, ...terms.expanded].reduce(
		(sum, token) => sum + (title.includes(token) ? 3 : 0),
		0,
	);
	return (
		(exactCode ? 100 : 0) +
		tokenScore * 2 +
		titleScore +
		recordModelAffinity(item, terms.models) * recordModelAffinityScore +
		sourceModelAffinity(item, terms.models) * sourceModelAffinityScore
	);
}

function symptomScore(item: FaultKnowledgeRecord, heading: string, lexical: LexicalContext): number {
	const { terms, documentFrequency, totalRecords } = lexical;
	const title = normalize(heading);
	const body = normalize(item.text);
	const relevance = (tokenList: string[]) => tokenList.reduce((sum, token) => {
		const idf = Math.min(5, Math.log(1 + totalRecords / (documentFrequency.get(token) ?? 1)));
		return sum + (title.includes(token) ? 3 * idf : body.includes(token) ? idf : 0);
	}, 0);
	// Keep connector and parameter identifiers as literal evidence. Only known equipment models express source affinity.
	const direct = terms.direct.filter((token) => !terms.models.includes(token));
	const bodyIdentifiers = terms.literalIdentifiers.length ? new Set(body.match(equipmentModelInQuery)) : undefined;
	const identifierScore = terms.literalIdentifiers.reduce((sum, identifier) =>
		sum + (bodyIdentifiers?.has(identifier) ? 18 : 0), 0);
	const phraseScore = terms.phrases.reduce((sum, phrase) => sum + (title.includes(phrase) ? 18 : 0), 0);
	return relevance(direct) + relevance(terms.expanded) * 0.85 + phraseScore + identifierScore;
}

interface RankedKnowledgeHit {
	item: FaultKnowledgeRecord;
	context: { title: string; text: string };
	combinedScore: number;
}

function chapterKey(kind: string, title: string): string {
	const heading = title.trim().replace(/^\d+(?:\.\d+)*\s+/, "").replace(/\s+/g, "");
	return `${kind}:${heading}`;
}

/**
 * 点名来源时，同一章节标题只留该来源。没点名时，正文完全相同才收成一条，
 * 避免把星形接线和三角形接线收成一段。
 */
function collapseParallelChapters<T extends RankedKnowledgeHit>(ranked: readonly T[], preferredSources: ReadonlySet<string>) {
	const dropped = new Set<string>();
	const collapsed: { kept_id: string; dropped_ids: string[] }[] = [];
	const groups = new Map<string, T[]>();
	for (const row of ranked) {
		const key = chapterKey(row.item.kind, row.context.title);
		const group = groups.get(key) ?? [];
		group.push(row);
		groups.set(key, group);
	}
	for (const group of groups.values()) {
		if (new Set(group.map((row) => row.item.source_id)).size < 2) continue;
		const preferred = group.filter((row) => preferredSources.has(row.item.source_id));
		if (preferred.length) {
			const keepIds = new Set(preferred.map((row) => row.item.id));
			const droppedIds = group.filter((row) => !keepIds.has(row.item.id)).map((row) => row.item.id);
			if (!droppedIds.length) continue;
			for (const id of droppedIds) dropped.add(id);
			const kept = preferred.reduce((best, row) => (row.combinedScore > best.combinedScore ? row : best));
			collapsed.push({ kept_id: kept.item.id, dropped_ids: droppedIds });
			continue;
		}
		const identical = new Map<string, T[]>();
		for (const row of group) {
			const body = row.context.text.replace(/\s+/g, "");
			const same = identical.get(body) ?? [];
			same.push(row);
			identical.set(body, same);
		}
		for (const same of identical.values()) {
			if (new Set(same.map((row) => row.item.source_id)).size < 2) continue;
			const droppedIds = same.slice(1).map((row) => row.item.id);
			for (const id of droppedIds) dropped.add(id);
			collapsed.push({ kept_id: same[0].item.id, dropped_ids: droppedIds });
		}
	}
	return { kept: ranked.filter((row) => !dropped.has(row.item.id)), collapsed };
}

export async function searchFaultKnowledge(options: SearchOptions = {}) {
	const query = options.q?.trim() ?? "";
	const requestedCode = options.code?.trim() || inferFaultCode(query) || query.match(/\br0052\.\d{1,2}(?!\d)/i)?.[0] || "";
	const requestedId = options.id?.trim() ?? "";
	const source = options.source?.trim() ?? "";
	const kind = options.kind?.trim() ?? "";
	const requestedLimit = options.limit ?? 8;
	const limit = Number.isFinite(requestedLimit) ? Math.min(maxLimit, Math.max(1, Math.floor(requestedLimit))) : 8;
	const queryTokens = tokens(query);
	const terms = queryTerms(query);
	const records = await getFaultKnowledgeIndex();
	const g120 = g120Model.test(query) || source === g120SourceId || requestedId.startsWith(`${g120SourceId}-`);
	if (g120) {
		terms.preferredSources.add(g120SourceId);
		if (!terms.conflicts.includes("s120-fault-manual")) terms.conflicts.push("s120-fault-manual");
	}
	const searchable = g120 ? [...records, ...g120Records] : records;
	const kinds = [...new Set(records.map((item) => item.kind))];
	const sources = [g120SourceId, ...new Set(records.map((item) => item.source_id))];
	if (kind && !kinds.includes(kind))
		throw new ToolInputError(`kind是资料类型，不是故障或报警类型；允许值：${kinds.join("、")}。请纠正参数后重试，本次未执行检索。`);
	if (source && !sources.includes(source))
		throw new ToolInputError(`source须填写来源编号sourceId，不是文件名；允许值：${sources.join("、")}。请纠正参数后重试，本次未执行检索。`);
	const config = getEmbeddingConfig();
	let vectorIndex = null;
	let retrievalNotice: string | undefined;
	if (config) {
		try {
			vectorIndex = await getStoredVectorIndex();
		} catch (error) {
			retrievalNotice = error instanceof Error ? `向量索引无法读取：${error.message}` : "向量索引无法读取";
		}
	}
	const vectorIndexReady = vectorIndexMatches(vectorIndex, records, config);
	if (!vectorIndexReady) vectorIndex = null;
	let queryVector: number[] | null = null;
	let retrieval: "hybrid" | "keyword" = "keyword";
	if (query && !requestedCode && config && vectorIndex) {
		try {
			queryVector = await getFaultKnowledgeQueryVector(query);
			if (queryVector && vectorIndex && queryVector.length !== vectorIndex.dimensions) {
				queryVector = null;
				retrievalNotice = "查询向量维度与索引不一致；当前使用关键词检索";
			}
			retrieval = queryVector ? "hybrid" : "keyword";
		} catch (error) {
			retrievalNotice = error instanceof Error ? error.message : "云端语义检索暂不可用";
		}
	} else if (query && !requestedCode && config && !vectorIndex && !retrievalNotice) {
		retrievalNotice = "向量索引未构建或与当前知识资料、嵌入服务、模型不匹配；当前使用关键词检索";
	} else if (query && !requestedCode && !config) {
		retrievalNotice = "嵌入服务未配置；当前使用关键词检索";
	} else if (requestedCode) {
		retrievalNotice = "故障码精确查询按设计跳过向量查询";
	}
	const vectorById = new Map(vectorIndex?.items.map((item) => [item.id, item.vector]) ?? []);
	const lexical = getLexicalContext(records, terms, requestedCode);
	const baseMatch = (item: FaultKnowledgeRecord) =>
		(!requestedId || item.id === requestedId) &&
		(!source || item.source_id === source) &&
		(!kind || item.kind === kind) &&
		(!requestedCode || item.codes.some((code) => normalize(code) === normalize(requestedCode)));
	const familyMatch = (item: FaultKnowledgeRecord) => !terms.conflicts.includes(item.source_id);
	// 查询点名某驱动系列（如 G120）且语料中存在该系列的可用条目时，冲突来源不进入候选。
	// 未收录的代码只能跨系列参考。补充条目做关键词检索，不改变基础向量索引。
	const compatible = searchable.filter((item) => baseMatch(item) && familyMatch(item));
	const conflicting = terms.conflicts.length
		? records.filter((item) => baseMatch(item) && !familyMatch(item))
		: [];
	const referenceOnly = Boolean(terms.conflicts.length) && !source && compatible.length === 0 && conflicting.length > 0;
	const selected = referenceOnly ? conflicting : compatible;
	const candidates = selected.flatMap((item) => {
		const context = item.source_id === g120SourceId ? item : faultKnowledgeContext(records, item, requestedCode);
		return context ? [{ item, context }] : [];
	});
	const sorted = candidates
		.map(({ item, context }) => {
			const lexicalScore = requestedCode ? score(item, query, lexical) : symptomScore(item, context.title, lexical);
			const vector = queryVector ? vectorById.get(item.id) : undefined;
			const semanticScore = vector && queryVector ? Math.max(0, cosineSimilarity(vector, queryVector)) : 0;
			const acceptedSemanticScore = semanticScore >= minimumSemanticScore ? semanticScore : 0;
			const overviewFactor = overviewLocatorPattern.test(item.locator) ? overviewScoreFactor : 1;
			const sourceFactor = !requestedCode && terms.preferredSources.has(item.source_id) ? 1.65 : 1;
			const combinedScore = Math.max(0, (lexicalScore + acceptedSemanticScore * 30) * overviewFactor * sourceFactor);
			return { item, context, lexicalScore, semanticScore: acceptedSemanticScore, combinedScore };
		})
		.filter((row) => !queryTokens.length || row.combinedScore > 0)
		.sort((a, b) => b.combinedScore - a.combinedScore || (a.item.page ?? 0) - (b.item.page ?? 0));
	const folded = requestedCode
		? { kept: sorted, collapsed: [] as { kept_id: string; dropped_ids: string[] }[] }
		: collapseParallelChapters(sorted, terms.preferredSources);
	const ranked = folded.kept.slice(0, limit);
	const retrievalLog: FaultKnowledgeRetrievalLog = {
		query,
		retrieval,
		embedding_configured: Boolean(config),
		embedding_model: config?.model ?? null,
		vector_index_ready: vectorIndexReady,
		vector_query_used: Boolean(queryVector),
		candidate_count: candidates.length,
		returned_count: ranked.length,
		semantic_threshold: minimumSemanticScore,
		...(terms.conflicts.length ? { family_conflict: terms.conflicts } : {}),
		...(referenceOnly ? { family_fallback: true } : {}),
		...(folded.collapsed.length ? { collapsed: folded.collapsed } : {}),
		fallback: retrievalNotice ?? null,
	};
	const referenceNotice = referenceOnly
		? "查询系列的随附资料未覆盖该条目；以下条目来自其它系列，仅作参考，现场适用性未确认。"
		: null;
	const response = {
		query,
		code: requestedCode || null,
		id: requestedId || null,
		source: source || null,
		kind: kind || null,
		retrieval,
		...(retrievalNotice ? { retrieval_notice: retrievalNotice } : {}),
		...(referenceOnly ? { reference_only: true, applicability_notice: referenceNotice } : {}),
		count: ranked.length,
		truncated: false,
		result_notice: null as string | null,
		retrieval_log: retrievalLog,
		results: ranked.map(({ item, context, lexicalScore, semanticScore, combinedScore }, index) => {
			const citationId = `KB-${String(index + 1).padStart(3, "0")}`;
			const sourceUrl = `/api/knowledge/context?id=${encodeURIComponent(item.id)}${requestedCode ? `&code=${encodeURIComponent(requestedCode)}` : ""}`;
			return {
				...context,
				...(item.source_id === g120SourceId
					? { applicability: "reference_only" as const, applicability_notice: g120Reference, manual_url: g120ManualUrl }
					: {}),
				...(referenceOnly ? { applicability: "reference_only" as const, applicability_notice: referenceNotice } : {}),
				citation_id: citationId,
				rank: index + 1,
				source_url: sourceUrl,
				citation: `[${citationId}] ${context.source_file}，定位：${context.locator || "未提供"}，页码：${context.page ?? "未提供"}，来源URL：${sourceUrl}`,
				score: combinedScore,
				combined_score: combinedScore,
				lexical_score: lexicalScore,
				semantic_score: semanticScore,
			};
		}),
	};
	// Keep complete, higher-ranked contexts within the tool's 62KB result limit.
	while (response.results.length && Buffer.byteLength(JSON.stringify(response)) > 60000) {
		response.results.pop();
		response.truncated = true;
		response.result_notice = "跨页资料较长，已按排名减少返回条数；本次不是全部命中结果，可按故障码或来源进一步查询。";
		response.count = response.results.length;
		retrievalLog.returned_count = response.count;
	}
	return response;
}

/** Maps a device identity to the bundled source that actually owns that manual. */
const bundledSourceAliases: readonly {
	sourceId: string;
	models: readonly string[];
	manufacturers: readonly string[];
	versions: readonly string[];
}[] = [
	{
		sourceId: "s120-fault-manual",
		models: ["s120", "s150", "sinamicss120", "sinamicss150"],
		manufacturers: ["siemens", "西门子"],
		versions: ["062020", "0602020", "202006"],
	},
	{ sourceId: "90l-4-manual", models: ["90l4"], manufacturers: [], versions: [] },
	{ sourceId: "yfb801-2-manual", models: ["yfb8012"], manufacturers: [], versions: [] },
];

function compactIdentity(value: string): string {
	return value.toLocaleLowerCase().replace(/[\s_./-]+/g, "");
}

function bundledSourceFor(manufacturer: string, model: string, version: string): string | undefined {
	const compactModel = compactIdentity(model);
	const compactManufacturer = compactIdentity(manufacturer);
	const compactVersion = compactIdentity(version);
	return bundledSourceAliases.find(
		(source) =>
			source.models.some((name) => compactModel.includes(name)) &&
			(source.manufacturers.length === 0 ||
				!compactManufacturer ||
				source.manufacturers.some((name) => compactManufacturer.includes(name))) &&
			(source.versions.length === 0 ||
				!compactVersion ||
				source.versions.some((name) => compactVersion.includes(name) || name.includes(compactVersion))),
	)?.sourceId;
}

export interface BundledFaultMatch {
	id: string;
	code: string;
	kind: string;
	title: string;
	meaning: string;
	text: string;
	source: { title: string; locator: string; revision: string };
	context_complete?: boolean;
	sourceId: string;
	applicability: "reference_only" | "series_reference";
	verified: false;
	sourceStatus: "bundled_reference";
}

export interface BundledFaultLookupInput {
	manufacturer: string;
	model: string;
	version: string;
	code: string;
	kind: "fault" | "alarm" | "status" | "control";
}

/**
 * Exact code lookup over the bundled RAG corpus. The local knowledge.json remains authoritative
 * when the operator imported their own manual; this covers the shipped S120 / motor manuals.
 */
export async function lookupBundledFaultCode(input: BundledFaultLookupInput) {
	const code = input.code.trim().toUpperCase();
	const isG120 = g120Model.test(input.model);
	const prefix = input.kind === "fault" ? "F" : input.kind === "alarm" ? "A" : input.kind === "status" && isG120 ? "R0052." : "";
	if (!prefix) {
		return {
			configured: true,
			found: false,
			total: 0,
			hasMore: false,
			matches: [] as BundledFaultMatch[],
			verified: false as const,
			sourceKind: "bundled" as const,
			searchedSource: null,
			applicability_notice: null as string | null,
			notice: "该型号或代码类型暂无随附定义。G120 状态字仅收录 r0052.0 至 r0052.15。",
		};
	}
	if (!code.startsWith(prefix)) {
		return {
			configured: true,
			found: false,
			total: 0,
			hasMore: false,
			matches: [] as BundledFaultMatch[],
			verified: false as const,
			sourceKind: "bundled" as const,
			searchedSource: null,
			applicability_notice: null as string | null,
			notice: "代码前缀与所选类型不一致，未在随附手册中匹配。",
		};
	}
	const sourceId = isG120 ? g120SourceId : bundledSourceFor(input.manufacturer, input.model, input.version);
	let search = await searchFaultKnowledge({ code, source: sourceId, limit: 10 });
	let referenceOnly = false;
	if (!search.results.length && sourceId) {
		search = await searchFaultKnowledge({ code, limit: 10 });
		referenceOnly = search.results.length > 0;
	}
	if (!sourceId && search.results.length > 0 && /^(g120|g130|g150|s120|s150)$/i.test(compactIdentity(input.model))) {
		referenceOnly = true;
	}
	const sameFamily = isG120 && search.results[0]?.source_id === g120SourceId;
	const exact = sameFamily &&
		/^(西门子|siemens)$/i.test(input.manufacturer.trim()) &&
		/^(?:SINAMICS\s*)?(?:G120\s*)?CU240[BE]-?2$/i.test(input.model.trim()) &&
		/^(?:FW|V|固件)?\s*4\.7$/i.test(input.version.trim());
	if (sameFamily && !exact) referenceOnly = true;
	const notice = sameFamily && !exact ? g120Reference : referenceOnly
		? "查询型号对应的随附资料未覆盖该条目；以下释义来自其它系列手册，只能作为参考，现场适用性未确认。"
		: null;
	const matches: BundledFaultMatch[] = search.results.map((item) => ({
		id: item.id,
		code,
		kind: input.kind,
		title: item.title,
		meaning: item.title,
		text: item.text,
		source: { title: item.source_file, locator: item.locator, revision: sameFamily ? g120Revision : "" },
		context_complete: (item as { context_complete?: boolean }).context_complete,
		sourceId: item.source_id,
		applicability: referenceOnly ? ("reference_only" as const) : ("series_reference" as const),
		verified: false as const,
		sourceStatus: "bundled_reference" as const,
	}));
	return {
		configured: true,
		found: matches.length > 0,
		total: matches.length,
		hasMore: search.count > matches.length,
		matches,
		verified: false as const,
		sourceKind: "bundled" as const,
		searchedSource: sourceId ?? null,
		applicability_notice: notice,
		...(referenceOnly ? { applicability: "reference_only" as const } : {}),
	};
}

export async function listFaultKnowledgeSources(): Promise<{ sources: FaultKnowledgeSource[]; records: number }> {
	const records = [...(await getFaultKnowledgeIndex()), ...g120Records];
	const sourceMap = new Map<string, FaultKnowledgeSource>();
	for (const item of records) {
		const existing = sourceMap.get(item.source_id);
		if (existing) {
			existing.records++;
			continue;
		}
		sourceMap.set(item.source_id, {
			sourceId: item.source_id,
			title: item.source_id === g120SourceId ? item.source_file : item.title,
			kind: item.kind,
			file: item.source_file,
			trust: item.trust,
			records: 1,
		});
	}
	return { sources: [...sourceMap.values()], records: records.length };
}

export async function getFaultKnowledgeHealth() {
	try {
		const { records } = await listFaultKnowledgeSources();
		const embedding = getEmbeddingConfig();
		let vectors = null;
		let vectorError: string | undefined;
		try {
			vectors = await getStoredVectorIndex();
		} catch (error) {
			vectorError = error instanceof Error ? error.message : "向量索引无法读取";
		}
		const currentRecords = await getFaultKnowledgeIndex();
		const vectorReady = vectorIndexMatches(vectors, currentRecords, embedding);
		return {
			ok: true,
			records,
			keywordSupplementRecords: g120Records.length,
			index: knowledgePath,
			retrieval: vectorReady ? "hybrid" : "keyword",
			embedding: { configured: Boolean(embedding), model: embedding?.model ?? null },
			vectors: {
				ready: vectorReady,
				records: vectorReady && vectors ? vectors.items.length : 0,
				index: getVectorIndexPath(),
				...(vectorError ? { error: vectorError } : {}),
			},
		};
	} catch (error) {
		return { ok: false, records: 0, index: knowledgePath, error: error instanceof Error ? error.message : "知识库不可用" };
	}
}
