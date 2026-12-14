import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import {
	getFaultKnowledgeHealth,
	getFaultKnowledgeIndex,
	lookupBundledFaultCode,
	searchFaultKnowledge,
	symptomExpansionTargets,
} from "../knowledge-index.ts";
import { buildFaultKnowledgeVectorIndex, getVectorIndexPath } from "../knowledge-vectors.ts";

test("private vector index path is resolved after environment configuration", () => {
	const previous = process.env.EMBEDDING_INDEX_PATH;
	try {
		process.env.EMBEDDING_INDEX_PATH = "../../.dcma-runtime/knowledge/vectors.json";
		assert.ok(isAbsolute(getVectorIndexPath()));
		assert.ok(getVectorIndexPath().replaceAll("\\", "/").endsWith("/web/.dcma-runtime/knowledge/vectors.json"));
	} finally {
		if (previous === undefined) delete process.env.EMBEDDING_INDEX_PATH;
		else process.env.EMBEDDING_INDEX_PATH = previous;
	}
});

test("knowledge search uses cloud vectors while retaining exact fault-code matches", async () => {
	const vectorPath = getVectorIndexPath();
	let previousVectorIndex: Buffer | undefined;
	try {
		previousVectorIndex = await readFile(vectorPath);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	const previous = {
		baseUrl: process.env.EMBEDDING_BASE_URL,
		apiKey: process.env.EMBEDDING_API_KEY,
		model: process.env.EMBEDDING_MODEL,
		fetch: globalThis.fetch,
	};
	process.env.EMBEDDING_BASE_URL = "https://mock.invalid/v1";
	process.env.EMBEDDING_API_KEY = "mock-key";
	process.env.EMBEDDING_MODEL = "mock-embedding-model";
	let embeddingRequests = 0;
	let throttleNextRequest = false;
	globalThis.fetch = async (_input, init) => {
		embeddingRequests++;
		if (throttleNextRequest) {
			throttleNextRequest = false;
			return new Response(null, { status: 429 });
		}
		const body = JSON.parse(String(init?.body)) as { input: string[] };
		return Response.json({
			data: body.input.map((value, index) => ({
				index,
				embedding: /语义测试召回|额定电流/u.test(value) ? [1, 0] : [0, 1],
			})),
		});
	};
	try {
		const records = await getFaultKnowledgeIndex();
		const built = await buildFaultKnowledgeVectorIndex(records);
		assert.equal(built.records, records.length);
		const semantic = await searchFaultKnowledge({ q: "语义测试召回", limit: 3 });
		assert.equal(embeddingRequests, 28);
		assert.equal(semantic.retrieval, "hybrid");
		const topMatch = semantic.results[0];
		assert.ok(topMatch);
		assert.ok(topMatch.text.includes("额定电流"));
		assert.ok(topMatch.source_file);
		assert.equal(topMatch.citation_id, "KB-001");
		assert.equal(topMatch.rank, 1);
		assert.match(topMatch.source_url, /^\/api\/knowledge\/context\?id=/u);
		assert.equal(topMatch.combined_score, topMatch.score);
		assert.equal(typeof topMatch.lexical_score, "number");
		assert.equal(typeof topMatch.semantic_score, "number");
		assert.match(topMatch.citation, /KB-001/u);
		assert.equal(semantic.retrieval_log.retrieval, "hybrid");
		assert.equal(semantic.retrieval_log.vector_query_used, true);
		assert.equal(semantic.retrieval_log.returned_count, semantic.count);
		const exact = await searchFaultKnowledge({ code: "F0011", limit: 3 });
		assert.ok(exact.results[0]?.codes.includes("F0011"));
		assert.equal(exact.results[0]?.semantic_score, 0);
		assert.equal(exact.results[0]?.lexical_score, 100);
		assert.equal(embeddingRequests, 28, "fault-code lookup should remain exact and avoid a query embedding call");
		const inferredCode = await searchFaultKnowledge({ q: "F0011 是什么故障？", limit: 3 });
		assert.equal(inferredCode.code, "F0011");
		assert.equal(inferredCode.count, 1);
		assert.ok(inferredCode.results[0]?.codes.includes("F0011"));
		assert.equal(embeddingRequests, 28, "a fault code embedded in the query should avoid a query embedding call");
		const exactRecordId = exact.results[0]?.id;
		assert.ok(exactRecordId);
		const context = await searchFaultKnowledge({ id: exactRecordId });
		assert.equal(context.id, exactRecordId);
		assert.equal(context.count, 1);
		assert.equal(context.results[0]?.id, exactRecordId);
		assert.equal(context.results[0]?.citation_id, "KB-001");
		const health = await getFaultKnowledgeHealth();
		assert.ok(health.ok);
		assert.equal("vectors" in health ? health.vectors?.ready : false, true);
		throttleNextRequest = true;
		const retried = await searchFaultKnowledge({ q: "限流后重试", limit: 3 });
		assert.equal(retried.retrieval, "hybrid");
		assert.equal(embeddingRequests, 30, "HTTP 429 should be retried once before succeeding");
		process.env.EMBEDDING_MODEL = "changed-model";
		const stale = await searchFaultKnowledge({ q: "索引配置变更", limit: 3 });
		assert.equal(stale.retrieval, "keyword");
		assert.match(stale.retrieval_notice ?? "", /不匹配/u);
	} finally {
		globalThis.fetch = previous.fetch;
		for (const [key, value] of [
			["EMBEDDING_BASE_URL", previous.baseUrl],
			["EMBEDDING_API_KEY", previous.apiKey],
			["EMBEDDING_MODEL", previous.model],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		if (previousVectorIndex) await writeFile(vectorPath, previousVectorIndex);
		else await unlink(vectorPath).catch(() => {});
	}
});

test("G120 uses its own summaries and labels cross-family fallback for uncovered codes", async () => {
	const match = await searchFaultKnowledge({ q: "G120 电机堵转 F07900", limit: 3 });
	assert.equal(match.results[0]?.source_id, "g120-cu240-fw47");
	assert.equal(match.results[0]?.page, 743);
	assert.equal(match.retrieval_log.family_fallback, undefined);
	const result = await searchFaultKnowledge({ q: "G120 F30017", limit: 3 });
	assert.equal(result.results.length > 0, true);
	assert.equal((result as { reference_only?: boolean }).reference_only, true);
	assert.equal(result.retrieval_log.family_fallback, true);
	assert.equal((result.results[0] as { applicability?: string } | undefined)?.applicability, "reference_only");
	assert.match(result.results[0]?.source_file ?? "", /S120/);
});

test("colloquial symptoms rank the relevant chapter of the named equipment", async () => {
	const motor = await searchFaultKnowledge({ q: "这台90L-4开始干活后转速上不去，皮带也打滑，手册怎么说？", limit: 3 });
	assert.equal(motor.results[0]?.source_id, "90l-4-manual");
	assert.equal(motor.results[0]?.locator, "段落 84-86");

	const drive = await searchFaultKnowledge({
		q: "S120减速刹车的时候母线电压往上冲，想找说明书条目。",
		limit: 3,
	});
	assert.ok(
		drive.results.some((result) => result.source_id === "s120-fault-manual" && result.codes.includes("F30002")),
	);
});

test("connector identifiers remain searchable alongside an equipment model", async () => {
	const result = await searchFaultKnowledge({ q: "S120液压模块的X271接口那路供电报不对，哪一段可以查？", limit: 3 });
	assert.ok(result.results[0]?.codes.includes("F30017"));
});

test("named equipment drops the other manual's parallel chapter", async () => {
	const named = await searchFaultKnowledge({
		q: "南京苏玛 90L-4 用 380V 电源，查电气接线规范时该参考哪份说明书？",
		limit: 8,
	});
	assert.equal(
		named.results.some((hit) => hit.source_id === "90l-4-manual" && hit.locator === "段落 48-53"),
		true,
	);
	assert.equal(
		named.results.some(
			(hit) => hit.source_id === "yfb801-2-manual" && hit.title.replace(/^\d+(?:\.\d+)*\s+/, "") === "电气接线规范",
		),
		false,
	);
	const dropped = named.retrieval_log.collapsed?.flatMap((entry) => entry.dropped_ids) ?? [];
	assert.equal(
		dropped.some((id) => id.startsWith("yfb801-2-manual:")),
		true,
	);

	const unnamed = await searchFaultKnowledge({ q: "电气接线规范", limit: 20 });
	assert.equal(
		unnamed.results.some((hit) => hit.source_id === "90l-4-manual" && hit.locator === "段落 48-53"),
		true,
	);
	assert.equal(
		unnamed.results.some((hit) => hit.source_id === "yfb801-2-manual" && hit.locator === "段落 48-52"),
		true,
	);
});

test("symptom expansion targets occur in the bundled corpus", async () => {
	const records = await getFaultKnowledgeIndex();
	const corpus = records.map((record) => `${record.title}\n${record.text}`).join("\n");
	const missing = symptomExpansionTargets().filter((phrase) => !corpus.includes(phrase));
	// 「功率单元接地」在现有标题和正文里没有连续出现。规则这轮不改，核对结果钉住这一条。
	assert.deepEqual(missing, ["功率单元接地"]);
});

test("bundled exact lookup resolves shipped manuals and flags cross-series references", async () => {
	const s120 = await lookupBundledFaultCode({
		manufacturer: "西门子",
		model: "SINAMICS S120/S150",
		version: "06/2020",
		code: "F30001",
		kind: "fault",
	});
	assert.equal(s120.found, true);
	assert.equal(s120.searchedSource, "s120-fault-manual");
	assert.equal(s120.applicability_notice, null);
	const g120 = await lookupBundledFaultCode({
		manufacturer: "西门子",
		model: "G120",
		version: "未确认",
		code: "F07900",
		kind: "fault",
	});
	assert.equal(g120.found, true);
	assert.match(g120.applicability_notice ?? "", /参考/);
	assert.equal(g120.matches[0]?.applicability, "reference_only");
});
