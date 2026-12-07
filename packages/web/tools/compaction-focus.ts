import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** Appended to Pi's summary template. The shared English template stays unchanged. */
export const dcmaCompactionFocus = `诊断现场。没有的项写“未提供”，不要编造：
- 用户点名的设备、型号、数据表
- 工具参数和结果 scope 中的时间窗，保留到秒
- 测点单位
- 已确认结论，以及仍待验证的候选原因
- 未决问题
- 已调用工具的名称和参数，供同一对象、同一窗口重新查询
- 历史轮次的 evidenceId 不能复用；需要同一证据时按保留的参数重新调用工具
不要因为做过摘要就停止后续工具调用。`;

export function createDcmaCompactionExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("session_before_compact", () => ({ customInstructions: dcmaCompactionFocus }));
	};
}
