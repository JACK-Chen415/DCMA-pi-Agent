import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAnswerDelivery, renderAnalysis } from "../tools/answer.ts";
import { createIndustrialServices, createIndustrialTools } from "../tools/index.ts";
import { createEvidenceStore } from "../tools/runtime-files.ts";
import { chartFixture } from "./chart-fixture.ts";

test("polling records recovered events once across restart, including multiple events per window", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "dcma-poll-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const end = Date.now();
	const { window } = chartFixture([40, 80, 81, 82, 42, 81, 81, 81, 40]);
	window.records.forEach((r, i) => {
		r.acquiredAt = new Date(end + (i - 8) * 10000).toISOString();
	});
	window.from = window.records[0].acquiredAt!;
	window.to = new Date(end).toISOString();
	for (const round of [1, 2]) {
		const { monitoring } = createIndustrialServices(directory, async () => window);
		try {
			if (round === 1) {
				const pending = (await monitoring.manage({
					action: "create",
					spec: {
						table: window.table,
						intervalSeconds: 60,
						windowSeconds: 90,
						staleAfterSeconds: 60,
						rule: {
							metric: "motor_temp",
							operator: "gt",
							threshold: 75,
							minDurationSeconds: 20,
							maxGapSeconds: 12,
							unit: "°C",
							source: "fixture",
						},
					},
				})) as { proposal: { id: string } };
				await monitoring.confirmProposal(pending.proposal.id);
			}
			monitoring.start();
			const history = (await monitoring.getAlerts({})) as { alerts: { state: string; recoveredAt: string }[] };
			const entry = createEvidenceStore().add(
				"get_alert_history",
				{ state: "recovered" },
				await monitoring.getAlerts({ state: "recovered" }),
			);
			const answer = renderAnalysis({ format: "brief", claims: [{ kind: "alert_history", evidenceId: entry.id }] }, [
				entry,
			]);
			assert.match(answer, /已恢复记录共2条/);
			assert.deepEqual(
				history.alerts.map((a) => [a.state, a.recoveredAt]),
				[
					["recovered", window.to],
					["recovered", window.records[4].acquiredAt],
				],
			);
		} finally {
			await monitoring.stop();
		}
	}
});

test("an existing alert closes once, a second brief excursion is ignored, and a new alert stays open", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "dcma-active-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const start = Date.now() - 90000;
	for (const round of [1, 2, 3]) {
		const { window } = chartFixture(round === 1 ? [40, 80, 81, 82] : [40, 80, 81, 82, 42, 81, 40, 80, 81, 82]);
		window.records.forEach((r, i) => {
			r.acquiredAt = new Date(start + i * 10000).toISOString();
		});
		window.from = window.records[0].acquiredAt!;
		window.to = window.records.at(-1)!.acquiredAt!;
		const { monitoring } = createIndustrialServices(directory, async () => window);
		try {
			if (round === 1) {
				const pending = (await monitoring.manage({
					action: "create",
					spec: {
						table: window.table,
						intervalSeconds: 60,
						windowSeconds: 120,
						staleAfterSeconds: 120,
						rule: {
							metric: "motor_temp",
							operator: "gt",
							threshold: 75,
							minDurationSeconds: 20,
							maxGapSeconds: 12,
							unit: "°C",
							source: "fixture",
						},
					},
				})) as { proposal: { id: string } };
				await monitoring.confirmProposal(pending.proposal.id);
			}
			monitoring.start();
			const history = (await monitoring.getAlerts({})) as {
				alerts: { state: string; recoveredAt: string | null }[];
			};
			assert.deepEqual(
				history.alerts.map((a) => [a.state, a.recoveredAt]),
				round === 1
					? [["active", null]]
					: [
							["active", null],
							["recovered", window.records[4].acquiredAt],
						],
			);
		} finally {
			await monitoring.stop();
		}
	}
});

test("state needs its own cited assessment, and narrative and readings share one device", () => {
	const store = createEvidenceStore();
	const a = store.add("assess_device_state", {}, { table: "real_data_01", currentState: "running" });
	const b = store.add("summarize_metrics", {}, { table: "real_data_02" });
	const claim = { kind: "conclusion", evidenceId: b.id, text: "二号测试电机正在运行。" };
	assert.throws(() => renderAnalysis({ format: "brief", claims: [claim] }, [a, b]), /尚无状态/);
	assert.throws(
		() => renderAnalysis({ format: "brief", claims: [{ ...claim, text: "二号测试电机运行正常。" }] }, [a, b]),
		/尚无状态/,
	);
	for (const claims of [
		[
			{ ...claim, text: "温度有波动。" },
			{ kind: "state", evidenceId: a.id },
		],
		[
			{ kind: "state", evidenceId: a.id },
			{ ...claim, text: "温度有波动。" },
		],
	])
		assert.throws(() => renderAnalysis({ format: "brief", claims }, [a, b]), /混用了设备/);
});

test("knowledge-only tools cannot release a draft and the bundled manual can be delivered", async (t) => {
	for (const tool of ["search_fault_knowledge", "lookup_fault_code", "search_maintenance_knowledge"]) {
		const delivery = createAnswerDelivery();
		delivery.start(tool);
		assert.doesNotMatch(delivery.finish("无依据草稿"), /无依据草稿/);
	}
	const dir = await mkdtemp(join(tmpdir(), "dcma-manual-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const delivery = createAnswerDelivery();
	const tools = createIndustrialTools("real_data_01", createIndustrialServices(dir), undefined, delivery);
	const search = tools.find((x) => x.name === "search_fault_knowledge")!;
	const result = await search.execute("search", { code: "A07089" } as never, undefined, undefined, {} as never);
	assert.ok(result.details.evidenceId);
	const submit = tools.find((x) => x.name === "submit_analysis")!;
	await submit.execute(
		"submit",
		{ format: "brief", claims: [{ kind: "manual", evidenceId: result.details.evidenceId }] } as never,
		undefined,
		undefined,
		{} as never,
	);
	const answer = delivery.finish("草稿");
	assert.match(answer, /A07089 单位转换/);
	assert.match(answer, /232/);
	assert.doesNotMatch(answer, /未通过|草稿/);
});

test("maintenance knowledge must cite a matched excerpt from the same record", () => {
	const record = createEvidenceStore().add(
		"search_maintenance_knowledge",
		{},
		{ matches: [{ id: "test", excerpt: "合成维修记录", source: { title: "测试记录", locator: "第十页" } }] },
	);
	const claim = { kind: "recommendation", evidenceId: record.id, text: "请复核记录。" };
	assert.throws(() => renderAnalysis({ format: "brief", claims: [claim] }, [record]), /manual/);
	const output = renderAnalysis(
		{ format: "brief", claims: [claim, { kind: "manual", evidenceId: record.id, itemId: "test" }] },
		[record],
	);
	assert.match(output, /测试记录.*第十页/);
	assert.match(output, /合成维修记录/);
});

test("comparison keeps all three units", () => {
	const part = {
		table: "real_data_01",
		from: "2026-01-01T00:00:00Z",
		to: "2026-01-01T01:00:00Z",
		metrics: [{ metric: "motor_temp", unit: "°C" }],
	};
	const entry = createEvidenceStore().add(
		"compare_metric_windows",
		{},
		{ a: part, b: part, comparisons: [{ metric: "motor_temp", meanA: 42, meanB: 39, meanDelta: -3 }] },
	);
	assert.match(
		renderAnalysis({ format: "brief", claims: [{ kind: "comparison", evidenceId: entry.id }] }, [entry]),
		/42°C变为39°C，B减A为-3°C/,
	);
});
