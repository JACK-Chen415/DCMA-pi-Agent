import { createCodeHistory } from "../../../dashboard/database/code-events.ts";
import type { CodeField, NumericField } from "../../../dashboard/database/dashboard-types.ts";
import { metricValue, prepare, scope, statistics } from "./analytics.ts";
import { type AnalysisWindow, ToolInputError } from "./contracts.ts";

function observations(window: AnalysisWindow, metrics: NumericField[]) {
	const data = prepare(window, metrics);
	if (!window.complete || metrics.some((metric) => !window.availableFields.includes(metric)))
		throw new ToolInputError("窗口不完整或缺少所选测点，请核对字段或缩小范围。");
	const rows = data.rows.filter((row) => data.counts.get(row.time) === 1);
	return {
		rows,
		counts: data.counts,
		exclusions: {
			duplicateRows: data.rows.length - rows.length,
			invalidTimes: data.invalidTimeRecords,
			invalidTimesInSource: window.invalidTimeRows,
		},
	};
}

export function alignEventMetrics(
	window: AnalysisWindow,
	params: { metrics: NumericField[]; field?: CodeField; code?: string; contextSeconds?: number },
) {
	const { rows, counts, exclusions } = observations(window, params.metrics);
	const contextSeconds = params.contextSeconds ?? 60;
	const fields: CodeField[] = params.field ? [params.field] : ["alarm_code", "fault_code"];
	if (fields.some((field) => !window.availableFields.includes(field)))
		throw new ToolInputError("缺少事件码字段，请指定可用的报警或故障字段。");
	const wanted = params.code?.trim().toUpperCase();
	if (wanted === "" || wanted === "0") throw new ToolInputError("请输入非零事件原码。");
	const history = createCodeHistory({
		table: window.table,
		page: 1,
		includeEvent: (event) => !wanted || event.code === wanted,
	});
	let unknown = 0;
	// Filter before pagination. Other codes still terminate a matching event.
	for (const { time, record } of rows) {
		const projected: Record<string, unknown> = { timestamp: time, id: record.id };
		for (const field of fields) {
			const code = String(record.raw[field] ?? "")
				.trim()
				.toUpperCase();
			if (!code) unknown++;
			projected[field] = code || null;
		}
		history.add(projected);
	}
	const event = history.finish().events[0] ?? null;
	const base = {
		...scope(window),
		exclusions,
		unknownCodeSamples: unknown,
		contextSeconds,
		requestedCode: wanted,
		requestedField: params.field,
	};
	if (!event) return { ...base, event: null, metrics: [], notice: "未观察到匹配事件，不能据此判断设备正常。" };
	const start = Date.parse(event.startedAt),
		end = event.endedAt ? Date.parse(event.endedAt) : null;
	const span = contextSeconds * 1000;
	const before = rows.filter((row) => row.time >= start - span && row.time < start);
	const during = rows.filter(
		(row) =>
			row.time >= start &&
			(end === null || row.time < end) &&
			String(row.record.raw[event.field] ?? "")
				.trim()
				.toUpperCase() === event.code,
	);
	const after = rows.filter((row) => end !== null && row.time >= end && row.time < end + span);
	const metrics = params.metrics.map((metric) => {
		const summarize = (part: typeof rows) => {
			const { count, mean, missing } = statistics(part, counts, metric);
			return { count, mean, missing };
		};
		return { metric, before: summarize(before), during: summarize(during), after: summarize(after) };
	});
	return {
		...base,
		event,
		metrics,
		clipped: start - span < Date.parse(window.from) || (end !== null && end + span > Date.parse(window.to)),
		notice: "只取最近一次匹配事件。前后窗口可包含其他事件，期间只计该码有效样本。",
	};
}

function median(values: number[]) {
	const sorted = values.slice().sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2;
}

function pearson(pairs: number[][]) {
	if (
		pairs.length < 3 ||
		pairs.every((pair) => pair[0] === pairs[0][0]) ||
		pairs.every((pair) => pair[1] === pairs[0][1])
	)
		return null;
	// Scale before centering to avoid overflow from squared readings.
	const centers = [0, 1].map((i) => {
		const scale = Math.max(...pairs.map((pair) => Math.abs(pair[i]))) || 1;
		const scaled = pairs.map((pair) => pair[i] / scale);
		const mean = scaled.reduce((sum, v) => sum + v, 0) / scaled.length;
		return scaled.map((v) => v - mean);
	});
	const [x, y] = centers;
	const denominator = Math.hypot(...x) * Math.hypot(...y);
	if (!denominator) return null;
	const r = x.reduce((sum, v, i) => sum + v * y[i], 0) / denominator;
	return Math.max(-1, Math.min(1, r));
}

export function analyzeMetricRelationships(window: AnalysisWindow, fields: NumericField[]) {
	const { rows, exclusions } = observations(window, fields);
	const pairs = fields.flatMap((x, index) =>
		fields.slice(index + 1).map((y) => {
			const values = rows.flatMap(({ record }) => {
				const a = metricValue(record, x),
					b = metricValue(record, y);
				return a === null || b === null ? [] : [[a, b]];
			});
			return { x, y, count: values.length, pearson: pearson(values) };
		}),
	);
	const metrics = fields.map((metric) => {
		const samples = rows.flatMap(({ time, record }) => {
			const value = metricValue(record, metric);
			return value === null ? [] : [{ time, value }];
		});
		const count = samples.length;
		const center = count ? median(samples.map((s) => s.value)) : null;
		const mad = center === null ? null : median(samples.map((s) => Math.abs(s.value - center)));
		const usable = count >= 8 && center !== null && mad !== null && mad > 0 && Number.isFinite(mad);
		const flagged = usable ? samples.filter((s) => Math.abs((s.value - center) / mad) * 0.67448975 > 3.5) : [];
		const first = flagged[0];
		return {
			metric,
			count,
			median: center,
			mad: Number.isFinite(mad) ? mad : null,
			outliers: usable ? flagged.length : null,
			first: first ? { at: new Date(first.time).toISOString(), value: first.value } : null,
		};
	});
	return {
		...scope(window),
		exclusions,
		pairs,
		metrics,
		notice:
			"同一采样行的 Pearson 系数至少需三对且两列有变化。各指标独立按修正 Z 分数绝对值大于 3.5 筛查，至少八点且中位绝对偏差非零。相关不代表因果，离群不代表故障。",
	};
}
