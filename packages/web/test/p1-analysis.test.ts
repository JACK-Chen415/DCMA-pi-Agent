import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { g120Records, g120SourceId } from "../knowledge/g120.ts";
import { lookupBundledFaultCode, searchFaultKnowledge } from "../knowledge-index.ts";
import { evidenceSummary } from "../src/evidence.ts";
import { createAnswerDelivery, renderAnalysis } from "../tools/answer.ts";
import { createEvidenceArchive, readEvidence } from "../tools/evidence-files.ts";
import { createIndustrialServices, createIndustrialTools } from "../tools/index.ts";
import { alignEventMetrics, analyzeMetricRelationships } from "../tools/metric-analysis.ts";
import { chartFixture } from "./chart-fixture.ts";

function fixture(values: (number | null)[] = [1, 2, 5, 7, 11, 13, 15, 17, 19, 21]) {
	const { window } = chartFixture(values);
	window.to = window.records.at(-1)!.acquiredAt!;
	window.availableFields.push("alarm_code", "fault_code");
	for (const [i, record] of window.records.entries()) {
		record.raw.fault_code = 0;
		record.raw.alarm_code = i === 2 || i === 3 ? "A07089" : 0;
	}
	return window;
}
test("event boundaries are half-open, first clear belongs to after, code changes are not recoveries", () => {
	const window = fixture();
	window.records[4].raw.alarm_code = "A05000";
	const result = alignEventMetrics(window, { metrics: ["motor_temp"], contextSeconds: 20, code: "a07089" });
	assert.equal(result.event?.ending, "changed");
	const { before, during, after } = result.metrics[0];
	assert.deepEqual([before.mean, during.mean, after.mean], [1.5, 6, 12]);
	assert.deepEqual([before.count, during.count, after.count], [2, 2, 2]);
	assert.equal(alignEventMetrics(window, { metrics: ["motor_temp"], field: "fault_code" }).event, null);
});
test("event comparison only describes measured changes, not inferred drive actions", () => {
	const window = fixture([2, 2, 0, 0, 0]);
	const result = alignEventMetrics(window, { metrics: ["motor_temp"] });
	const record = { id: randomUUID(), tool: "align_event_metrics", createdAt: window.queriedAt, input: {}, result };
	const output = renderAnalysis(
		{
			format: "brief",
			claims: [
				{ kind: "conclusion", evidenceId: record.id, text: "驱动已封锁输出。" },
				{ kind: "event_alignment", evidenceId: record.id },
			],
		},
		[record],
	);
	assert.match(output, /电机温度均值下降/);
	assert.doesNotMatch(output, /封锁输出/);
});
test("missing codes, duplicate times and an open event cannot create after readings", () => {
	const window = fixture();
	window.records[3].raw.alarm_code = null;
	window.records[4].raw.alarm_code = "A07089";
	window.records = window.records.slice(0, 5);
	window.records.push(window.records[1]);
	const result = alignEventMetrics(window, { metrics: ["motor_temp"] });
	assert.equal(result.exclusions.duplicateRows, 2);
	assert.equal(result.event?.hasMissingSamples, true);
	assert.equal(result.metrics[0].during.mean, 8);
	assert.equal(result.metrics[0].after.mean, null);
	assert.equal(result.event?.endedAt, null);
	assert.equal(result.unknownCodeSamples, 1);
});
test("event matching precedes pagination and returns the latest requested event", () => {
	const window = fixture(Array.from({ length: 120 }, (_, i) => i));
	for (let i = 6; i < 120; i += 2) window.records[i].raw.alarm_code = "A05000";
	assert.equal(alignEventMetrics(window, { metrics: ["motor_temp"], code: "A07089" }).metrics[0].during.mean, 2.5);
	assert.equal(alignEventMetrics(window, { metrics: ["motor_temp"] }).metrics[0].during.mean, 118);
});
test("Pearson only uses same-row finite pairs and a constant series does not yield zero correlation", () => {
	for (const sign of [-1, 1]) {
		const window = fixture([0, 1, 2, 3, null, 5, 6, 7, 8, 9].map((v) => (v === null ? null : sign * v)));
		const result = analyzeMetricRelationships(window, ["motor_temp", "current_actual"]);
		assert.equal(result.pairs[0].count, 8);
		assert.ok(Math.abs(result.pairs[0].pearson! - sign) < 1e-10);
	}
	for (const values of [[1, 2], Array(10).fill(0)]) {
		const result = analyzeMetricRelationships(fixture(values), ["motor_temp", "current_actual"]);
		assert.equal(result.pairs[0].pearson, null);
		assert.equal(result.metrics[0].outliers, null);
	}
});
test("median deviations locate the earliest observed outlier, not a claimed fault onset", () => {
	const window = fixture([10, 11, 10, 11, 10, 11, 10, 11, 100, 120]);
	const result = analyzeMetricRelationships(window, ["motor_temp"]);
	assert.equal(result.metrics[0].outliers, 2);
	assert.equal(result.metrics[0].first?.at, window.records[8].acquiredAt);
	assert.equal(result.metrics[0].first?.value, 100);
	assert.throws(() => analyzeMetricRelationships(window, ["speed_actual"]), /缺少/);
});
test("reported first deviation follows evidence even if model prose reverses the two signals", () => {
	const window = fixture([10, 11, 10, 11, 10, 11, 10, 11, 100, 120]);
	window.records[4].values.current_actual = 200;
	const result = analyzeMetricRelationships(window, ["motor_temp", "current_actual"]);
	const record = {
		id: randomUUID(),
		tool: "analyze_metric_relationships",
		createdAt: window.queriedAt,
		input: {},
		result,
	};
	const output = renderAnalysis(
		{
			format: "brief",
			claims: [
				{ kind: "conclusion", evidenceId: record.id, text: "电机温度先于实际电流出现离群点。" },
				{ kind: "metric_relationships", evidenceId: record.id },
			],
		},
		[record],
	);
	assert.match(output, /最早出现离群点的是实际电流（北京时间 2026-10-22 00:00:40/);
	assert.doesNotMatch(output, /电机温度先于/);
});
test("G120 exact and reference matches retain revision, bit polarity, source and context links", async () => {
	assert.equal(new Set(g120Records.map((r) => r.id)).size, 36);
	for (const record of g120Records) {
		const result = await searchFaultKnowledge({ id: record.id, code: record.codes[0] });
		assert.equal(result.results[0].page, record.page);
		assert.equal(result.results[0].source_id, g120SourceId);
	}
	const input = {
		manufacturer: "Siemens",
		model: "G120 CU240E-2",
		version: "4.7",
		kind: "status" as const,
		code: "r0052.11",
	};
	const exact = await lookupBundledFaultCode(input);
	assert.match(exact.matches[0].meaning, /为 0/);
	assert.equal(exact.matches[0].applicability, "series_reference");
	for (const change of [{ version: "4.70" }, { model: "G120 CU250" }, { manufacturer: "other" }]) {
		const result = await lookupBundledFaultCode({ ...input, ...change });
		assert.equal(result.matches[0].applicability, "reference_only");
		assert.match(result.applicability_notice ?? "", /核对/);
	}
	assert.equal((await lookupBundledFaultCode({ ...input, code: "r0052.16" })).found, false);
	assert.equal((await lookupBundledFaultCode({ ...input, kind: "control" })).found, false);
});
test("two concurrent conversations isolate claims, rendered numbers, tool archives and UI evidence", async (context) => {
	const dir = await mkdtemp(join(tmpdir(), "p1-"));
	const services = createIndustrialServices(dir, async (request) => ({ ...fixture(), ...request }));
	context.after(async () => {
		await services.monitoring.stop();
		await rm(dir, { recursive: true, force: true });
	});
	const { from, to } = fixture();
	const runs = await Promise.all(
		(["align_event_metrics", "analyze_metric_relationships"] as const).map(async (name, i) => {
			const id = randomUUID();
			const delivery = createAnswerDelivery();
			const table = i ? "sim_normal" : "sim_f07900_blocked";
			const tools = createIndustrialTools(table, services, createEvidenceArchive(dir, id), delivery);
			const run = (tool: string, params: unknown) =>
				tools.find((t) => t.name === tool)!.execute(tool, params as never, undefined, undefined, {} as never);
			const result = await run(name, { from, to, metrics: ["motor_temp", "current_actual"] });
			assert.notEqual(result.isError, true);
			const kind = i ? "metric_relationships" : "event_alignment";
			const plan = { format: "brief", claims: [{ kind, evidenceId: result.details.evidenceId }] };
			const submitted = await run("submit_analysis", plan);
			assert.notEqual(submitted.isError, true, JSON.stringify(submitted.content));
			const { records } = await readEvidence(dir, id);
			assert.equal(records.length, 2);
			const answer = delivery.finish("draft");
			assert.equal(answer, renderAnalysis(plan, records));
			assert.match(answer, i ? /Pearson/ : /6.*（2点）/);
			assert.match(evidenceSummary(records[0]).join(" "), i ? /配对 9 点/ : /A07089/);
			assert.throws(() =>
				renderAnalysis(
					{
						format: "brief",
						claims: [
							{ kind: i ? "event_alignment" : "metric_relationships", evidenceId: result.details.evidenceId },
						],
					},
					records,
				),
			);
			return { records, plan };
		}),
	);
	assert.throws(() => renderAnalysis(runs[0].plan, runs[1].records), /不属于本轮/);
});
